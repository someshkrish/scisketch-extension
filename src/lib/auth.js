import { randomString, s256 } from './pkce.js';

// OAuth sign-in for the extension: authorization code + PKCE through chrome.identity, then the
// access token (about an hour) and a rotating refresh token, kept in extension storage.
//
// Everything that touches the outside world comes in through `deps`, so the tests can drive
// the whole flow without a browser. Only the background worker should create one of these;
// the popup asks it over messages, so there is a single place that ever refreshes a token.

const STORAGE_KEY = 'auth';
/** Refresh this long before the access token actually expires. */
const SKEW_MS = 60_000;

export class SignedOutError extends Error {
  constructor(message = 'Not signed in') {
    super(message);
    this.name = 'SignedOutError';
  }
}

/** The user closed the sign-in window or pressed Cancel on the consent screen. */
export class CancelledError extends Error {
  constructor() {
    super('Sign-in was cancelled');
    this.name = 'CancelledError';
  }
}

export function createAuth({ chrome, fetch, config, locks, now = () => Date.now() }) {
  const store = chrome.storage.local;
  const stripSlash = (u) => u.replace(/\/+$/, '');

  const load = async () => (await store.get(STORAGE_KEY))[STORAGE_KEY] ?? null;
  const save = (auth) => store.set({ [STORAGE_KEY]: auth });
  const clear = () => store.remove(STORAGE_KEY);

  async function postForm(url, form) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
    });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (!res.ok) {
      const err = new Error(body?.error_description || `Token request failed (${res.status})`);
      err.code = body?.error || 'server_error';
      err.status = res.status;
      throw err;
    }
    return body;
  }

  const toAuth = (body) => ({
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: now() + Number(body.expires_in) * 1000,
    scope: body.scope || '',
  });

  /** Opens the SciSketch consent page; resolves once the user is signed in and tokens are stored. */
  async function signIn() {
    const verifier = randomString(48);
    const challenge = await s256(verifier);
    const state = randomString(24);
    const redirectUri = chrome.identity.getRedirectURL('cb');

    const url = new URL(config.authorizationEndpoint);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: config.scope,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    }).toString();

    let responseUrl;
    try {
      responseUrl = await chrome.identity.launchWebAuthFlow({ url: url.toString(), interactive: true });
    } catch (e) {
      // Chrome reports a closed window and a refused page with the same kind of error.
      throw /did not approve|cancel|closed/i.test(String(e?.message)) ? new CancelledError() : e;
    }
    if (!responseUrl) throw new CancelledError();

    const params = new URL(responseUrl).searchParams;
    if (params.get('state') !== state) throw new Error('Sign-in response did not match the request');
    // RFC 9207: the response names the server it came from (the OAuth issuer, which on the live site is the web origin
    // while the REST API sits under /api); refuse a different one.
    const iss = params.get('iss');
    if (iss && stripSlash(iss) !== stripSlash(config.issuer ?? config.apiBase)) throw new Error('Sign-in response came from an unexpected server');
    if (params.get('error') === 'access_denied') throw new CancelledError();
    if (params.get('error')) throw new Error(params.get('error_description') || params.get('error'));
    const code = params.get('code');
    if (!code) throw new Error('Sign-in response had no code');

    const body = await postForm(config.tokenEndpoint, {
      grant_type: 'authorization_code',
      client_id: config.clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const auth = toAuth(body);
    await save(auth);
    return { scope: auth.scope };
  }

  /**
   * Swaps the refresh token for new tokens. `staleToken` is the access token the caller just found
   * expired or rejected: if storage already holds a newer one (another context refreshed while we
   * waited for the lock), use that instead of spending the single-use refresh token a second time.
   */
  function refresh(staleToken) {
    return locks.request('scisketch-token-refresh', async () => {
      const current = await load();
      if (!current) throw new SignedOutError();
      if (current.accessToken !== staleToken && current.expiresAt - now() > SKEW_MS) return current;
      try {
        const body = await postForm(config.tokenEndpoint, {
          grant_type: 'refresh_token',
          client_id: config.clientId,
          refresh_token: current.refreshToken,
        });
        const next = toAuth(body);
        await save(next);
        return next;
      } catch (e) {
        if (e.code === 'invalid_grant' || e.code === 'invalid_client') {
          // Revoked, expired or replayed: the connection is gone. Start clean.
          await clear();
          throw new SignedOutError();
        }
        throw e;
      }
    });
  }

  async function getAccessToken() {
    const auth = await load();
    if (!auth) throw new SignedOutError();
    if (auth.expiresAt - now() > SKEW_MS) return auth.accessToken;
    return (await refresh(auth.accessToken)).accessToken;
  }

  /** fetch() with the bearer token attached; one retry with a fresh token if the server says 401. */
  async function authedFetch(url, init = {}) {
    const attempt = (token) =>
      fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
    let token = await getAccessToken();
    let res = await attempt(token);
    if (res.status === 401) {
      token = (await refresh(token)).accessToken;
      res = await attempt(token);
    }
    return res;
  }

  /** Disconnects: tells the server to forget the grant (best effort), then forgets it locally. */
  async function signOut() {
    const auth = await load();
    await clear();
    if (auth?.refreshToken) {
      try {
        await fetch(config.revocationEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: auth.refreshToken, client_id: config.clientId }),
        });
      } catch {
        // Offline: the local copy is gone and the server grant expires on its own.
      }
    }
  }

  async function getStatus() {
    const auth = await load();
    return auth ? { signedIn: true, scope: auth.scope } : { signedIn: false };
  }

  return { signIn, signOut, getStatus, getAccessToken, authedFetch };
}
