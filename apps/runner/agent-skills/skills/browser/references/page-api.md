# Browser Harness page API

Use only the pinned `OPENSTEER_BROWSER_HARNESS` binary: never substitute another browser or harness, change its endpoint, or read local browser profiles. A missing binary or configuration is a runtime configuration error.

POSIX: `"$OPENSTEER_BROWSER_HARNESS" --tab "$TAB_ID" <<'JS' ... JS`
PowerShell: `@' ... '@ | & $env:OPENSTEER_BROWSER_HARNESS --tab $TabId`

## Handles & supported API

- `await openPage(tabId)` binds that exact tab; waking an asleep tab may reload it. `--tab <tabId>` pre-binds `page`; without it, `page` and the top-level helpers throw.
- Top-level helpers (and handle methods): `pageInfo`, `currentTab`, `ensureRealTab`, `gotoUrl`, `js`, `cdp`, `clickAt`, `typeText`, `fillInput`, `fillLogin`, `fillCard`, `pressKey`, `scroll`, `waitForElement`, `waitForLoad`, `waitForNetworkIdle`, `captureScreenshot`, `setInputFiles`, `stageFiles`, `drainEvents`, `respondDialog`.
- `await opensteer.callTool(name, input)` calls this Run's MCP tools; failures resolve to `{ error: { code, message, next } }` instead of throwing. A tab the person closed or whose computer is offline fails plainly; never substitute another page.

  ```js
  const found = await opensteer.callTool("tab_list", { query: "invoices", kind: "page" });
  if ("error" in found) throw new Error(found.error.message);
  const invoices = await openPage(found.tabs[0].tabId);
  const opened = await opensteer.callTool("tab_open", {
    target: { kind: "page", url: "https://example.com", guest: true },
  });
  if ("error" in opened) throw new Error(opened.error.message);
  const example = await openPage(opened.tab.tabId);
  ```

- Supported Playwright subset (anything else throws):
  - Locators: `getByRole`, `getByLabel`, `getByText`, `locator`, `.first()`, `.last()`, `.nth(i)`, `.filter({ hasText, hasNotText, visible: true })`; actions: `click`, `dblclick`, `fill`, `clear`, `press`, `check`, `uncheck`, `setChecked`, `selectOption`, `count`, `textContent`, `innerText`, `allInnerTexts`, `inputValue`, `getAttribute`, `isVisible`, `isChecked`, `isEnabled`, `waitFor({ state })`, `evaluate`, `ariaSnapshot`. Default action timeout is 10s (`{ timeout }`). Searches open shadow roots; does not enter frames.
  - Page: `goto(url)` (waits for `load`, returns `null`), `url()`, `title()`, `waitForURL`, `waitForFunction`, `waitForTimeout`, `evaluate`, `screenshot({ path })`, `keyboard.press`/`type`/`insertText`, `mouse.click(x, y)`.
  - Playwright key names (e.g. `Enter`, `Shift+Tab`, `ControlOrMeta+A`; unknown names like `ENTER` throw).
- `ariaSnapshot()` uses Chromium's accessibility tree (`includeHidden: true` for hidden elements). Scope snapshots on large pages; any CDP result/event over **432 KiB** fails (or drops silently for events).
- A finished action means the element passed its checks when input was sent, not that the site accepted it; the page's own result (`isChecked()`, `inputValue()`, an expected element) shows that.
- Harness never repeats a click once pressed; an error after dispatch means `outcome-unknown`, and the page must be inspected before acting again.
- Coordinates hold only for the layout they were measured in; scrolls, re-renders and resizes make them stale, so stored coordinates break recurring scripts.

## CDP, uploads, downloads, dialogs

- `cdp(method, params)` reaches Network, Fetch, Log, Storage, cookies, Runtime, and owned frame/worker targets (`drainEvents()` reads events). Targets outside the page fail as foreign.
- `waitForNetworkIdle({ timeout, idleMs })` resolves `true` after `idleMs` (default 500ms) with no in-flight requests started after the call (ignoring WebSockets/SSE), else `false` at `timeout` (10s).
- Uploads: `await setInputFiles("input[type=file]", ["/path/file"])` or `setInputFiles({ x, y }, [...])` (file chooser button). For raw CDP (`DOM.setFileInputFiles`, drag `data.files`), stage paths first with `stageFiles` (the browser may run on another machine).
- Cloud browser downloads can go straight to this task's computer. Start the wait before clicking. It watches this tab for a new download (30 seconds by default, or pass `{timeout}` in ms). `saveAs` waits for completion and replaces the destination only when the whole file is ready. Choose a path in an existing writable folder.

  ```js
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const download = await pending;
  await download.saveAs("invoice.pdf");
  await page.setInputFiles("input[type=file]", ["invoice.pdf"]);
  ```

- `await page.downloads()` lists finished downloads still available on this cloud tab. Each has `id`, `suggestedFilename()` and `saveAs(path)`. After a timeout, check this list before clicking again. Other browsers keep downloads on the browser computer.
- JS dialogs (`alert`/`confirm`/`prompt`/`beforeunload`) block all other page commands and screenshots; triggering actions throw with `err.dialog` (`{ id, type, message }`) and unchecked effect. Answer via `await respondDialog({ accept, promptText?, dialogId? })`; stale IDs fail if the person answered first.

## Person interleaving, resizing & screenshots

- Human and agent actions interleave without pausing. Closing a tab removes workspace membership while keeping an attached script alive until the window/page closes (re-binding fails).
- `pageInfo()`/`currentTab()` report `userActivity` (`{ kind, at, sinceLastAgentCommand }`, never typed text) and `pageResize` (`{ width, height, at, sinceLastAgentCommand, agentSizeRemoved }`). New person actions/resizes print a one-line notice to stderr on attach/`pageInfo`/`currentTab`; never undo the person's action. On the desktop app the person's scrolling is not reported, so missing activity never proves they did nothing.
- `Emulation.setDeviceMetricsOverride` persists across runs/navigations (`0` width/height follows person's view; `0` scale keeps scale; `dontSetVisibleSize` unsupported); cleared by `Emulation.clearDeviceMetricsOverride` or person fitting to view. Layout viewport `w`/`h` in `pageInfo()` can differ under `mobile: true`.
- `captureScreenshot()` / `Page.captureScreenshot` captures the viewport only in input coordinates (`captureBeyondViewport: true` and `fromSurface: false` are refused). There is no full-page capture (it would resize a page the person may be watching). A `clip` uses document coordinates and must lie in what the page shows now. If larger than the person's view, returns visible crop with `cropped: { page, visible }`. Over 432 KiB fails — use `format: "jpeg"` or `clip`. Desktop `Page.startScreencast` shares the viewer's JPEG stream (large frames may drop).
- Saved cards: see [cards](cards.md); `fillCard(cardRef, field)` supports `number`, `expiry`, `expiry-month`, `expiry-year`, `cvc`, `name`, `billing-postal-code`.

## iPhone pages

- Taps, double taps, checks and selects are script-made and untrusted; a site that refuses them needs the person holding the phone.
- Typing uses native insertion with only `Enter` and `Backspace` (no arbitrary keys, modifiers, Tab, arrows, clipboard, or paste). `fill` replaces; locator `focus()` preserves selection; `fillInput(sel, text, { clear: false })` appends (inputs without caret positioning like `number`/`email` refuse). Focus is script-made, not a tap.
- `cdp`, `js`, `evaluate`, `waitForFunction`, and emulation fail with `unsupported-operation` (updates do not change this).
- `ariaSnapshot()` is a bounded DOM-derived semantic snapshot. Literal CSS/role/name/text/label locators support scopes, first/last/nth, and text/visibility filters; regexes, predicates, `includeHidden`, checked-role filters, repeated narrowing of the same scope, and frame entry are unsupported. Password values never come back from reads.
- Wait with `waitFor`, `waitForURL` (exact HTTP(S) URL), or `waitForLoad`. After `stale-document`/`stale-geometry`, Harness rebinds without repeating the action. Never replay `outcome-unknown` input without checking.
- Uploads need iOS 18.4+ and an admitted native chooser (`stageFiles` returns opaque file IDs, not phone paths). Screenshots capture viewport only. Suspended tabs refuse until explicitly bound via `openPage(tabId)`.
