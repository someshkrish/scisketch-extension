// Saving a YouTube video, and the moments you mark in it, as one note. Everything here is plain functions so it can be
// tested without a browser; the popup and the background worker apply it.
//
// It is an ordinary link note: the clean video address as the link, and the moments (seconds plus a label) written into
// the note's text as links like https://www.youtube.com/watch?v=ID&t=123s, so an assistant reading the note can open the
// video at each point. No server change: the same shape the web app's Add a note dialog writes. Saving the video again
// makes another note holding only the new moments. The extension never reads a note back (it holds notes:capture
// only), so what it knows about earlier saves is a small record of what this browser itself sent.

export const MAX_MOMENTS = 50;
export const MAX_LABEL = 200;
const ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * What a page address is: { id, type: 'watch' | 'short' } for a YouTube video, or null. Watch pages (also youtu.be, /live/ and
 * /embed/ forms) can carry moments; Shorts are saved as a plain link.
 */
export function parseVideoUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, '');
  let id = null;
  let type = 'watch';
  if (host === 'youtu.be') {
    id = u.pathname.split('/')[1];
  } else if (host === 'youtube.com' || host === 'music.youtube.com') {
    if (u.pathname === '/watch') {
      id = u.searchParams.get('v');
    } else {
      const m = u.pathname.match(/^\/(shorts|embed|live)\/([^/]+)/);
      if (m) {
        id = m[2];
        if (m[1] === 'shorts') type = 'short';
      }
    }
  }
  return id && ID.test(id) ? { id, type } : null;
}

/** True for any page on YouTube (a video or not), so the popup can say where the video option appears. */
export function isYouTubeHost(raw) {
  try {
    const host = new URL(String(raw || '')).hostname.toLowerCase();
    return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

/** A tab title as the video's name: without the "(3) " notification count and the " - YouTube" suffix. */
export const cleanVideoTitle = (title) => String(title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, '').trim().slice(0, 300);

export const watchUrl = (id, seconds) => `https://www.youtube.com/watch?v=${id}${seconds ? `&t=${seconds}s` : ''}`;
const clean = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ''));

/** 83 -> "1:23", 3723 -> "1:02:03". */
export function formatTime(total) {
  const s = Math.max(0, Math.floor(Number(total) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** "1:23", "1:02:03" or "83" -> seconds, or null when it is not a time or is past `max` (when given). */
export function parseTime(text, max = Infinity) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const parts = raw.split(':');
  if (parts.length > 3 || !parts.every((p) => /^\d{1,6}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.length > 1 && nums.slice(1).some((n) => n > 59)) return null;
  const seconds = nums.reduce((acc, n) => acc * 60 + n, 0);
  return seconds <= max ? seconds : null;
}

/** Adds a moment keeping the list sorted and free of a second twice. Returns { moments, added } (added false for a repeat or a full list). */
export function addMoment(moments, s, label = '') {
  const sec = Math.floor(s);
  if (moments.some((m) => m.s === sec) || moments.length >= MAX_MOMENTS) return { moments, added: false };
  const next = [...moments, { s: sec, label: String(label).slice(0, MAX_LABEL) }].sort((a, b) => a.s - b.s);
  return { moments: next, added: true };
}

/**
 * Runs INSIDE the YouTube tab (through chrome.scripting.executeScript), so it must not use anything from this file.
 * Reads what the player is doing right now. Returns plain strings, numbers and booleans only; never page HTML.
 */
export function collectVideoState() {
  const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
  const player = document.querySelector('#movie_player');
  const text = (selector) => (document.querySelector(selector)?.textContent || '').trim();
  const rawTitle = text('ytd-watch-metadata h1') || text('h1.ytd-watch-metadata') || document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, '');
  const duration = video && Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
  const liveBadge = document.querySelector('.ytp-live-badge');
  return {
    href: location.href,
    title: rawTitle.slice(0, 300),
    channel: text('ytd-watch-metadata ytd-channel-name a') || text('#owner ytd-channel-name a') || text('ytd-video-owner-renderer ytd-channel-name a'),
    currentTime: video ? Math.floor(video.currentTime) : -1,
    duration,
    paused: video ? video.paused : true,
    isLive: !!video && (!Number.isFinite(video.duration) || (!!liveBadge && liveBadge.offsetParent !== null && !liveBadge.hasAttribute('disabled'))),
    adShowing: !!player && player.classList.contains('ad-showing'),
    hasVideo: !!video,
  };
}

/** Runs INSIDE the YouTube tab: moves the player to `seconds`. */
export function seekVideo(seconds) {
  const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
  if (video) video.currentTime = seconds;
}

/** The moments as Markdown, one list line each: "- 1:23 label: <link that opens the video there>" (the same lines the web app writes). */
export const momentsToMarkdown = (id, moments) =>
  moments.map(({ s, label }) => `- ${formatTime(s)}${label ? ` ${label}` : ''}: ${watchUrl(id, s)}`).join('\n');

/** The text of a video note: a "Timestamps:" heading and one link per moment, or nothing for a whole-video save. */
export const timestampsText = (id, moments) => (moments.length ? `Timestamps:\n${momentsToMarkdown(id, moments)}` : '');

/**
 * The capture request for a video: an ordinary link note to the clean watch address (no t=, list= or tracking parts),
 * whose text lists the moments as links an assistant can open at that second. `moments` may be empty (the whole video).
 */
export function buildVideoNote({ id, title, channel, moments = [], whySaved, notebookId, clientCaptureId }) {
  const bodyMd = timestampsText(id, moments.slice(0, MAX_MOMENTS).map(({ s, label }) => ({ s, label: String(label || '').replace(/[\r\n]+/g, ' ').slice(0, MAX_LABEL) })));
  return clean({
    kind: 'LINK',
    title: title || undefined,
    bodyMd: bodyMd || undefined,
    sourceUrl: watchUrl(id),
    sourceMeta: clean({ pageTitle: title, siteName: 'YouTube', byline: channel }),
    whySaved: whySaved || undefined,
    notebookIds: notebookId ? [notebookId] : [],
    clientCaptureId,
    capturedVia: 'EXTENSION',
  });
}

/** A Short has no moments worth citing: it is saved as an ordinary link note to the Short. */
export function buildShortNote({ id, title, whySaved, notebookId, clientCaptureId }) {
  return {
    kind: 'LINK',
    title: title || undefined,
    sourceUrl: `https://www.youtube.com/shorts/${id}`,
    whySaved: whySaved || undefined,
    notebookIds: notebookId ? [notebookId] : [],
    clientCaptureId,
    capturedVia: 'EXTENSION',
  };
}

// ---- what this browser remembers ---------------------------------------------------------------

const DRAFT_PREFIX = 'videoDraft:';
const SAVED_KEY = 'savedVideos';
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SAVED = 200;

/**
 * Drafts live in session storage (gone when the browser closes, dropped after 24 h) so the moments marked with the
 * keyboard shortcut survive the popup closing. The saved record lives in local storage: video id, when, and the
 * moments this browser sent, so the popup can say "you saved this on ..." without being able to read the note.
 */
export function createVideoStore({ chrome, now = () => Date.now() }) {
  const session = chrome.storage.session;
  const local = chrome.storage.local;

  async function getDraft(id) {
    const key = DRAFT_PREFIX + id;
    const draft = (await session.get(key))[key];
    if (!draft) return null;
    if (now() - (draft.updatedAt || 0) > DRAFT_TTL_MS) {
      await session.remove(key);
      return null;
    }
    return draft;
  }

  async function setDraft(id, draft) {
    const key = DRAFT_PREFIX + id;
    if (!draft.moments.length) {
      await session.remove(key);
      return;
    }
    await session.set({ [key]: { ...draft, updatedAt: now() } });
  }

  const clearDraft = (id) => session.remove(DRAFT_PREFIX + id);

  async function getSaved(id) {
    return ((await local.get(SAVED_KEY))[SAVED_KEY] ?? {})[id] ?? null;
  }

  /** Remembers what was just sent for `id`; the moments of earlier saves are kept and the list stays sorted. */
  async function recordSaved(id, moments) {
    const all = (await local.get(SAVED_KEY))[SAVED_KEY] ?? {};
    const before = all[id]?.moments ?? [];
    let merged = before;
    for (const m of moments) merged = addMoment(merged, m.s, m.label).moments;
    all[id] = { savedAt: now(), moments: merged };
    const keep = Object.entries(all).sort((a, b) => b[1].savedAt - a[1].savedAt).slice(0, MAX_SAVED);
    await local.set({ [SAVED_KEY]: Object.fromEntries(keep) });
    return all[id];
  }

  return { getDraft, setDraft, clearDraft, getSaved, recordSaved };
}
