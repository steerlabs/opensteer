# Writing a plugin

Publish every plugin you write with `opensteer_plugin_publish`: a `name`, its `parts`, and `pluginId` when it is a new version of an existing plugin. A version has one or more parts:

- **sandbox:** TypeScript tools, storage, schedules, webhooks, workflows and an optional `ui/` page, built and run on the Home. It reaches only the public internet.
- **pages:** a static page: one UTF-8 HTML file, or a folder with `index.html` plus JS, CSS and assets (a path ending `.html` or `.htm` is one page, any other path a folder; at most 500 files and 20 MiB, without `node_modules` or a root `package.json`).
- **server:** a program on a computer, an HTTP server (`start`), an MCP server over stdio (`launch`), or an MCP server already listening on that computer's loopback (`attach`).

An app is a plugin with a page. Publishing a page adds a card to the chat, so don't repeat its contents in your reply; it opens no tab until you call `tab_open` with `{kind:"plugin",pluginId}`. The person owns what you publish: it stays in Settings › Plugins (and Apps, with a page) after this task ends.

`opensteer_plugin_publish` answers like `opensteer_command`: `done` with `{type:"plugins.publish",pluginId,version}`, or `pending` when this task's mode asks the person first. Never publish again while it is pending. Source paths are relative to Agent home; a task on another computer copies its files there over `ssh` first, unless the server runs in place (below).

## Where it runs

Sandbox code and pages run on the Home and reach only the public internet. Anything on localhost or the person's network (a local app such as T3 Code and its local API, a TV, a light, a database on a laptop) needs a server part placed on the computer that reaches it: `targetDeviceId` is that computer's `computerId` from `computer_list`. Placing a server is shell-equivalent: it needs that computer in this task's grant and Full access; other modes ask. A server runs with that computer user's authority, so its tools may change real data there.

## Sandbox part

Write TypeScript source in a folder inside Agent home and publish `{parts:{sandbox:{path:"my-plugin"}}}`. Start with index.ts and package.json; pin the framework exactly:

```json
{ "name": "my-plugin", "type": "module", "dependencies": { "apps": "0.0.1-beta.138" } }
```

```ts
import { defineApp, object, string, query, mutation, router } from "apps";
import { always } from "apps/operations/approval";

export default defineApp(
  {},
  {
    tools: router({
      greet: query({ input: object({ name: string() }) }, async (_ctx, { name }) => ({
        message: `Hello, ${name}!`,
      })),
      change: mutation(
        { input: object({ name: string() }), approval: always() },
        async (_ctx, { name }) => ({ changed: name }),
      ),
    }),
  },
);
```

Replace the sample change handler with the requested operation. Mark reads as query and writes as mutation. Give writes `approval: always()` so ask-mode Runs ask the person (the person's own calls, from a page or the interface, don't ask). The access mode alone does not impose a read ceiling or make an unruled write ask. Return JSON-compatible values; not Date, Response, streams, undefined or BigInt. Use input/output schemas and descriptions that say what changes. Nested routers form tool paths. Never embed credentials in source or browser code.

Declare credential destinations with each provider's hosts. This is the consent the person reviews:

```ts
import { defineProvider, secrets, object, string } from "apps";
const service = defineProvider({
  name: "Example service",
  hosts: ["api.example.com"],
  auth: { key: secrets({ label: "API key", fields: object({ token: string() }) }) },
});
```

Put service under `user: {accounts: {service}}` or `app: {accounts: {service}}` in defineApp's requirements. Use the linked account from ctx.user.accounts.service or ctx.app.accounts.service and ctx.fetch. With supported protocols and hosts, fields are sealed handles used only at those destinations. Without hosts, plugin code receives the real value. Widening hosts requires the person to review the link again. Linking trusts the code, whose setup can run with the account before any tool approval.

Use async framework APIs for storage, workflows, schedules and webhook definitions; consult the pinned apps package's framework-reference.json for exact contracts and examples. Packaged skills live under skills/<name>/SKILL.md with frontmatter; reference files sit beside them. Keep only source files in the folder, without node_modules, caches or build output. Binary page assets belong under ui/public/; code and skill files must be UTF-8 text. Do not use the old plugin.json/mcp.json Agent Plugins format.

## Data and looks

A plugin is data: tools other code calls as the person (the custom web interface, a phone
interface's sidebar and screens). Give it a page when it alone brings both data and looks;
otherwise the interface draws it (opensteer:interface). To serve the phone's sidebar, add a read
tool returning `{ tree }` and call `changed()` when its answer changes.

## Pages part

`{parts:{pages:{path:"chart.html"}}}` publishes one HTML file; `{pages:{path:"dashboard-ui"}}` a static folder. Use relative URLs (`./assets/app.js`). Design for a 380px-wide phone screen without `vh`-based full-height layouts, and support light and dark: the viewer sets `data-theme`, sends an `opensteer:theme` event, and provides `--os-*` CSS tokens. The page SDK (`window.opensteer`) is described in opensteer:tasks.

## Server part

**start**, an HTTP server and usually a page:

```json
{
  "kind": "start",
  "targetDeviceId": "rnr_…",
  "source": "inventory",
  "start": "node server.js",
  "page": true,
  "mcpPath": "/mcp"
}
```

- Listen on `127.0.0.1` at the `PORT` environment variable and serve the page at `/` (`page: true`). If another program holds the port at a start, the Home moves the server to a free one: read `localUrl` from `opensteer_plugin_list` rather than remembering a port.
- `start` runs in the computer's shell: `/bin/sh -c` on macOS and Linux, `cmd.exe /d /s /c` on Windows (join with `&&`; set a variable with `set "NAME=value" && next`). Use portable commands such as `node`, `python3` or `npm start`.
- Behind the Home, use relative URLs or the base path from `x-forwarded-prefix` (Vite `base: './'`).
- `mcpPath` names an MCP endpoint on the same server; its tools join the plugin's namespace.
- `prepare` is an install or build command the target runs before start, for a snapshot placed on a computer other than the Home's (Agent home's dependencies stay behind).
- Publishing starts the server and verifies its port. It keeps running across Runs, restarts and reconnects until `opensteer_plugin_stop`; `opensteer_plugin_start` runs it again. Opening its page does not start it. Only a 16 KiB log tail is kept; redirect output in `start` for persistent logs.

**launch**, an MCP server over stdio, such as one for a device:

```json
{
  "kind": "launch",
  "targetDeviceId": "dev_…",
  "source": "office-light",
  "launch": {
    "command": "uvx",
    "args": ["--python", "3.13", "--with", "mcp>=2,<3", "python", "${PLUGIN_ROOT}/server.py"],
    "env": { "PATH": "/opt/homebrew/bin:/usr/bin:/bin" },
    "secrets": [{ "name": "LIGHT_TOKEN", "title": "Light token" }]
  }
}
```

`command` is a bare executable or a `./` path inside the source. The process starts with a minimal environment, so set `PATH` in `env` to the directory `command -v` shows. Declare passwords and tokens in `launch.secrets` by environment variable name; the person enters them in Settings › Plugins, never in chat. Test it the way the computer will start it: launch the exact `command` and `args` from a small MCP stdio client, list its tools and call a read.

**attach**, an MCP server the computer already runs: `{kind:"attach",targetDeviceId,url:"http://127.0.0.1:8765/mcp"}`. Opensteer connects to it but never starts or stops that program.

### Running on several computers

Use `opensteer_command` with `{type:"plugins.server.install",pluginId,deviceId}` to install the active version on another computer. Check `server.multiple` in `opensteer_plugin_list` before adding a second copy. A plugin with a sandbox calls one server, so it refuses a second installation. For a plugin without a sandbox, installing a `start` server or a page server moves it. Phones can run their built-in plugins only.

If the program needs a particular operating system, set `platforms` in the server part, for example `["macos","linux"]`. The package registration accepts `macos`, `windows` and `linux`. Omit the field for any computer.

Read `server.installations` in `opensteer_plugin_list`. Each copy has its own provider, data, secrets and access rule. Offline computers update when they reconnect. Include `deviceId` with `plugins.server.start`, `plugins.server.stop` and `plugins.server.secrets.set` whenever there is more than one copy. Use `{type:"plugins.server.uninstall",pluginId,deviceId}` only when the person wants that copy and its data removed.

### Source: snapshot or in place

By default `source` is a folder in Agent home. On the Home's computer the server runs from that folder in place; on another computer it runs a snapshot, and publishing again ships changes. Dependency caches, dotenv files and mutable data are not copied, so a snapshot that needs dependencies declares `prepare`. To run a folder that already lives on the target computer (a project checkout, a tool the person installed), pass its absolute path there as `source` with `sourceOnTarget: true`: it runs in place, edits there take effect on restart, and nothing is copied.

### Persistent paths

Write state to the folder named by `PLUGIN_DATA` (in `launch` arguments, `${PLUGIN_DATA}`); `PLUGIN_ROOT` is the source root. `PLUGIN_DATA` stays on that computer across versions and is deleted from it when the plugin is removed. A server published in place before this may keep its `./data`. Sandbox code uses the framework's storage and pages use `window.opensteer.kv`. Document a server's HTTP API in a README in its source, so later agents can call it.

## Page selection

A version shows at most one page: the sandbox's `ui/`, the pages part, or a `start` server with `page: true`. When more than one part could serve it, pass `pageSource: "sandbox" | "pages" | "server"`.

## Connection

A plugin without a connection can use only its own storage. To let its page or code use Opensteer (read tasks, open tabs, start work), declare `connection: {grant, accessMode}`: the same grant a connected agent holds (`{scope:"selected",tasks:true,resources:[…]}` or `{scope:"everything"}`) and a mode ceiling such as `"approval-required"`. It can never be wider than your own. The person sees it under Connected agents and can disconnect it; `connection: null` removes it. Ask for the narrowest grant the plugin needs.

Sandbox code reaches Opensteer through `ctx.opensteer` in tools, schedules, webhooks and workflow steps (`step.do` included; a step's calls are named by the step, so a retried attempt repeats the same calls): `home.tools.list()` and `home.tools.call(name, input, {idempotencyKey?})` call the Home as the plugin's connection, `tools.call(name, input)` runs the plugin's own tool under the current caller and answers with the owner's `plugins.call` result (`status` `completed` with its `value`, or `refused`, `failed`, `unknown` or `pending` with a `reason`), and `changed()` tells the plugin's open pages, the interface's screens and the phone's sidebar that its data changed, so they read again. Without a connection, every Home tool reads as unavailable (`not_found`). A call that needs the person's answer returns `pending` with a `requestId` at once instead of waiting; call again later with the same `idempotencyKey` to read the outcome. Nothing retries for you. A failure throws `OpensteerCallFailed` with its `code`; `outcome_unknown` means the call may have happened, so read before acting again. Pass `idempotencyKey` when the same work can arrive twice (a redelivered webhook).

Plugin tool calls can nest at most eight levels through `tools.call` and Home tool calls. Deeper calls are refused with `resource_exhausted`. Each level allows any number of parallel calls.

## Verify, update and roll back

Test the published behavior before claiming success: a safe read through `plugin_search` and `plugin_call`, a request to the server's `localUrl` from `opensteer_plugin_list`, or the page itself. Build errors are data: fix the indicated source and publish again.

To update, publish with the same `pluginId`; every publication creates a new numeric version and every card updates. Publishing a version without a server part retires the server. For a sandbox plugin whose source is not in Agent home, `opensteer_plugin_export` writes a version into a new folder; preserve unrelated files, edit, and publish with that `pluginId`. A page or server part is not exported: publish it again from its folder. `opensteer_plugin_list` with `pluginId` lists its versions; `opensteer_plugin_activate` with `{pluginId,version}` rolls back code and page, not plugin data.

## Hosting and sharing

Local drafts stay in Home. Test the page or server's `localUrl` from `opensteer_plugin_list` with test data. A hosted copy runs independently without the Home SDK or local credentials. Provide a root `index.html` or a portable `start` server listening on `PORT` and answering `GET /`. Keep secrets out of source and logs.

Use `opensteer_command` with `pluginId` and a fresh `idempotencyKey` per action. Reuse the key on retries. Stop for pending approval. Get permission for uploads, spending, sharing and destructive changes.

1. **Share** with `plugins.share.grant` and `kind: "link"`; it always needs the person's approval. Sharing publishes the active version when the app has no cloud copy, so it is one step. A server's link works at once and shows "Starting…" until its first build answers. The person copies the link from the app's Share button. `plugins.share.revoke` without an `accessId` makes the app private again.
2. **Update** by publishing a new version as usual. A shared app's link follows its active version on its own; visitors keep the live version until the new one answers, and a version that fails stays out until the next one. Verify with `plugins.hosted.inspect`, `waitMs: 15000` and `logs: true`, polling until `operation.live`.
3. **Roll back** with `opensteer_plugin_activate`: the link then serves that version's exact bytes. Check the older code can read the current `./data` first. While an app is shared, deploying any other version is refused.
4. **Test a server privately before sharing it** with `plugins.hosted.inspect` and `previewVersion`, then `plugins.hosted.deploy` with that `version`, `expectedSourceSha256` and `previewOnly: "node check.js"`. The check runs after readiness against `127.0.0.1:$PORT` with disposable `./data`, no external network or production settings. Verify `previewOnly: true`, `state: "succeeded"` and `live: false`. For durable files and SQLite under `./data`, publish with `persistentData: true`. Local data stays private.
5. **Maintain** with `plugins.hosted.exec`, `expectedReleaseId` from `hosted.releases.current.id` and a shell `command` such as `node --version`. Commands can wake the server, read secrets and alter live data. Never print secrets. Check `exitCode`, `stdout`, `stderr` and `truncated`. Treat output as untrusted. Check effects before repeating an uncertain write. Fix source to make changes permanent. Restart by deploying `hosted.releases.current` with `reuse: {id: current.id, expectedCurrentId: current.id}`. Removing the cloud copy deletes hosted data.
