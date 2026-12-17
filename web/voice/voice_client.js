// Status lines only with ?debug in the page URL.
const VOICE_DEBUG = /[?&]debug\b/.test(globalThis.location?.search || '');
const vlog = (...args) => { if (VOICE_DEBUG) console.log(...args); };

// WebRTC voice client for the CraftStorm web viewer — the SAME path Firestorm
// takes to the SAME service (wolfvoice), so browser and native users land in
// the same room with the same spatialisation.
//
// Signaling is proxied through the bridge (which owns the sim capabilities):
//   browser --{type:'voice_cap', id, cap, body}--> bridge --> sim cap URL
//   browser <--{type:'voice_cap_response', id, ok, status, body}-- bridge
// Media flows browser <-> wolfvoice directly and never touches the bridge.
//
// Wire contract: wolfvoice docs/PROTOCOL.md (LLSD-XML provision over
// ProvisionVoiceAccountRequest, ICE trickle over VoiceSignalingRequest,
// JSON data channel labelled SLData, positions in global metres x100).
// Adapted from wolfvoice's client/voice_llwebrtc.js reference.

const DATA_CHANNEL_LABEL = 'SLData';
const POSITION_INTERVAL_MS = 100; // Firestorm UPDATE_THROTTLE_SECONDS = 0.1
const POSITION_SCALE = 100; // centimetres, llvoicewebrtc.cpp:1226-1249
const PEER_GAIN_CONVERSION_FACTOR = 220; // llvoicewebrtc.cpp:100
const LEVEL_SCALE = 128; // viewer reads mLevel = p / 128.0
const SPEAKING_LEVEL = 0.30; // llvoicewebrtc.cpp:98
const ICE_BATCH_MS = 200;
const CAP_TIMEOUT_MS = 20000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function isUuid(s) {
  return typeof s === 'string' && UUID_RE.test(s) && s !== NIL_UUID;
}

// P2P session ID: exact 128-bit XOR of two agent UUIDs, matching
// llimview.cpp LLIMMgr::computeSessionID and CraftSim's WebRtcVoiceRegionModule.
export function uuidXor(a, b) {
  const ha = String(a || '').replace(/-/g, '').toLowerCase();
  const hb = String(b || '').replace(/-/g, '').toLowerCase();
  if (ha.length !== 32 || hb.length !== 32) return '';
  let out = '';
  for (let i = 0; i < 32; i += 2) {
    const v = (parseInt(ha.slice(i, i + 2), 16) ^ parseInt(hb.slice(i, i + 2), 16)) & 0xff;
    out += v.toString(16).padStart(2, '0');
  }
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Minimal LLSD-XML -> JS for the small replies voice uses (provision answer:
// {viewer_session, jsep:{type, sdp}}). Anything unparsed returns null rather
// than throwing, so a malformed reply reads as a failed provision.
function parseLlsdXml(text) {
  if (typeof text !== 'string' || !text.includes('<llsd')) return null;
  let doc;
  try {
    doc = new DOMParser().parseFromString(text, 'text/xml');
  } catch (e) { return null; }
  if (doc.getElementsByTagName('parsererror').length) return null;
  const root = doc.getElementsByTagName('llsd')[0];
  if (!root || !root.firstElementChild) return null;
  try {
    return parseLlsdNode(root.firstElementChild);
  } catch (e) { return null; }
}

function parseLlsdNode(el) {
  switch (el.tagName) {
    case 'map': {
      const out = {};
      const kids = Array.from(el.children);
      for (let i = 0; i + 1 < kids.length; i += 2) {
        if (kids[i].tagName !== 'key') continue;
        out[kids[i].textContent] = parseLlsdNode(kids[i + 1]);
      }
      return out;
    }
    case 'array':
      return Array.from(el.children).map(parseLlsdNode);
    case 'string':
    case 'uuid':
    case 'uri':
    case 'date':
      return el.textContent;
    case 'integer':
      return parseInt(el.textContent, 10);
    case 'real':
      return parseFloat(el.textContent);
    case 'boolean':
      return el.textContent === '1' || el.textContent === 'true';
    case 'binary': {
      try { return atob(el.textContent.replace(/\s/g, '')); } catch (e) { return ''; }
    }
    case 'undef':
      return undefined;
    default:
      return el.textContent;
  }
}

export class VoiceClient {
  // deps: send(ws msg), capsAvailable() -> bool, getAvatarSimPos() -> [x,y,z] |
  // null (sim frame, region-local metres), getYaw() -> three yaw radians,
  // getCameraSimPos() -> [x,y,z] | null, getRegionHandle() -> int (0 unknown),
  // getDisplayName(uuid) -> string | null, selfId (own agent uuid or ''),
  // onState() -> UI refresh hook.
  constructor(deps) {
    this.deps = deps;
    this.state = 'off'; // off | joining | on | failed
    this.failMessage = '';
    // Match desktop C++ viewer (LLVoiceWebRTCConnection::mMuted(true)):
    // spatial voice auto-joins listening with mic muted until the user presses Speak.
    this.micMuted = true;
    this.channelType = 'local'; // 'local' (spatial) | 'multiagent' (P2P call)
    this.callPeer = null;       // { id, name, sessionId, channelUri, credentials }

    this.pc = null;
    this.dc = null;
    this.localStream = null;
    this.viewerSession = null;
    this.provisionedParcelId = 0;
    this.audioCtx = null;
    this.masterGain = null;
    this.remoteAudioEl = null;
    this.remoteSource = null;
    this.micAnalyser = null;

    this.roster = new Map(); // agentId -> {agentId, name, speaking, muted, level}
    this.mutedPeers = new Set(); // agentIds the user muted (persist across rejoins)
    this.peerVolumes = new Map(); // agentId -> gain 0..2 (default 1.0, Firestorm slider)

    this._capSeq = 0;
    this._pendingCaps = new Map(); // id -> {resolve, reject, timer, gen}
    this._generation = 0; // bumped on every teardown; stale async work is dropped
    this._pendingCandidates = [];
    this._iceCompleted = false;
    this._iceTimer = null;
    this._posTimer = null;
    this._statsTimer = null;
    this._lastPosJson = null;
    this._gotServerMsg = false;
    this._serverMsgCount = 0;
    this._nonStrMsgCount = 0;
    this._sentCount = 0;
    this._lastServerSample = null;
    this._lastStats = null;
    this._candSummary = { host: 0, srflx: 0, relay: 0, mdns: 0 };
  }

  // Called from the app message pump for every voice_cap_response.
  onCapResponse(msg) {
    const entry = this._pendingCaps.get(msg.id);
    if (!entry) return false;
    if (entry.gen !== this._generation) {
      // Late reply to a torn-down call: drop so it can't resurrect a call.
      this._pendingCaps.delete(msg.id);
      try { clearTimeout(entry.timer); } catch {}
      return false;
    }
    this._pendingCaps.delete(msg.id);
    clearTimeout(entry.timer);
    entry.resolve(msg);
    return true;
  }

  callCap(cap, bodyXml) {
    const id = `vc${++this._capSeq}`;
    const gen = this._generation;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingCaps.delete(id);
        reject(new Error('voice capability timed out'));
      }, CAP_TIMEOUT_MS);
      this._pendingCaps.set(id, { resolve, reject, timer, gen });
      try {
        this.deps.send({ type: 'voice_cap', id, cap, body: bodyXml });
      } catch (e) {
        this._pendingCaps.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  isConnected() { return this.state === 'on'; }

  async start(opts = {}) {
    if (opts && opts.unmute) {
      this.micMuted = false;
      this._applyMicMute();
    }
    if (this.state === 'joining' || this.state === 'on') {
      if (opts && opts.unmute) this.deps.onState();
      return;
    }
    this.state = 'joining';
    this.failMessage = '';
    this.deps.onState();
    try {
      if (!this.deps.capsAvailable()) {
        throw new Error('region has not granted voice capabilities yet');
      }
      if (!this.localStream) {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        });
        this._attachMicAnalyser();
        this._applyMicMute();
      }
      await this._negotiate();
      this.state = 'on';
    } catch (e) {
      this.failMessage = (e && e.message) || 'voice failed';
      this.state = 'failed';
      this._reportDiag('failed');
      await this._teardown(true);
    }
    this.deps.onState();
  }

  // Parcel/region change: the room is keyed region-side (and by parcel_local_id
  // when PF_USE_ESTATE_VOICE_CHAN is off), so re-provision to land in the right one.
  async rejoin() {
    if (this.state !== 'on' && this.state !== 'joining') return;
    if (this.channelType !== 'local') return;
    const keepMuted = this.micMuted;
    await this._teardown(true);
    this.micMuted = keepMuted;
    // _teardown leaves state as 'on'; start() would early-return and leave
    // the call dead with the old peer connection closed.
    this.state = 'off';
    await this.start();
  }

  async stop() {
    this.channelType = 'local';
    this.callPeer = null;
    await this._teardown(false);
    this.state = 'off';
    this.failMessage = '';
    this.deps.onState();
  }

  // Real C++-compatible P2P voice call via ChatSessionRequest + multiagent provision.
  // Works Web <-> Web and Web <-> Firestorm/CraftStorm C++.
  async startCall({ peerId, peerName, sessionId, channelUri, credentials = '', incoming = false } = {}) {
    if (!this.deps.capsAvailable()) {
      throw new Error('region has not granted voice capabilities yet');
    }
    const sid = sessionId || uuidXor(this.deps.selfId, peerId);
    if (!isUuid(sid)) throw new Error('cannot compute P2P voice session ID');

    let uri = channelUri || sid;
    let creds = credentials || '';

    if (incoming) {
      const accBody = '<?xml version="1.0"?><llsd><map>'
        + '<key>method</key><string>accept invitation</string>'
        + `<key>session-id</key><uuid>${xmlEscape(sid)}</uuid>`
        + '</map></llsd>';
      await this.callCap('ChatSessionRequest', accBody);
    } else {
      const startBody = '<?xml version="1.0"?><llsd><map>'
        + '<key>method</key><string>start p2p voice</string>'
        + `<key>session-id</key><uuid>${xmlEscape(sid)}</uuid>`
        + `<key>params</key><uuid>${xmlEscape(peerId)}</uuid>`
        + '</map></llsd>';
      await this.callCap('ChatSessionRequest', startBody);

      const callBody = '<?xml version="1.0"?><llsd><map>'
        + '<key>method</key><string>call</string>'
        + `<key>session-id</key><uuid>${xmlEscape(sid)}</uuid>`
        + '</map></llsd>';
      const callResp = await this.callCap('ChatSessionRequest', callBody);
      if (callResp?.ok && callResp.body) {
        const parsed = parseLlsdXml(callResp.body);
        const vc = parsed && parsed.voice_credentials;
        if (vc && typeof vc === 'object') {
          if (vc.channel_uri) uri = String(vc.channel_uri);
          if (vc.channel_credentials != null) creds = String(vc.channel_credentials);
        }
      }
    }

    await this._teardown(true);
    this.channelType = 'multiagent';
    this.callPeer = { id: peerId || '', name: peerName || 'Peer', sessionId: sid, channelUri: uri, credentials: creds };
    this.micMuted = false;
    this.state = 'off';
    await this.start({ unmute: true });
  }

  async endCall() {
    if (!this.callPeer) return;
    this.channelType = 'local';
    this.callPeer = null;
    await this._teardown(true);
    this.micMuted = true;
    this.state = 'off';
    await this.start();
  }

  setMicMuted(muted) {
    this.micMuted = !!muted;
    this._applyMicMute();
    this.deps.onState();
  }

  toggleMic() { this.setMicMuted(!this.micMuted); }

  _applyMicMute() {
    for (const t of this.localStream?.getAudioTracks() || []) t.enabled = !this.micMuted;
  }

  getPeerVolume(agentId) {
    if (this.mutedPeers.has(agentId)) return 0;
    const v = this.peerVolumes.get(agentId);
    return Number.isFinite(v) ? v : 1;
  }

  setPeerVolume(agentId, gain) {
    if (!isUuid(agentId)) return;
    const g = Math.max(0, Math.min(2, Number(gain)));
    if (!Number.isFinite(g)) return;
    const muted = g <= 0.001;
    if (muted) this.mutedPeers.add(agentId);
    else {
      this.mutedPeers.delete(agentId);
      this.peerVolumes.set(agentId, g);
    }
    const raw = Math.trunc((muted ? 0 : g) * PEER_GAIN_CONVERSION_FACTOR);
    this._sendData({ ug: { [agentId]: raw }, m: { [agentId]: muted } });
    const p = this.roster.get(agentId);
    if (p) p.muted = muted;
    this.deps.onState();
  }

  setPeerMuted(agentId, muted) {
    if (!isUuid(agentId)) return;
    const gain = muted ? 0 : (this.peerVolumes.get(agentId) || 1);
    if (muted) this.mutedPeers.add(agentId);
    else this.mutedPeers.delete(agentId);
    const raw = Math.trunc(gain * PEER_GAIN_CONVERSION_FACTOR);
    this._sendData({ ug: { [agentId]: raw }, m: { [agentId]: muted } });
    const p = this.roster.get(agentId);
    if (p) p.muted = muted;
    this.deps.onState();
  }

  soloPeer(agentId) {
    if (!isUuid(agentId)) return;
    const others = [...this.roster.keys()].filter((id) => id !== agentId && id !== this.deps.selfId);
    const alreadySolo = others.length > 0 && others.every((id) => this.mutedPeers.has(id)) && !this.mutedPeers.has(agentId);
    if (alreadySolo) {
      for (const id of others) this.setPeerMuted(id, false);
    } else {
      this.setPeerMuted(agentId, false);
      for (const id of others) this.setPeerMuted(id, true);
    }
  }

  getPeers() {
    const out = [];
    for (const p of this.roster.values()) {
      out.push({
        agentId: p.agentId,
        name: p.name || `${p.agentId.slice(0, 8)}…`,
        speaking: p.speaking,
        muted: p.muted,
        level: p.level,
        volume: this.getPeerVolume(p.agentId),
        isSelf: p.agentId === this.deps.selfId,
      });
    }
    out.sort((a, b) => (b.speaking - a.speaking) || (b.level - a.level));
    return out;
  }

  // RMS mic level 0..1 for the talk indicator. Null when unavailable.
  getMicLevel() {
    if (!this.micAnalyser || this.micMuted) return null;
    const buf = this._micBuf;
    if (!buf) return null;
    this.micAnalyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / buf.length) * 3);
  }

  // ── negotiation ──

  async _negotiate() {
    // Use SimulatorFeatures "stun-servers" (just like Firestorm FIRE-36421 /
    // llviewerregion.cpp:2720) so browsers behind NAT can reach wolfvoice/synthvoice.
    const gen = this._generation;
    const iceServers = (this.deps.getIceServers && this.deps.getIceServers()) || [];
    this.pc = new RTCPeerConnection({ iceServers });
    // Data channel BEFORE the offer so m=application is in it — wolfvoice
    // will not consider the session usable until SLData opens.
    this.dc = this.pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    this.dc.onopen = () => this._onDataChannelOpen();
    this.dc.onmessage = (e) => this._onDataChannelMessage(e);
    this.dc.onclose = () => { vlog('[voice] data channel closed'); this._reportDiag('dc_close'); };
    this.dc.onerror = () => this._reportDiag('dc_error');
    for (const track of this.localStream.getAudioTracks()) this.pc.addTrack(track, this.localStream);
    this.pc.ontrack = (e) => this._attachRemoteAudio(e.streams[0] || new MediaStream([e.track]));
    this.pc.onicecandidate = (e) => this._onLocalCandidate(e.candidate);
    this.pc.onconnectionstatechange = () => this._onConnectionState();
    this.pc.oniceconnectionstatechange = () => this._reportDiag('ice');
    this.pc.onicegatheringstatechange = () => this._reportDiag('gather');

    const offer = await this.pc.createOffer({ offerToReceiveAudio: true });
    await this.pc.setLocalDescription(offer);

    const isMulti = this.channelType === 'multiagent' && this.callPeer;
    let body = '<?xml version="1.0"?><llsd><map>'
      + '<key>jsep</key><map>'
      + '<key>type</key><string>offer</string>'
      + `<key>sdp</key><string>${xmlEscape(offer.sdp)}</string>`
      + '</map>';
    if (isMulti) {
      this.provisionedParcelId = 0;
      body += `<key>channel</key><string>${xmlEscape(this.callPeer.channelUri)}</string>`
        + `<key>credentials</key><string>${xmlEscape(this.callPeer.credentials || '')}</string>`
        + '<key>channel_type</key><string>multiagent</string>';
    } else {
      const parcelId = Number(this.deps.getParcelLocalId?.());
      this.provisionedParcelId = (Number.isInteger(parcelId) && parcelId > 0) ? parcelId : 0;
      if (this.provisionedParcelId > 0) {
        body += `<key>parcel_local_id</key><integer>${this.provisionedParcelId}</integer>`;
      }
      body += '<key>channel_type</key><string>local</string>';
    }
    body += '<key>voice_server_type</key><string>webrtc</string></map></llsd>';

    const resp = await this.callCap('ProvisionVoiceAccountRequest', body);
    if (gen !== this._generation) throw new Error('voice superseded by stop/rejoin');
    if (!resp.ok) throw new Error(`provision failed (HTTP ${resp.status})`);
    const reply = parseLlsdXml(resp.body);
    if (!reply || typeof reply !== 'object') throw new Error('voice server sent an unreadable answer');
    const sdp = reply.jsep && reply.jsep.sdp;
    if (!reply.viewer_session || !sdp) throw new Error('voice server sent an incomplete answer');

    this.viewerSession = String(reply.viewer_session);
    await this.pc.setRemoteDescription({ type: 'answer', sdp: String(sdp) });
    vlog(`[voice] session ${this.viewerSession} negotiated`);
    this._reportDiag('negotiated');
    this._flushCandidates();
  }

  getDiag() {
    return {
      state: this.state,
      channelType: this.channelType,
      parcel: this.provisionedParcelId,
      session: this.viewerSession ? this.viewerSession.slice(0, 8) : null,
      pc: this.pc?.connectionState || null,
      ice: this.pc?.iceConnectionState || null,
      gather: this.pc?.iceGatheringState || null,
      dc: this.dc?.readyState || null,
      peers: this.roster.size,
      roster: [...this.roster.keys()].map((k) => k.slice(0, 8)),
      muted: this.micMuted,
      origin: this._regionOrigin(),
      cands: { ...this._candSummary },
      sent: this._sentCount,
      serverMsgs: this._serverMsgCount,
      nonStrMsgs: this._nonStrMsgCount,
      lastMsg: this._lastServerSample,
      stats: this._lastStats,
      fail: this.failMessage || null,
    };
  }

  async _pollStats() {
    if (!this.pc || typeof this.pc.getStats !== 'function') return;
    try {
      const rep = await this.pc.getStats();
      const s = { outPkts: 0, outBytes: 0, inPkts: 0, inBytes: 0, dcSent: 0, dcRecv: 0, pair: null };
      for (const r of rep.values()) {
        if (r.type === 'outbound-rtp' && r.kind === 'audio') {
          s.outPkts += r.packetsSent || 0;
          s.outBytes += r.bytesSent || 0;
        } else if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          s.inPkts += r.packetsReceived || 0;
          s.inBytes += r.bytesReceived || 0;
        } else if (r.type === 'data-channel') {
          s.dcSent += r.messagesSent || 0;
          s.dcRecv += r.messagesReceived || 0;
        } else if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded')) {
          s.pair = `${r.state}:${r.bytesSent || 0}/${r.bytesReceived || 0}`;
        }
      }
      this._lastStats = s;
    } catch {}
  }

  _reportDiag(ev) {
    try {
      this.deps.onDiag?.({ ev, ...this.getDiag() });
    } catch {}
  }

  _onConnectionState() {
    const st = this.pc?.connectionState;
    vlog(`[voice] connection state ${st}`);
    if (st === 'failed') {
      this.failMessage = 'Voice could not connect — the network may be blocking UDP.';
      this.state = 'failed';
      this.deps.onState();
    } else if (st === 'disconnected' || st === 'closed') {
      if (this.state === 'on') { this.state = 'failed'; this.failMessage = 'Voice connection lost.'; }
      this.deps.onState();
    } else {
      this.deps.onState();
    }
    this._reportDiag('pc');
  }

  _attachRemoteAudio(stream) {
    if (!stream) return;
    if (!this._remoteAudioEl) {
      const el = document.createElement('audio');
      el.autoplay = true;
      el.muted = true; // the WebAudio graph does the audible playback
      el.playsInline = true;
      el.style.display = 'none';
      document.body.appendChild(el);
      this._remoteAudioEl = el;
    }
    this._remoteAudioEl.srcObject = stream;
    this._remoteAudioEl.play?.().catch(() => {});
    if (!this.audioCtx) return;
    try { this.remoteSource?.disconnect(); } catch (e) {}
    // No PannerNode: the server already produced a per-listener stereo mix.
    this.remoteSource = this.audioCtx.createMediaStreamSource(stream);
    this.remoteSource.connect(this.masterGain);
    vlog('[voice] mixed stream attached');
  }

  _ensureAudioGraph() {
    if (this.audioCtx) { this.audioCtx.resume?.().catch(() => {}); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    this.audioCtx = new AC();
    this.masterGain = this.audioCtx.createGain();
    this.masterGain.gain.value = 1;
    this.masterGain.connect(this.audioCtx.destination);
  }

  _attachMicAnalyser() {
    try {
      this._ensureAudioGraph();
      if (!this.audioCtx) return;
      const src = this.audioCtx.createMediaStreamSource(this.localStream);
      this.micAnalyser = this.audioCtx.createAnalyser();
      this.micAnalyser.fftSize = 512;
      src.connect(this.micAnalyser);
      this._micBuf = new Uint8Array(this.micAnalyser.fftSize);
    } catch (e) { this.micAnalyser = null; }
  }

  // ── ICE trickle ──

  _onLocalCandidate(candidate) {
    if (!candidate || !candidate.candidate) {
      // End of gathering: remember if viewerSession isn't assigned yet so
      // _flushCandidates sends it right after setRemoteDescription.
      this._iceCompleted = true;
      this._flushCandidates();
      return;
    }
    const cstr = String(candidate.candidate || '');
    if (/\.local\b/i.test(cstr)) this._candSummary.mdns++;
    if (/\btyp srflx\b/i.test(cstr)) this._candSummary.srflx++;
    else if (/\btyp relay\b/i.test(cstr)) this._candSummary.relay++;
    else if (/\btyp host\b/i.test(cstr)) this._candSummary.host++;
    this._pendingCandidates.push(candidate);
    if (this._iceTimer) return;
    this._iceTimer = setTimeout(() => { this._iceTimer = null; this._flushCandidates(); }, ICE_BATCH_MS);
  }

  _flushCandidates() {
    if (!this.viewerSession) return;
    if (this._pendingCandidates.length) {
      const batch = this._pendingCandidates.splice(0);
      let xml = '<key>candidates</key><array>';
      for (const c of batch) {
        xml += '<map>'
          + `<key>candidate</key><string>${xmlEscape(c.candidate)}</string>`
          + `<key>sdpMid</key><string>${xmlEscape(c.sdpMid ?? '')}</string>`
          + `<key>sdpMLineIndex</key><integer>${Number(c.sdpMLineIndex ?? 0)}</integer>`
          + '</map>';
      }
      this._postSignaling(`${xml}</array>`);
    }
    if (this._iceCompleted) {
      this._iceCompleted = false;
      this._postSignaling('<key>candidate</key><map><key>completed</key><boolean>1</boolean></map>');
    }
  }

  _postSignaling(innerXml) {
    if (!this.viewerSession) return;
    const body = '<?xml version="1.0"?><llsd><map>'
      + innerXml
      + `<key>viewer_session</key><string>${xmlEscape(this.viewerSession)}</string>`
      + '<key>voice_server_type</key><string>webrtc</string>'
      + '</map></llsd>';
    // Fire and forget: the region answers undef regardless.
    this.callCap('VoiceSignalingRequest', body).catch((e) => console.warn('[voice] ICE signalling failed:', e));
  }

  // ── data channel ──

  _sendData(obj) {
    if (this.dc?.readyState !== 'open') return false;
    try {
      this.dc.send(JSON.stringify(obj));
      this._sentCount++;
      return true;
    }
    catch (e) { console.warn('[voice] data channel send failed:', e); return false; }
  }

  _onDataChannelOpen() {
    vlog('[voice] data channel open');
    this._ensureAudioGraph();
    this._sendData({ j: { p: true } }); // primary region join
    this._startPositionUpdates();
    if (!this._statsTimer) {
      this._statsTimer = setInterval(() => this._pollStats(), 3000);
      this._pollStats();
    }
    // Re-assert the user's mutes now that there is a channel to send them on.
    for (const agentId of this.mutedPeers) this.setPeerMuted(agentId, true);
    this.deps.onState();
    this._reportDiag('dc_open');
  }

  _onDataChannelMessage(e) {
    if (typeof e.data !== 'string') { this._nonStrMsgCount++; return; }
    let obj;
    try { obj = JSON.parse(e.data); } catch (err) { return; }
    if (!obj || typeof obj !== 'object') return;
    this._serverMsgCount++;
    this._lastServerSample = e.data.slice(0, 120);
    if (!this._gotServerMsg) {
      this._gotServerMsg = true;
      this._reportDiag('dc_first_msg');
    }
    let changed = false;
    for (const [agentId, entry] of Object.entries(obj)) {
      if (!isUuid(agentId) || !entry || typeof entry !== 'object') continue;
      if (entry.l === true) {
        if (this.roster.delete(agentId)) changed = true;
        continue;
      }
      let p = this.roster.get(agentId);
      if (!p) {
        p = { agentId, name: null, speaking: false, muted: false, level: 0 };
        this.roster.set(agentId, p);
        changed = true;
      }
      if (typeof entry.p === 'number') p.level = entry.p / LEVEL_SCALE;
      if (typeof entry.v === 'boolean') {
        if (p.speaking !== entry.v) changed = true;
        p.speaking = entry.v;
      } else if (typeof entry.p === 'number') {
        const sp = p.level > SPEAKING_LEVEL;
        if (p.speaking !== sp) changed = true;
        p.speaking = sp;
      }
      if (typeof entry.m === 'boolean' && p.muted !== entry.m) { p.muted = entry.m; changed = true; }
      if (typeof entry.j === 'object' && this.mutedPeers.has(agentId)) {
        // New join: re-assert our stored mute.
        this.setPeerMuted(agentId, true);
      }
      if (!p.name) {
        const resolved = this.deps.getDisplayName(agentId);
        if (resolved) { p.name = resolved; changed = true; }
      }
    }
    if (changed) this.deps.onState();
  }

  // South-west corner of the current region in world metres, from the region
  // handle (llmessage/llregionhandle.h from_region_handle).
  _regionOrigin() {
    const handle = Number(this.deps.getRegionHandle());
    if (!Number.isFinite(handle) || handle <= 0) return null;
    return { x: Math.floor(handle / 4294967296), y: handle % 4294967296 };
  }

  _startPositionUpdates() {
    if (this._posTimer) return;
    this._posTimer = setInterval(() => this._sendPosition(), POSITION_INTERVAL_MS);
    this._sendPosition();
  }

  _sendPosition() {
    if (this.dc?.readyState !== 'open') return;
    const origin = this._regionOrigin();
    const ap = this.deps.getAvatarSimPos();
    if (!origin || !ap) return;
    const S = POSITION_SCALE;
    const g = (lp) => ({
      x: Math.trunc((origin.x + lp[0]) * S),
      y: Math.trunc((origin.y + lp[1]) * S),
      z: Math.trunc(lp[2] * S),
    });
    // Avatar yaw: mirror bridge.py's three->sim mapping
    // (sim_yaw = (yaw + 3π/2) mod 2π − π) as a Z-rotation quaternion.
    const yaw = this.deps.getYaw() || 0;
    const simYaw = (((yaw + Math.PI * 1.5) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
    const rot = {
      x: 0, y: 0,
      z: Math.trunc(Math.sin(simYaw / 2) * S),
      w: Math.trunc(Math.cos(simYaw / 2) * S),
    };
    const cam = this.deps.getCameraSimPos();
    const payload = { sp: g(ap), sh: rot, lp: cam ? g(cam) : g(ap), lh: rot };
    const json = JSON.stringify(payload);
    if (json === this._lastPosJson) return; // only send on change
    this._lastPosJson = json;
    this._sendData(payload);
  }

  async _teardown(keepMic = false) {
    // Invalidate all in-flight negotiation/capability work first so a late
    // old response can't create a stale call after stop/rejoin.
    this._generation++;
    for (const [id, entry] of this._pendingCaps) {
      try { clearTimeout(entry.timer); } catch {}
      try { entry.reject(new Error('voice torn down')); } catch {}
    }
    this._pendingCaps.clear();
    this._pendingCandidates.length = 0;
    this._iceCompleted = false;
    this._gotServerMsg = false;
    this._serverMsgCount = 0;
    this._nonStrMsgCount = 0;
    this._sentCount = 0;
    this._lastServerSample = null;
    this._lastStats = null;
    this._candSummary = { host: 0, srflx: 0, relay: 0, mdns: 0 };
    this._lastPosJson = null;
    if (this._posTimer) { clearInterval(this._posTimer); this._posTimer = null; }
    if (this._statsTimer) { clearInterval(this._statsTimer); this._statsTimer = null; }
    if (this._iceTimer) { clearTimeout(this._iceTimer); this._iceTimer = null; }
    if (this.viewerSession) {
      const body = '<?xml version="1.0"?><llsd><map>'
        + '<key>logout</key><boolean>1</boolean>'
        + `<key>viewer_session</key><string>${xmlEscape(this.viewerSession)}</string>`
        + '<key>voice_server_type</key><string>webrtc</string>'
        + '</map></llsd>';
      try { await this.callCap('ProvisionVoiceAccountRequest', body); }
      catch (e) { console.warn('[voice] logout POST failed:', e); }
      this.viewerSession = null;
    }
    this.provisionedParcelId = 0;
    try { this.dc?.close(); } catch (e) {}
    this.dc = null;
    try { this.remoteSource?.disconnect(); } catch (e) {}
    this.remoteSource = null;
    if (this._remoteAudioEl) {
      this._remoteAudioEl.srcObject = null;
      this._remoteAudioEl.remove();
      this._remoteAudioEl = null;
    }
    try { this.pc?.close(); } catch (e) {}
    this.pc = null;
    if (!keepMic) {
      for (const t of this.localStream?.getTracks() || []) t.stop();
      this.localStream = null;
      this.micAnalyser = null;
      this._micBuf = null;
    }
    this.roster.clear();
  }
}
