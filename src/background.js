import { config } from './lib/config.js';
import { createAuth, SignedOutError, CancelledError } from './lib/auth.js';
import { createCapture } from './lib/capture.js';
import { MENU_CONTEXTS, menuModel, parseMenuId } from './lib/menu.js';

// The only place that holds the SciSketch sign-in and the only place that saves notes. The popup asks it over
// messages, so a refresh token is never spent from two places at once and a note is never sent twice.

const auth = createAuth({
  chrome,
  fetch: globalThis.fetch.bind(globalThis),
  config,
  locks: navigator.locks,
});
const capture = createCapture({ chrome, auth, config, uuid: () => crypto.randomUUID() });

const TARGETS_KEY = 'notebookTargets';
const REFRESH_ALARM = 'refresh-notebooks';
const t = (key) => chrome.i18n.getMessage(key) || key;
const canCapture = (scope) => (scope || '').split(' ').includes('notes:capture');

// Keep the tokens out of reach of content scripts, should we ever add one.
async function lockDownStorage() {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    // Older Chrome without setAccessLevel: storage is extension-only by default there.
  }
}

// ---- the right-click menu ----------------------------------------------------------------------

/** Notebook names for the menu: fresh from the server when possible, otherwise the last list we had. */
async function loadTargets() {
  try {
    const res = await auth.authedFetch(`${config.apiBase}/notes/v1/capture-targets`);
    if (res.ok) {
      const { notebooks = [] } = await res.json();
      await chrome.storage.local.set({ [TARGETS_KEY]: notebooks });
      return notebooks;
    }
  } catch (e) {
    if (e instanceof SignedOutError) throw e;
  }
  return (await chrome.storage.local.get(TARGETS_KEY))[TARGETS_KEY] ?? [];
}

async function rebuildMenu() {
  const status = await auth.getStatus();
  let state = 'signed-out';
  let targets = [];
  if (status.signedIn) {
    state = canCapture(status.scope) ? 'ready' : 'needs-reconnect';
    if (state === 'ready') {
      try {
        targets = await loadTargets();
      } catch {
        state = 'signed-out';   // the connection was revoked while we were away
      }
    }
  }
  await chrome.contextMenus.removeAll();
  for (const item of menuModel({ state, targets, t })) {
    chrome.contextMenus.create({ ...item, contexts: MENU_CONTEXTS }, () => void chrome.runtime.lastError);
  }
}

let badgeTimer;
function flash(text, color) {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => chrome.action.setBadgeText({ text: '' }), 3500);
}

function showResult(result) {
  if (result.ok) flash(result.status === 'existing' ? '=' : '✓', '#2F8F6A');   // '=' : you already had this note
  else if (result.queued) flash('…', '#B45309');                              // saved offline, will be sent
  else flash('!', '#B91C1C');
}

/**
 * The picture form is a view of the toolbar popup, so the menu entry opens the popup on it. Older Chrome versions (before 127) or a
 * window that cannot show it refuse openPopup; then the same page opens in a small window instead.
 */
async function openImageForm() {
  try {
    await chrome.storage.session.set({ popupView: 'image' });   // the popup reads this once and opens on the picture form
    await chrome.action.openPopup();
  } catch {
    chrome.windows.create({ url: chrome.runtime.getURL('popup/popup.html'), type: 'popup', width: 380, height: 660 });
  }
}

async function onMenuClick(info, tab) {
  const choice = parseMenuId(info.menuItemId);
  if (!choice) return;
  if (choice.action === 'open') {
    chrome.tabs.create({ url: config.notesUrl });
    return;
  }
  if (choice.action === 'image') {
    await openImageForm();
    return;
  }
  if (choice.action === 'sign-in') {
    try {
      await auth.signIn();
      await rebuildMenu();
      flash('✓', '#2F8F6A');
    } catch (e) {
      if (!(e instanceof CancelledError)) flash('!', '#B91C1C');
    }
    return;
  }
  try {
    const onPicture = info.mediaType === 'image' && info.srcUrl && !(info.selectionText || '').trim();
    const result = onPicture
      ? await capture.saveImageFromPage({ info, tab, notebookId: choice.notebookId })
      : await capture.save({ info, tab, notebookId: choice.notebookId });
    showResult(result.error ? { ok: false } : result);
  } catch (e) {
    if (e instanceof SignedOutError) {
      flash('!', '#B91C1C');
      await rebuildMenu();
    } else {
      flash('!', '#B91C1C');
    }
  }
}

async function refreshAndFlush() {
  try {
    await rebuildMenu();
    await capture.flush();
  } catch {
    // Offline or signed out: nothing to do now; the next alarm or start tries again.
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  await lockDownStorage();
  chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: 10 });
  await refreshAndFlush();
});
chrome.runtime.onStartup.addListener(async () => {
  await lockDownStorage();
  chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: 10 });
  await refreshAndFlush();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REFRESH_ALARM) refreshAndFlush();
});
chrome.contextMenus.onClicked.addListener(onMenuClick);

// ---- messages from the popup -------------------------------------------------------------------

/** Who the connection acts as, read through the MCP endpoint's `whoami` tool (scope profile:read). */
async function getAccount() {
  const res = await auth.authedFetch(config.mcpEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} },
    }),
  });
  if (!res.ok) throw new Error(`Could not read the account (${res.status})`);
  const message = await res.json();
  if (message?.result?.isError) throw new Error('Could not read the account');
  const text = message?.result?.content?.find((c) => c.type === 'text')?.text;
  const user = JSON.parse(text)?.user ?? {};
  return { displayName: user.displayName ?? '', email: user.email ?? '' };
}

const handlers = {
  'notes:targets': async () => {
    try {
      return { notebooks: await loadTargets() };
    } catch (e) {
      if (e instanceof SignedOutError) throw e;
      return { notebooks: [] };
    }
  },
  /** A picture chosen, dropped or pasted in the image window, sent here as base64 (messages carry text, not files). */
  'notes:saveImage': async (message) => {
    const bytes = Uint8Array.from(atob(String(message.data || '')), (c) => c.charCodeAt(0));
    return capture.uploadImage({
      blob: new Blob([bytes], { type: String(message.mime || '') }),
      filename: String(message.filename || 'image'),
      title: String(message.title || '').trim() || undefined,
      whySaved: String(message.whySaved || '').trim() || undefined,
      notebookId: message.notebookId || undefined,
      clientCaptureId: message.clientCaptureId,
    });
  },
  'auth:status': async () => {
    const status = await auth.getStatus();
    return { ...status, canCapture: status.signedIn && canCapture(status.scope), pending: await capture.pendingCount() };
  },
  'auth:signIn': async () => {
    const result = await auth.signIn();
    await rebuildMenu();
    return result;
  },
  'auth:signOut': async () => {
    await auth.signOut();
    await rebuildMenu();
  },
  'account:get': () => getAccount(),
  'notes:refresh': async () => {
    await refreshAndFlush();
    return { pending: await capture.pendingCount() };
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only this extension's own pages may drive sign-in or save notes. Web pages cannot reach us and we have no content
  // scripts; the check is on the page's address (not "has no tab"), because the image window is an extension page in a window.
  if (sender.id !== chrome.runtime.id || !(sender.url || '').startsWith(chrome.runtime.getURL(''))) return false;
  const handler = handlers[message?.type];
  if (!handler) return false;
  handler(message).then(
    (data) => sendResponse({ ok: true, data }),
    (e) => sendResponse({
      ok: false,
      error: e instanceof SignedOutError ? 'signed_out' : e instanceof CancelledError ? 'cancelled' : 'failed',
      // A short technical reason, shown small in the popup so a failed sign-in can be diagnosed.
      detail: String(e?.message ?? e).slice(0, 160),
    }),
  );
  return true; // answer asynchronously
});

