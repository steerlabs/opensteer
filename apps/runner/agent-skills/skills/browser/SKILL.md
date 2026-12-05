---
name: browser
description: Drive web pages with Browser Harness, choose profiles, and request sign-in or saved cards.
---

# Opensteer Browser

Browser Harness drives web pages from the shell as one fresh JavaScript program per run (tabs persist; variables do not). Prefer a plugin/API unless the person chose the website or none applies.

```bash
"$OPENSTEER_BROWSER_HARNESS" --tab "$TAB_ID" <<'JS'
console.log(JSON.stringify(await pageInfo()));
const found = await opensteer.callTool("tab_list", { query: "invoice", kind: "page" });
if ("error" in found) throw new Error(found.error.message);
const other = await openPage(found.tabs[0].tabId);
console.log(await other.title());
JS
```

- `--tab` binds `page` and top-level helpers to that tab; without it, start from `opensteer.callTool("tab_list" | "tab_open", ...)` and `openPage(tabId)`.
- `openPage(tabId)` binds that exact tab (waking an asleep tab); handles never switch tabs.
- `opensteer.callTool(name, input)` invokes this Run's Opensteer tools (returns `{ error: { code, message, next } }` on failure; logged in task activity).
- Handles have full CDP access via `cdp(method, params)` (cookies/storage/frames/workers); keep credentials and cookies out of replies, files, memory and commits.
- The person may share the page; look before repeating input with an unknown outcome.

Read [page API](references/page-api.md) before writing Harness code, [identity](references/identity.md) before choosing or requesting a profile, [sign-in](references/sign-in.md) when a site needs authentication, [cards](references/cards.md) before using a saved card, and [extensions](references/extensions.md) before building or loading a Chrome extension.
