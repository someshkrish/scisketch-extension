# scisketch-extension

SciSketch's browser extension (Chrome, Manifest V3). **Today it signs in and shows the connected account.** Capturing notes comes next (see `docs/notes-feature/NOTES_PRD.md`).

It is the fifth service in the workspace and, like the others, its own git repo. It talks only to the SciSketch API (never to storage or other services).

## How sign-in works

Authorization code + PKCE through `chrome.identity.launchWebAuthFlow`:

1. The popup asks the background worker to sign in.
2. The worker opens `<web>/oauth/authorize?...` (the SciSketch consent page). The user logs in there if needed, picks a workspace and approves.
3. SciSketch redirects to `https://<extension-id>.chromiumapp.org/cb?code=…&state=…&iss=…`.
4. The worker checks `state` and `iss`, swaps the code (plus the PKCE verifier) for a 1 hour access token and a rotating refresh token at `<api>/oauth/token`, and keeps them in `chrome.storage.local`.
5. Calls go out with `Authorization: Bearer …`; a 401 or an expiring token triggers one refresh (serialised with `navigator.locks`, so a single-use refresh token is never spent twice).

The popup holds no tokens. Everything goes through the worker (`src/background.js`) over messages, and only this extension's own pages may send them.

Server side and decisions: `docs/notes-feature/OAUTH_PLAN.md` and DOCUMENTATION.md §15.

## Run it locally

```bash
npm run keygen     # once: dev signing key -> stable extension id. Prints OAUTH_EXTENSION_REDIRECT_URIS=...
npm run build      # -> dist/   (API_BASE and WEB_BASE default to localhost:8080 / localhost:3000)
npm test
```

1. Put the `OAUTH_EXTENSION_REDIRECT_URIS=…` line `keygen` printed into the `.env` used by docker compose, then restart `scisketch-server` (the real dev stack: `docker compose -p scisketch-platform-dev -f docker-compose.platform.yml up -d --no-deps scisketch-server`).
2. In Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → pick `dist/`.
3. Click the toolbar icon → **Connect to SciSketch**.

For a deployed environment build with `API_BASE=https://<web-origin> WEB_BASE=https://<web-origin> npm run build`. In production the web origin forwards `/oauth/*` and `/mcp` to the API (vercel.json, nginx.conf), so both are the same host.

## Rules

- **Least privilege.** Permissions are `identity` and `storage` only, plus the API origin. No `<all_urls>`; the AI-site buttons planned later must be *optional* host permissions.
- **Scopes.** The extension asks for `profile:read` today. Its ceiling is set on the server (`oauth.extension-scopes`). When capture is added it gets `notes:capture` (append only), never read or delete.
- **Strings.** All user-facing text is in `src/_locales/{en,ta,hi}/messages.json` (`chrome.i18n`). Add a key to all three.
- **No secrets in the repo.** `.dev-key/` is git-ignored; never commit the private key. The Chrome Web Store build will have a different id, so its redirect URI must be added to the server config too.
