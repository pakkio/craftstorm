import { MessageQueue } from './message_queue.js';

// Browser transport owns WebSocket lifecycle and message buffering. Scene code
// supplies the message handler and decides when the buffered work is drained.
export class BridgeClient {
  constructor({ onClose = () => {}, WebSocketImpl = WebSocket } = {}) {
    this.WebSocketImpl = WebSocketImpl;
    this.onClose = onClose;
    this.socket = null;
    this.queue = new MessageQueue();
  }

  get isOpen() {
    return this.socket && this.socket.readyState === this.WebSocketImpl.OPEN;
  }

  connect(url) {
    this.close();
    // Buffered scene messages belong to the old simulator session.  Letting
    // them cross a reconnect can resurrect objects after a fresh login.
    this.queue.clear();
    return new Promise((resolve, reject) => {
      const socket = new this.WebSocketImpl(url);
      this.socket = socket;
      let settled = false;
      socket.onopen = () => {
        if (this.socket !== socket) return;
        if (settled) return;
        settled = true;
        resolve();
      };
      socket.onerror = (event) => {
        if (this.socket !== socket) return;
        if (settled) return;
        settled = true;
        reject(event);
      };
      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        const t0 = performance.now();
        try {
          const message = JSON.parse(event.data);
          // The bridge batches wire traffic, then the client expands it here
          // so its existing per-frame budget remains the authority on how much
          // scene construction can happen in one animation frame.
          if (message.type === 'objects' && Array.isArray(message.objects)) {
            for (const object of message.objects) this.queue.enqueue({ type: 'object', ...object });
          } else if (message.type === 'object_transforms' && Array.isArray(message.objects)) {
            for (const object of message.objects) {
              // Hot path: server packs transforms as flat arrays
              // [localId,x,y,z,qx,qy,qz,qw]; legacy dicts still accepted.
              if (Array.isArray(object) && object.length === 8) {
                const [localId, x, y, z, qx, qy, qz, qw] = object;
                this.queue.enqueue({ type: 'object_transform', localId, pos: [x, y, z], rot: [qx, qy, qz, qw] });
              } else {
                this.queue.enqueue({ type: 'object_transform', ...object });
              }
            }
          } else {
            this.queue.enqueue(message);
          }
        }
        catch { console.warn('[craftstorm] dropping malformed bridge message'); }
        // Parse + expand time runs between frames; app.js reports it as
        // off-frame "ws" work in the red-frame phases.
        this.recvMs = (this.recvMs || 0) + (performance.now() - t0);
      };
      socket.onclose = (event) => {
        if (this.socket !== socket) return;
        this.socket = null;
        if (!settled) {
          settled = true;
          try { reject(new Error('bridge socket closed before open')); } catch {}
        }
        this.onClose(event);
      };
    });
  }

  send(message) {
    if (this.isOpen) this.socket.send(JSON.stringify(message));
  }

  close() {
    if (this.socket) this.socket.close();
    this.socket = null;
  }

  drain(handler, options) { return this.queue.drain(handler, options); }
}
