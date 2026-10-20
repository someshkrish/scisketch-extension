import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MOMENTS, addMoment, buildShortNote, buildVideoNote, cleanVideoTitle, collectVideoState, createVideoStore, formatTime, isYouTubeHost, parseTime, parseVideoUrl, seekVideo, timestampsText, watchUrl,
} from '../src/lib/youtube.js';
import { buildNote } from '../src/lib/capture.js';

const ID = 'aB3dE5fGh7J';

test('every way of linking to a video gives its id, and Shorts are told apart', () => {
  for (const url of [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}&t=123s&list=PL1`,
    `http://m.youtube.com/watch?feature=share&v=${ID}`,
    `https://youtu.be/${ID}?t=9`,
    `https://www.youtube.com/live/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
  ]) assert.deepEqual(parseVideoUrl(url), { id: ID, type: 'watch' }, url);
  assert.deepEqual(parseVideoUrl(`https://www.youtube.com/shorts/${ID}`), { id: ID, type: 'short' });
});

test('anything that is not a video link is null', () => {
  for (const url of [undefined, '', 'nope', 'https://www.youtube.com/', 'https://www.youtube.com/watch', 'https://www.youtube.com/watch?v=short',
    `https://www.youtube.com/watch?v=${ID}x`, 'https://www.youtube.com/@channel', `https://evil.example/watch?v=${ID}`,
    `https://youtube.com.evil.example/watch?v=${ID}`, `javascript:alert(1)`, `ftp://youtube.com/watch?v=${ID}`]) {
    assert.equal(parseVideoUrl(url), null, String(url));
  }
});

test('YouTube pages are recognised even when they are not a video', () => {
  assert.equal(isYouTubeHost('https://www.youtube.com/feed/subscriptions'), true);
  assert.equal(isYouTubeHost('https://youtu.be/x'), true);
  assert.equal(isYouTubeHost('https://youtube.com.evil.example/'), false);
  assert.equal(isYouTubeHost('nope'), false);
});

test('times read as clocks and typed times are checked against the video length', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(83), '1:23');
  assert.equal(formatTime(3723), '1:02:03');
  assert.equal(parseTime('1:23'), 83);
  assert.equal(parseTime('1:02:03'), 3723);
  assert.equal(parseTime('83'), 83);
  assert.equal(parseTime(' 0:05 '), 5);
  for (const bad of ['', 'abc', '1:99', '1:2:3:4', '-5', '1.5', '1::2']) assert.equal(parseTime(bad), null, bad);
  assert.equal(parseTime('30:25', 1824), null);   // past the end of a 30:24 video
  assert.equal(parseTime('30:24', 1824), 1824);
});

test('moments stay sorted, a second is only marked once and the list has a limit', () => {
  let m = [];
  for (const s of [318, 42, 1104]) m = addMoment(m, s, `at ${s}`).moments;
  assert.deepEqual(m.map((x) => x.s), [42, 318, 1104]);
  const again = addMoment(m, 42.7, 'dup');
  assert.equal(again.added, false);
  assert.equal(again.moments, m);
  for (let i = 0; i < 100; i += 1) m = addMoment(m, 2000 + i).moments;
  assert.equal(m.length, MAX_MOMENTS);
  assert.equal(addMoment(m, 99999).added, false);
});

test('a video is saved as a link note whose text lists each moment as a link that opens the video there', () => {
  const note = buildVideoNote({
    id: ID, title: 'How CRISPR works', channel: 'Open Lab', whySaved: 'for slide 4', notebookId: 'nb1', clientCaptureId: 'c1',
    moments: [{ s: 42, label: 'Guide RNA' }, { s: 1104, label: '' }, { s: 3723, label: 'two\nlines' }],
  });
  assert.deepEqual(note, {
    kind: 'LINK',
    title: 'How CRISPR works',
    bodyMd: [
      'Timestamps:',
      `- 0:42 Guide RNA: https://www.youtube.com/watch?v=${ID}&t=42s`,
      `- 18:24: https://www.youtube.com/watch?v=${ID}&t=1104s`,
      `- 1:02:03 two lines: https://www.youtube.com/watch?v=${ID}&t=3723s`,
    ].join('\n'),
    sourceUrl: `https://www.youtube.com/watch?v=${ID}`,   // the clean address: no t=, list= or tracking parts
    sourceMeta: { pageTitle: 'How CRISPR works', siteName: 'YouTube', byline: 'Open Lab' },
    whySaved: 'for slide 4',
    notebookIds: ['nb1'],
    clientCaptureId: 'c1',
    capturedVia: 'EXTENSION',
  });
  const whole = buildVideoNote({ id: ID, clientCaptureId: 'c2' });
  assert.equal(whole.kind, 'LINK');
  assert.equal(whole.bodyMd, undefined);                      // no moments: a plain link to the video
  assert.deepEqual(whole.sourceMeta, { siteName: 'YouTube' });
  assert.deepEqual(whole.notebookIds, []);
  assert.equal(timestampsText(ID, []), '');
  const short = buildShortNote({ id: ID, title: 'A Short', clientCaptureId: 'c3' });
  assert.equal(short.kind, 'LINK');
  assert.equal(short.sourceUrl, `https://www.youtube.com/shorts/${ID}`);
});

test('a right-click on a YouTube watch page saves a link at the clean address, a selection still saves text', () => {
  const tab = { id: 1, url: `https://www.youtube.com/watch?v=${ID}&t=77s&list=PL1`, title: '(3) How CRISPR works - YouTube' };
  const n = buildNote({ pageUrl: tab.url }, tab, {});
  assert.equal(n.kind, 'LINK');
  assert.equal(n.title, 'How CRISPR works');
  assert.equal(n.sourceUrl, watchUrl(ID));
  assert.equal(n.bodyMd, undefined);
  assert.equal(buildNote({ pageUrl: tab.url, selectionText: 'Cas9 cuts' }, tab, {}).kind, 'TEXT');
  assert.equal(buildNote({ pageUrl: tab.url, linkUrl: 'https://lab.example.org/x' }, tab, {}).sourceUrl, 'https://lab.example.org/x');
});

test('a tab title becomes the name of the video', () => {
  assert.equal(cleanVideoTitle('(12) Title here - YouTube'), 'Title here');
  assert.equal(cleanVideoTitle('Plain'), 'Plain');
  assert.equal(cleanVideoTitle(undefined), '');
});

// ---- inside the page ---------------------------------------------------------------------------

function withPage(elements, fn) {
  const previous = { document: globalThis.document, location: globalThis.location };
  const node = (props) => Object.assign(props, { classList: { contains: (c) => (props.classes || []).includes(c) }, hasAttribute: () => false, offsetParent: {} });
  globalThis.document = {
    title: '(2) A talk - YouTube',
    querySelector: (selector) => {
      const hit = Object.entries(elements).find(([key]) => selector.split(',').map((x) => x.trim()).includes(key));
      return hit ? node(hit[1]) : null;
    },
  };
  globalThis.location = { href: `https://www.youtube.com/watch?v=${ID}` };
  try {
    return fn();
  } finally {
    Object.assign(globalThis, previous);
  }
}

test('collectVideoState reads the player and returns plain values only', () => {
  const state = withPage({
    'video.html5-main-video': { currentTime: 83.9, duration: 1824.4, paused: false },
    '#movie_player': { classes: [] },
    'ytd-watch-metadata h1': { textContent: ' How CRISPR works ' },
    'ytd-watch-metadata ytd-channel-name a': { textContent: 'Open Lab' },
  }, collectVideoState);
  assert.deepEqual(state, {
    href: `https://www.youtube.com/watch?v=${ID}`, title: 'How CRISPR works', channel: 'Open Lab', currentTime: 83, duration: 1824,
    paused: false, isLive: false, adShowing: false, hasVideo: true,
  });
});

test('collectVideoState notices an ad, a live stream and a missing player', () => {
  const ad = withPage({ 'video.html5-main-video': { currentTime: 3, duration: 30, paused: false }, '#movie_player': { classes: ['ad-showing'] } }, collectVideoState);
  assert.equal(ad.adShowing, true);
  const live = withPage({ 'video.html5-main-video': { currentTime: 9000, duration: Infinity, paused: false }, '#movie_player': { classes: [] } }, collectVideoState);
  assert.equal(live.isLive, true);
  assert.equal(live.duration, 0);
  const none = withPage({}, collectVideoState);
  assert.equal(none.hasVideo, false);
  assert.equal(none.currentTime, -1);
  assert.equal(none.title, 'A talk');   // falls back to the tab title without the count and suffix
});

test('seekVideo moves the player', () => {
  const video = { currentTime: 0 };
  withPage({ 'video.html5-main-video': video }, () => seekVideo(318));
  assert.equal(video.currentTime, 318);
});

// ---- what the browser remembers ----------------------------------------------------------------

function fakeChrome() {
  const area = () => {
    const data = {};
    return {
      data,
      get: async (key) => (typeof key === 'string' ? (key in data ? { [key]: data[key] } : {}) : { ...data }),
      set: async (obj) => { Object.assign(data, JSON.parse(JSON.stringify(obj))); },
      remove: async (key) => { delete data[key]; },
    };
  };
  return { storage: { session: area(), local: area() } };
}

test('a draft survives, empties when its last moment goes, and expires after a day', async () => {
  let now = 1_000_000;
  const chrome = fakeChrome();
  const store = createVideoStore({ chrome, now: () => now });
  assert.equal(await store.getDraft(ID), null);
  await store.setDraft(ID, { title: 'T', moments: [{ s: 5, label: '' }] });
  assert.deepEqual((await store.getDraft(ID)).moments, [{ s: 5, label: '' }]);
  await store.setDraft(ID, { title: 'T', moments: [] });
  assert.equal(await store.getDraft(ID), null);
  await store.setDraft(ID, { title: 'T', moments: [{ s: 5, label: '' }] });
  now += 25 * 60 * 60 * 1000;
  assert.equal(await store.getDraft(ID), null);
  assert.deepEqual(chrome.storage.session.data, {});
});

test('what was sent is remembered and later saves add to it, newest videos kept', async () => {
  let now = 10;
  const chrome = fakeChrome();
  const store = createVideoStore({ chrome, now: () => now });
  assert.equal(await store.getSaved(ID), null);
  await store.recordSaved(ID, [{ s: 42, label: 'a' }, { s: 318, label: 'b' }]);
  now = 20;
  const rec = await store.recordSaved(ID, [{ s: 42, label: 'changed' }, { s: 5, label: 'c' }]);
  assert.deepEqual(rec.moments.map((m) => [m.s, m.label]), [[5, 'c'], [42, 'a'], [318, 'b']]);   // the first label of a second wins, like on the server
  assert.equal((await store.getSaved(ID)).savedAt, 20);
  for (let i = 0; i < 210; i += 1) { now += 1; await store.recordSaved(`id${String(i).padStart(9, '0')}`, []); }
  assert.equal(Object.keys(chrome.storage.local.data.savedVideos).length, 200);
  assert.equal(await store.getSaved(ID), null);   // the oldest fell off
});
