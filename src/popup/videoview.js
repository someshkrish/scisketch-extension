// "Save this YouTube video" inside the toolbar popup: shows the video you are watching, lets you mark moments (the
// player's current time, or a time you type), and sends the video with those moments as one link note.
//
// It holds no tokens: the save goes to the background worker. Everything it shows from the page (title, channel) is
// put on screen with textContent, never as HTML, because page text is not trusted. Moments marked with the keyboard
// shortcut while the popup was closed wait in a draft (see lib/youtube.js) and come back here when it opens.

import {
  MAX_MOMENTS, addMoment, cleanVideoTitle, collectVideoState, createVideoStore, formatTime, isYouTubeHost, parseTime, parseVideoUrl, seekVideo, timestampsText,
} from '../lib/youtube.js';

const DEFAULT_MAX_SECONDS = 24 * 60 * 60;
const COUNT_COLOR = '#2F8F6A';

/**
 * `ask(message)` talks to the background worker, `t` is chrome.i18n.getMessage, `openNotes()` opens the Notes page and
 * `needReconnect()` sends the popup back to its reconnect screen.
 */
export function createVideoView({ ask, t, chrome, openNotes, needReconnect, root = document }) {
  const $ = (id) => root.getElementById(id);
  const store = createVideoStore({ chrome });
  let tab = null;
  let page = null;          // { id, type }
  let mode = 'watch';       // 'watch' | 'live' | 'short'
  let info = { title: '', channel: '', duration: 0 };
  let state = null;         // what the player is doing now (collectVideoState), or null when it could not be read
  let moments = [];         // marked, not yet saved
  let saved = null;         // { savedAt, moments } this browser sent before
  let draftRestored = false;
  let busy = false;
  let flashSecond = null;
  let timer = null;

  const hasPlayer = () => !!state && state.hasVideo && state.currentTime >= 0;
  const maxSeconds = () => (info.duration > 0 ? info.duration : DEFAULT_MAX_SECONDS);
  const savedMoments = () => saved?.moments ?? [];
  const total = () => savedMoments().length + moments.length;

  function message(text, kind = '') {
    const el = $('video-message');
    el.textContent = text;
    el.className = kind;
  }

  function momentMessage(text) {
    const el = $('video-moment-message');
    el.textContent = text;
    el.className = 'small error';
    el.hidden = !text;
  }

  async function readState() {
    if (!tab?.id || !chrome.scripting?.executeScript) return null;
    try {
      const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collectVideoState });
      return injected?.result ?? null;
    } catch {
      return null;   // a page the extension may not read
    }
  }

  /** The note as it will be saved: its link and title, then the text listing the moments that are not saved yet. */
  function previewText() {
    const url = `https://www.youtube.com/watch?v=${page.id}`;
    const body = mode === 'watch' ? timestampsText(page.id, moments) : '';
    return `${info.title || url}${info.channel ? ` (${info.channel})` : ''}\n${url}${body ? `\n\n${body}` : ''}`;
  }

  function syncBadge() {
    if (!tab?.id) return;
    try {
      chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: COUNT_COLOR });
      chrome.action.setBadgeText({ tabId: tab.id, text: moments.length ? String(moments.length) : '' });
    } catch {
      // the badge is a convenience only
    }
  }

  const persist = () => {
    syncBadge();
    return store.setDraft(page.id, { title: info.title, channel: info.channel, duration: info.duration, moments });
  };

  // ---- painting -------------------------------------------------------------------------------

  function banner() {
    const el = $('video-banner');
    let text = '';
    let warn = false;
    if (mode === 'short') { text = t('vidBannerShort'); warn = true; }
    else if (mode === 'live') { text = t('vidBannerLive'); warn = true; }
    else if (state?.adShowing) { text = t('vidBannerAd'); warn = true; }
    else if (!hasPlayer()) { text = t('vidBannerNoPlayer'); warn = true; }
    else {
      const parts = [];
      if (saved) parts.push(t('vidBannerSaved', [new Date(saved.savedAt).toLocaleDateString(), String(savedMoments().length)]));
      if (draftRestored && moments.length) parts.push(t('vidBannerDraft', [String(moments.length)]));
      text = parts.join(' ');
    }
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('warn-banner', warn);
  }

  /** Everything except the moments list, so it can refresh every second without disturbing a label being typed. */
  function paintTop() {
    $('video-title').textContent = info.title;
    $('video-channel').textContent = info.channel;
    $('video-id').textContent = mode === 'short' ? `youtube.com/shorts/${page.id}` : `youtube.com/watch?v=${page.id}`;
    $('video-duration').textContent = info.duration > 0 && mode !== 'live' ? formatTime(info.duration) : '';
    $('video-moments-block').hidden = mode !== 'watch';
    const mark = $('video-mark');
    $('video-mark-label').replaceChildren(
      Object.assign(document.createElement('span'), { textContent: `${t('vidMark')} · ` }),
      Object.assign(document.createElement('span'), { className: 'clock', textContent: hasPlayer() ? formatTime(state.currentTime) : '–:––' }),
    );
    mark.disabled = busy || !hasPlayer() || !!state?.adShowing;
    banner();

    const n = moments.length;
    const save = $('video-save');
    if (mode === 'short') save.textContent = t('vidSaveShort');
    else if (mode === 'live') save.textContent = t('vidSaveLive');
    else if (n) save.textContent = t('vidSaveMoments', [String(n)]);
    else save.textContent = saved ? t('vidSaveNothing') : t('vidSaveWhole');
    save.disabled = busy || (mode === 'watch' && !!saved && n === 0);
    $('video-preview').textContent = previewText();
  }

  function paintList() {
    const list = $('video-list');
    list.replaceChildren();
    for (const m of savedMoments()) {
      const li = document.createElement('li');
      li.className = 'saved';
      li.append(chip(m.s), Object.assign(document.createElement('span'), { className: 'saved-label', textContent: m.label || '' }),
        Object.assign(document.createElement('span'), { className: 'saved-tag', textContent: t('vidSavedTag') }));
      list.append(li);
    }
    moments.forEach((m, i) => {
      const li = document.createElement('li');
      if (m.s === flashSecond) li.className = 'flash';
      const input = document.createElement('input');
      input.maxLength = 200;
      input.value = m.label;
      input.placeholder = t('vidLabelPlaceholder');
      input.setAttribute('aria-label', t('vidLabelFor', [formatTime(m.s)]));
      input.dataset.second = String(m.s);
      input.addEventListener('input', () => {
        m.label = input.value;
        persist();
        $('video-preview').textContent = previewText();
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'x';
      remove.textContent = '×';
      remove.setAttribute('aria-label', t('vidRemove', [formatTime(m.s)]));
      remove.addEventListener('click', () => {
        moments.splice(i, 1);
        persist();
        paintList();
        paintTop();
      });
      li.append(chip(m.s), input, remove);
      list.append(li);
    });
    $('video-count').textContent = `${total()} / ${MAX_MOMENTS}`;
    $('video-empty').hidden = total() > 0;
    list.hidden = total() === 0;
  }

  function chip(s) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = formatTime(s);
    b.title = t('vidJump');
    b.addEventListener('click', async () => {
      if (!tab?.id) return;
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: seekVideo, args: [s] });
      } catch {
        // nothing to do: the page cannot be reached
      }
    });
    return b;
  }

  // ---- actions --------------------------------------------------------------------------------

  function mark(seconds) {
    momentMessage('');
    if (savedMoments().some((m) => m.s === seconds) || moments.some((m) => m.s === seconds)) {
      flashSecond = seconds;
      paintList();
      setTimeout(() => { flashSecond = null; paintList(); }, 900);
      momentMessage(t('vidAlready', [formatTime(seconds)]));
      return;
    }
    if (total() >= MAX_MOMENTS) { momentMessage(t('vidMax')); return; }
    moments = addMoment(moments, seconds).moments;
    flashSecond = seconds;
    persist();
    paintList();
    paintTop();
    root.querySelector(`#video-list input[data-second="${seconds}"]`)?.focus();
    setTimeout(() => { flashSecond = null; root.querySelector('#video-list li.flash')?.classList.remove('flash'); }, 900);
  }

  async function markNow() {
    state = (await readState()) ?? state;
    if (!hasPlayer() || state.adShowing) { paintTop(); return; }
    mark(state.currentTime);
  }

  function addTyped() {
    const input = $('video-time');
    const s = parseTime(input.value, maxSeconds());
    if (s === null) { momentMessage(t('vidTimeInvalid')); input.focus(); return; }
    input.value = '';
    mark(s);
  }

  function finish(kind, record) {
    const count = record.moments.length;
    const where = $('video-notebook').selectedOptions[0]?.textContent || t('imgInbox');
    const hadSaved = !!saved;
    $('video-edit').hidden = true;
    $('video-done').hidden = false;
    const box = $('video-done-box');
    box.classList.toggle('queued', kind === 'queued');
    $('video-done-title').textContent = kind === 'queued' ? t('vidDoneQueued') : (hadSaved ? t('vidDoneUpdated') : t('vidDoneSaved'));
    $('video-done-detail').textContent = kind === 'queued'
      ? t('vidDoneQueuedBody')
      : (mode === 'watch' && count ? t('vidDoneMoments', [String(count), where]) : t('vidDoneWhole', [where]));
    saved = mode === 'watch' ? record : saved;
    moments = [];
  }

  async function save() {
    if (busy) return;
    busy = true;
    message(t('imgSaving'));
    paintTop();
    const sent = mode === 'watch' ? moments : [];
    let reply;
    try {
      reply = await ask({
        type: 'notes:saveVideo',
        id: page.id,
        title: info.title,
        channel: info.channel,
        duration: info.duration,
        moments: sent,
        short: mode === 'short',
        whySaved: $('video-why').value,
        notebookId: $('video-notebook').value || undefined,
        clientCaptureId: crypto.randomUUID(),
      });
    } catch {
      reply = { ok: false, error: 'failed' };
    }
    busy = false;
    const result = reply.data;
    if (reply.ok && (result?.ok || result?.queued)) {
      const record = mode === 'watch' ? await store.recordSaved(page.id, sent) : { savedAt: Date.now(), moments: [] };
      await store.clearDraft(page.id);
      draftRestored = false;
      message('');
      moments = mode === 'watch' ? [] : moments;
      syncBadge();
      finish(result.ok ? 'ok' : 'queued', record);
      return;
    }
    if (reply.error === 'signed_out') { message(t('errorSignedOut'), 'error'); }
    else if (result?.error === 'scope') { needReconnect(); return; }
    else if (result?.error === 'limit_notes') message(t('vidErrLimit'), 'error');
    else if (result?.error === 'invalid_url') message(t('vidErrUrl'), 'error');
    else message(t('vidErrGeneric'), 'error');
    paintTop();
  }

  function markMore() {
    $('video-done').hidden = true;
    $('video-edit').hidden = false;
    message('');
    paintList();
    paintTop();
  }

  // ---- starting up ----------------------------------------------------------------------------

  /** Fills the "Save to" list with Inbox and the notebooks (names only). */
  function loadNotebooks(notebooks) {
    const select = $('video-notebook');
    const keep = select.value;
    select.replaceChildren(new Option(t('imgInbox'), ''));
    notebooks.forEach((nb) => select.append(new Option(nb.name, nb.id)));
    if ([...select.options].some((o) => o.value === keep)) select.value = keep;
  }

  async function shortcutHint() {
    let key = '';
    try {
      key = (await chrome.commands.getAll()).find((c) => c.name === 'mark-moment')?.shortcut || '';
    } catch {
      key = '';
    }
    $('video-tip').textContent = key ? t('vidTip', [key]) : t('vidTipNoKey');
    $('video-tip').hidden = mode !== 'watch';
  }

  /** Shows the video section when the active tab is a YouTube video. Returns true when it did. */
  async function start(activeTab) {
    clearInterval(timer);
    tab = activeTab || null;
    $('video').hidden = true;
    $('video-hint').hidden = true;
    page = parseVideoUrl(tab?.url);
    if (!page) {
      $('video-hint').hidden = !isYouTubeHost(tab?.url);
      return false;
    }
    state = page.type === 'watch' ? await readState() : null;
    const fromPage = parseVideoUrl(state?.href);
    if (fromPage && fromPage.type === 'watch') page = fromPage;   // YouTube changes video without reloading the tab
    mode = page.type === 'short' ? 'short' : state?.isLive ? 'live' : 'watch';
    const draft = mode === 'watch' ? await store.getDraft(page.id) : null;
    saved = await store.getSaved(page.id);
    moments = draft?.moments ?? [];
    draftRestored = moments.length > 0;
    info = {
      title: state?.title || draft?.title || cleanVideoTitle(tab?.title),
      channel: state?.channel || draft?.channel || '',
      duration: state?.duration || draft?.duration || 0,
    };
    $('video-edit').hidden = false;
    $('video-done').hidden = true;
    $('video').hidden = false;
    message('');
    momentMessage('');
    syncBadge();
    paintList();
    paintTop();
    shortcutHint();
    if (mode === 'watch') {
      timer = setInterval(async () => {
        if (busy || $('video-edit').hidden) return;
        state = (await readState()) ?? state;
        paintTop();
      }, 1000);
    }
    return true;
  }

  $('video-mark').addEventListener('click', markNow);
  $('video-addtime').addEventListener('click', addTyped);
  $('video-time').addEventListener('keydown', (e) => { if (e.key === 'Enter') addTyped(); });
  $('video-time').addEventListener('input', () => momentMessage(''));
  $('video-save').addEventListener('click', save);
  $('video-open').addEventListener('click', openNotes);
  $('video-more').addEventListener('click', markMore);

  return { start, loadNotebooks };
}
