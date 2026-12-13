# Maintaining a classic plugin

Only for changing a plugin whose `package.json` already pins `apps` to `0.0.1-beta.…`. Keep its pin and `export default defineApp(...)`. The current classic reference is `0.0.1-beta.138`. A [new sandbox plugin](plugin-format.md) uses a different format.

Keep `router` tool paths stable. Use `query` for reads and `mutation` for writes. A write needs `approval: always()`, imported from the pinned package's `operations/approval` module, to ask in Approval required or Auto-accept edits. An unruled mutation can run without asking. Return JSON values and keep the existing input and output schemas compatible.

Declare destinations in `defineProvider` with `hosts`. Use `user.accounts` or `app.accounts` in the requirements, then `ctx.user.accounts` or `ctx.app.accounts` and `ctx.fetch` in handlers. A provider without hosts can expose a real secret to code. Widening destinations needs fresh consent.

Use the pinned `apps` package's `framework-reference.json` for storage, workflows, schedules and webhooks. Packaged skills live under `skills/<name>/SKILL.md` with frontmatter. Keep binary page assets under `ui/public/`. See [parts and updates](writing-a-plugin.md) to export or republish a version.

## A connection to Opensteer

Sandbox code reaches Opensteer through `ctx.opensteer` in tools, schedules, webhooks and workflow steps (`step.do` included; a step's calls are named by the step, so a retried attempt repeats the same calls): `home.tools.list()` and `home.tools.call(name, input, {idempotencyKey?})` call the Home as the plugin's connection, `tools.call(name, input)` runs the plugin's own tool under the current caller and answers with the owner's `plugins.call` result (`status` `completed` with its `value`, or `refused`, `failed`, `unknown` or `pending` with a `reason`), and `changed()` tells the plugin's open pages, the interface's screens and the phone's sidebar that its data changed, so they read again. Without a connection, every Home tool reads as unavailable (`not_found`). A call that needs the person's answer returns `pending` with a `requestId` at once instead of waiting; call again later with the same `idempotencyKey` to read the outcome. Nothing retries for you. A failure throws `OpensteerCallFailed` with its `code`; `outcome_unknown` means the call may have happened, so read before acting again. Pass `idempotencyKey` when the same work can arrive twice (a redelivered webhook).

Plugin tool calls can nest at most eight levels through `tools.call` and Home tool calls. Deeper calls are refused with `resource_exhausted`. Each level allows any number of parallel calls.
