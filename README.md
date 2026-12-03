# IVEZONE

Login-gated personal operations portal: Home · Applications · Projects · My Brain · My Tech · My Life · Settings.
Data syncs through the user's own Google Drive (optional — works without it using browser storage).

## How it works
- `index.html` — animated login page (credentials in `config.js` → `creds`)
- `portal.html` — the portal app (sidebar SPA, hash routing, works on Netlify)
- `gdrive.js` — data layer: Google Drive sync + localStorage fallback (one file, `ivehub-data.json`)
- `github.js` — GitHub REST API layer for the Code tab (real repos, PAT auth)
- `config.js` — credentials, Token API URL, Google Client ID, and the seed app lists
- `ivehub-server.mjs` — IVE Token API (its built-in legacy portal page is no longer the main frontend)

## Sections
- **Home** — My Dashboard (token usage + favorites + recent), Quick Access, Recently Used, Today
- **Files** — My Files / Photos — uploads go to an "IVEZONE Files" folder in your Google Drive (needs Drive connected), so the same files show on every device. Opens/downloads via drive.google.com links.
- **AI** — Chat · Quick Capture · Memory — local-first (math, percentages, dates, memory recall, data searches — no API needed); free-form questions optionally go to Google Gemini through your own backend (Phase 3).
- **Code** — Repositories — **real GitHub repos** on your own account. Creating a repo here instantly creates it on GitHub; uploading files pushes real commits; deleting files/repos commits/deletes on GitHub. Each repo page shows the **GIT URL** (`https://github.com/<you>/<repo>.git`) with a clone/pull/push cheat sheet, folder browsing, per-file download via GitHub, and Download ZIP. Storage is GitHub's (free), not your Drive.
- **Applications** — Business Apps / Databases (seeded from the old MGM, Lunar, MODU & Database hubs; ★ starring feeds Quick Access)
- **Projects / My Brain** — projects, notes, ideas, knowledge, bookmarks
- **My Tech / My Life / Settings** — servers, domains, devices, tools · goals, timeline, records · appearance, backup

## Google Drive sync (one-time setup, ~10 min)
1. Go to https://console.cloud.google.com/ → create (or pick) a project.
2. **APIs & Services → Library** → search **Google Drive API** → Enable.
3. **APIs & Services → OAuth consent screen** → External → fill app name (IVEZONE) + your email → save. Add yourself as a **Test user**. (No verification needed for personal use — you stay in test mode.)
4. **APIs & Services → Credentials → Create credentials → OAuth client ID** → type **Web application**.
   - **Authorized JavaScript origins**: add your Netlify URL (e.g. `https://ivehub.netlify.app`) and `http://localhost:3000` for local testing.
   - No redirect URIs needed.
5. Copy the **Client ID** (ends in `.apps.googleusercontent.com`) into `config.js`:
   ```js
   google: { clientId: 'XXXX.apps.googleusercontent.com' }
   ```
6. In IVEZONE, click **☁ Connect Drive** in the sidebar and consent once. Your data now lives in a file called `ivehub-data.json` in your Drive (created by the app — searchable in Drive).

Notes:
- The app only requests the `drive.file` scope — it can only see/edit files it created itself.
- Until you connect (or if offline), everything is stored in the browser's localStorage and works normally; connecting uploads the newest copy.

## GitHub token (for the Code tab, one-time ~2 min)
1. Go to https://github.com/settings/tokens → **Generate new token → Generate new token (classic)**.
2. Note (e.g. `IVEZONE`), tick scopes: **repo** (required) and **delete_repo** (only needed if you want to delete repos from the portal).
3. Generate, copy the token, open IVEZONE → **Code → Repositories**, paste it into the connect card (or the ⚙ TOKEN button) → CONNECT.

Notes:
- Repos are created on **your GitHub account**, private by default (choose Public in the new-repo form).
- The token is stored in your IVEZONE settings and syncs to your other devices through your own Drive — it is plaintext inside your private data file, which is fine for personal use on your own account.
- Uploading in the portal = one git commit per file ("Add <name> via IVEZONE"); big files should still go through normal `git push` (Contents API is best under ~50 MB per file).
- Deleting a repo needs `delete_repo`; without it the portal will tell you which scope to add.
- Old Drive-based repos ("IVEZONE Code" folder) were not migrated — delete that folder in Drive manually if you want the space back.

## Token API
`portal.html` reads usage from the IVE Token API (`tokenApi` in config.js).
For Netlify to reach it while your PC is off, expose the API publicly and set `tokenApi` to that URL.

## AI — Gemini provider (Phase 3)
The AI tab works fully offline. When you want free-form questions answered by a real model, enable **Google Gemini** — calls are **proxied by your backend** (`ivehub-server.mjs`), so the Gemini API key never touches the browser. The server uses the official `@google/genai` SDK (`npm install` first), with per-request timeout, exponential-backoff retries on transient errors, a per-identity rate limit (20 req/min), capped output tokens, and friendly fallbacks on quota exhaustion. Long conversations are compressed: older messages are summarized once and the summary is sent as context instead.

Backend env vars (all optional except the key):
- `GEMINI_API_KEY` — Google AI Studio API key (without it, `/api/ai/status` reports `available: false`)
- `GEMINI_MODEL` — default `gemini-flash-lite-latest` (rolling alias, always a current free-tier model)
- `IVE_API_KEY` — static key the static portal sends as `x-api-key` (same auth model as the usage API; session cookie also works)

Endpoints: `GET /api/ai/status` → `{available, model, provider}` · `POST /api/ai/chat` with `{messages:[{role,content}...]}` → `{reply}`. On quota exhaustion the server returns HTTP 429 with a friendly message — the client keeps your message and you can retry.

Portal side: `config.js` → `aiProxy` (empty = same URL as `tokenApi`). In **AI Chat**, click the provider chip (`💤 local` / `✨ Gemini` / `⚠ Gemini`) to open AI Settings: pick the provider and how many prior messages to send as context. When Gemini is off, unreachable or out of quota, everything still answers locally.

## Local development
```
npx serve .
```
then open http://localhost:3000 and log in with the creds from `config.js`.
