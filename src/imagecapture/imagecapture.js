// The "Add an image" window: choose a picture, drop one on the box, or paste a screenshot from the clipboard
// (Ctrl+V / Cmd+V), pick where to save it, and send it. It holds no tokens: the picture goes to the background
// worker (as base64, because extension messages carry text, not files), which uploads it with the user's sign-in.

const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
const $ = (id) => document.getElementById(id);
const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_BYTES = 10 * 1024 * 1024;

let current = null;
let previewUrl = null;
let busy = false;

const ask = (message) =>
  new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (reply) => {
      resolve(chrome.runtime.lastError ? { ok: false, error: 'failed' } : reply ?? { ok: false, error: 'failed' });
    });
  });

const sizeLabel = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

function say(text, kind = '') {
  const el = $('message');
  el.textContent = text;
  el.className = kind;
}

function refresh() {
  $('drop').hidden = !!current;
  $('chosen').hidden = !current;
  $('save').disabled = !current || busy;
  $('remove').disabled = busy;
}

function setFile(file) {
  if (!file) return;
  if (!TYPES.includes(file.type)) { say(t('imgErrType'), 'error'); return; }
  if (file.size > MAX_BYTES) { say(t('imgErrSize'), 'error'); return; }
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  current = file;
  previewUrl = URL.createObjectURL(file);
  $('preview').src = previewUrl;
  $('file-name').textContent = file.name;
  $('file-size').textContent = sizeLabel(file.size);
  say('');
  refresh();
}

function clearFile() {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  current = null;
  $('preview').removeAttribute('src');
  refresh();
}

const toBase64 = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

const ERRORS = {
  unsupported_image: 'imgErrType',
  image_too_large: 'imgErrSize',
  storage_full: 'imgErrStorage',
  network: 'imgErrOffline',
  notebook_not_found: 'imgErrGeneric',
};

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
      title: $('title').value,
      whySaved: $('why').value,
      notebookId: $('notebook').value || undefined,
      clientCaptureId: crypto.randomUUID(),
    });
  } catch {
    reply = { ok: false, error: 'failed' };
  }
  busy = false;
  if (reply.ok && reply.data?.ok) {
    say(t(reply.data.status === 'existing' ? 'imgSavedExisting' : 'imgSaved'), 'ok');
    clearFile();
    $('title').value = '';
    $('why').value = '';
  } else if (reply.error === 'signed_out') {
    say(t('imgErrSignedOut'), 'error');
    refresh();
  } else {
    say(t(ERRORS[reply.data?.error] || 'imgErrGeneric'), 'error');
    refresh();
  }
}

async function loadNotebooks() {
  const select = $('notebook');
  select.replaceChildren(new Option(t('imgInbox'), ''));
  const reply = await ask({ type: 'notes:targets' });
  if (reply.ok) reply.data.notebooks.forEach((nb) => select.append(new Option(nb.name, nb.id)));
}

document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
document.documentElement.lang = chrome.i18n.getUILanguage();

$('choose').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (e) => { setFile(e.target.files?.[0]); e.target.value = ''; });
$('remove').addEventListener('click', () => { say(''); clearFile(); });
$('save').addEventListener('click', save);

$('drop').addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
$('drop').addEventListener('dragleave', () => $('drop').classList.remove('over'));
$('drop').addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  setFile(e.dataTransfer?.files?.[0]);
});

// Ctrl+V / Cmd+V anywhere in this window (not into a text box): the screenshot on the clipboard becomes the picture.
document.addEventListener('paste', (event) => {
  const target = event.target;
  if (busy || (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA'))) return;
  const item = [...(event.clipboardData?.items || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
  const file = item?.getAsFile();
  if (file) { event.preventDefault(); setFile(file); }
});

refresh();
loadNotebooks();
