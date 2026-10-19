import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNote, collectPageMeta, createCapture, fetchImageInPage } from '../src/lib/capture.js';
import { SignedOutError } from '../src/lib/auth.js';
import { menuModel, parseMenuId, MENU } from '../src/lib/menu.js';

const tab = { id: 7, url: 'https://reviews.example.org/autophagy?id=3', title: 'Autophagy initiation under nutrient stress' };
const paper = { doi: '10.0000/example', authors: ['A. Author', 'B. Writer'], journal: 'Example Journal', year: 2022, siteName: 'Example', description: 'An abstract.' };

test('a selection becomes a text note carrying the page title and citation details', () => {
  const n = buildNote({ selectionText: '  mTORC1 releases ULK1.  ', pageUrl: tab.url }, tab, paper);
  assert.equal(n.kind, 'TEXT');
  assert.equal(n.bodyMd, 'mTORC1 releases ULK1.');
  assert.equal(n.sourceUrl, tab.url);
  assert.deepEqual(n.sourceMeta, { pageTitle: tab.title, doi: '10.0000/example', authors: ['A. Author', 'B. Writer'], journal: 'Example Journal', year: 2022, siteName: 'Example' });
});

test('a right-click on a link or an image saves a link note, not the page', () => {
  const link = buildNote({ linkUrl: 'https://lab.example.org/protocol', pageUrl: tab.url }, tab, {});
  assert.equal(link.kind, 'LINK');
  assert.equal(link.sourceUrl, 'https://lab.example.org/protocol');
  const image = buildNote({ mediaType: 'image', srcUrl: 'https://cdn.example.org/fig2.png', pageUrl: tab.url }, tab, {});
  assert.equal(image.kind, 'LINK');
  assert.equal(image.sourceUrl, 'https://cdn.example.org/fig2.png');
  assert.equal(image.title, 'Image from reviews.example.org');
  assert.equal(image.sourceMeta.pageTitle, tab.title);
});

test('a bare page is a paper note when it has a DOI and a link note when it does not', () => {
  const p = buildNote({ pageUrl: tab.url }, tab, paper);
  assert.equal(p.kind, 'PAPER');
  assert.equal(p.title, tab.title);
  assert.equal(p.bodyMd, 'An abstract.');
  const plain = buildNote({ pageUrl: tab.url }, tab, {});
  assert.equal(plain.kind, 'LINK');
  assert.equal(plain.title, tab.title);
  assert.equal(plain.bodyMd, undefined);
});

test('collectPageMeta reads citation tags, cleans the DOI, and ignores a non-DOI identifier', () => {
  const tags = [
    ['citation_title', 'A title'], ['citation_author', 'A. Author'], ['citation_author', 'B. Writer'],
    ['citation_doi', 'https://doi.org/10.1000/abc.123'], ['citation_journal_title', 'Cell Stuff'], ['citation_publication_date', '2021/03/04'], ['og:site_name', 'Cell'],
  ];
  globalThis.document = {
    title: 'fallback',
    querySelectorAll: (sel) => {
      const name = sel.match(/meta\[name="([^"]+)"/)[1];
      return tags.filter(([n]) => n === name).map(([, content]) => ({ content }));
    },
  };
  const m = collectPageMeta();
  assert.equal(m.title, 'A title');
  assert.equal(m.doi, '10.1000/abc.123');
  assert.deepEqual(m.authors, ['A. Author', 'B. Writer']);
  assert.equal(m.journal, 'Cell Stuff');
  assert.equal(m.year, 2021);
  tags.length = 0; tags.push(['dc.identifier', 'ISBN 978-3-16-148410-0']);
  assert.equal(collectPageMeta().doi, '');
  delete globalThis.document;
});

// ---- sending, retrying -----------------------------------------------------------------------------

function harness({ replies = [] } = {}) {
  const storage = {};
  const sent = [];
  const chrome = {
    storage: { local: {
      get: async (k) => (k in storage ? { [k]: structuredClone(storage[k]) } : {}),
      set: async (o) => { Object.assign(storage, structuredClone(o)); },
    } },
    scripting: { executeScript: async () => [{ result: paper }] },
  };
  let n = 0;
  const auth = {
    authedFetch: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      const reply = replies.shift() ?? { status: 201, body: { status: 'created' } };
      if (reply.throws) throw reply.throws;
      return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
    },
  };
  const cap = createCapture({ chrome, auth, config: { apiBase: 'https://api.test' }, uuid: () => `id-${++n}` });
  return { cap, sent, storage };
}

test('saving sends the note to the chosen notebook with its own idempotency id', async () => {
  const h = harness();
  const r = await h.cap.save({ info: { selectionText: 'text', pageUrl: tab.url }, tab, notebookId: 'nb-1' });
  assert.deepEqual(r, { ok: true, status: 'created' });
  assert.equal(h.sent[0].url, 'https://api.test/notes/v1/capture');
  assert.equal(h.sent[0].body.notebookIds[0], 'nb-1');
  assert.equal(h.sent[0].body.clientCaptureId, 'id-1');
  assert.equal(h.sent[0].body.capturedVia, 'EXTENSION');
  assert.equal(h.sent[0].body.sourceMeta.doi, '10.0000/example');
  const inbox = await h.cap.save({ info: { selectionText: 'other', pageUrl: tab.url }, tab, notebookId: null });
  assert.deepEqual(h.sent[1].body.notebookIds, []);
  assert.equal(inbox.ok, true);
});

test('saving the same thing again reports "existing"', async () => {
  const h = harness({ replies: [{ status: 200, body: { status: 'existing' } }] });
  assert.deepEqual(await h.cap.save({ info: { selectionText: 'x', pageUrl: tab.url }, tab }), { ok: true, status: 'existing' });
});

test('when the network is down the note is kept and retried later without being duplicated', async () => {
  const h = harness({ replies: [{ throws: new TypeError('Failed to fetch') }, { status: 503, body: {} }, { status: 201, body: { status: 'created' } }] });
  const first = await h.cap.save({ info: { selectionText: 'offline text', pageUrl: tab.url }, tab });
  assert.deepEqual(first, { ok: false, queued: true });
  assert.equal(await h.cap.pendingCount(), 1);
  assert.deepEqual(await h.cap.flush(), { sent: 0, remaining: 1 });      // still down (503): kept
  assert.deepEqual(await h.cap.flush(), { sent: 1, remaining: 0 });      // back up
  assert.equal(await h.cap.pendingCount(), 0);
  assert.equal(h.sent[0].body.clientCaptureId, h.sent[2].body.clientCaptureId);   // the retry reused the id
});

test('a refusal from the server is final: it is reported and not kept', async () => {
  const h = harness({ replies: [{ status: 400, body: { error: 'invalid_url' } }] });
  assert.deepEqual(await h.cap.save({ info: { linkUrl: 'https://x.example', pageUrl: tab.url }, tab }), { ok: false, error: 'invalid_url' });
  assert.equal(await h.cap.pendingCount(), 0);
  const h2 = harness({ replies: [{ status: 403, body: {} }] });
  assert.equal((await h2.cap.save({ info: { selectionText: 'x', pageUrl: tab.url }, tab })).error, 'scope');
});

test('not being connected throws, so the caller can ask the user to sign in', async () => {
  const h = harness({ replies: [{ throws: new SignedOutError() }] });
  await assert.rejects(h.cap.save({ info: { selectionText: 'x', pageUrl: tab.url }, tab }), SignedOutError);
  assert.equal(await h.cap.pendingCount(), 0);
});

test('the queue keeps order and stops at the first note that still cannot be sent', async () => {
  const h = harness({ replies: [{ throws: new TypeError('x') }, { throws: new TypeError('x') }, { status: 201, body: {} }, { throws: new TypeError('x') }] });
  await h.cap.save({ info: { selectionText: 'one', pageUrl: tab.url }, tab });
  await h.cap.save({ info: { selectionText: 'two', pageUrl: tab.url }, tab });
  const r = await h.cap.flush();             // 'one' goes, 'two' cannot
  assert.deepEqual(r, { sent: 1, remaining: 1 });
  assert.equal(h.sent.at(-1).body.bodyMd, 'two');
});

// ---- the menu --------------------------------------------------------------------------------------

const t = (k) => `T:${k}`;

test('the menu offers each notebook under one Save entry, and only one entry when not ready', () => {
  const ready = menuModel({ state: 'ready', targets: [{ id: 'a', name: 'Figure 1' }, { id: 'b', name: 'Poster' }], t });
  assert.deepEqual(ready.map((i) => i.id), [MENU.PARENT, MENU.INBOX, 'save:nb:a', 'save:nb:b', MENU.IMAGE, MENU.OPEN]);
  assert.ok(ready.slice(1).every((i) => i.parentId === MENU.PARENT));
  assert.deepEqual(menuModel({ state: 'signed-out', t }).map((i) => i.id), [MENU.SIGN_IN]);
  assert.deepEqual(menuModel({ state: 'needs-reconnect', t }).map((i) => i.id), [MENU.RECONNECT]);
  const many = menuModel({ state: 'ready', targets: Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, name: `N${i}` })), t });
  assert.equal(many.length, 1 + 1 + 20 + 1 + 1);   // parent, inbox, at most 20 notebooks, add image, open
});

test('menu ids map to what the user meant', () => {
  assert.deepEqual(parseMenuId(MENU.INBOX), { action: 'save', notebookId: null });
  assert.deepEqual(parseMenuId('save:nb:abc-123'), { action: 'save', notebookId: 'abc-123' });
  assert.deepEqual(parseMenuId(MENU.OPEN), { action: 'open' });
  assert.deepEqual(parseMenuId(MENU.RECONNECT), { action: 'sign-in' });
  assert.equal(parseMenuId('something-else'), null);
});

// ---- pictures --------------------------------------------------------------------------------------

function pictureHarness({ replies = [], page } = {}) {
  const requests = [];
  const chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    scripting: { executeScript: async () => { if (page === 'throws') throw new Error('blocked'); return [{ result: page ?? null }]; } },
  };
  const auth = {
    authedFetch: async (url, init) => {
      requests.push({ url, form: init.body });
      const reply = replies.shift() ?? { status: 201, body: { status: 'created' } };
      if (reply.throws) throw reply.throws;
      return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
    },
  };
  let n = 0;
  return { requests, cap: createCapture({ chrome, auth, config: { apiBase: 'https://api.test' }, uuid: () => `pic-${++n}` }) };
}
const png = new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });

test('a chosen or pasted picture is uploaded as a form with its notebook, source and idempotency id', async () => {
  const h = pictureHarness();
  const r = await h.cap.uploadImage({ blob: png, filename: 'shot.png', title: 'Western blot', notebookId: 'nb-1', sourceUrl: tab.url, pageTitle: tab.title });
  assert.deepEqual(r, { ok: true, status: 'created' });
  assert.equal(h.requests[0].url, 'https://api.test/notes/v1/capture/image');
  const f = h.requests[0].form;
  assert.equal(f.get('file').name, 'shot.png');
  assert.equal(f.get('title'), 'Western blot');
  assert.equal(f.get('notebookIds'), 'nb-1');
  assert.equal(f.get('pageTitle'), tab.title);
  assert.equal(f.get('clientCaptureId'), 'pic-1');
  assert.equal(f.get('capturedVia'), 'EXTENSION');
  assert.equal(f.get('whySaved'), null);
});

test('a picture the server refuses, or cannot reach, reports why and is not queued', async () => {
  const h = pictureHarness({ replies: [{ status: 400, body: { error: 'unsupported_image' } }, { status: 413, body: {} }, { throws: new TypeError('Failed to fetch') }, { status: 503, body: {} }, { status: 403, body: {} }] });
  assert.equal((await h.cap.uploadImage({ blob: png })).error, 'unsupported_image');
  assert.equal((await h.cap.uploadImage({ blob: png })).error, 'image_too_large');
  assert.equal((await h.cap.uploadImage({ blob: png })).error, 'network');
  assert.equal((await h.cap.uploadImage({ blob: png })).error, 'server');
  assert.equal((await h.cap.uploadImage({ blob: png })).error, 'scope');
  assert.equal(await h.cap.pendingCount(), 0);
});

test('not being connected while uploading a picture throws', async () => {
  const h = pictureHarness({ replies: [{ throws: new SignedOutError() }] });
  await assert.rejects(h.cap.uploadImage({ blob: png }), SignedOutError);
});

test('right-click on a picture the page lets us read uploads the picture itself', async () => {
  const h = pictureHarness({ page: { type: 'image/png', base64: 'iVBORw==' } });
  const r = await h.cap.saveImageFromPage({ info: { mediaType: 'image', srcUrl: 'https://cdn.example.org/fig2.png', pageUrl: tab.url }, tab, notebookId: null });
  assert.equal(r.ok, true);
  assert.equal(h.requests[0].url, 'https://api.test/notes/v1/capture/image');
  assert.equal(h.requests[0].form.get('file').type, 'image/png');
  assert.equal(h.requests[0].form.get('title'), 'Image from reviews.example.org');
  assert.equal(h.requests[0].form.get('sourceUrl'), tab.url);
});

test('when the page blocks reading the picture, a link to it is saved instead', async () => {
  for (const page of [null, 'throws']) {
    const h = pictureHarness({ page });
    const r = await h.cap.saveImageFromPage({ info: { mediaType: 'image', srcUrl: 'https://cdn.example.org/fig2.png', pageUrl: tab.url }, tab, notebookId: null });
    assert.equal(r.ok, true);
    assert.equal(h.requests[0].url, 'https://api.test/notes/v1/capture');
    assert.equal(JSON.parse(h.requests[0].form).sourceUrl, 'https://cdn.example.org/fig2.png');
  }
});

test('fetchImageInPage returns base64 for an allowed picture and null for everything else', async () => {
  const mk = (type, size, ok = true) => ({ ok, blob: async () => ({ type, size, arrayBuffer: async () => new Uint8Array(size).fill(1).buffer }) });
  globalThis.fetch = async () => mk('image/png', 3);
  assert.deepEqual(await fetchImageInPage('https://x/y.png', 100), { type: 'image/png', base64: 'AQEB' });
  globalThis.fetch = async () => mk('image/svg+xml', 3);
  assert.equal(await fetchImageInPage('https://x/y.svg', 100), null);
  globalThis.fetch = async () => mk('image/png', 500);
  assert.equal(await fetchImageInPage('https://x/y.png', 100), null);
  globalThis.fetch = async () => mk('image/png', 3, false);
  assert.equal(await fetchImageInPage('https://x/y.png', 100), null);
  globalThis.fetch = async () => { throw new TypeError('CORS'); };
  assert.equal(await fetchImageInPage('https://x/y.png', 100), null);
});

test('the right-click menu has an "add an image" entry that opens the picture window', () => {
  const t = (k) => k;
  assert.ok(menuModel({ state: 'ready', targets: [], t }).some((i) => i.id === MENU.IMAGE));
  assert.deepEqual(parseMenuId(MENU.IMAGE), { action: 'image' });
});
