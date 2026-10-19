import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuth, SignedOutError, CancelledError } from '../src/lib/auth.js';
import { s256 } from '../src/lib/pkce.js';

const config = {
  clientId: 'scisketch-extension',
  apiBase: 'https://api.test',
  authorizationEndpoint: 'https://app.test/oauth/authorize',
  tokenEndpoint: 'https://api.test/oauth/token',
  revocationEndpoint: 'https://api.test/oauth/revoke',
  mcpEndpoint: 'https://api.test/mcp',
  scope: 'profile:read',
};
const REDIRECT = 'https://abc.chromiumapp.org/cb';

/** A fake browser + server: records requests, answers the token endpoint from a script. */
function harness({ webAuth, tokenReplies = [], apiReplies = [], cfg = config } = {}) {
  const storage = {};
  const calls = { token: [], revoke: [], api: [], authUrls: [] };
  const clock = { t: 1_000_000 };
  let queue = Promise.resolve();
  const chrome = {
    storage: { local: {
      get: async (k) => (k in storage ? { [k]: structuredClone(storage[k]) } : {}),
      set: async (o) => { Object.assign(storage, structuredClone(o)); },
      remove: async (k) => { delete storage[k]; },
    } },
    identity: {
      getRedirectURL: (p) => `https://abc.chromiumapp.org/${p}`,
      launchWebAuthFlow: async ({ url }) => { calls.authUrls.push(url); return webAuth(new URL(url)); },
    },
  };
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetch = async (url, init = {}) => {
    if (url === cfg.tokenEndpoint) {
      const form = Object.fromEntries(new URLSearchParams(init.body));
      calls.token.push(form);
      const reply = tokenReplies.shift();
      return json(reply.status ?? 200, reply.body);
    }
    if (url === cfg.revocationEndpoint) { calls.revoke.push(Object.fromEntries(new URLSearchParams(init.body))); return json(200, {}); }
    calls.api.push({ url, auth: init.headers?.Authorization });
    const reply = apiReplies.shift() ?? { status: 200, body: {} };
    return json(reply.status, reply.body);
  };
  // Same guarantee as navigator.locks: one holder at a time, in order.
  const locks = { request: (_name, fn) => { const run = queue.then(fn); queue = run.catch(() => {}); return run; } };
  const auth = createAuth({ chrome, fetch, config: cfg, locks, now: () => clock.t });
  return { auth, storage, calls, clock };
}

const tokens = (n, extra = {}) => ({ status: 200, body: { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 3600, scope: 'profile:read', ...extra } });
const approve = (query = {}) => (u) => `${REDIRECT}?${new URLSearchParams({ code: 'the-code', state: u.searchParams.get('state'), iss: 'https://api.test', ...query })}`;

test('signIn sends PKCE and exchanges the code with the matching verifier', async () => {
  const h = harness({ webAuth: approve(), tokenReplies: [tokens(1)] });
  const result = await h.auth.signIn();

  const u = new URL(h.calls.authUrls[0]);
  assert.equal(u.origin + u.pathname, config.authorizationEndpoint);
  assert.equal(u.searchParams.get('client_id'), 'scisketch-extension');
  assert.equal(u.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('scope'), 'profile:read');

  const form = h.calls.token[0];
  assert.equal(form.grant_type, 'authorization_code');
  assert.equal(form.code, 'the-code');
  assert.equal(form.redirect_uri, REDIRECT);
  assert.equal(await s256(form.code_verifier), u.searchParams.get('code_challenge'));
  assert.deepEqual(result, { scope: 'profile:read' });
  assert.equal((await h.auth.getStatus()).signedIn, true);
});

test('signIn refuses a response with the wrong state', async () => {
  const h = harness({ webAuth: () => `${REDIRECT}?code=x&state=forged`, tokenReplies: [tokens(1)] });
  await assert.rejects(h.auth.signIn(), /did not match/);
  assert.equal(h.calls.token.length, 0);
});

test('signIn refuses a response from a different server (iss)', async () => {
  const h = harness({ webAuth: approve({ iss: 'https://evil.test' }), tokenReplies: [tokens(1)] });
  await assert.rejects(h.auth.signIn(), /unexpected server/);
  assert.equal(h.calls.token.length, 0);
});

test('the issuer, not the API address, is what the response must name (live: web origin vs /api)', async () => {
  const live = { ...config, apiBase: 'https://web.test/api', issuer: 'https://web.test', tokenEndpoint: 'https://web.test/oauth/token', revocationEndpoint: 'https://web.test/oauth/revoke', mcpEndpoint: 'https://web.test/mcp' };
  const ok = harness({ cfg: live, webAuth: approve({ iss: 'https://web.test/' }), tokenReplies: [tokens(1)] });
  await ok.auth.signIn();
  assert.equal(ok.calls.token.length, 1);
  const wrong = harness({ cfg: live, webAuth: approve({ iss: 'https://web.test/api' }), tokenReplies: [tokens(1)] });
  await assert.rejects(wrong.auth.signIn(), /unexpected server/);
});

test('Cancel on the consent page, or closing the window, is a CancelledError', async () => {
  const denied = harness({ webAuth: (u) => `${REDIRECT}?error=access_denied&state=${u.searchParams.get('state')}&iss=https://api.test` });
  await assert.rejects(denied.auth.signIn(), CancelledError);
  const closed = harness({ webAuth: async () => { throw new Error('The user did not approve access.'); } });
  await assert.rejects(closed.auth.signIn(), CancelledError);
});

test('an unexpired access token is used as is; an expiring one is refreshed first', async () => {
  const h = harness({ webAuth: approve(), tokenReplies: [tokens(1), tokens(2)] });
  await h.auth.signIn();
  assert.equal(await h.auth.getAccessToken(), 'a1');
  assert.equal(h.calls.token.length, 1);

  h.clock.t += 3600_000 - 30_000;           // 30 s left: inside the 60 s margin
  assert.equal(await h.auth.getAccessToken(), 'a2');
  assert.equal(h.calls.token[1].grant_type, 'refresh_token');
  assert.equal(h.calls.token[1].refresh_token, 'r1');
});

test('two callers that both find the token expired spend the refresh token only once', async () => {
  const h = harness({ webAuth: approve(), tokenReplies: [tokens(1), tokens(2)] });
  await h.auth.signIn();
  h.clock.t += 3600_000;
  const [x, y] = await Promise.all([h.auth.getAccessToken(), h.auth.getAccessToken()]);
  assert.equal(x, 'a2');
  assert.equal(y, 'a2');
  assert.equal(h.calls.token.filter((f) => f.grant_type === 'refresh_token').length, 1);
});

test('a refresh the server rejects (revoked, expired, replayed) signs the user out', async () => {
  const h = harness({ webAuth: approve(), tokenReplies: [tokens(1), { status: 400, body: { error: 'invalid_grant' } }] });
  await h.auth.signIn();
  h.clock.t += 3600_000;
  await assert.rejects(h.auth.getAccessToken(), SignedOutError);
  assert.equal((await h.auth.getStatus()).signedIn, false);
});

test('a network failure during refresh keeps the user signed in', async () => {
  const h = harness({ webAuth: approve(), tokenReplies: [tokens(1), { status: 503, body: { error: 'server_error' } }] });
  await h.auth.signIn();
  h.clock.t += 3600_000;
  await assert.rejects(h.auth.getAccessToken(), (e) => !(e instanceof SignedOutError));
  assert.equal((await h.auth.getStatus()).signedIn, true);
});

test('authedFetch sends the bearer token and retries once with a fresh one after a 401', async () => {
  const h = harness({
    webAuth: approve(),
    tokenReplies: [tokens(1), tokens(2)],
    apiReplies: [{ status: 401 }, { status: 200, body: { ok: true } }],
  });
  await h.auth.signIn();
  const res = await h.auth.authedFetch(config.mcpEndpoint, { method: 'POST' });
  assert.equal(res.status, 200);
  assert.deepEqual(h.calls.api.map((c) => c.auth), ['Bearer a1', 'Bearer a2']);
});

test('authedFetch without a connection throws SignedOutError and makes no request', async () => {
  const h = harness({ webAuth: approve() });
  await assert.rejects(h.auth.authedFetch(config.mcpEndpoint), SignedOutError);
  assert.equal(h.calls.api.length, 0);
});

test('signOut revokes the grant on the server and forgets the tokens', async () => {
  const h = harness({ webAuth: approve(), tokenReplies: [tokens(1)] });
  await h.auth.signIn();
  await h.auth.signOut();
  assert.deepEqual(h.calls.revoke, [{ token: 'r1', client_id: 'scisketch-extension' }]);
  assert.equal((await h.auth.getStatus()).signedIn, false);
  assert.deepEqual(h.storage, {});
});
