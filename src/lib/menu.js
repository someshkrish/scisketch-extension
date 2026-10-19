// The right-click menu: one "Save to SciSketch" entry with the user's notebooks beneath it, so choosing where a note
// goes is part of the click. Kept free of any chrome.* call so it can be tested; background.js applies it.

export const MENU = {
  PARENT: 'save',
  INBOX: 'save:inbox',
  NOTEBOOK: 'save:nb:',
  IMAGE: 'add-image',
  OPEN: 'open-notes',
  SIGN_IN: 'sign-in',
  RECONNECT: 'reconnect',
};
export const MENU_CONTEXTS = ['selection', 'link', 'image', 'page'];
const MAX_NOTEBOOKS = 20;

/**
 * Items to show. `state` is 'signed-out', 'needs-reconnect' (connected before notes saving existed) or 'ready'.
 * `targets` are [{ id, name }]. `t` looks up a translated string by key.
 */
export function menuModel({ state, targets = [], t }) {
  if (state === 'signed-out') {
    return [{ id: MENU.SIGN_IN, title: t('menuConnectToSave') }];
  }
  if (state === 'needs-reconnect') {
    return [{ id: MENU.RECONNECT, title: t('menuReconnectToSave') }];
  }
  const items = [
    { id: MENU.PARENT, title: t('menuSave') },
    { id: MENU.INBOX, parentId: MENU.PARENT, title: t('menuInbox') },
  ];
  targets.slice(0, MAX_NOTEBOOKS).forEach((nb) => {
    items.push({ id: MENU.NOTEBOOK + nb.id, parentId: MENU.PARENT, title: String(nb.name).slice(0, 60) });
  });
  items.push({ id: MENU.IMAGE, parentId: MENU.PARENT, title: t('menuAddImage') });
  items.push({ id: MENU.OPEN, parentId: MENU.PARENT, title: t('menuOpenNotes') });
  return items;
}

/** What a clicked menu id means: { action: 'save', notebookId } | { action: 'image' } | { action: 'sign-in' } | { action: 'open' } | null. */
export function parseMenuId(id) {
  if (id === MENU.INBOX || id === MENU.PARENT) return { action: 'save', notebookId: null };
  if (typeof id === 'string' && id.startsWith(MENU.NOTEBOOK)) return { action: 'save', notebookId: id.slice(MENU.NOTEBOOK.length) };
  if (id === MENU.SIGN_IN || id === MENU.RECONNECT) return { action: 'sign-in' };
  if (id === MENU.IMAGE) return { action: 'image' };
  if (id === MENU.OPEN) return { action: 'open' };
  return null;
}
