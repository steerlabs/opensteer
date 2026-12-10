# Settings and task folders

## Settings (`<Agent home>/settings.json`)

Live-watched keys:

- `taskTitleInstructions`: optional task-naming style guidance (max 2,000 chars); output format and data fencing remain enforced.
- `backgroundModels`: model overrides for background work.

Longer instructions live as Markdown files in `<Agent home>/`: `AGENTS.md`, `memory/prompts/light.md`, `memory/prompts/nightly.md`, and `skills/<name>/SKILL.md`.

## Task folder (`folder`)

Tasks run in `<Agent home>` by default. Pass `folder` only when a task should run in a specific directory on disk:

- Relative path → auto-created inside `<Agent home>`.
- Absolute path outside `<Agent home>` → must exist (requires person confirmation in composer, or `full-access` for agent tools).
- Opensteer loads `<Agent home>/AGENTS.md` plus `<folder>/AGENTS.md` when present.
- Available on `opensteer_task_delegate`, `opensteer_task_create`, `opensteer.tasks.draft({ folder?, text?, taskId? })`, and `opensteer.tasks.create` (relative only).
