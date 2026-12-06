# Customizing Opensteer

## Web interface

1. Read `opensteer_state` with `area: "ui"` for the Home's `sourceRevision`.
2. On the Home computer, clone `https://github.com/steerlabs/opensteer` into
   `<Agent home>/ui/opensteer`. Run `git switch -c custom <sourceRevision>` in the clone.
3. Edit `apps/web`. From the clone root, run `pnpm install --frozen-lockfile` and
   `pnpm --filter @opensteer/web build --outDir "$PWD/../web-dist"`.
4. Call `opensteer_command` with `type: "ui.publish"`, `platform: "web"` and
   `path: "ui/web-dist"`. Open the Home to verify it and check the active build in `opensteer_state`.
5. After a Home update, fetch and rebase the branch onto the new `sourceRevision`, then rebuild
   and publish it again.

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

A custom interface can use plugins: call a plugin's declared tools with the `plugins.call` RPC
(`callPluginTool` in `packages/client`) and embed a plugin's page with `plugins.page.view`, which
returns the page's path for an iframe. Both act as the signed-in person.

To build and publish your own phone interface, read [customize mobile](customize-mobile.md).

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
