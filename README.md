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

## The extension id and the redirect address

Sign-in ends with the browser being sent back to an address like `https://lkngjfmdnkfnbefebbmgpmmllcdbjkch.chromiumapp.org/cb`. It has three parts:

| Part | What it is |
| :-- | :-- |
| `lkngjfmdnkfnbefebbmgpmmllcdbjkch` | The **extension id**. `npm run keygen` makes an RSA key pair once: the private half stays in `.dev-key/` (git-ignored, never committed), the public half is put in the manifest as `key`. Chrome derives the id from the public key (SHA-256, written as the letters a to p), so the same key gives the same id on every machine and every reload. Without the key an unpacked extension gets a new random id each time it is loaded. |
| `chromiumapp.org` | A name Chrome reserves for extensions. It never resolves on the internet: when the sign-in window (`chrome.identity.launchWebAuthFlow`) is redirected to `https://<id>.chromiumapp.org/...`, Chrome catches the navigation and hands the full URL to the extension instead of loading it. |
| `/cb` | A path this extension chose: `src/lib/auth.js` builds the address with `chrome.identity.getRedirectURL('cb')`. Chrome appends `?code=...&state=...`; the extension reads the one-time code, swaps it for tokens at `/oauth/token` using PKCE, and no page is ever shown. |

**Why the server must be told about it.** The authorization server only redirects to addresses it knows and matches them exactly; otherwise anyone could have the approval code sent to a site they control. `OAUTH_EXTENSION_REDIRECT_URIS` (an environment variable of `scisketch-server`, set in the `.env` used by docker compose locally and in Render for the live site) lists the addresses allowed for the built-in `scisketch-extension` client. The same variable also lets the server accept the extension's own origin (`chrome-extension://<id>`) on `/mcp`.

**It is not a secret.** Anyone can read an extension's id. What protects the sign-in is PKCE plus the exact-match rule above.

**When the id changes** (then update `OAUTH_EXTENSION_REDIRECT_URIS` and restart or redeploy the server):
- you delete `.dev-key/` and run `npm run keygen` again;
- you publish to the Chrome Web Store, which assigns its own id unless you upload with the same key. Add the new `https://<id>.chromiumapp.org/cb` to the same variable, comma-separated, so both builds keep working;
- you build on another machine without the `.dev-key/` folder (the id will not match; copy the folder over, never commit it).

To see the id of your current key, look at the extension's card in `chrome://extensions` (the redirect address is `https://<that id>.chromiumapp.org/cb`). `npm run keygen` prints the id and address only when it creates a new key; if one exists it just says so and changes nothing.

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
