# Computer use: desktop permission panels

Schemas: `packages/protocol/src/desktop.ts`. Handlers: `apps/desktop/src/bridge/methods/computer-use.ts`.
Pages: `apps/web/src/desktop/`.

## Non-obvious invariants

- **Page glass:** enable only on macOS and Windows (`apps/desktop/src/browser/page-glass.ts`);
  transparent children render black on uncomposited X11, which Electron cannot detect.
- **No authority in desktop/renderer tokens:** app and local MCP consent go through the
  authenticated Host command; never convey authority via a renderer or native approval token.
- **System Settings & drag:** keep System Settings targets as main-owned constants (never expose a
  general `x-apple.systempreferences:` launcher to the renderer) and drag only main's chosen helper
  path. Always name the macOS permission row **Opensteer Computer Use**.
- **Permission polling:** never prompt on poll; request one permission at a time; expect a polling
  blip if the helper restarts after Screen Recording is granted.
- **Owner vs task destinations:** keep owner (machine + app + window) and task (machine + app +
  session) destinations distinct even when sharing an encoder binding. "Use on this Mac" verifies
  the pinned live process and never launches a replacement.
- **Video:** renderers consume the Host display socket only (no local capture or JPEG fallback);
  opening must not steal focus, and terminal generations require an explicit reopen.
