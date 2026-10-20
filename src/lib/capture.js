import { SignedOutError } from './auth.js';
import { cleanVideoTitle, parseVideoUrl, watchUrl } from './youtube.js';

// Saving a note from a web page: work out what the user selected, read what the page says about itself (for
// citations), send it to SciSketch, and keep it for a retry when the network is down. A retry can never
// duplicate: every capture carries its own id and the server returns the existing note for a repeat.

const QUEUE_KEY = 'pendingCaptures';
const MAX_QUEUE = 50;

/**
 * Runs INSIDE the page (through chrome.scripting.executeScript), so it must not use anything from this file.
 * Reads the citation tags scholarly sites publish (Google Scholar style `citation_*`, Dublin Core, Open Graph).
 * Returns plain strings and numbers only.
 */
export function collectPageMeta() {
  const all = (name) => [...document.querySelectorAll(`meta[name="${name}" i], meta[property="${name}" i]`)]
    .map((m) => (m.content || '').trim()).filter(Boolean);
  const first = (...names) => {
    for (const n of names) {
      const v = all(n)[0];
      if (v) return v;
    }
    return '';
  };
  const doiRaw = first('citation_doi', 'prism.doi', 'dc.identifier', 'dc.identifier.doi')
    .replace(/^doi:\s*/i, '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim();
  const authors = all('citation_author');
  const date = first('citation_publication_date', 'citation_date', 'citation_online_date', 'dc.date', 'article:published_time');
  const year = (date.match(/\b(1[5-9]\d\d|20\d\d)\b/) || [])[1];
  return {
    title: first('citation_title', 'og:title') || document.title || '',
    doi: /^10\.\d{4,9}\/\S+$/.test(doiRaw) ? doiRaw : '',
    authors: (authors.length ? authors : all('dc.creator')).slice(0, 30),
    journal: first('citation_journal_title', 'prism.publicationName'),
    year: year ? Number(year) : undefined,
    siteName: first('og:site_name'),
    description: first('citation_abstract', 'og:description', 'description').slice(0, 3000),
  };
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

const clean = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)));

/**
 * What to save for a right-click. `info` is the context-menu event, `tab` the page, `meta` what collectPageMeta found.
 * A selection becomes a text note; a link or an image becomes a link note; the bare page becomes a link note at the clean address on a YouTube
 * watch page, a paper note when it has a DOI (title, authors and abstract come along) and a link note otherwise.
 */
export function buildNote(info, tab, meta = {}) {
  const pageUrl = info.pageUrl || tab?.url || '';
  const pageTitle = (tab?.title || meta.title || '').trim();
  const sourceMeta = clean({
    pageTitle, doi: meta.doi, authors: meta.authors, journal: meta.journal, year: meta.year, siteName: meta.siteName,
  });
  const selection = (info.selectionText || '').trim();
  if (selection) {
    return { kind: 'TEXT', bodyMd: selection, sourceUrl: pageUrl, sourceMeta };
  }
  if (info.mediaType === 'image' && info.srcUrl) {
    return { kind: 'LINK', title: `Image from ${hostOf(pageUrl) || hostOf(info.srcUrl)}`, sourceUrl: info.srcUrl, sourceMeta: clean({ pageTitle, siteName: meta.siteName }) };
  }
  if (info.linkUrl) {
    return { kind: 'LINK', sourceUrl: info.linkUrl, sourceMeta: clean({ pageTitle, siteName: meta.siteName }) };
  }
  const video = parseVideoUrl(pageUrl);
  if (video && video.type === 'watch') {
    // The whole video, no moments, at its clean address: the same note the popup's "Save video" makes, so the two are one note.
    return { kind: 'LINK', title: cleanVideoTitle(pageTitle) || undefined, sourceUrl: watchUrl(video.id), sourceMeta: clean({ pageTitle: cleanVideoTitle(pageTitle), siteName: 'YouTube' }) };
  }
  if (meta.doi) {
    return { kind: 'PAPER', title: pageTitle || meta.title, bodyMd: meta.description || undefined, sourceUrl: pageUrl, sourceMeta };
  }
  return { kind: 'LINK', title: pageTitle || undefined, sourceUrl: pageUrl, sourceMeta };
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Runs INSIDE the page (through chrome.scripting.executeScript), so it must not use anything from this file.
 * Fetches a picture the way the page itself would (same cookies, so pictures behind a login work) and returns it as
 * base64, or null if it cannot be read: the site blocks it, it is not a PNG/JPEG/GIF/WebP, or it is too big.
 */
export async function fetchImageInPage(url, maxBytes) {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!/^image\/(png|jpeg|gif|webp)$/.test(blob.type) || blob.size > maxBytes) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { type: blob.type, base64: btoa(binary) };
  } catch {
    return null;
  }
}

const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

const retryable = (status) => status >= 500 || status === 429;

export function createCapture({ chrome, auth, config, uuid }) {
  const store = chrome.storage.local;

  async function readQueue() {
    return (await store.get(QUEUE_KEY))[QUEUE_KEY] ?? [];
  }
  const writeQueue = (queue) => store.set({ [QUEUE_KEY]: queue });

  async function enqueue(payload) {
    const queue = await readQueue();
    if (!queue.some((p) => p.clientCaptureId === payload.clientCaptureId)) queue.push(payload);
    await writeQueue(queue.slice(-MAX_QUEUE));
  }

  /**
   * Sends one note. Returns { ok: true, status: 'created' | 'existing' }, { ok: false, queued: true } when it
   * could not be sent right now and was kept for later, or { ok: false, error: <server code> } when the server
   * refused it (a refusal is final, so it is not kept). Throws SignedOutError when the user is not connected.
   */
  async function send(payload, { keepOnFailure = true } = {}) {
    let res;
    try {
      res = await auth.authedFetch(`${config.apiBase}/notes/v1/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      if (e instanceof SignedOutError) throw e;
      if (keepOnFailure) await enqueue(payload);
      return { ok: false, queued: keepOnFailure };
    }
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      return { ok: true, status: body.status || 'created' };
    }
    if (retryable(res.status)) {
      if (keepOnFailure) await enqueue(payload);
      return { ok: false, queued: keepOnFailure };
    }
    const body = await res.json().catch(() => ({}));
    return { ok: false, error: body.error || (res.status === 403 ? 'scope' : 'failed') };
  }

  async function readMeta(tab) {
    if (!tab?.id || !chrome.scripting?.executeScript) return {};
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collectPageMeta });
      return result?.result ?? {};
    } catch {
      return {};   // a page the extension may not read (chrome:// pages, the web store): save what the menu told us
    }
  }

  /** Saves what a right-click was on, into `notebookId` (or the Inbox when null). */
  async function save({ info, tab, notebookId }) {
    const meta = await readMeta(tab);
    const note = buildNote(info, tab, meta);
    return send({
      ...note,
      notebookIds: notebookId ? [notebookId] : [],
      clientCaptureId: uuid(),
      capturedVia: 'EXTENSION',
    });
  }

  /**
   * Uploads a picture as an image note. Returns { ok: true, status: 'created' | 'existing' } or { ok: false, error }
   * where error is the server's code (unsupported_image, image_too_large, storage_full, ...), 'network' when
   * SciSketch could not be reached, or 'server' for a 5xx. Pictures are NOT queued for a retry: they can be large
   * and extension storage is small, so the caller reports the failure and the user tries again. Throws
   * SignedOutError when not connected.
   */
  async function uploadImage({ blob, filename, title, whySaved, notebookId, sourceUrl, pageTitle, clientCaptureId }) {
    const form = new FormData();
    form.append('file', blob, filename || 'image');
    if (title) form.append('title', title);
    if (whySaved) form.append('whySaved', whySaved);
    if (notebookId) form.append('notebookIds', notebookId);
    if (sourceUrl) form.append('sourceUrl', sourceUrl);
    if (pageTitle) form.append('pageTitle', pageTitle);
    form.append('clientCaptureId', clientCaptureId || uuid());
    form.append('capturedVia', 'EXTENSION');
    let res;
    try {
      res = await auth.authedFetch(`${config.apiBase}/notes/v1/capture/image`, { method: 'POST', body: form });
    } catch (e) {
      if (e instanceof SignedOutError) throw e;
      return { ok: false, error: 'network' };
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, status: body.status || 'created' };
    if (retryable(res.status)) return { ok: false, error: 'server' };
    return { ok: false, error: body.error || (res.status === 413 ? 'image_too_large' : res.status === 403 ? 'scope' : 'failed') };
  }

  /**
   * Right-click on a picture: save the picture itself when the page lets us read it, otherwise fall back to saving a
   * link to it (what every right-click on a picture did before).
   */
  async function saveImageFromPage({ info, tab, notebookId }) {
    let got = null;
    if (tab?.id && info.srcUrl && chrome.scripting?.executeScript) {
      try {
        const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: fetchImageInPage, args: [info.srcUrl, MAX_IMAGE_BYTES] });
        got = r?.result ?? null;
      } catch {
        got = null;
      }
    }
    if (!got) return save({ info, tab, notebookId });
    const bytes = Uint8Array.from(atob(got.base64), (c) => c.charCodeAt(0));
    const host = hostOf(tab.url || info.pageUrl) || hostOf(info.srcUrl);
    return uploadImage({
      blob: new Blob([bytes], { type: got.type }),
      filename: `image.${EXTENSIONS[got.type] || 'png'}`,
      title: `Image from ${host}`,
      notebookId,
      sourceUrl: tab.url || info.pageUrl,
      pageTitle: tab.title,
    });
  }

  /** Retries what could not be sent earlier, oldest first; stops at the first one that still cannot go. */
  async function flush() {
    const queue = await readQueue();
    let sent = 0;
    const remaining = [];
    for (let i = 0; i < queue.length; i++) {
      const result = await send(queue[i], { keepOnFailure: false });
      if (result.ok || result.error) {
        sent += result.ok ? 1 : 0;      // saved, or refused for good: either way it leaves the queue
      } else {
        remaining.push(...queue.slice(i));   // still cannot be sent: keep this one and the rest, in order
        break;
      }
    }
    await writeQueue(remaining);
    return { sent, remaining: remaining.length };
  }

  const pendingCount = async () => (await readQueue()).length;

  return { save, saveImageFromPage, uploadImage, flush, pendingCount, send };
}
