# Customizing Opensteer

Customize Opensteer through `<Agent home>` files and Programmable Apps rather than editing Opensteer's source code unless asked to develop Opensteer itself.

## Themes (`<Agent home>/themes/<id>.json`)

Save a JSON file at `<Agent home>/themes/<id>.json` and set `"theme": "<id>"` in `<Agent home>/settings.json`. Palette and token changes apply live; custom `css` requires the person to enable it per revision in **Settings → General → Appearance**.

- **ID:** `^[a-z0-9][a-z0-9_-]{0,63}$` (disallowed: `default`, `stock`, `system`, `light`, `dark`).
- **Fields:** `name` (required), `appearance` (`"dark"` | `"light"`), `canvas` (hex), `accent` (hex), `tokens` (optional map), `css` (optional, max 48 KB).
  - Setting `canvas` and `accent` automatically derives the full palette and `--os-*` iframe tokens.
  - Allowed `tokens` keys: `bg`, `surface`, `surface-elevated`, `surface-raised`, `surface-hover`, `surface-code`, `text`, `text-soft`, `muted`, `muted-dim`, `ember`, `ember-bright`, `ink-on-ember`, `green`, `amber`, `red`, `blue`, `line`, `line-strong`, `line-hover`, `bubble-fill`, `font-sans`, `font-display`, `font-mono`, `radius-xs`, `radius-sm`, `radius-md`, `radius-lg`.
  - CSS cannot load external resources (`@import`, `image-set()`, `src()`, CSS backslash escapes, and `url()` outside `data:` / `#id` are rejected).
  - Stable `[data-slot="..."]` hooks: `app-shell`, `sidebar`, `sidebar-task`, `home`, `conversation-header`, `transcript`, `message-user`, `message-assistant`, `user-bubble`, `composer`, `composer-input`, `settings`, `dialog`, `popover`, `toast`.
- **Reset / escape hatches:** remove `"theme"` (or set `null`) in `settings.json`, use **Settings → General → Appearance**, press `Cmd+Option+Shift+T` / `Ctrl+Alt+Shift+T`, or open `/?safe-mode=1`.

## Settings (`<Agent home>/settings.json`)

Live-watched keys:

- `theme`: active theme ID or `null`.
- `taskTitleInstructions`: optional task-naming style guidance (max 2,000 chars); output format and data fencing remain enforced.
- `backgroundModels`: model overrides for background work.

Longer instructions live as Markdown files in `<Agent home>/`: `AGENTS.md`, `memory/prompts/light.md`, `memory/prompts/nightly.md`, and `skills/<name>/SKILL.md`.

## Custom Home & Sidebar UI

Publish a static Programmable App (`app_publish` with `static: true`, see `references/apps.md`); the person can bind it to `home` or `sidebar` under **Apps**.

## Optional Task Working Directory (`folder`)

Tasks run in `<Agent home>` by default. Pass `folder` only when a task should run in a specific directory on disk:

- Relative path → auto-created inside `<Agent home>`.
- Absolute path outside `<Agent home>` → must exist (requires person confirmation in composer, or `full-access` for agent tools).
- Opensteer loads `<Agent home>/AGENTS.md` plus `<folder>/AGENTS.md` when present.
- Available on `opensteer_task_delegate`, `opensteer_task_create`, `opensteer.tasks.draft({ folder?, text?, taskId? })`, and `opensteer.tasks.create` (relative only).
