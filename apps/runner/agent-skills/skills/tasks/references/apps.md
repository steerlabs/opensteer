# Apps

Publish an app with `app_publish` when a chart, diagram or interactive page explains the result better than prose. The person owns it: it stays in their Apps list after this task and its chat end. Publishing adds a card to the chat, so don't repeat its contents in your reply; it opens no tab unless you call `tab_open` with `{ kind: "app", appId }`.

- Apps are published from Agent home and run on the Home computer. A task on another computer writes the app's files into Agent home over `ssh` first, then publishes that path.
- A UI-only app is one self-contained UTF-8 HTML file, OR a static bundle folder (`static: true`, containing `index.html` plus JS/CSS/assets, max 500 files / 20 MiB; omit `node_modules` and root `package.json`). Static apps and static bundles are versioned, support 1-click rollback, can be granted Opensteer API access, and can be bound by the person as their custom Home or Sidebar UI.
- An app with a live backend is a folder in Agent home plus `start`, a command for the Home computer's shell: `/bin/sh` on macOS and Linux, `cmd.exe` on Windows.
- Use Full access to publish or start a server app. Listen on `127.0.0.1` at the port in the `PORT` environment variable (`process.env.PORT` in Node) and serve the UI at `/`. Read `PORT` in code and use portable commands such as `python3`, `node` or `npm start`. `app_publish` starts and verifies the server in its folder before saving.
- Each server app keeps one port for life and keeps running across Runs, restarts and reconnects until `app_stop`; `app_start` runs it again. `port_in_use` means another program holds that port: report it rather than changing ports.
- Use relative URLs (`api/items`, `./assets/app.js`), or the base path from `x-forwarded-prefix` (Vite `base: './'`).
- **Opensteer App SDK (`window.opensteer`, types at `/__opensteer/sdk.d.ts`):** Available automatically inside apps on isolated origins.
  - `opensteer.kv.get/set/delete/list` — private per-app synced KV store (works immediately without API approval).
  - `opensteer.info()` — returns `{ available, appId, version, access, stale, theme }`.
  - When the person grants **Read** (static apps only): `opensteer.tasks.list/get` (each task includes `folder: string | null`; `tasks.list({ folder })` filters by folder), `requests.list`, `tabs.list`, `apps.list`, `automations.list`, plus live `opensteer.subscribe(["tasks","tabs",...], fn)`.
  - When the person grants **Read & work**: plus `tasks.create({ message, title?, folder? })` (creates `approval-required` tasks; `folder` must be a relative subfolder inside Agent home), `tasks.send` (only to `approval-required` tasks), `tasks.update` (`title`/`done`/`icon`), `tasks.interrupt`, and `tabs.open/close/organize`.
  - `opensteer.tasks.draft({ folder?, text?, taskId? })` & `opensteer.ui`: `theme`, `onTheme(cb)`, `navigate({ taskId | tabId | appId | path: "/" })`, `openRequest(id)` (click-gated), `draftMessage({ taskId?, text?, folder? })` (click-gated, prefills Opensteer's native composer with optional folder and text), `openLink(url)`.
  - Always handle `access === "none"` or `stale === true` gracefully by telling the person they can enable API access in the app's Opensteer controls.
  - Native CSS tokens (`--os-bg`, `--os-surface`, `--os-surface-2`, `--os-border`, `--os-text`, `--os-text-muted`, `--os-accent`, `--os-danger`, `--os-success`, `--os-warning`, `--os-radius`, `--os-font-sans`, `--os-font-mono`) match light/dark themes automatically.
- Most viewers give an app its own origin, so `localStorage`, cookies, WebSockets and public APIs work. Some viewers have no storage, so the app must load without it. Apps can't receive webhooks or POST callbacks from other sites.
- People open apps on phones. Design for a 380px-wide screen and avoid `vh`-based full-height layouts. Support light and dark themes: the viewer sets `data-theme` and sends an `opensteer:theme` event.
- Keep persistent files in `./data` inside the app folder (so they survive cloud redeploys when hosted) and document the HTTP API in a README, so later agents can call it.
- The person can host a server app in the cloud to share it (Railpack detects standard Node, Python, Go, Rust, etc. apps automatically, or a `Dockerfile` if present). If a hosted app needs to trigger an Opensteer agent or automation, create a webhook automation (`opensteer_automation_create`) and read its URL and secret from environment variables rather than hardcoding local paths.
- Opensteer keeps only a 16 KiB in-memory log tail. Redirect output in `start` when you need persistent logs.
- Republish with the same `appId` to update every card; publishing HTML or a static bundle instead stops a server. Updating a static app requires the person to re-approve API access for the new version.

To use an existing server app, find it with `app_list`, read the README in its `folder`, and call its `localUrl` with curl or fetch from a full-access Run on its computer. App servers run with the publishing computer user's authority, and a request may change the app's data. `app_delete` stops the server, closes its tabs and removes it from the Apps list; its folder stays.
