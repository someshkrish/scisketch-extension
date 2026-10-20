// The "add an image or screenshot" form inside the toolbar popup: choose a picture, drop one on the box, or paste a
// screenshot from the clipboard (Ctrl+V / Cmd+V), pick where to save it, and send it. It holds no tokens: the picture
// goes to the background worker (as base64, because extension messages carry text, not files), which uploads it
// with the user's sign-in. Once a picture is chosen the box shows a preview and names it; once it is saved the form
// is empty again (no preview box is drawn while nothing is chosen).

const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_BYTES = 10 * 1024 * 1024;

const ERRORS = {
  unsupported_image: 'imgErrType',
  image_too_large: 'imgErrSize',
  storage_full: 'imgErrStorage',
  network: 'imgErrOffline',
};

const sizeLabel = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

const toBase64 = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** `ask(message)` sends a message to the background worker and resolves its reply; `t` is chrome.i18n.getMessage. */
export function createImageForm({ ask, t, root = document }) {
  const $ = (id) => root.getElementById(id);
  let current = null;
  let previewUrl = null;
  let shown = null;
  let busy = false;

  function say(text, kind = '') {
    const el = $('image-message');
    el.textContent = text;
    el.className = kind;
  }

  function refresh() {
    const preview = $('preview');
    if (current !== shown) {   // only when the picture changes, not on every busy/idle flip
      shown = current;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = current ? URL.createObjectURL(current) : null;
      if (previewUrl) preview.src = previewUrl; else preview.removeAttribute('src');
    }
    preview.hidden = !current;
    $('drop-lead').textContent = current ? `${current.name} · ${sizeLabel(current.size)}` : t('imgDropHere');
    $('save-image').disabled = !current || busy;
    $('choose').disabled = busy;
  }

  function setFile(file) {
    if (!file) return;
    if (!TYPES.includes(file.type)) { say(t('imgErrType'), 'error'); return; }
    if (file.size > MAX_BYTES) { say(t('imgErrSize'), 'error'); return; }
    current = file;
    say('');
    refresh();
  }

  function reset() {
    current = null;
    $('image-title').value = '';
    $('image-why').value = '';
    refresh();
  }

  async function save() {
    if (!current) { say(t('imgChooseFirst'), 'error'); return; }
    busy = true;
    refresh();
    say(t('imgSaving'));
    let reply;
    try {
      reply = await ask({
        type: 'notes:saveImage',
        data: await toBase64(current),
        mime: current.type,
        filename: current.name,
        title: $('image-title').value,
        whySaved: $('image-why').value,
        notebookId: $('image-notebook').value || undefined,
        clientCaptureId: crypto.randomUUID(),
      });
    } catch {
      reply = { ok: false, error: 'failed' };
    }
    busy = false;
    if (reply.ok && reply.data?.ok) {
      say(t(reply.data.status === 'existing' ? 'imgSavedExisting' : 'imgSaved'), 'ok');
      reset();
    } else if (reply.error === 'signed_out') {
      say(t('imgErrSignedOut'), 'error');
      refresh();
    } else {
      say(t(ERRORS[reply.data?.error] || 'imgErrGeneric'), 'error');
      refresh();
    }
  }

  /** Fills the "Save to" list with Inbox and the notebooks (names only); `known` is a list the caller already fetched. */
  async function loadNotebooks(known) {
    const select = $('image-notebook');
    const keep = select.value;
    select.replaceChildren(new Option(t('imgInbox'), ''));
    const reply = known ? { ok: true, data: { notebooks: known } } : await ask({ type: 'notes:targets' });
    if (reply.ok) reply.data.notebooks.forEach((nb) => select.append(new Option(nb.name, nb.id)));
    if ([...select.options].some((o) => o.value === keep)) select.value = keep;
  }

  $('choose').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (e) => { setFile(e.target.files?.[0]); e.target.value = ''; });
  $('save-image').addEventListener('click', save);
  const drop = $('drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    setFile(e.dataTransfer?.files?.[0]);
  });

  // Ctrl+V / Cmd+V anywhere in the popup (not into a text box): the screenshot on the clipboard becomes the picture.
  root.addEventListener('paste', (event) => {
    const target = event.target;
    if (busy || (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA'))) return;
    const item = [...(event.clipboardData?.items || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (file) { event.preventDefault(); setFile(file); }
  });

  refresh();
  return { loadNotebooks, setFile, reset };
}
