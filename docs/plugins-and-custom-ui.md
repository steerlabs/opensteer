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
   slots. To change the web UI, an agent changes its source and publishes a build. The phone's
   frame is native and fixed: a phone interface names the plugin tool whose tree of native
   elements is the sidebar's body, and brings its own web screens, which are code.
4. **Plugins are data; the interface is looks.** A plugin brings tools (and may bring a page of
   its own); the interface on each device calls them as the person and draws them. An interface
   change is done on a platform when it is published there.
5. **The UI is the person's hands.** It holds the person's session, so publishing one needs
   authority equal to the person's on the Home. On the desktop it is the app: it is given what
   Opensteer's own UI is given there, including Settings, updates, the account and device
   setup. That holds because every Home a desktop attaches is the person's own.
6. **The UI gets outside data through plugins.** It is served with the Home's CSP
   (`connect-src 'self' ws: wss:`, `frame-src 'self' https: http://*.localhost:*`), which does not
   keep it from reaching other hosts over WebSockets, frames or navigation. Plugins are the way
   outside data is meant to reach it: they hold their own grant and their own network.

## Your own UI

### Source

The Home reports the exact commit it was built from (`sourceRevision`, the release's
`OPENSTEER_SOURCE_REVISION`; in development, the checkout's `HEAD`) and its `hostApiVersion`.
The repository is public. An agent customizes the web UI by cloning
`https://github.com/steerlabs/opensteer` at that commit into Agent home (for example
`<Agent home>/ui/opensteer`, branch `custom`), editing `apps/web`, building with the repository's
own build, and publishing the output. A phone interface is not built from this source (Mobile,
below).
That build writes `opensteer-interface.json` at the root of its output
(`scripts/interface-stamp.mjs`): the `interfaceEpoch` and `hostApiVersion` of the source tree, and
the upstream revision it is based on, the merge base of `HEAD` and `refs/opensteer/upstream`, which
the clone and each update set to the Home's `sourceRevision` (null when Git cannot tell).
An update (below) rebases that branch onto the Home's new `sourceRevision`, rebuilds and publishes
again. Git is the merge tool; Opensteer ships no source bundle and no UI kit. The convention is how
an update task finds the source: the Home records no source location.

### Publishing

Three commands through the door, each admitted by `admitCommand`:

- `ui.publish { platform: "web" | "mobile", path, activate? }` stores a build from a folder in
  Agent home on the Home's own computer (default `activate: true`). A web folder without
  `opensteer-interface.json` is refused (`bad_request`): build it with the repository's own build.
  A mobile folder holds `layout.json` and, optionally, the interface's screens (Mobile, below);
  it is validated as it is published, and each refusal says what to change.
- `ui.activate { platform, buildId: string | null }` makes a stored build active; `null` returns to the
  stock UI. Rolling back is activating an earlier build.
- `ui.update { platform: "web" }` starts an update of the active web build (see Updates) and answers with
  its task (`taskId`). While an update of that build is still at work, it answers with that task.
  When the task cannot start yet, it refuses with why and the update starts by itself once it can.

A read (`ui.get`) returns `sourceRevision`, `hostApiVersion`, and per platform the active build,
the kept builds, and the task updating the active web build (`updateTaskId`, while that task is
listed); for mobile, the active `layout` the phone draws and `screens: true` when it brings
screens. Each build says whether it is served (`compatible`) and whether it was made from
another upstream revision than the Home's, or one it could not tell (`behind`). Agents read the same through `opensteer_state` with
`area: "ui"`.
Signed-in owner clients fetch the manifest at `/v1/ui/builds/:buildId/manifest` and individual
files at `/v1/ui/builds/:buildId/files/*`.

**What an interface can do:** it runs with the person's session (a phone interface's screens as
the person, through their own bridge), so publishing or activating one acts as the person. It can do anything the person can do in Opensteer: approve asks, create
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
its layout and its screens, stored as a plugin's static pages are). Builds published before the stamp keep what
was recorded for them: the first epoch, at the `hostApiVersion` of the Home that took them, from
an unknown revision. The last ten builds per platform and the active one are kept.

**Compatibility:** a mobile build is served while its layout's version is one the Home reads
(`phoneLayoutVersions`), whatever Opensteer took it. A web build is served only while it was made from source of the Home's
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

Only a web build is made from Opensteer's source, so only it has updates. An ordinary Home update
never changes a custom interface: the build stays served, and once the
Home's `sourceRevision` differs from the revision the build was made from (or that revision is
unknown, or the Home's own is), Settings → Interface says it was built for an
earlier Opensteer and offers **Update** (`ui.update`), as it does for a build no longer served.
Agents
see the same in `ui.get` and `opensteer_state`.

The Home starts the update itself, asking no one first, when the active build needs one for a
reason a rebuild fixes: a new interface epoch, or `minimumHostApiVersion` past the build. It reads
this from state alone, at startup and when a build is activated. Each cause starts at most one
update (`ui_updates`, one row per cause): a Home restart, or the person stopping or marking the
task Done, never starts it again; a new cause (a later epoch or minimum) starts a new one. Nothing starts while the stock interface is active.

An update is an ordinary task of the person's on the Home's computer, in Agent home, with the
access mode and model their new tasks get. Its first message is the Home's own (a platform
message): why it started, the build and Home facts, and the steps in "Updating" of the interface
skill's web reference: find the source (`<Agent home>/ui/opensteer`, branch `custom`; if it is not there, look
for it in Agent home), fetch the Home's `sourceRevision` and rebase, settle the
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
host transport, caches files by sha256, and loads it at its own origin (`app://home-ui-<Home>`).
That build is given the whole desktop bridge, as the stock UI is: the same source runs at either
origin and never asks which it is, so Settings, this app's updates, the account, places, device
setup, phones over USB and Passwords work in a published build as they do in the stock one. A
build's Host traffic reaches only its own Home, it joins or removes this computer as a device
only there, and it loses the bridge the moment it stops being the build served for the attached
Home.

What does not depend on the build:

- **The way in.** While the selected Home is behind sign-in, a move, device setup or removal,
  the window shows the stock UI (`homeUiSystemUiRequired`), so a build can never stand between
  the person and their Home.
- **The way back.** View → Standard Opensteer shows the stock UI for that Home on that computer,
  and View → Reload Opensteer loads what is current. A build can offer the stock UI itself
  (`openStandardUi`), which holds until the window attaches again.
- **What the app itself guards.** Erasing another account's Opensteer from this Mac is planned
  and carried out in main: it is possible only while this Mac holds another account's Opensteer,
  a state in which the window shows the stock UI, and it asks for Touch ID where the Mac can
  prompt (see [known limits](known-limits.md)).
- **What no UI holds.** Saved logins and cards stay in the Passwords helper, which has its own
  window; a UI opens it and reads its status, never a saved value. Desktop panels (device ask,
  Full Disk Access, computer use) are always stock, and the page autofill panel's channels are
  its own.

This rests on one fact: every Home a desktop attaches is the person's own. The account lists
only its own Homes, each proved by its own key; a place is never attached by address where an
account service exists. A Home someone else runs would bring a build they published, so
attaching one needs a decision first about whether its build is shown.

### Mobile

The phone's frame is native and fixed: the sidebar's header (brand, Agents, Search, New task) and
its account footer, navigation and back swipe, sign-in, the Home screen, tasks, the thread and
composer, the live browser, Needs you and Settings. The header and footer are the escape hatch: the
account footer always leads to Settings → Interface and the standard interface. A phone interface
(`packages/protocol/src/phone-layout.ts`) changes two things inside that frame.

**The sidebar.** `layout.json` (version 2) names one surface, `sidebar`: a read tool of one of the
owner's plugins. Its value, `{ tree }`, is the sidebar's body, a tree of elements the phone draws
with its own native components (`packages/protocol/src/phone-tree.ts`). No code reaches the phone;
the freedom is the element kit: layout (`View`, `Text`, `Pressable`, `Icon`, with a bounded subset
of React Native style, the phone's own color tokens and type roles, and a closed set of icons),
the sidebar's own `Section` head and `Row`, and the phone's own blocks (`Tabs`, `NeedsYou`, `Tasks`
with `exclude`, `Done`, and `Task` for one live task row). The standard sidebar is exactly
`Tabs`, `NeedsYou`, `Tasks`, `Done`, drawn by the same block components, so there is one
implementation of each whether it comes from the standard order or a tree. A press or a menu item
(the platform's own menu) does one of five things: open a task, one of the interface's screens,
the tree's own plugin's page at a path, or an `https` link in the system's browser, or call a tool
of the tree's own plugin as the person, after a native form when it names one. While that call
runs the control is busy; `completed` reads the tree again, `refused` and `failed` say why
quietly, `unknown` says it may have happened and reads again, and `pending` shows nothing more,
since Needs you carries what waits on the person. A tree can name no other plugin, so it brings
no new authority: the person's own session already calls their plugins, and the tree's plugin's
own page already calls its tools through the owner path.

Trees are untrusted data, read by one function, `readPhoneTree`, which the phone draws from and
the Home checks with. It is tolerant as a browser is with markup: an unknown element, prop, style,
color, icon or action is left out and the rest drawn, an element missing what it requires is left
out whole, and each thing left out adds one line to `dropped` saying where and why. Its work is
bounded (`phoneTreeMaxBytes`, `phoneTreeElementsMax`, `phoneTreeDepthMax` and the others it
exports) whatever the value holds. The phone ignores `dropped`.

The phone calls the tool as the person with `plugins.call { readOnly: true }`, which the Home
refuses before it runs unless the tool is a read of a plugin that is on, and waits 15 seconds. It
reads the tree when first shown, again on the plugin's own data notice (`ctx.opensteer.changed()`,
and after a reconnect, when one may have been missed), when the plugin itself changes (turned Off
or On, removed, a new version: the Home's notice names it in `pluginIds`), on pull to refresh,
when the sidebar opens with a tree older than 30 seconds, and after one of the tree's own tool
actions settles, keeping the last tree meanwhile and while the Home cannot be reached. Nothing
reads on a timer, so a Home whose parts sleep when idle stays asleep. When the tool cannot be read
(the plugin Off or gone, not a read, a failure, a timeout, a value with no `tree`), the phone draws
the standard sidebar with one quiet line saying why, so the person never loses their tasks. With
the standard interface there is nothing to read. Only the sidebar is a surface: the Home screen
stays native, since a page in its place would have to share it with the composer and the task
list; a later surface is another key beside `sidebar`.

**Publishing a phone interface** validates `layout.json` against the version-2 schema, checks the
plugin is the owner's, and calls the sidebar tool once as the owner, as a read. It refuses, saying
exactly what to change, when that call does not complete, its value has no `tree`, or the reader
leaves anything out (the `dropped` lines, bounded). That is how the authoring agent learns its
tree is wrong without seeing a phone. A tree read later is not checked again: the phone draws what
fits.

**Screens.** The rest of the folder is the interface's own web screens: static files with
`index.html`, stored and bounded as a plugin's static pages are (500 files, 20 MiB). They are
served by the plugin page gateway as a page of their own whose id is derived from the build
(`phoneScreensAppId`): one-use ticket, the build's own origin and storage (shared with no plugin
page and no other build), a sealed view cookie and bridge token, all bound to that id. Only the
active build's screens are served: activating another build, the standard interface, or a
Disconnect that reverts it ends the build's tickets, cookies, bridge tokens and open streams at
once (`UiBuildService.onScreensRevoked`, the same revocation as a plugin's page), and so does a
failed read of which build is active. Each time a build is made active is a generation of its
page (`ui_builds.activations`), so a build made active again serves none of the sessions of the
time before. A Disconnect reverts inside a personal mutation, whose settings notice is what makes
the Home read again; `publishEndedConnections` refuses to revert one outside it. The phone opens
a screen in the same `AppFrame` as any app, under a native header with back swipe; one that fails
to load says so quietly, with the header's way back. A screen's bridge
(`apps/host/src/ui/phone-screens-bridge.ts`) has only `plugins.call` as the person, with its
result (`unknown` is never retried), and each plugin's data notices (`plugins.onChanged`); no
storage, connection or Home tools. A screen can open another screen, a plugin's page at a path,
a task, a link (in the system's browser, as a tree's own link; a layout's page stands in no conversation), or close itself; a plugin's page opened from the layout can't open the screens. No credential is in the web view. A Home with no separate
address for pages (a networked Home without an app host suffix) refuses screens at publish, and a
tree's page action there says it can't open. A networked Home's pages and screens are at
`https://<key>.<suffix>` at the port `OPENSTEER_CANONICAL_ORIGIN` names (none for 443), so
whatever puts the Home at that port and name must put `*.<suffix>` there too, reachable from the
phone with a certificate it trusts.

**One Home at a time.** The interface is read with `ui.get` through the signed-in Home's own
client and again on its settings notice, so a change applies live; every sidebar and screen call
goes through that Home, and a screen's origin belongs to that Home and that build, so nothing
carries over when the phone signs in to another. Settings → Interface on the phone shows what is active, or why the standard
interface shows (a layout version the Home or the app does not read), and offers the standard
interface.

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
its page; a phone interface's sidebar and screens call them the same way. The page can use private storage and call its own plugin's tools (`window.opensteer.tools.call`)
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
