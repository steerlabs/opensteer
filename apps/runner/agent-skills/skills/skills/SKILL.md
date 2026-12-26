---
name: skills
description: Maintain standing instructions, skills, scripts and settings.json in Agent home when preferences change or repeated work needs a reusable procedure.
---

# Durable instructions and skills

Agent home is on the Home computer; edit it with ordinary file tools, over `ssh` from a task on another computer. Facts about the person belong to opensteer:memory; this skill covers how work is done. Read [durable context](references/durable-context.md) for what goes where, including the one secret that may be kept.

## Skills

A skill is `skills/<name>/SKILL.md` in Agent home, with references and helper scripts beside it. The name is lowercase and hyphenated and matches its directory. It starts with YAML frontmatter; the `description` is all a Run sees until it opens the skill:

```markdown
---
name: compare-offers
description: Compare current offers against the saved requirements, including total cost and availability.
---
```

- Runs discover skills at Run start, so a skill written during this Run is used by reading it directly.
- Agent home skills are discovered only by Runs on the Home computer; a Run elsewhere reads them in Agent home over `ssh`.
- Loose skills have bare names; plugin skills are `plugin:skill`, such as `opensteer:browser`, and the `opensteer` namespace is reserved. Two plugins may export the same local name under their own namespaces.
- Resource grants do not enable skills.

## Settings

`settings.json` in Agent home is read as it changes. `taskTitleInstructions` is style guidance for naming tasks, at most 2,000 characters; the title's format stays Opensteer's. `backgroundModels` says what names new tasks, changed only when the person asks: `naming` is a list of `{ "engine", "model"?, "account"?, "effort"? }` tried in order before Opensteer's own, and `excludedAccounts` keeps AI accounts out of it; after the main computer changed, an account named there means the one that took its place there. Strict JSON with only these keys; while it is invalid the last valid settings stay in use, and your next Run says why.

## What files can't do

Files grant no access and keep no process alive: access comes from Requests, recurring work from opensteer:automations, and service tools, pages and local servers from plugins published with `opensteer_plugin_publish` (opensteer:plugins; a device's server: opensteer:devices).
