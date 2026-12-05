# Chrome extensions

Named browser profiles on a computer persist Chrome extensions (Guest and phone browsers run none). In Full access, write a Manifest V3 folder on the profile's computer and load it from any handle in that profile:

```js
const { id } = await cdp("Extensions.loadUnpacked", { path: "/absolute/path/to/extension" });
```

- Reloading the same path keeps the same ID and storage. Manage via `Extensions.getExtensions`, `Extensions.triggerAction({ id })`, and `Extensions.uninstall({ id })`.
- Open extension pages via `chrome-extension://<id>/popup.html` (or options page); manifest permissions (`cookies`, `tabs`, `webNavigation`, `contextMenus`, `notifications`, `host_permissions`) are enforced.
- Electron's Chromium supports `scripting`, `storage`, `tabs`, `action`, `contextMenus`, `cookies`, `webNavigation`, `notifications`, `commands`, and runtime messaging. Avoid `webRequest` (intercepted by browser), `declarativeNetRequest`, `sidePanel`, `offscreen`, `identity`, and native messaging. `runtime.onInstalled` never fires — initialize menus/defaults on service worker start.
- Extensions persist in the person's browsing after the task ends; remove any they did not ask to keep.
