import { config } from './lib/config.js';
import { createAuth, SignedOutError, CancelledError } from './lib/auth.js';

// The only place that holds the SciSketch sign-in. The popup (and later the capture UI) ask it
// over messages, so a refresh token is never spent from two places at once.

const auth = createAuth({
  chrome,
  fetch: globalThis.fetch.bind(globalThis),
  config,
  locks: navigator.locks,
});

// Keep the tokens out of reach of content scripts, should we ever add one.
async function lockDownStorage() {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    // Older Chrome without setAccessLevel: storage is extension-only by default there.
  }
}
chrome.runtime.onInstalled.addListener(lockDownStorage);
chrome.runtime.onStartup.addListener(lockDownStorage);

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
  'auth:status': () => auth.getStatus(),
  'auth:signIn': () => auth.signIn(),
  'auth:signOut': () => auth.signOut(),
  'account:get': () => getAccount(),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only this extension's own pages may drive sign-in. Web pages cannot reach us, and we have no content scripts.
  if (sender.id !== chrome.runtime.id || sender.tab) return false;
  const handler = handlers[message?.type];
  if (!handler) return false;
  handler().then(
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
