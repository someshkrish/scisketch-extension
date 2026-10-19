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

## Saving notes

Select text on any page (or right-click a link, an image, or the page), choose **Save to SciSketch**, then pick **Inbox** or a notebook from the submenu. The toolbar badge shows the result: `✓` saved, `=` you already had it, `…` saved offline and will be sent, `!` it failed.

- What is sent: the selection (or the link / image link / page), the page's title, and, when the page publishes them (Google Scholar style `citation_*` tags), its DOI, authors, journal and year, so the note can be cited. Nothing else on the page is read.
- Retried safely: every save has its own id, so a retry after a dropped connection can never create a duplicate. Offline saves wait in extension storage (at most 50) and go out on the next start or every ten minutes.
- It can add notes but never read them back: the extension holds the `notes:capture` permission only. If you connected before this existed, the menu shows **Reconnect to SciSketch** once.
- Code: `src/lib/capture.js` (what to save, sending, the retry queue, picture upload), `src/lib/menu.js` (the menu), `src/background.js` (wiring), `src/popup/imageform.js` (the picture form in the popup).

### Pictures and screenshots

- **Add an image or screenshot** is its own screen in the toolbar popup: the popup first shows **Open my notes**, **Add an image or screenshot** and **Disconnect**, and the form (with a Back button) appears only after you choose **Add an image or screenshot**. The right-click entry **Add an image or screenshot…** opens the popup straight on that screen (the background worker leaves a one-time note in `chrome.storage.session`). Choose a file, drag one onto the box, or take a screenshot (it lands on the clipboard) and press Ctrl+V / ⌘V in the popup. Pick a notebook (or Inbox), optionally a title and why you are saving it, then **Save image**. PNG, JPEG, GIF or WebP up to 10 MB. Once a picture is chosen the box shows a preview and its name (nothing is drawn while no picture is chosen), and the form empties itself once the picture is saved. Opening the popup from the menu needs Chrome 127 or newer; on older versions the same form opens in a small window.
- **Right-click a picture on a page** saves the picture itself when the page lets the extension read it (it is fetched from inside the page, with your cookies). Many sites block that for pictures from another domain; then a link to the picture is saved instead, as before.
- The picture is stored as one of your uploads (it also shows in the editor's Uploads panel and counts toward your storage). Saving the same picture twice returns the existing note. A picture is not queued when you are offline (it can be large): the popup or badge tells you, and you try again.
- The popup never holds your sign-in: it hands the picture to the background worker, which uploads it.

## Run it locally

```bash
npm run keygen     # once: dev signing key -> stable extension id. Prints OAUTH_EXTENSION_REDIRECT_URIS=...
npm run build      # -> dist/   (API_BASE and WEB_BASE default to localhost:8080 / localhost:3000)
npm test
```

1. Put the `OAUTH_EXTENSION_REDIRECT_URIS=…` line `keygen` printed into the `.env` used by docker compose, then restart `scisketch-server` (the real dev stack: `docker compose -p scisketch-platform-dev -f docker-compose.platform.yml up -d --no-deps scisketch-server`).
2. In Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → pick `dist/`.
3. Click the toolbar icon → **Connect to SciSketch**.

For the live site run `npm run build:live` (output `dist-live/`, pointing at `https://scisketch-client.vercel.app`). Three addresses matter: `API_BASE` is the REST API (`https://<web>/api`, because only `/api/*` is forwarded on Vercel), `WEB_BASE` is the consent page, and `ISSUER_BASE` is the OAuth issuer where `/oauth/token` and `/mcp` live (`https://<web>`); it must equal the server's `OAUTH_ISSUER`. For another host set the three variables yourself, e.g. `API_BASE=https://host/api WEB_BASE=https://host ISSUER_BASE=https://host OUT_DIR=dist-host npm run build`. The full rollout (migrations, keys, order, checks) is in `docs/notes-feature/GO_LIVE.md`.
