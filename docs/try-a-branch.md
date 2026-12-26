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

## Host on a second Home

Use Docker with Buildx and recent Compose on a separate development computer. A Docker
daemon can control its machine. Keep it away from the real Home and its secrets.

```sh
node scripts/try.mjs host
```

Only the committed tree goes to the builder. The Host and PostgreSQL start with
fresh data, no network, no devices and no mounts from the real Home. The
terminal prints a private setup link for a loopback connection through Docker.
Use a separate browser profile with no real accounts. The browser can go online
even though the containers cannot. Press Ctrl+C or use the printed
`node scripts/try.mjs host back TRIAL_ID` to remove the containers and volumes.
Docker retains its build cache. Your real Home keeps taking official updates.

For a database change, use `node scripts/try.mjs host check /path/to/database.dump`
with a trusted PostgreSQL custom-format dump outside the checkout. Prefer synthetic
data. Even an offline copy can reveal secrets to the candidate. This restores
into fresh volumes, runs the updater's migration check alone and removes the
copy. It never serves the copied data, connects a Runner or starts copied jobs.
