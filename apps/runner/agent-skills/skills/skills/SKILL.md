---
name: skills
description: Maintain standing instructions, skills and scripts in Agent home when preferences change or repeated work needs a reusable procedure.
---

# Durable instructions and skills

Agent home is on the Home computer; edit it with ordinary file tools (over `ssh` from a task on another computer). Facts about the person belong in memory (`opensteer:memory`); this skill covers how work is done.

- **AGENTS.md:** confirmed standing rules, where `opensteer:memory` says, linking procedures rather than copying them.
- **Skills:** repeatable procedures that need judgment, in `skills/<name>/SKILL.md` with references beside it.
- **Scripts:** repeated parsing, calculations or API work, as ordinary code.
- **Task state:** changing progress and observations, kept apart from standing instructions.

The Runner discovers skills at Run start, so a skill written during this Run is used by reading it directly. Plugin skills are invoked as `plugin:skill` (such as `opensteer:browser`); the `opensteer` namespace is reserved.

Credentials and capability tokens stay out of these files; app and website passwords stay in the secure sign-in UI. The one exception is a phone's screen-lock PIN the person explicitly asks you to remember; see [durable context](references/durable-context.md).

Files grant no access and keep no process alive: resources need access Requests, and recurring work needs `opensteer:automations`. Service tools become a sandboxed plugin (`opensteer:plugins`); a local MCP server, such as one for a device, is registered with `local_server_add` (`opensteer:devices`). Repeated, well-understood work can go to a delegated task with a message naming its skill.

- Read [durable context](references/durable-context.md) when choosing where a correction, fact or task state belongs.
- Read [skills](references/skills.md) when authoring procedures.
- Read [verification](references/verification.md) when checking helpers and edited files.
