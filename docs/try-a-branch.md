# Try a branch

Run these commands from the root of a clean, committed checkout with Node 24.
Use a trusted checkout and builder. A trial skips the release checks.

## Web and desktop on your Home

Use the [interface checkout](../apps/runner/agent-skills/skills/interface/references/web.md)
in Agent home at `ui/opensteer` or one of its worktrees. Merge the Home's
`sourceRevision` and keep your commit there. Install once with
`pnpm install --frozen-lockfile`, and again when dependencies change.

In a script with Opensteer's existing MCP environment and permission to publish, run

```sh
node scripts/try.mjs web
```

Choose **Use this interface** on the request. It runs as you, with access to your
session. The command prints `node scripts/try.mjs web back BUILD_ID` to request
the exact previous selection. Confirm again. If someone else switched, use
Settings → General → Interface. Open `/?safe-mode=1` for Standard in a browser.

An agent with native tools alone can pass the Home revision and optional source build
ID to the same command. Send the printed JSON to `opensteer_command` and follow the
[confirmation steps](../apps/runner/agent-skills/skills/interface/SKILL.md).
Leave the output directory in place until publication settles. If publication
needs approval, read the request result before asking to switch. Never replay an
uncertain result. To undo, request `ui.activate` with the published build's
`replaces` as `buildId` and its ID as `expectedActiveBuildId`.

This builds the web app with Vite, skipping type checks, source maps and the
extension rebuild. Use the full build for extension changes. An official Home
update still [merges your interface](plugins-and-custom-ui.md#updates).
