export function createImPanel({ document, nearestAvatarDistance }) {
  let toastTimer = null;
  let hasContent = false;

  function refresh() {
    const log = document.getElementById('implog');
    if (log && hasContent) log.style.display = nearestAvatarDistance() <= 50 ? 'block' : 'none';
  }

  function addLine(from, text, outgoing, targetLabel) {
    const log = document.getElementById('implog');
    if (log) {
      hasContent = true;
      log.style.display = nearestAvatarDistance() <= 50 ? 'block' : 'none';
      const div = document.createElement('div');
      if (outgoing) {
        const to = document.createElement('span');
        to.className = 'im-out';
        to.textContent = `To ${targetLabel}: `;
        div.append(to, document.createTextNode(text));
      } else {
        const who = document.createElement('span');
        who.className = 'im-name';
        who.textContent = from + ': ';
        div.append(who, document.createTextNode(text));
      }
      log.appendChild(div);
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
    toast.append(title, document.createElement('br'), document.createTextNode(text.length > 120 ? text.slice(0, 120) + '…' : text));
    toast.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.style.display = 'none'; }, 6000);
  }

  return { addLine, refresh };
}
