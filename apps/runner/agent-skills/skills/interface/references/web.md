# Web and desktop interface

A build takes minutes. Say in one line what you are changing before you start, and what is live after `ui.publish`. Say nothing in between unless a step fails or needs the person.

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision`.
2. On the Home computer, clone `https://github.com/steerlabs/opensteer` into
   `<Agent home>/ui/opensteer`. In the clone run `git switch -c custom <sourceRevision>` and
   `git update-ref refs/opensteer/upstream <sourceRevision>`: the build records the Opensteer
   revision your source is based on from that ref.
3. Edit `apps/web`. From the clone root run `pnpm install --frozen-lockfile` and
   `pnpm --filter @opensteer/web build --outDir "$PWD/../web-dist" --emptyOutDir` (the folder is
   outside the clone, so Vite empties it only when told: leftover files would be published again).
   The build writes `opensteer-interface.json` beside `index.html`, which the Home requires;
   publish it as it is.
4. Call `opensteer_command` with `type: "ui.publish"`, `platform: "web"` and `path: "ui/web-dist"`.
   Open the Home to verify it and check the active build in `opensteer_state`.

Keep the clone and its `custom` branch where they are: updates look for them there. Keep Vite's
content-hashed names under `assets/` (`assets/index-3f9a1c2e.js`): the Home keeps serving those
from earlier builds, so a page loaded before a publish still finds its chunks.

A published build is served to anyone who can reach the Home's sign-in page, before they sign in.
Never put personal data, tokens or other secrets in it; read them from the Home after sign-in.

Call a plugin's declared tools with the `plugins.call` RPC (`callPluginTool` in
`packages/client`) and embed a plugin's page with `plugins.page.view`, which returns the path for
an iframe. Both act as the signed-in person. A call answers `{ version, result }`: `result.status`
is `completed` with the tool's `value`, or `refused`, `failed`, `unknown` (it may have taken
effect: read before trying again) or `pending`, with a `reason` (a refusal's `code` too).

`ui.activate` with an older `buildId` rolls back; `buildId: null` is the standard interface.
`/?safe-mode=1` shows the standard interface in this browser and `/?safe-mode=0` leaves safe mode.

## Updating

A Home update leaves the published build as it is; `opensteer_state` shows it `behind` (made from
an earlier source revision than the Home's). When a release stops serving it, the Home starts a
task to update it; the person can also start one with Update in Settings, or you with
`ui.update`. In an update task:

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision`.
2. Find the clone at `<Agent home>/ui/opensteer`, branch `custom`; if it is not there, look for it
   in Agent home.
3. Run `git fetch origin`, `git update-ref refs/opensteer/upstream <sourceRevision>` and
   `git rebase <sourceRevision>`. Settle the conflicts whose answer is clear.
4. Install, typecheck (`pnpm --filter @opensteer/web typecheck`) and build as above. The Home
   refuses a build made from source it no longer serves: publishing the earlier build again does
   not update it.
5. Publish as above, from the update task or a task it delegates to: the new build keeps the agent
   connections behind the one it replaces.

When you cannot finish (no source, or the build does not pass) or a choice is the person's (a
conflict in a screen they customized), ask them with `ask_person` instead of guessing or stopping:
it reaches them in Needs you. Until you publish, they keep what they have.
