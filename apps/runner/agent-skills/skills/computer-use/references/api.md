# Computer API

Each `computer_use` call is an async function body (`await`, `return` JSON, `print(...)`, 100s wall limit). `globalThis` persists between `computer_use` calls in this Run. In a later Run, including a resumed task, bind again with `tab()`, `app()` or `phone()` and observe before acting. State may also reset on cancellation or worker loss.

```js
const notes = await app("Notes"); // name, bundleId, computerId, or id from apps()
const win = await notes.window(); // last-used or front window (or tab(tabId))
await win.observe(); // window list + accessibility tree
await win.click(12);
await win.type("Venue shortlist", { into: 7 });
await win.key("cmd+s");
await win.observe({ screenshot: true });
```

- `apps()` / `app(query, { computer })`: list/pick desktop apps on a Mac, Windows or Linux computer (`access` or `blocked`). `App.windows()` returns `{ windowId, title }`; `App.window(windowId?)` binds a window (on a Mac, opens the app in the background if needed; `windowId` is computer-local).
- `tab(tabId)`: binds an exact window/phone tab (page/app tabs refuse; closed/unknown is `not_found`). `Window.tabId` / `Phone.tabId` report the tab (added once; closing the tab keeps the handle working).
- `Window.observe({ screenshot })`: returns that window's sheets/popovers/menus/child windows, window list, `blockedBy` (bind the blocking window to answer dialogs), and `[index] role "title" (x,y w×h)` in screenshot pixels. On a Mac, a window on another Space, fullscreen elsewhere, or in a hidden app returns `alone` (hidden apps ignore input — ask the person to show it).
- `Window.click(target, { button, count })`, `type(text, { into })`, `key("cmd+s")` (`ctrl+s` on Windows/Linux), `setValue(index, value)`, `scroll(target, direction, amount)`, `act([...])`: target is element index (preferred) or `[x, y]` pixels. Prefer `into`; without it, text goes to the focus and where its own Tabs lead. On a Mac, typing stops once the focus is seen elsewhere. Actions do not re-observe; call `observe()` after (on a Mac it first waits up to 1 second for the window to settle). Indices stay valid until the next `observe()`; if elements were omitted, narrow the view instead of guessing.
- `phones()` / `phone(query)`: list/bind phones; see [phones](phones.md). `sleep(ms)` pauses.
- Errors throw `ComputerError` (`code`, `message`, `performed`).
- Only a Mac is operated in the background: the person may keep using it while you act. On Windows and Linux, acting moves the person's own pointer and keyboard and brings the window forward, so one task acts on that computer at a time (another gets `busy`), and the person taking the mouse or keyboard back stops the act; don't take it back from them. Seeing a window never takes the pointer.

## Show & refusals

`show_to_person({ target: { tabId: win.tabId } })` puts a window or phone on the person's screen, in place of the tab they have there. Do it when they asked to see it or it needs them now; otherwise mention it with its link. `opensteer_state` with `area: "view"` says what they are looking at.

- `busy`: another task is acting on that computer or phone.
- `stale-observation` or ended before sent: nothing ran.
- `outcome-unknown`: it may have happened; observe before repeating anything.
- A macOS privacy setting that is off: the call asks the person in this task by itself and carries on once they turn it on; after Not now, continue without that computer.
- A Windows window running as administrator or the secure desktop, a declined Linux screen-sharing prompt, a locked desktop, an offline computer or an outdated Opensteer: only the person can fix it; the message says how.
- Stopped by the person: don't use that computer or phone again in this task unless they ask.
