# Chrome extensions

Named browser profiles on a computer persist Chrome extensions (Guest and phone browsers run none). In Full access, write a Manifest V3 folder on the profile's computer and load it from any handle in that profile:

```js
const { id } = await cdp("Extensions.loadUnpacked", { path: "/absolute/path/to/extension" });
```

- It loads in place and appears in the profile's Extensions menu, where the person can remove it. Reloading an unpacked extension with the same ID reuses its storage. A manifest key change installs a new identity. Reload the test page afterward. Manage via `Extensions.getExtensions`, `Extensions.triggerAction({ id })`, and `Extensions.uninstall({ id })`.
- Open extension pages via `chrome-extension://<id>/popup.html` (or options page); manifest permissions (`cookies`, `tabs`, `webNavigation`, `contextMenus`, `notifications`, `host_permissions`) are enforced. The `tabs`, `windows` and `action` APIs see the profile's tabs, with the tab the person is viewing as active.
- Electron 45 supplies `scripting`, runtime and tab messaging, `alarms`, `idle`, and the native `storage.local`, `storage.sync`, read-only `storage.managed`, and memory-only `storage.session` areas.
- Opensteer supplies the managed `tabs`, `windows`, `action`, `contextMenus`, `cookies`, `webNavigation`, `notifications`, and `commands` APIs. Navigation events accept bounded URL filters. Regex filters support simple atoms and one repetition, with a leading `^` required for repetitions other than `?`. Frame queries and events omit Chromium error pages and foreign extension URLs and strip URL credentials. Notification buttons use OS support. Open a new tab with `tabs.create`. Separate windows via `windows.create` are unavailable.
- `runtime.getContexts()` includes hosted toolbar popups and extension tabs alongside native background and offscreen contexts. A popup's `windowId` identifies its managed profile window. `runtime.onInstalled` fires after a committed install, Store update, or explicit unpacked reload. Reopening an unchanged profile does not trigger it.
- Native `offscreen` documents expose runtime messaging and can navigate only within their own extension (no web iframes). They stay out of the tab list and cannot open windows.
- Only Manifest V3 extensions are supported. Blocking `webRequest`, `declarativeNetRequest`, full `sidePanel` UI, `identity`, and native messaging are outside the supported surface.
- Extensions persist in the person's browsing after the task ends; remove any they did not ask to keep.
