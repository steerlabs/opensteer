# Customizing Opensteer

A plugin is data: its tools (and it may bring a page of its own). The interface is looks: it
calls plugins as the person. On the desktop and the web you edit `apps/web`; on the phone you add
native sidebar sections and the interface's own web screens ([customize mobile](customize-mobile.md)).
A change to the interface is done only when both are published: `opensteer_state` with
`area: "ui"` lists `web` and `mobile`. Where one plugin brings both data and looks, its own page is
the quickest; write screens to combine plugins or to give the interface its own looks.

For example, to show T3 Code threads:

1. A plugin with read tools `listThreads` (rows as the phone reads them: `id`, `title`,
   `subtitle`, `status`, `time`) and `readThread({ id })`, calling `ctx.opensteer.changed()` when
   threads change (the `plugins` skill's writing-a-plugin guide).
2. Desktop: a sidebar block in `apps/web` calling `listThreads` with `callPluginTool`, and a thread
   view calling `readThread`. Build and publish `web` (below).
3. Phone: a "T3 Code" section reading `listThreads` that opens `/thread`, and a screen at
   `/thread` calling `opensteer.plugins.call(plugin, "readThread", { id: row })`. Publish
   `mobile`.

## Web interface

A build takes minutes. Say in one line what you are changing before you start, and what is live after `ui.publish`. Say nothing in between unless a step fails or needs the person.

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision`.
2. On the Home computer, clone `https://github.com/steerlabs/opensteer` into
   `<Agent home>/ui/opensteer`. Run `git switch -c custom <sourceRevision>` and
   `git update-ref refs/opensteer/upstream <sourceRevision>` in the clone: the build records the
   Opensteer revision your source is based on from that ref.
3. Edit `apps/web`. From the clone root, run `pnpm install --frozen-lockfile` and
   `pnpm --filter @opensteer/web build --outDir "$PWD/../web-dist" --emptyOutDir` (the folder is
   outside the clone, so Vite empties it only when told: a build that keeps an earlier build's
   files publishes them again). The build writes `opensteer-interface.json` beside `index.html`:
   what it was made from, which the Home requires. Publish it as it is.
4. Call `opensteer_command` with `type: "ui.publish"`, `platform: "web"` and
   `path: "ui/web-dist"`. Open the Home to verify it and check the active build in `opensteer_state`.

Keep the clone and its `custom` branch where they are: the Home's updates look for them there.

Keep the build's output files content-hashed under `assets/` (Vite's default names, such as
`assets/index-3f9a1c2e.js`): the Home caches those for a year and keeps serving them from earlier
builds, and serves every other file uncached.

A published build is served to anyone who can reach the Home's sign-in page, before they sign in.
Never put personal data, tokens or other secrets in it; the interface reads them from the Home
after sign-in.

Use `ui.activate` with an older `buildId` to roll back or `buildId: null` for the standard
interface. Open `/?safe-mode=1` to use the standard interface in this browser and
`/?safe-mode=0` to leave safe mode.

The desktop app shows the Home's web interface, so it picks up the published web build too.

### Updating

A phone interface has no update: it is not built from Opensteer's source. A Home update leaves the published build as it is; `opensteer_state` shows it `behind` (made from
an earlier source revision than the Home's). When a release stops serving it, the Home starts a
task to update it; the person can also start one with Update in Settings, or you with
`ui.update`. In an update task:

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision`.
2. Find the clone at `<Agent home>/ui/opensteer`, branch `custom`. If it is not there, look for it
   in Agent home.
3. Run `git fetch origin`, `git update-ref refs/opensteer/upstream <sourceRevision>` and
   `git rebase <sourceRevision>` on the branch. Settle conflicts whose answer is clear.
4. Install, typecheck (`pnpm --filter @opensteer/web typecheck`) and build as in step 3 above. The
   Home refuses a build made from source it no longer serves: publishing the earlier build again
   does not update it.
5. Publish as in step 4 above, from the update task or a task it delegates to: the new build keeps
   the agent connections behind the one it replaces.

When you cannot finish (you cannot find the source, or the build does not pass) or a choice is the
person's (a conflict in a screen they customized), ask them with `ask_person` instead of guessing
or stopping: it reaches them in Needs you. Until you publish, they keep what they have.

The web interface uses plugins: call a plugin's declared tools with the `plugins.call` RPC
(`callPluginTool` in `packages/client`) and embed a plugin's page with `plugins.page.view`, which
returns the page's path for an iframe. Both act as the signed-in person. A call answers
`{ version, result }`: `result.status` is `completed` with the tool's `value`, or `refused`,
`failed`, `unknown` (it may have taken effect: read before trying again) or `pending` with a
`reason` (a refusal's `code` too).

## Settings (`<Agent home>/settings.json`)

Live-watched keys:

- `taskTitleInstructions`: optional task-naming style guidance (max 2,000 chars); output format and data fencing remain enforced.
- `backgroundModels`: model overrides for background work.

Longer instructions live as Markdown files in `<Agent home>/`: `AGENTS.md`, `memory/prompts/light.md`, `memory/prompts/nightly.md`, and `skills/<name>/SKILL.md`.

## Optional Task Working Directory (`folder`)

Tasks run in `<Agent home>` by default. Pass `folder` only when a task should run in a specific directory on disk:

- Relative path → auto-created inside `<Agent home>`.
- Absolute path outside `<Agent home>` → must exist (requires person confirmation in composer, or `full-access` for agent tools).
- Opensteer loads `<Agent home>/AGENTS.md` plus `<folder>/AGENTS.md` when present.
- Available on `opensteer_task_delegate`, `opensteer_task_create`, `opensteer.tasks.draft({ folder?, text?, taskId? })`, and `opensteer.tasks.create` (relative only).
