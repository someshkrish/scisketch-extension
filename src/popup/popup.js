// The toolbar popup: shows whether the extension is connected to a SciSketch account and lets the
// user connect or disconnect. It holds no tokens; everything goes through the background worker.

import { config } from '../lib/config.js';
import { createImageForm } from './imageform.js';
import { createVideoView } from './videoview.js';

const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
const $ = (id) => document.getElementById(id);
const views = ['loading', 'signedout', 'signedin', 'image'];

const ask = (message) =>
  new Promise((resolve) => {
    chrome.runtime.sendMessage(typeof message === 'string' ? { type: message } : message, (reply) => {
      resolve(chrome.runtime.lastError ? { ok: false, error: 'failed' } : reply ?? { ok: false, error: 'failed' });
    });
  });

function show(name) {
  views.forEach((v) => { $(`view-${v}`).hidden = v !== name; });
}

function showError(id, error, detail) {
  const el = $(id);
  if (error === 'cancelled') { el.hidden = true; return; }
  el.textContent = t(error === 'signed_out' ? 'errorSignedOut' : 'errorGeneric');
  if (detail && error !== 'signed_out') {
    const small = document.createElement('small');
    small.className = 'detail';
    small.textContent = detail;
    el.append(document.createElement('br'), small);
  }
  el.hidden = false;
}

/** Scope strings contain ":", which message names cannot, so "profile:read" is looked up as scope_profile_read. */
const scopeLabel = (scope) => t(`scope_${scope.replace(/[^a-z0-9]+/gi, '_')}`);

async function render() {
  show('loading');
  const status = await ask('auth:status');
  if (!status.ok || !status.data.signedIn) {
    show('signedout');
    return;
  }
  const canCapture = !!status.data.canCapture;
  $('capture-ready').hidden = !canCapture;
  $('capture-reconnect').hidden = canCapture;
  const pending = status.data.pending || 0;
  $('pending-line').hidden = !(canCapture && pending > 0);
  $('pending-line').textContent = pending > 0 ? t('pendingLine', [String(pending)]) : '';
  const account = await ask('account:get');
  if (!account.ok) {
    if (account.error === 'signed_out') { show('signedout'); return; }
    show('signedin');
    $('account-name').textContent = '';
    $('account-email').textContent = '';
    showError('signedin-error', account.error, account.detail);
    return;
  }
  $('account-name').textContent = account.data.displayName;
  $('account-email').textContent = account.data.email;
  $('account-scope').textContent = status.data.scope
    ? t('permissionsLine', [status.data.scope.split(' ').map(scopeLabel).join(', ')])
    : '';
  $('signedin-error').hidden = true;
  show('signedin');
  if (canCapture) {
    const targets = await ask({ type: 'notes:targets' });
    const notebooks = targets.ok ? targets.data.notebooks : [];
    imageForm.loadNotebooks(notebooks);
    videoView.loadNotebooks(notebooks);
    // The right-click entry "Add an image or screenshot…" opens the popup straight on the picture form.
    const wanted = await takeRequestedView();
    if (wanted === 'image') show('image');
    else await videoView.start(await activeTab());
  }
}

/** The background worker leaves a note here when the popup was opened for one particular view. Read once. */
async function takeRequestedView() {
  try {
    const { popupView } = await chrome.storage.session.get('popupView');
    if (popupView) await chrome.storage.session.remove('popupView');
    return popupView || null;
  } catch {
    return null;
  }
}

/** The tab the popup was opened on (the toolbar click grants this one tab to the extension). */
async function activeTab() {
  try {
    return (await chrome.tabs.query({ active: true, currentWindow: true }))[0] ?? null;
  } catch {
    return null;
  }
}

const imageForm = createImageForm({ ask, t });
const videoView = createVideoView({
  ask,
  t,
  chrome,
  openNotes: () => { chrome.tabs.create({ url: config.notesUrl }); window.close(); },
  needReconnect: () => { $('capture-ready').hidden = true; $('capture-reconnect').hidden = false; },
});

document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
document.querySelectorAll('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', t(el.dataset.i18nAria)); });
document.documentElement.lang = chrome.i18n.getUILanguage();

$('connect').addEventListener('click', async () => {
  const button = $('connect');
  button.disabled = true;
  button.textContent = t('connecting');
  $('signedout-error').hidden = true;
  const result = await ask('auth:signIn');
  button.disabled = false;
  button.textContent = t('connectButton');
  if (result.ok) await render();
  else showError('signedout-error', result.error, result.detail);
});

$('open-notes').addEventListener('click', () => {
  chrome.tabs.create({ url: config.notesUrl });
  window.close();
});

$('add-image').addEventListener('click', () => show('image'));
$('image-back').addEventListener('click', () => show('signedin'));

$('reconnect').addEventListener('click', async () => {
  const button = $('reconnect');
  button.disabled = true;
  const result = await ask('auth:signIn');
  button.disabled = false;
  if (result.ok) await render();
  else showError('signedin-error', result.error, result.detail);
});

$('disconnect').addEventListener('click', async () => {
  $('disconnect').disabled = true;
  await ask('auth:signOut');
  $('disconnect').disabled = false;
  await render();
});

render();
