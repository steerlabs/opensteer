# Plugins and your own UI

Opensteer is a thin platform. The Home holds the person's things and decides authority in one
place; everything else — Opensteer's own UI, apps, plugins, servers on a computer — is code that
calls it. This document is the target of the overhaul that merges apps, local servers and plugins
into one concept, and lets an agent replace Opensteer's UI on web, desktop and mobile. Admission
still resolves in the one authority module (`packages/database/src/resource-access.ts`), and
changes to the Home still go through the command door (`apps/host/src/commands/dispatch.ts`).

## Principles

1. **Everything is code; every piece of code is a caller with a grant; there is one door.**
   Nothing is decided by a feature-specific gate or a person-only approval tap. Authority is
   ownership ∩ grant ∩ mode ∩ device switch ∩ target approval, in
   `packages/database/src/resource-access.ts`. A mode that asks (Auto, Supervised) asks; that is
   the mode, not a feature gate.
2. **Escape hatches instead of approvals.** Reset, safe mode, rollback, revoke and Disconnect are
   always available to the person. Nothing has to be approved up front.
3. **The UI is source code, not configuration.** There are no theme files, CSS hooks or bindable
   slots. To change the UI, an agent changes its source and publishes a build.
4. **The UI is the person's hands.** It holds the person's session, so publishing one needs
   authority equal to the person's on the Home. It never gets powers the Home does not have
   (the Opensteer account, the desktop's device setup, passwords, data reset).
5. **The UI gets outside data through plugins.** It is served with the Home's CSP
   (`connect-src 'self' ws: wss:`, `frame-src 'self' https: http://*.localhost:*`), which does not
   keep it from reaching other hosts over WebSockets, frames or navigation. Plugins are the way
   outside data is meant to reach it: they hold their own grant and their own network.

## Your own UI

### Source

The Home reports the exact commit it was built from (`sourceRevision`, the release's
`OPENSTEER_SOURCE_REVISION`; in development, the checkout's `HEAD`) and its `hostApiVersion`.
The repository is public. An agent customizes the UI by cloning
`https://github.com/steerlabs/opensteer` at that commit into Agent home (for example
`<Agent home>/ui/opensteer`, branch `custom` for web and `custom-mobile` for mobile), editing
`apps/web` or `apps/mobile`, building with the repository's own build, and publishing the output.
That build writes `opensteer-interface.json` at the root of its output
(`scripts/interface-stamp.mjs`): the `interfaceEpoch` and `hostApiVersion` of the source tree, and
the upstream revision it is based on, the merge base of `HEAD` and `refs/opensteer/upstream`, which
the clone and each update set to the Home's `sourceRevision` (null when Git cannot tell).
An update (below) rebases that branch onto the Home's new `sourceRevision`, rebuilds and publishes
again. Git is the merge tool; Opensteer ships no source bundle and no UI kit. The convention is how
an update task finds the source: the Home records no source location.

### Publishing

Three commands through the door, each admitted by `admitCommand`:

- `ui.publish { platform: "web" | "mobile", path, activate?, runtimeVersions? }` stores a build from a folder in
  Agent home on the Home's own computer (default `activate: true`). For mobile, supply
  `runtimeVersions: { ios?, android? }` with at least one runtime version and publish an Expo
  export whose `metadata.json` names the corresponding bundles. A folder without
  `opensteer-interface.json` is refused (`bad_request`): build it with the repository's own build.
- `ui.activate { platform, buildId: string | null }` makes a stored build active; `null` returns to the
  stock UI. Rolling back is activating an earlier build.
- `ui.update { platform }` starts an update of the active build (see Updates) and answers with
  its task (`taskId`). While an update of that build is still at work, it answers with that task.
  When the task cannot start yet, it refuses with why and the update starts by itself once it can.

A read (`ui.get`) returns `sourceRevision`, `hostApiVersion`, and per platform the active build,
the kept builds, and the task updating the active build (`updateTaskId`, while that task is
listed). Each build says whether it is served (`compatible`) and whether it was made from
another upstream revision than the Home's, or one it could not tell (`behind`). Agents read the same through `opensteer_state` with
`area: "ui"`.
Signed-in owner clients fetch the manifest at `/v1/ui/builds/:buildId/manifest` and individual
files at `/v1/ui/builds/:buildId/files/*`.

**What an interface can do:** it runs with the person's session, so publishing or activating one
acts as the person. It can do anything the person can do in Opensteer: approve asks, create
connections and their tokens, and reach the network. That is why only a Run, or a connection with
the whole Home at Full access, may publish or activate one without asking.

**Who may publish:** the person; a Run in Full access; a connected agent holding `everything` in
Full access (a plugin's own connection included). Ask modes ask, as for any command. Anything
else reads as not found. This is the authority rule's own definition of "acts as the person on the
Home", written once in `resource-access.ts`. `ui.update` is admitted on the same terms.

**Disconnect reverts it.** Each build records the connection that published it, and the active
one the connection that activated it: the agent the door admitted, or the agent whose ask the
person approved (a Run's connection where it has one; none for the person or their own Runs). The
transaction that ends a connection also returns any web or mobile build it published or activated
to the stock interface, then tells open clients and the phone as an activation does. This happens
on Disconnect, expiry, a chat ending, and the end of a plugin's own connection with nothing after
it (the plugin disconnected or removed, its connection set to none, or its parent gone or
expired). A
plugin's new version, or a new grant or mode for it, hands its connection to a successor: that is
not a Disconnect, so its builds move to the successor and stay as they are. The builds stay
listed, so the person, or an agent at that trust level, can activate one again knowingly. A
plugin's connection can change inside the plugin engine's transaction; what that transaction
changes reaches the Host's clients once it commits, as a Host transaction's does, and never if it
rolls back.

**Storage:** builds are content-addressed blobs in the Home's data directory with one row per
build (platform, files with sha256/size/content type, the interface epoch, `hostApiVersion` and
upstream revision its `opensteer-interface.json` says it was made from, author, time; for mobile,
its runtime version and per-platform launch asset). Builds published before the stamp keep what
was recorded for them: the first epoch, at the `hostApiVersion` of the Home that took them, from
an unknown revision. The last ten builds per platform and the active one are kept.

**Compatibility:** a build is served only while it was made from source of the Home's
`interfaceEpoch` and its `hostApiVersion` is from `minimumHostApiVersion` to the Home's own
`hostApiVersion` (all in `packages/deployment-authority/src/authority.ts`): a build from a later
Opensteer than the Home is not served either. `minimumHostApiVersion` is the oldest apps the
Home still answers; a release adds one to `interfaceEpoch` for a big redesign or a security fix in
the interface, and leaves it for an ordinary release, whatever its wire changes. Otherwise the
stock UI is served and the person and agent are told the build is no longer served; publishing
or activating such a build is refused (`bad_request`), so an earlier build published again does
not pass for an updated one. A wire change can never leave a broken UI. Builds from before
interface updates are in the first epoch.

### Updates

An ordinary Home update never changes a custom interface: the build stays served, and once the
Home's `sourceRevision` differs from the revision the build was made from (or that revision is
unknown, or the Home's own is), Settings → Interface (web and mobile) says it was built for an
earlier Opensteer and offers **Update** (`ui.update`), as it does for a build no longer served.
Agents
see the same in `ui.get` and `opensteer_state`.

The Home starts the update itself, asking no one first, when the active build needs one for a
reason a rebuild fixes: a new interface epoch, `minimumHostApiVersion` past the build, or, for
each OS the active mobile build was made for, phones of that OS that most recently reported
another runtime version (the app was updated from the store). It reads this from state alone, at
startup, when a phone reports its runtime, and when a build is activated. Each cause starts at
most one update per platform (`ui_updates`, one row per platform and cause): a Home restart, or
the person stopping or marking the task Done, never starts it again; a new cause (a later epoch or
minimum, another runtime) starts a new one. Nothing starts while the stock interface is active.

An update is an ordinary task of the person's on the Home's computer, in Agent home, with the
access mode and model their new tasks get. Its first message is the Home's own (a platform
message): why it started, the build and Home facts, and the steps in "Updating" of the customize
guides: find the source (`<Agent home>/ui/opensteer`, branch `custom` or `custom-mobile`; if it is
not there, look for it in Agent home), fetch the Home's `sourceRevision` and rebase, settle the
conflicts whose answer is clear, install, typecheck and build, then publish and activate, from
the task or a task it delegates to. When it cannot finish (no source, a build that will not pass)
or a choice is the person's (a conflict in a screen they customized), it asks them with
`ask_person`, which reaches them in Needs you. It finishes quietly: its reply sends no
notification, while an ask or a failure notifies as any task's does. Only its first message is the
Home's: the inbox refuses a platform message without a source Run anywhere else. Meanwhile the
person keeps what they had (the build, or the stock interface when the build is no longer
served), and a failed update changes nothing. An update that cannot start yet (no AI account, the
Home's computer not connected, Agent home not ready) stays recorded and starts once it can; a
refusal that will not clear (any other) is recorded on the update with its message and logged,
and is not tried again.

The update keeps the replaced build's connections: a build published or activated by a Run whose
task is the update task or descends from it (a task it delegated to) carries every connection
behind the build it replaces (the one the update is for, and the one active as it publishes),
read then: those that published and activated it, and those it carried. So each of those agents'
Disconnect still reverts it. Whoever asked for the update (`ui.update`), the person or an agent,
is not recorded: an update is the Home's work. When the standard interface is back, or a
connection behind the replaced build has ended, the update publishes nothing
(`interface-connection-ended`): nothing of that connection's lands after its Disconnect. The
person can stop that task and start another. An ended connection's build was already replaced by
the stock one, which starts no update.

### Web

The Host serves the active compatible web build in place of the stock one, with the same CSP. A
build is served before sign-in, so it never holds personal data or secrets. Downloads of the Host
release (browser extensions, the Agent Phone app) always come from the stock release. Each
response comes from one build; hashed `assets/` files of the other kept builds stay servable so a
page loaded before an activation keeps loading its chunks.

The Host promises `immutable` only for bytes it controls. A stock hashed asset is
`public, max-age=31536000, immutable` and always served from the stock release, whatever a build
holds at that path: safe mode and the way back to the standard interface load it again. A
published build's files, hashed or not, are sent with `Cache-Control: no-cache` and a strong ETag
(the file's sha256 from the manifest), and an `If-None-Match` that matches is answered `304`. The
browser keeps them but asks on each use, so a name a build reuses for other bytes never pins a
stale file, and a bundler's naming needs no rule. The cost is one conditional request per file a
page loads (about 26 for the first screen of the stock web app). Files read by build id
(`/v1/ui/builds/:buildId/files/*`) never change under that id and stay immutable. Safe mode
(`/?safe-mode=1`) sets a session cookie that serves the stock UI; the stock UI shows, on every
page, that it stands in for a published build (in safe mode, or because the build was made for an
earlier Opensteer) and the way out. Where a gateway serves web files outside the Host (the
Linux Home's Caddy), it forwards the UI to the Host so the same rule applies everywhere.

### Desktop

The desktop main process fetches the active compatible web build of the attached Home over its
host transport, caches files by sha256, and loads it at its own origin (`app://home-ui`). The
desktop bridge marks each method as **Home** (host transport, browser views, notifications,
downloads, dictation, opening links, clipboard, folder pick) or **system** (account identity,
deployment access, device setup and enrollment, passwords and passkeys, data reset, OS grants,
USB and phones, Cloud Computer, updates, Tailscale). `assertAuthorizedRenderer` admits the custom
origin for Home methods only. The stock UI stays one menu item away (View → Standard Opensteer),
and the custom UI can open it at a path for system screens. Desktop panels (device ask, Full Disk
Access, computer use) are always stock.

### Mobile

The mobile app adds `expo-updates`. The Home is the update server for its own mobile UI: it
implements the Expo Updates protocol (v1) at an authenticated endpoint, serving a manifest for the
active build when the app's `expo-runtime-version` and platform match the build, `noUpdateAvailable`
when nothing newer applies, and the `rollBackToEmbedded` directive when the stock UI is active.
The app points expo-updates at its attached Home with
`setUpdateURLAndRequestHeadersOverride` and applies an update on next launch. The embedded stock
UI is always in the binary, expo-updates rolls back a build that crashes on launch, and activating
the stock UI from any other client reaches the phone on its next launch. A mobile UI can change
JavaScript only: native modules are fixed by the installed app, which the runtime version pins.

## One plugin concept

Apps, local servers and plugins are one thing: a **plugin**, identified by `app_<uuid>` (the id
space the engine and apps already share). The Settings → Plugins list shows every plugin; the Apps
page lists the plugins that have a page. A plugin version has one or more parts:

| Part        | What it is                                                                                                                                   | Runs                                 | Replaces                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------- |
| **Sandbox** | TypeScript built by the plugin engine: tools, SQL storage, schedules, webhooks, workflows, engine pages                                      | workerd on the Home                  | engine plugins             |
| **Pages**   | Static files: one HTML file or a folder with `index.html`                                                                                    | served by the Home's gateway         | HTML and static apps       |
| **Server**  | A program on a computer: `start` (a long-running server on `PORT`, serving pages and optionally MCP), or `launch` (an MCP server over stdio) | supervised by that computer's Runner | server apps, local servers |

A version has at most one page source (sandbox `ui/`, pages, or the server's HTTP). A server part
names its computer; it runs from its folder there, and when the folder is in Agent home on another
computer the Home ships a snapshot of it (with `PLUGIN_DATA` kept on that computer across
versions). Server tools join the plugin tool namespace as local server tools do today.

**Hosting.** Homes stay private: visitors never reach a Home or a person's computer. Sharing a
plugin always means publishing a copy to Opensteer's hosted service (`apps/hosted-apps`) with
credentials the Account issues. A pages part is served as static files from R2; an HTTP server part
runs on its own Fly Machine (Railpack/Dockerfile build, encrypted environment, optional saved
`/data`). A deploy records the plugin version it came from. Share links are issued and revoked by
the hosted service only.

**No approvals to run code.** Installing, publishing, starting and placing a server part are
commands admitted by the authority rule. Placing a server on a computer needs what a shell there
needs: that computer in the caller's grant (`device` or `everything`) and an effective mode of
Full access (ask modes ask). The launch-digest approval, the Full-access-Run-only server gate and
per-version API approval are removed. Secrets and account links stay the person's input.

**A plugin acts through its own connection.** A plugin that should use Opensteer holds a
connection, the same principal a connected agent or a chat is: a grant, a mode ceiling, a
revocation, listed under Connected agents and ended by Disconnect. Whoever publishes the plugin
sets its grant, never wider than their own, and a connection-published plugin's connection is in
its publisher's Disconnect set. No credential leaves the Home: the page bridge
(`window.opensteer.home.tools`) calls the connected-agent tools server-side as the plugin's
connection, so reads are filtered by its grant and changes go through `dispatchCommand`. The
page SDK's typed methods use the same Home tools.

**The UI can use plugins.** An owner session can call a plugin's tools (`plugins.call`) and embed
its page. The page can use private storage and call its own plugin's tools (`window.opensteer.tools.call`)
through that same owner path without a connection. Both give one result, a read and a write alike
(`plugins.call` puts it in `result`, beside the `version` that answered): `{ status: "completed",
value }` with the tool's value; `refused` (with its `code`) or `failed` with a `reason`; `unknown`
with a `reason` when it may have taken effect (never retried: read before acting again); or
`pending` while it runs or waits for the person (call again with the same idempotency key). Plugin
code's `ctx.opensteer.tools.call` gives the same result. That is how a custom UI shows other agents' threads (a T3 Code plugin with a server part
on the Mac reading T3's local API, a Grok plugin, and so on).

A plugin page reads connections through `window.opensteer.connections.list()` and pages through
their operations with `connections.activity(id, { before })`. These are Home tool reads (`opensteer_state`,
area `connections`) through the plugin's connection, admitted like every other Home state read. A whole-Home grant reads the directory and admits the page's
`connections` subscription in every mode. Selected connections read their own record and
activity. The person's own Runs and automation programs read the directory in every mode. The
custom Opensteer UI uses the owner session for these reads.

## What is removed

- Theme files and their watcher, `ui.theme.set`, CSS approval, Appearance settings, the
  `data-slot` hooks, `ui-themes-v1`, `agent_home_settings.ui_theme*`.
- `ui_surfaces`, `apps.surface.*`, Use as Home / Sidebar, the custom Home and Sidebar frames.
- `apps.api.grant` / `apps.api.revoke` and API-access tiers; the Local server launch approval.
- The separate app, local-server and plugin agent tools, folded into the plugin tools.

The stock frame tokens (`--os-*`) and the `opensteer:theme` event stay: the UI that embeds a page
sends them.

## Migration

Nothing is wiped: existing data moves forward by migration. Apps, their versions, KV, share links, servers, hosted
deployments, tab references and transcript cards become plugin records; local servers become
plugins with a server part, keeping their secrets, `PLUGIN_DATA` and grant targets; connections'
grants that name a local server name its plugin. `hostApiVersion` and `minimumHostApiVersion` move
together and the personal-wire baseline is re-recorded in the same commit.
