import { linkify } from './linkify.js?v=2.6.18';

export function createImPanel({ document, nearestAvatarDistance, onReply }) {
  let toastTimer = null;
  let hasContent = false;
  // Who the reply box answers: the last person who wrote, or the one whose
  // name was clicked in the log. { fullId, label }
  let replyTo = null;
  let replyBar = null;
  let replyInput = null;

  function setReplyTarget(target) {
    if (!target || !target.fullId) return;
    replyTo = target;
    ensureReplyBar();
    if (replyInput) replyInput.placeholder = `Reply to ${target.label}… (Enter)`;
    if (replyBar) replyBar.style.display = 'flex';
  }

  function ensureReplyBar() {
    const log = document.getElementById('implog');
    if (!log || replyBar) return;
    replyBar = document.createElement('div');
    replyBar.className = 'im-reply';
    replyInput = document.createElement('input');
    replyInput.maxLength = 1000;
    replyInput.autocomplete = 'off';
    replyInput.spellcheck = true;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tbtn av-btn hi';
    btn.textContent = 'Send';
    const submit = () => {
      const text = replyInput.value.trim();
      if (!text || !replyTo || typeof onReply !== 'function') return;
      onReply(replyTo, text);
      replyInput.value = '';
    };
    btn.addEventListener('click', submit);
    replyInput.addEventListener('keydown', (e) => {
      e.stopPropagation();   // typing must not walk the avatar
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
      else if (e.key === 'Escape') replyInput.blur();
    });
    replyInput.addEventListener('keyup', (e) => e.stopPropagation());
    replyBar.append(replyInput, btn);
    log.appendChild(replyBar);
  }

  function visible() {
    // Private messages stay visible once someone wrote to us, however far.
    return replyTo != null || nearestAvatarDistance() <= 50;
  }

  function refresh() {
    const log = document.getElementById('implog');
    if (log && hasContent) log.style.display = visible() ? 'block' : 'none';
    if (replyBar) replyBar.style.display = log && log.style.display !== 'none' && replyTo ? 'flex' : 'none';
  }

  // Incoming: targetLabel is the sender's agent id (fromId).
  function addLine(from, text, outgoing, targetLabel) {
    const log = document.getElementById('implog');
    if (!outgoing && targetLabel) setReplyTarget({ fullId: targetLabel, label: from || 'Someone' });
    if (log) {
      hasContent = true;
      log.style.display = visible() ? 'block' : 'none';
      if (replyBar) replyBar.style.display = replyTo ? 'flex' : 'none';
      const div = document.createElement('div');
      if (outgoing) {
        const to = document.createElement('span');
        to.className = 'im-out';
        to.textContent = `To ${targetLabel}: `;
        div.append(to, linkify(text, document));
      } else {
        const who = document.createElement('span');
        who.className = 'im-name';
        who.textContent = from + ': ';
        if (targetLabel) {
          const sender = { fullId: targetLabel, label: from || 'Someone' };
          who.title = `Click to reply to ${sender.label}`;
          who.style.cursor = 'pointer';
          who.addEventListener('click', () => { setReplyTarget(sender); replyInput?.focus(); });
        }
        div.append(who, linkify(text, document));
      }
      if (replyBar && replyBar.parentNode === log) log.insertBefore(div, replyBar);
      else log.appendChild(div);
      log.scrollTop = log.scrollHeight;
    }
    if (!outgoing) showToast(from, text);
  }

  function showToast(from, text) {
    const toast = document.getElementById('imtoast');
    if (!toast) return;
    toast.replaceChildren();
    const title = document.createElement('b');
    title.textContent = 'IM from ' + from;
    toast.style.cursor = 'pointer';
    toast.title = 'Click to reply';
    toast.onclick = () => { toast.style.display = 'none'; replyInput?.focus(); };
    toast.append(title, document.createElement('br'), document.createTextNode(text.length > 120 ? text.slice(0, 120) + '…' : text));
    toast.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.style.display = 'none'; }, 6000);
  }

  return { addLine, refresh, setReplyTarget };
}
