# Plugin unification implementation plan

Verified against `feat/thin-platform` at `66ded82cb3f11b409488b4e3e83ee007e09a384e`. References
point to that tree. The [target design](plugins-and-custom-ui.md) defines the product. The
invariants in [AGENTS.md](../AGENTS.md) govern admission, handoff and cleanup.

## Orchestrator decisions (these override the rest of this plan)

The plan below is verified against the code; these decisions narrow it to the thin target. Where a
later section disagrees, these win.

1. **No legacy delegation path.** Drop item 6 of "Authority and effect ownership" (version-bound
   legacy delegations, method allowlists, `consent_source` values for migrated app access). The
   migration gives every app whose **active** version had Read or Read & work a person-owned plugin
   connection with grant `everything` and mode **Supervised**: reads keep working, every effect asks
   the person through the normal mode ask. Versions that were never approved get no connection.
   There is no second authority mechanism in `resource-access.ts`.
2. **No callback channel from code on a device.** Only the page bridge acts as the plugin's
   connection, server-side on the Home. Sandbox code, server parts and attach transports get no
   Home callback channel, local IPC endpoint or token in this overhaul. Drop that part of item 4.
3. **One level of delegation.** A plugin's connection has either no parent (published by the
   person or the person's own agents) or one MCP parent connection. A plugin principal can't
   publish plugins with connections, create connections, or delegate further. Standing joins at most
   one parent row in the same statement (no recursion), intersecting the child's stored grant with
   the parent's live grant and mode using `agentGrantAccess` semantics. No frozen ceilings: the
   child's stored grant, never wider than the parent's at creation, is its ceiling. Parent
   Disconnect revokes the child in the same transaction and waits for its cleanup.
4. **No part keys in grants.** A named plugin grant (`installed{pluginId}`) covers the whole plugin.
   Migrated local-server grants become named grants of their plugin. Only the covering `device`
   resource is part-scoped, internally: it reaches the server-part tools of plugins placed on that
   device, never their sandbox tools or pages. Grant JSON gets no `part` field.
5. **Schedules.** Removing the engine schedule `approvalMode` tap in favor of mode admission (item 8) belongs to stage 3, and may stay as-is only if moving it would need more than the mode
   admission the plan already adds. Say so in the stage report if so.
6. **Scope discipline.** Build nothing this plan or the design doesn't need: no extra settings, no
   new approval surfaces, no speculative extension points. Adapters that exist only to keep old
   entry points working between stages are deleted in stage 5.

## Stage 5 orchestrator decisions (these override the rest of this plan for stage 5)

Stage 5 is the client and agent cutover. These decisions close the open questions from the stage 5
inventory. Stage 5 lands on `feat/thin-platform` as one versioned change: one Host API bump, with
`hostApiVersion` equal to `minimumHostApiVersion` (pre-release), and one final migration,
`0153_plugin_final_cutover_contract`, behind its drop gate.

1. **Schedules run under the enabler's lineage, never a person-only approval.**
   - Enabling a schedule records who enabled it, in a Host-owned row keyed by plugin and
     schedule: the enabling connection (null for the person, or for a Run outside any connected
     agent's lineage), the mode ceiling, and the admitted grant revision.
   - At each firing, the Host admits that principal through `admitExecution`. The effective mode is
     the lower of the live mode and the ceiling.
     - Full access or Auto: the firing runs.
     - An asking mode: the firing asks through the ordinary operation receipt and Request, the same
       ask every other effect uses.
     - The firing's `plugin_executions` row, its attempt, is written before handoff, under the
       connection row lock when there is a connection. So an open firing is in the enabler's
       Disconnect set, and Disconnect also ends that connection's schedule authority rows.
   - Migration:
     - `automatic` becomes the person at Full access.
     - `browser` (manual) becomes the person with a Supervised ceiling.
     - Pending `awaiting-approval` runs stay answerable until answered or expired.
   - `approvalMode` leaves the protocol, the command face, the SDK contract and both UIs. No column
     keeps governing anything: drop it through the engine schema's own upgrade path.
   - A schedule does not act as the plugin's stage 3 connection. That connection governs the
     plugin's own Home calls, and most scheduled plugins have none.
2. **Canonical writes, no mirrors.** Every store writes the canonical tables directly, including
   the engine's install, publish, activate, rename and remove hooks in `engine-accounts.ts`, inside
   the Host transaction. Every mirror trigger and adapter function is dropped. The one rewritten
   trigger, `registry_recheck_runner_placement`, reads `plugin_servers` and `plugins` directly.
3. **One backing per plugin.** Composite server components flatten onto their parent plugin's
   `plugin_servers`, secrets and tools. `plugin_server_components`, its three version columns and
   `plugin_active_server_links` go.
4. **IDs and tables.**
   - `plugin_registry_ids` is dropped once the gate proves that no grant, operation or attempt
     still names a legacy ID. Any remaining attempt `resource_id` is translated first.
   - `plugin_registry_version_ids` becomes a unique expression index on the version's sandbox
     deployment ID.
   - Legacy `apps`, `app_versions`, `app_servers`, `app_access`, `app_kv`, legacy local `plugins`
     and `plugin_versions`, and `integration_server_secrets` are dropped, along with the Runner rows
     of the shared integration tables and their dead columns. Non-Runner integration rows stay.
   - `plugin_registry_plugins` and `plugin_registry_versions` are renamed `plugins` and
     `plugin_versions`. This is the last step, done repo-wide after the three workstreams merge.
   - `personal_tabs` and `transcript_items` move from `app_id` / `kind 'app'` to `plugin_id` /
     `kind 'plugin'`. The transcript foreign key is repointed before `apps` is dropped.
5. **The drop gate fails closed.** Before any drop, rename or row delete, `0153` asserts in its own
   transaction:
   - parity for apps, versions, servers, access and KV (KV as a subset);
   - packages, Runner servers, secrets (with `sealed_record_id` preserved as authenticated data),
     tools and definitions;
   - every composite component settled, with none pending;
   - engine catalogue parity;
   - no legacy `local-server` grant or operation;
   - no Runner integration row held by a `RESTRICT` reference;
   - transcript and open-tab references resolve;
   - no `kind = 'server'` setup requests.

   Any violation raises, and nothing is wiped. Each gate gets a negative test.

6. **One catalogue on the wire.**
   - `apps.*` RPCs, the `app.*` commands, `plugin.remove`, `integration.server.secrets.*`, the folder
     form of `plugins.install`, string `versionId`, `plugins.local.get`, `host.apps.changed`, the
     `app_*` / `local_server_*` tools and the `local-server` grant target are all removed.
   - Their replacements:
     - `plugins.installed.list/page` with `hasPage` and `query`;
     - `plugins.get` carries the page, server, share and hosted fields;
     - `plugins.versions.list`, `plugins.page.view`, `plugins.hosted.logs`, `plugins.rename`,
       `plugins.share.grant/revoke`, `plugins.server.secrets.list/set`;
     - `devices.data-tools.get` for device-data tools, shown under Devices;
     - `host.plugins-changed`;
     - one `opensteer_plugin_*` tool family.
   - The page bridge's internal `app_list` call moves to the unified list, and the page SDK's
     `apps.list()` DTO keeps its shape.
   - Thread event `app.published` becomes `plugin.published`, and stored rows migrate with
     `transcript_items`.
7. **Transport frames keep their names.** Runner and Agent Phone frames (`host.app.*`,
   `host.integrations.mcp.*`, and so on) are transport, not adapters. They are not renamed, so the
   Android codec stays untouched. Only a field that served a removed adapter is removed.
8. **Naming (decided by the person).** "Plugin" is the one user-facing noun. Settings → Plugins lists
   and manages every plugin. The Apps page is a launcher that lists the plugins with a page; an app
   card opens the page and links to the same plugin in Settings → Plugins, with no separate app
   settings or removal path. Device-data tools sit under Devices. Agent guides say that an app is a
   plugin with a page, so a request to build an app publishes a plugin with pages.
9. **Workstreams.** Three branches, merging in order onto `thin/plugins-stage5`, then one merge
   into `feat/thin-platform` after the full suites pass.
   - **WS1 (database):** the database, the stores, authority and Disconnect, the `local-server`
     grant target end to end (`packages/core/src/agent-grants.ts` and its authority callers), the
     schedule authority, `0153`, and the Host files that read SQL directly. WS1 also does the final
     repo-wide table rename.
   - **WS2 (wire and Host):** the protocol contract first, as one early commit that WS3 starts
     from. Then the Host routes and handlers, MCP tools, guides, skills, evals and the Runner.
   - **WS3 (clients):** the shared client, web and mobile.

## Corrections to the design

| Finding in the current code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| HTTP apps and engine publications generate `app_<uuid>`. Local package registrations generate an installation ID, their tool provider IDs are `app_server_<isv>`, and device data uses `app_device_<con>`. A package can contain skills, and legacy installation code accepts several servers. `packages/database/src/app-store.ts:1864`, `packages/plugin-engine/sdk/src/implementation/apps.ts:532`, `apps/host/src/local-servers/local-server-registry.ts:160,268–275,297–315`, `apps/host/src/plugins/local-providers.ts:643–689`.                                                                                                                                  | Canonicalize published plugins only. Preserve engine and app IDs. Translate each local-server target to exactly one canonical plugin. Keep device data as discoverable device tools and keep its grant kind and approval. Fan out legacy packages with several servers so an existing grant to one server never exposes a sibling. Use the same retained package digest and data ID for those siblings. Reject namespace/tool-name collisions on composite publication.                                                                                                                                                                                                                          |
| A shell grant on a remote computer is stronger than a grant to its plugin tools. The Home computer is special. Its device grant expands to named resources and deliberately omits shell access. Apps also have a separate Run-mode check and a lineage ask because their servers currently outlive Disconnect. `packages/database/src/resource-access.ts:130–235,1147–1169,1743–1769`, `packages/database/src/app-store.ts:1938–1982`, `apps/host/src/apps/app-service.ts:2058–2126`. The launch review also carries secret entry today. `apps/host/src/devices/computer-app-approval-service.ts:319–392`.                                                              | Admit managed code placement as shell-equivalent through the door. Resolve an owned compute device to its current Runner. Require `everything` for a connection on the Home, `device` or `everything` for a remote computer, and the applicable Files switch for source acquisition. Existing grant to a plugin reaches its declared tools and page only. Apply the connection's actual mode at the door, which asks below Full access. A connected publisher can act immediately inside its own stoppable lineage. Changing a person-owned or another connection's persistent configuration still follows the door's lineage face. Keep the person's authority when the person originates work. |
| Agent home is on the Home computer. App publish stores a folder and command, starts there and verifies its port. The Runner starts directly from that folder. Its hosted snapshot reads the live tree and skips dependency caches and dotenv files. Local servers already run verified package snapshots with persistent `PLUGIN_DATA`, and can attach existing loopback MCP over HTTP as well as spawn stdio. `apps/host/src/apps/app-service.ts:317–420,1132–1176,2041–2055`, `apps/host/src/apps/app-snapshot.ts:27–71`, `apps/host/src/local-servers/local-server-registry.ts:34–50,119–125`, `apps/runner/src/computer-apps/local-mcp-servers.ts:101–155,311–328`. | Keep explicit same-target HTTP folders in place, including migrated apps. Snapshot source when crossing computers and for cloud deployment. Keep the existing package snapshot for stdio. Keep a loopback MCP attach variant inside the server part. It owns a transport session and never claims to own the process. See runtime and migration rules below.                                                                                                                                                                                                                                                                                                                                     |
| The app tunnel already routes to a named Runner and checks its exact connection. Its spec conflates execution folder with placement. Both the Host's publication path and the Runner's folder checks assume Agent home. `apps/host/src/apps/app-tunnel-hub.ts:35–52,73–117,136–189`, `apps/host/src/apps/app-service.ts:317–420,1949–1958,2041–2055`, `apps/runner/src/apps/app-server-manager.ts:221–273`.                                                                                                                                                                                                                                                             | Separate source, materialized root and target. Reuse the fenced Runner tunnel for page HTTP and WebSocket and for an explicitly declared HTTP MCP endpoint. Start and connect carry the admitted generation and target. Connect never starts the server or forwards to an arbitrary address.                                                                                                                                                                                                                                                                                                                                                                                                     |
| Legacy types assume an exclusive app kind. Engine pages have a distinct serving path and native engine API. A sandbox can have its own `ui/` while a server serves a UI or only MCP. The gateway also distinguishes app and engine page identities, and rejects the general app bridge for engine pages. `packages/core/src/apps.ts:65–143`, `apps/host/src/plugins/plugin-pages.ts:45–105`, `apps/host/src/apps/app-gateway.ts:705–712,1008–1046`.                                                                                                                                                                                                                     | Store at most one **selected** page source per version. Allow several page-capable parts. Imply the source when exactly one is eligible, require `pageSource` when ambiguous, and allow none for MCP-only HTTP and tool-only sandbox. HTTP declares `page: true` to be eligible. Keep the engine's reserved resource paths and SDK for engine storage while injecting the same optional Home bridge.                                                                                                                                                                                                                                                                                             |
| The old app bridge sees owner tasks and tabs and uses person subjects for effects. Its API permission is tied to a particular version. SSE takes broad Host notices and its caps are per app. The engine's scoped schedules, accounts and webhooks are a different system. `apps/host/src/apps/app-bridge.ts:204–224,352–429,488–555,709–963`, `apps/host/src/apps/app-service.ts:1561–1588`, `apps/host/src/plugins/plugin-owner-api.ts:911–946,1134–1256`.                                                                                                                                                                                                            | Make both sides of the page boundary explicit. The owner session grants an embed only. Use the plugin connection for Home work and a plugin ID namespace for KV. Preserve migrated per-version decisions as limited delegation described below. Keep provider consent, secrets and workflow inputs. Apply mode-based asks to execution and scheduling through existing receipts. Remove separate approvals whose only function is trusting a code launch or version.                                                                                                                                                                                                                             |
| Hosted deploys already retain live, building and failed source version numbers. They have one stable public identity, stable share keys and one live machine/volume lineage. Deploy uploads snapshot bytes taken from the in-place folder at deploy time. `packages/database/src/schema.ts:2599–2619`, `apps/hosted-apps/src/database/tables.ts`, `apps/hosted-apps/src/migrate-legacy.ts`, `apps/host/src/apps/app-service.ts:1132–1176`.                                                                                                                                                                                                                              | Bind each deploy operation to an immutable plugin version and archive digest. Keep one hosted slot per plugin with independent live, operation and failure refs. Keep its URL, access rows, credential encryption bindings, previous live copy on failed deploy, and Fly volume. Serve every public link through the hosted service's edge; a Home serves no visitors. Preserve existing access IDs and token formats.                                                                                                                                                                                                                                                                           |

## Authority and effect ownership

1. **Use a credentialless plugin principal on `agent_connections`.** Chat rows prove that the table
   supports internal principals. Chat-specific liveness, sender rules and task grant rules are
   unsuitable for plugin callers. Both chats and tokens currently store consent version 2. That
   version alone does not identify how direct-work authority was obtained. Add `principal_kind`
   (`mcp`, `chat`, `plugin`), a plugin binding, an optional parent connection and an explicit
   internal delegation consent source. Distinguish MCP direct consent from internal plugin
   delegation in the shared authorization predicate. Preserve the existing version-1 refusal and
   chat surface. Make a plugin row ineligible for token issuance, OAuth exchange/refresh, MCP
   authentication and chat routing. Reuse the existing connection ID, Connected agents list, mode
   labels, expiry/revocation semantics and cleanup UI. An owner-created plugin has no bearer idle
   expiry. A derived plugin ends with its parent. See
   `packages/database/src/connection-liveness.ts:94–161`,
   `packages/database/src/agent-connection-store.ts:197–248,273–343,464–644,645–704,740–851`,
   `packages/database/src/agent-connection-credentials-migration.ts:20`,
   `packages/protocol/src/command-table.ts:995–1010`, `packages/core/src/agent-grants.ts:417–533`,
   `packages/database/src/resource-access.ts:1528–1534`.
2. The person, a live Run/program, or an admitted connected publisher may specify optional
   `connection: {grant, accessMode}` on `plugins.publish` and explicitly change it with
   `plugins.connection.set`. Omitting the field on update preserves the binding within the same
   publishing lineage and its existing version ceiling. Explicit null revokes it. Omitted on create
   means KV/UI only. Accept only grants within the publisher's live, delegable grant and modes at or
   below effective mode under `admitCommand`, repeated in the atomic commit under the publisher row
   lock. For a person-originated plugin, replacing executable content with different publisher
   lineage cannot inherit the old connection silently. Require the old binding to be held by the
   caller with authority to delegate it, or publish the replacement unbound. Record the authorized
   grant/mode ceiling on every version receiving a binding. Activation rechecks the version ceiling
   and never gives older code a later widened grant implicitly. Export carries source only. The
   person may narrow or revoke through the existing connection UI. Edits to an internal plugin grant
   use the same central ceiling check. An approved mode ask can authorize the named placement but
   cannot transform the proposed child into a person-owned unrestricted connection. Persist the
   proposer witnessed by the door, including the Run/task effective mode, before the effect.
   `connection.token.create` stays person-session only. Preserve all unrelated sign-ins and account
   links.
3. `readConnectionStanding` remains one statement for grant, coverage, liveness, consent and mode.
   Read plugin ancestors in that statement via a plugin-only recursive branch, checking same owner,
   active bindings, expiry and revoked state. Intersect live authority and current coverage with the
   child's stored ceiling. Reuse `agentGrantAccess` semantics when named resources and device
   coverage overlap, including read/write, owner-only versus public chats, and removal or relocation
   of a target. Do not widen a named device grant into a dynamic covering resource, copy another
   connection's task lineage, or infer placement permission from tool visibility. Freeze the child's
   stored ceiling when an ancestor explicitly narrows it so a later parent widening cannot restore
   authority withdrawn from a child. Deny a new delegated child under an MCP parent without
   direct-work consent for direct tools. Owner-created derivation uses the live Run/program mode at
   creation, including an admitted ask, with no forever-live dependency on that one Run. Plugin
   connections have agent modes, not chat modes. Use no page-controlled subject, grant, parent or
   mode. Preserve the direct witness and tool cache keys, revising descendant grant revisions under
   the same mutation fence on parent grant/mode/consent changes. See
   `packages/database/src/resource-access.ts:368–469,486–570,958–1100` and
   `apps/host/src/mcp/opensteer-mcp-service.ts:718,1279–1340,1640–1665`.
4. A page call authenticates the owner/embed ticket and exact active plugin version, then constructs
   an internal caller using live standing and runs the existing MCP tool offer/validation/result
   pipeline (`AgentCallerResolver` and `OpensteerMcpService.callToolResult`). Reads apply the
   existing same-shape `not_found` policy, filtering before pagination, counts, events and errors.
   Direct operation tools use `AgentSessionService.run()`, including ordinary asks, re-admission
   before each handoff, Stop and operation replay. `opensteer_command` calls `dispatchCommand` with
   the connection directly. Extract the trusted-caller entry from the current bearer entry at
   `opensteer-mcp-service.ts:811–835`. Its current nonempty bearer check also applies when an
   internal caller is supplied. Return receipts and request/operation IDs to the page using existing
   shapes. Apply the same rule for callbacks from a sandbox or authenticated local server runtime.
   Bind those callbacks to an admitted invocation or owned server generation through existing Host
   IPC/Runner transport. For a managed process use an inherited, process-bound local IPC endpoint
   translated by the Runner into that signed stream. Attach-only transports and public cloud copies
   get no outbound Home callback channel. No reusable Home bearer or open proxy to owner RPC reaches
   code on any device. Disallow cross-principal replay and recursive self-invocation through an
   existing invocation budget. `apps/host/src/mcp/agent-caller.ts:43–76,151–178`,
   `apps/host/src/mcp/opensteer-mcp-service.ts:811,998–1054,1279–1340`,
   `apps/host/src/agent-sessions/agent-session-service.ts:506–520,1619–1651`,
   `apps/host/src/commands/dispatch.ts:171–313`, `apps/host/src/mcp/agent-tool-failure.ts`.
5. Register a durable effect before sending code, a callback capability, a start/open/connect frame,
   the cloud stage request or an execution to an engine. The final handoff takes the same locks as
   revoke (ancestor/child connection rows in sorted ID order under the personal mutation fence, then
   effect rows). Keep `plugin.origin_connection_id` immutable and put newly spawned child
   connections and server/hosting attempts in the publisher's Disconnect set. Child Disconnect kills
   its own sessions/runs/operations. Publisher Disconnect revokes descendants and waits for their
   actual cleanup. Mark the child binding unusable in the revoke transaction. Keep inert installed
   metadata/KV. The owner can inspect, export or remove an orphan and publish a new owner-originated
   plugin. Update `connectionState`, `requestExpiredCleanups`, `connectionAttempts`, the stop
   coordinator and completion proof together. For an active process or transport, require matching
   generation, request and Runner connection/boot on end. On lost contact record uncertainty, fence
   out late state and require explicit retry for an uncertain start/deploy. Reconnect only a known
   running intent after current lineage, device and generation admission. No timeout means success.
   Owner calls to a connection-origin installation respect its cleanup and availability even though
   the caller is the person. See
   `packages/database/src/connection-disconnect.ts:70–118,130,281–296,417–500,578,695`,
   `packages/database/src/store.ts:1017`, `apps/host/src/runtime/runtime.ts:4215–4287`,
   `apps/host/src/plugins/plugin-executions.ts:322–489,948–1002`.
6. **Legacy app delegation.** Existing Read and Read & work decisions cannot become normal
   `everything` connections. A selected Tasks grant sees only its own lineage and would break a
   previously approved owner dashboard. Map each explicit old decision to a credentialless,
   version-bound internal delegation with a fixed Home API method allowlist. For Read use the six
   existing scoped summary/task reads. For Read & work add only the seven existing task/tab commands
   with their old argument constraints. Enforce the method/effect ceiling in central admission,
   including stored commands, with a narrow owner-read projection for these methods. Do not offer
   generic tool discovery, direct tools, further delegation, access links or settings through a
   migrated binding. Use an explicit legacy consent source and one joined version binding, not a
   second approval setting or Bridge authorization matrix. An inactive historically approved version
   remains dormant and can recover its same delegation on rollback. A new publication gets no legacy
   delegation. A grant the publisher explicitly declares takes precedence on that version. Old JSON
   bundles and server code can keep using the typed calls. A version with no prior grant still has
   KV and UI actions. See `packages/database/src/app-store.ts:1272–1379` and
   `apps/host/src/apps/app-bridge.ts:206–224,709–962`.
7. **Owner calls and background code.** `plugins.call` has an authenticated owner session and
   mutation/origin checks. It targets an exact installed plugin version and a declared tool, and
   enters the same version-pinned execution implementation with a person subject. An explicit
   version is a compare-with-active witness. A stale or inactive version cannot execute through this
   RPC. It authorizes the owner invocation. The plugin's own calls use its bound connection. Its
   engine callbacks and server-to-Home operations use the plugin connection. Reuse the same
   distinction for schedules, workflows and webhooks, pinning the installed deployment/version and
   tagging background attempts with publisher lineage. A plugin with no connection retains its own
   engine SQL/KV and separately linked provider accounts. Code calling external systems with a
   linked account keeps existing account revocation, cancellation and payload scrubbing.
   `apps/host/src/plugins/plugin-authority.ts:78–100,201–215`,
   `apps/host/src/plugins/plugin-executions.ts:138–181,1151–1178`.
8. **Scheduled runs.** Today's schedule setting changes a separate execution-approval face
   (`packages/protocol/src/command-table.ts:1115–1151`,
   `packages/plugin-engine/sdk/src/implementation/schedules.ts:469–544,1006–1010`). Keep the
   configure/enable/stop and per-run answer behavior. Use the recorded publisher or invoker
   lineage's effective mode for new firings and the normal operation receipt for an ask. Translate
   an explicit legacy manual schedule to a Supervised ceiling for that schedule, preserving pending
   ask receipts and automatic schedules. Remove the independent `approvalMode` command argument and
   approval-toggle UI when firing has moved to mode admission. An ask to supply account information,
   workflow input or provider setup continues as input.

## Registry and forward migration

Use one final Host catalogue, with numeric versions scoped to a plugin. UUID deployments, package
digests, and cloud IDs remain backend references. Names are display labels. Explicit update uses
`pluginId`, and the selected version carries a stable tool namespace independent of display renames.
Keep the current namespace for every installed provider and reserve new namespaces against both
installed plugins and device adapters. Preserve duplicate app names and existing engine/local paths.
Stage 1 builds shadow tables, then the cutover renames the old local `plugins` and `plugin_versions`
and installs the unified tables under those names. The old stores become adapters over the unified
records and the source tables are dropped after their last consumer is cut over.

| Final Host SQL table                                       | Columns, keys and ownership                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins`                                                  | `id` text PK, `owner_id` FK, `name`, `namespace`, `description`, `source` JSONB (catalog, import, folder or package provenance without credentials), `thread_id`, `run_id`, `creation_key`, `origin_connection_id`, `latest_version` int default 0, `active_version` int nullable, `active_version_base` int nullable, `deleting` bool, `created_at`, `updated_at`. Nullable task/run FKs set null on origin removal. Index owner, live inventory and origin connection. Unique nonnull namespace per owner and nonnull creation key per owner. Active version is a same-plugin FK. Keep the old app pin rule via `active_version_base`. Ordinary new publications activate unless explicitly staged.                                                                                                                                                                                               |
| `plugin_versions`                                          | `plugin_id, version` PK, `sandbox` JSONB nullable (`deploymentId`, declared page bit and immutable engine source ref), `pages` JSONB nullable (existing SHA and size or validated bundle manifest), `server` JSONB nullable (see below), `page_source` nullable enum `sandbox/pages/server`, `connection_ceiling` nullable JSONB (grant/mode and publisher witnessed when that version was bound), `package_digest`, `package_format`, `package_manifest` JSONB nullable, `created_by_run`, `publish_caller_key`, `publish_key`, `pruned_at`, `created_at`. Keep replay receipts after payload pruning. Unique caller/key for one publication, with the legacy Run/key semantics preserved. Require a payload on an unpruned published version, and validate the selected source against that version. A migrated skills-only package counts as package payload, with no runtime part or page.      |
| `plugin_servers`                                           | One current placement per plugin, `plugin_id` PK/FK, `version` same-plugin FK, `computer_id` target Runner FK, `port` int nullable, `desired_state` running/stopped, `generation` bigint, `last_error`, `updated_at`. Unique `(computer_id,port)` for allocated HTTP ports. `port` is null for stdio and attach. The server descriptor on the version is immutable. Store executable or loopback endpoint, owning device, source selector, data key and secret declarations there. A move is stop/fence, new generation, then newly admitted placement.                                                                                                                                                                                                                                                                                                                                             |
| `plugin_server_attempts`                                   | `id` UUID PK, `plugin_id`, `version`, `generation`, `connection_id` nullable, `admitted_grant_revision`, `admitted_access_mode`, `command_id` or `operation_id`, `kind` (prepare, start, attach, exchange, deploy), `runner_id`, `runner_connection_id`, `runner_boot_id`, `request_id`, `handed_off_at`, `terminal_evidence_at`, `contact_lost_at`, `outcome`, `created_at`. Use existing command-attempt rows for bounded command I/O where they already contain the required witness. Store runtime rows only for effects that can remain outstanding independently, including live runtime generations. Index open attempts by connection and exact generation. Preserve receipts across a delete until cleanup settles.                                                                                                                                                                        |
| `plugin_server_secrets`                                    | `plugin_id, computer_id` PK, `sealed_record_id`, `encrypted_payload`, `updated_at`. Keep existing authenticated-data scope and seal migrated payloads to the old record ID. New writes use the canonical ID as the sealed record ID. Never inherit secrets on a device move.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `plugin_server_tools`, `plugin_server_tool_definitions`    | Move runner rows from `integration_tools` and `integration_tool_definitions`. Tools have `id` PK, `plugin_id`, `version`, `generation`, `name`, `title`, `description`, `input_schema`, `output_schema`, `annotations`, `schema_digest`, `definition_names`, `target`, `status`, `created_at`, `updated_at`. Unique `(plugin_id,version,generation,name)`. Definitions use `(plugin_id,version,generation)` PK, `definitions`, `updated_at`. A successful discovery replaces one generation transactionally. Search reads cached declarations without opening a server. Use conservative effect classification and recheck the live declaration before handoff.                                                                                                                                                                                                                                     |
| `plugin_access`, `plugin_kv`                               | Rename `app_access`, `app_kv`, with their existing columns/indexes and `app_id → plugin_id`. No per-link target: every live link is a hosted-service link, and `0147_app_unified_hosted_publishing` revoked the links shared from a Home. Keep original token verification, expiry, revoked timestamps, usage, grantor and external hosted link. Keep KV key/value size and per-plugin quotas.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `plugin_hosted_deployments`, `plugin_hosted_cleanup_queue` | Rename corresponding `app_hosted_*` tables and FK keys. Keep deployment identity, kind (static/server), status (draft/live/unshared/archived), URL, persistent-data flag, env key names, live/operation/failure fields, operation cancellation and unshare/cleanup/archive dates. Add `live_source_digest`, `operation_source_digest`, `operation_id`, `failure_source_digest`; the attempt and its connection live on `plugin_server_attempts`. Cleanup retains plugin ID, cloud deployment ID if known, and creation date even after plugin removal; an attempt in flight outlives it on `plugin_server_attempts`. Per-version refs belong to the same plugin and pin their artifacts against GC.                                                                                                                                                                                                 |
| `agent_connections`                                        | Add `principal_kind`, nullable `plugin_id`, nullable `plugin_version`, nullable `parent_connection_id`, and `consent_source` (existing consent, plugin publisher, migrated app Read, migrated app Read & work). Unique live normal binding per plugin and live migrated binding per plugin/version. Check kind/credential/bridge fields, same owner, acyclic immutable parent links and one normal principal per binding. Reuse grant JSON, revision, access mode and cleanup columns. Preserve historical rows through deletion via a tombstone until cleanup.                                                                                                                                                                                                                                                                                                                                     |
| Related rows                                               | Rename `personal_tabs.app_id` and `transcript_items.app_id` to `plugin_id`. Update tab and transcript discriminants and JSON projections. Keep `plugin_agent_settings`, `plugin_executions` and engine-owned `plugin_engine.*` unchanged structurally apart from nullable durable backend pins for migrated runtime receipts. Map legacy author rows by canonical plugin ID while retaining engine deployment IDs. Define lineage ownership for background engine records at configuration and handoff, using the version's recorded publisher where that work belongs to it. Remap local settings/targets by the same ID map. Keep generic non-runner integration rows, device-account settings, and their approvals. Keep `runner_plugin_data_removals(runner_id,plugin_id,created_at)` using its on-disk data key. Queue only unreferenced data keys, including packages shared by fan-out rows. |

### Migration order

1. Run under the serialized Home startup migration, before reconcilers or upgraders open devices.
   Register new steps at the tail of the personal provider in
   `packages/database/src/migrations.ts:712–1295,1373–1411`. Register these as new migrations.
   Create shadow id/version maps and constraints. Read `plugin_engine` only when the relevant tables
   exist (cf. `apps/host/src/plugins/engine-storage.ts:60–109`). Seed engine plugin versions by
   `apps.code → deployments.code` scoped by owner, order by `created_at,id`, and map active
   deployment to its numeric version. Take name, slug, timestamps and page declaration from stored
   metadata. Reconcile legacy declarations with the engine metadata path before exposing a page,
   without executing user code. Preserve all opaque engine IDs and settings, histories, account
   links, version author rows, schedules, workflow runs, webhook subscriptions, SQL contents and
   engine git/blob storage. Each install/activate/remove writes one registry result from the
   existing engine resource-creation replay key. Recover a committed engine result after a crash
   without building or activating again. Reserve the shared ID and enforce one active admission
   point over engine and Host before new composite publishing. Stage builds inactive. Serialize
   activate/publish by plugin and hold new engine schedule/workflow/webhook handoffs until Host and
   engine agree on the active pair; let admitted calls settle on their pinned version. If the Host
   crashes between activation and commit, reconcile the existing receipt and exact engine pointer
   before serving the new version.
2. App rows copy 1:1 by ID, including unpublished preparations, delete intent, origin, legacy
   idempotency keys, active/latest/base and timestamps. Convert each existing version, including
   pruned rows, to the typed parts, keeping blob digests, MIME/size manifests and package paths.
   Static versions set page source Pages, server versions set it Server and `in-place` with the
   saved computer, folder and command. Copy current server port, desired state, generation and
   error. Seed a fenced restart intent only where existing durable state authorizes it. Retain the
   old blob directory and collection leases while there are references. Copy KV and access rows
   untouched except key names. For every historical `api_access` decision seed the
   dormant or live version-bound binding above. Drop `ui_surfaces` after removing all writers. Its
   old app, page and KV remain accessible from Apps. Preserve hosted registration ID, link,
   live/deploy/failure state, queued removals and pending operation ownership. Existing cloud live
   version can have null archive digest where it predates stored source artifacts. A deploy with an
   unknown submission is inspected by durable operation ID/facts and never resubmitted. See
   `packages/database/src/app-store.ts:632,764–1010,1272–1459,1581–1652`.
3. Local rows copy package metadata, skills, versions and origin setup task. For the ordinary
   one-server package use a deterministic canonical UUID keyed by legacy installation/plugin ID.
   Fan-out siblings use a namespace UUID keyed by the legacy server ID. Treat canonical and backend
   IDs as separate domains and fail validation on a collision. Keep legacy data key and snapshot
   path/digest/format in each descriptor so Runner finds existing `plugin-data/<old-id>` on the
   exact device. Copy retained manifests/version IDs via the migration map. Rebuild historical
   launch descriptors from retained version manifests and placement evidence. If a historical
   version has code but no recorded placement, keep its artifacts and require an explicit device
   placement on activation. Preserve loopback stdio/HTTP behavior, installed titles/descriptions,
   status detail, cached tool schemas/definitions/generations, and any local tool and secret
   identifiers used by existing receipts. Neither the archive nor secret blobs need resealing for
   the ID translation. Record only approved exact-current launches as initially runnable, including
   health failures eligible for an existing known retry. Seed waiting, declined, disabled,
   stale-digest or unowned devices as stopped, with publish/start available through normal
   admission. Keep non-runner integrations and their FK dependents. Translate runner integration
   grants, settings and local account/request references before removing their source rows and FKs.
   Existing pending launch reviews are withdrawn with a migration reason. Carry secret declarations
   forward to dedicated secret inputs and preserve terminal history. Former package installations
   with no runnable server keep their skills and cached metadata. See
   `packages/database/src/schema.ts:1738–1820,2473–2499`,
   `packages/database/src/local-mcp-server-store.ts:215–349,406–429,583–618`,
   `apps/host/src/local-servers/local-mcp-secrets.ts:112–118`.
4. Rewrite exact local-server grant targets in `agent_connections.grant` to
   `{kind:"plugin",target:{kind:"installed",pluginId,part:"server"},access}` using the map,
   including previously stopped connections. Preserve direct/saved consent, grant revision and mode
   for a pure identity translation. Keep authorizations/witnesses semantically equivalent or settle
   stale receipts before re-opening the Home. Never collapse two independently granted servers with
   different settings. Preserve `everything`, task and other resources. Migrate `grantCoverage` and
   `assertGrantable` from runner integration mapping to active registered device-origin provider
   mapping. Device covers placed server tools at their existing reach. Colocated sandbox tools and
   pages require their plugin grant. Use the same part selector for device-derived grants so legacy
   named-server grants and covering grants reach only server tools, including after a new composite
   version. A separately given whole-plugin grant reaches all declared parts. Scope part keys in
   grant normalization, ceiling comparisons and narrowing. Preserve immutable server-only coverage
   semantics for migrated devices. Update matching, narrowing, connection edit/consent/directory
   views, UI options, command stored targets, operation target DTOs and plugin execution
   authorizations. Missing old/deleted server IDs map to tombstones that stay outside available
   inventory. See `packages/core/src/agent-grants.ts:20–78,150–288,383–413` and
   `packages/database/src/resource-access.ts:130–235,2539–2585`.
5. Repoint tab and transcript FKs before dropping source tables. Preserve tab ID, layout, grouping,
   open/closed generation, transcript ordinal/item ID/title/version, historical task origin and
   tombstones. Rewrite only structured plugin references in materialized summaries, event replay,
   pending command requests and request read views, carrying current UI names into adapters where
   needed. Migrate live proposals to the equivalent action only when they mean the same effect and
   retain the old proposer. Withdraw removed approvals with a reason. Preserve historical completed
   receipts and namespaced pre-cutover idempotency keys as read data. Never replay a pending
   external handoff after boot. See `packages/database/src/app-store.ts:984–1009`,
   `packages/database/src/personal-state-upgrade.ts:386–402`,
   `packages/protocol/src/transcript.ts:207–215`, `packages/core/src/events.ts:199,480,526,729,787`,
   `apps/host/src/tabs/tab-service.ts:690,836,983–1044,1403`.
6. Assert owner/ID, FK and active-version integrity, interpreted grants and pre/post row counts
   before dropping obsolete tables or columns. Rewrite and test rank order in
   `packages/database/src/lock-order.ts:132–146,180–219,276–279`. Acquire the personal fence where
   already required, connection ancestry in key order, then plugin/version/placement/attempt and
   downstream rows in canonical order. Avoid cross-locking engine schema and Host registry while
   waiting on IPC. Keep KV/bridge authorization outside app-to-task lock nesting. Query active
   summaries/declared tools via indexes, avoid waking engine on empty discovery, and avoid ancestor
   scans or a new standing lookup for the person's existing Run hot path. Keep tombstones/version
   refs for open and unknown attempts through GC. Verify a pre-upgrade fixture, cold boot, second
   boot and retry after each interrupted out-of-database boundary.

## Runtime and clients

- **Host composition.** Make `PluginRegistryStore` the source of identity, version and placement.
  Route all mutations via `commands/registry.ts` into a single plugin command handler in
  `plugins/plugin-owner-api.ts` backed by catalogue/publish, server runtime, hosted runtime, page
  gateway and execution services. Move app lifecycle portions of `apps/host/src/apps/app-service.ts` into the
  server/publish services and local lifecycle portions of `local-servers/local-server-registry.ts`
  and `local-server-service.ts` into the same server runtime. Keep the engine executable and storage
  intact. `plugins/{plugin-engine,engine-backend,plugin-executions,local-providers}.ts` resolve
  pinned parts through the registry and dispatch to existing engine and MCP adapters. Preserve code
  mode, accounts and resource/schedule operations.
  `runtime/runtime.ts:2323–2533,2881–2885,3809,4089,4215–4287,4635–4712` wires construction, Runner
  events, cleanup and shutdown. Use `runtime/plugin-change-notices.ts` for one committed
  invalidation path. Preserve existing account consent receipts and provider destinations on
  rollback.
- **Files and execution.** A version's server descriptor is
  `{kind:"start",targetDeviceId,source,start,page,mcpPath?,secretFields}`,
  `{kind:"launch",targetDeviceId,source,launch,secretFields}` or
  `{kind:"attach",targetDeviceId,url,secretFields}`. Resolve a same-target HTTP folder to its
  existing in-place root, with an explicit mutable-source label. Keep its `./data`, installed
  `node_modules`, current command and port. Set `PLUGIN_ROOT` and persistent `PLUGIN_DATA` on both
  runnable variants. Keep existing legacy data paths verbatim, including case and Runner. New
  snapshots use a digest, a validated manifest and an atomic cache install from exact bytes. Reuse
  the package materializer (`packages/agent-plugins/src/loader.ts:151–218,552–581`,
  `apps/runner/src/skills/plugin-cache.ts`) and hosted archive bounds
  (`apps/host/src/apps/app-snapshot.ts:56–71`). Preserve executable bits, validate path/size and
  reject escaping symlinks. Copy only declared source and build outputs. Exclude dependency caches,
  secrets and mutable data from new transfers. A snapshot runs an explicit author-supplied
  install/build command on the target if it needs one, admitted and supervised as part of
  preparation. Do not run inferred package-manager commands. Keep prepared dependencies by
  artifact/platform on the target and require readiness before activation. New programs use
  `PLUGIN_DATA` for portable state. Keep legacy in-place `./data` until an explicit admitted move,
  for which the person or agent can copy data separately with appropriate File authority. Bind
  mounts/cloud `/data` stay independent. A cloud deploy of an old in-place version captures the
  folder once, records its digest against that version, and subsequent deploys reuse it. A new
  revision requires publication. Fail with a source-required result if the folder and retained
  archive are both unavailable. New in-place publications meant for hosting retain an archive at
  publish time. If none was captured for a new version, make a snapshot publication before deploying
  to pin the cloud bytes.
- **Runner and tunnel.** Put plugin lifecycle wiring in the existing
  `apps/runner/src/host/host-connection.ts:2147,2707,2941,3326` path. Extend
  `apps/runner/src/apps/app-server-manager.ts` to resolve in-place versus snapshot roots and
  supervise install and HTTP start (including Windows process-tree cleanup). Keep stdio/loopback
  under `apps/runner/src/computer-apps/local-mcp-servers.ts` and `module-handler.ts:344–390`. Remove
  the Runner approval-map logic and enforce Host admission plus exact placement/generation on every
  frame. Reuse `apps/runner/src/apps/app-tunnel.ts` and
  `apps/host/src/apps/{app-tunnel-hub,app-proxy}.ts` with target Runner/connection/boot,
  plugin/version/placement generation, assigned port and single-use ticket. Bind to loopback only.
  Record ownership of CONNECT and MCP exchange at the handoff, and close on version, Stop,
  disconnect or generation change. No owner or bearer identity headers reach a plugin server. Keep
  WebSocket and streaming support, bounded log tails, backpressure, header filtering, launch
  timeouts and fixed ports on restore. Keep `localUrl` as a scoped owner/agent read on the target
  computer, preserving in-place curl/fetch workflows. Remote callers use the plugin page, its SDK,
  or declared tool surface. Test HTTP+MCP discovery and call with an already-ready managed port,
  never an arbitrary URL supplied at call time.
- **Gateway.** Keep existing per-plugin isolated origins, opaque fallback where the Home's app
  origin is unavailable, frame sandbox, CSP and CSRF/origin checks, navigation
  controls, and `--os-*`/`opensteer:theme`. Consolidate
  `apps/host/src/apps/{app-gateway,app-routes,app-bridge}.ts` and `plugins/plugin-pages.ts` behind
  selected page source. Keep an engine resource-prefixed proxy handler. Owner page tickets bind
  plugin, active version, session, theme, origin and expiry. The Home's gateway serves no visitors:
  a shared page is a copy on the hosted service's edge, with no bridge API, KV or server tunnel
  access. Stop, version change and connection loss invalidate applicable tickets, sockets and subscriptions.
  Preserve `/__opensteer/sdk.js`, `.d.ts`, `api/info`, `api/rpc`, `api/events` and old typed JS call
  shapes with `packages/shared/src/appSdk.ts` and `appFrame.ts`. Add `tools.list()` and
  `tools.call(name,input)` over the admitted internal adapter. Keep
  `ui.navigate/openRequest/draftMessage/openLink`, `tasks.draft` and the theme reader/listener as
  frame-local actions, requiring the existing source/window and trusted user-press checks. Keep
  `kv.get/list/set/delete` per plugin. Map `tasks.list/get`, `requests.list`, `tabs.list`,
  `apps.list` and `automations.list` to shared connection-scoped read implementations and adapt the
  output DTO. Map `tasks.create/send/update/interrupt` and `tabs.open/close/organize` directly to
  named door commands and return their receipt, using the same idempotency key across retries.
  Preserve the older SDK's field shapes and draft safety for migrated calls. Filter SSE before
  emission by the exact target scope or send an invalidation derived only from visible revisions.
  Never relay a broad Host notice or send an event for a hidden ID. Replace central bridge info
  approval fields with connection availability and version, and let the SDK adapter satisfy legacy
  callers.
- **Cloud.** Homes stay private and publish through the standalone hosted service
  (`apps/hosted-apps`, wire in `packages/control-plane-protocol/src/hosted-apps.ts`) with
  Account-issued publish tokens. The Home uploads the archive straight to R2; static pages commit
  once their files are present and are served from R2 by the edge, and server parts build
  (Railpack/Dockerfile) from a durable PostgreSQL queue and run on their own Fly Machine. In
  `apps/host/src/apps/hosted-apps-client.ts` send canonical `pluginId`, immutable version and
  digest. Keep existing account paths, app keys and public hostnames, including the access
  grant/revoke routes. `published_apps` stays one slot per plugin with its live copy, saved data and
  volume; each `published_app_deploys` row (`hdp_` ID) is the exact operation, with its source
  version and digest, queue state, cancellation and failure. Bind it to the Host's
  `operation_id`, and reconcile an operation already submitted from that row, never by
  resubmitting. Keep `builder/builder.ts`, `runtime/fly-runtime.ts` readiness and volume identity,
  `crypto/cipher.ts` encrypted env scope and redaction, `edge/gateway.ts` visitor authorization and
  the Go proxy forwarding contract. Version and archive are pinned for unknown/live/cleanup
  operations. The public process gets only its configured env and data. It never receives a Home
  bridge or owner session. Preserve hosted quota/rate limits. Access and rollout remain
  independently revocable.
- **Web.**
  `apps/web/src/components/apps/{apps-page,app-card,app-frame,app-share,app-access-controls}.tsx`
  and `components/apps/app-links.ts` use registry page filter, unified link/host state and
  activation/version history. Remove approval toggles and put optional connection actions and
  provider secrets in plugin details. `components/workspace/{app-tab,task-app-watch}.tsx` use the
  canonical page view. Remove `components/apps/surface-frame.tsx` and custom binding logic in
  `components/home/home-route.tsx` and `components/app-shell.tsx`.
  `components/plugins/{plugins-area,plugin-page,local-server-section,local-tools,plugin-accounts,plugin-connect}.tsx`
  render one installed inventory, part-specific panels, and an explicit device data section. Reuse
  local secret fields. Drop server launch cards and approval actions in `components/computer-apps`.
  Keep OS application/screen approval flows. Update connected-agent settings and resource pickers to
  canonical plugin IDs and show plugin origin/Disconnect. Keep share consent UI only for explicit
  public sharing and central mode asks.
- **Mobile.**
  `apps/mobile/src/screens/{apps,open-app,plugins,plugin-detail,local-server-sections,device-app-setup-sheet,home,new-task}.tsx`
  and `screens/use-plugin-read.ts` use the same inventory/read/secret/placement types. Remove
  `screens/home-surface.tsx` and active custom Home/Sidebar references.
  `thread/{app-frame,app-card}.tsx` and `app-ui-actions.ts` retain frame navigation, open
  external/share, keyboard and trusted press behavior with canonical plugin page targets. Keep
  ordinary computer app permission UI and plugin account request bodies. Update connected-agent
  lists/options and WebView URL readers.
- **Common client.** Update
  `packages/client/src/host/{apps,app-presentation,tabs-client,tabs-contract,transcript-item-view,transcript-projection,host-session-client,connected-agent-options}.ts`,
  `react/use-app-view.ts`, `host/personal-resource-reads.ts` and mock fixtures. Remove binding model
  `host/surfaces.ts`. Preserve App as the label for pages and tab navigation. Desktop's stock web
  renderer consumes these same surfaces. The custom UI obtains plugin pages and owner tool calls
  over exactly the same Home API.

## Wire and model-facing surface

### RPCs, commands and frames

| Surface                            | Final change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page and inventory reads           | Merge `apps.list` into `plugins.installed.list/page` with `hasPage?`, `query?` and stable scoped cursor. Merge `apps.get` and the runner server cases of `plugins.local.get` into `plugins.get`. Rename the device-data-only branch to `devices.data-tools.get` with the existing device provider ID and projection. Merge `apps.versions` into `plugins.versions.list`. Fold `apps.view` into `plugins.page.view` with the existing embed result and origin/session protection. Rename `apps.hosted.logs` to `plugins.hosted.logs`. Keep `plugins.tools.list`, `plugins.skills.list`, `plugins.icons.get`, `plugins.catalog.list/get`, `plugins.accounts.list`, `plugins.account.review`, `plugins.schedule.runs`, `plugins.workflow.runs` and `plugins.webhook.setup.get`. Pin common installed versions and map engine-specific IDs internally. Keep device data in the owner UI's device section, keyed by its existing device account ID.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Owner RPCs                         | Add POST `plugins.call {pluginId,version?,tool,input,idempotencyKey}` returning existing per-call results/receipts with the effective version. Register with session mutation/origin checks. Add GET `plugins.server.secrets.list {pluginId}` with names, labels and stored flags only, replacing `integration.server.secrets.list`. Remove `apps.api.grant/revoke`, `apps.surfaces.list` and `apps.surface.bind/reset`. Remove POST `apps.rollback`. Version activation handles rollback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Publication and lifecycle commands | Add `plugins.publish {idempotencyKey,pluginId?,name?,parts,pageSource?,connection?,activate?}`, `plugins.server.place {pluginId,version,targetDeviceId,source?,idempotencyKey}` (creates a version), and `plugins.connection.set {pluginId,connection-or-null,idempotencyKey}`. Retain `plugins.install` for catalogue and imported URL definitions. Use publish for local folder forms. Extend `plugins.version.activate` to the registry numeric version. Unify `app.delete` and singular `plugin.remove` into `plugins.remove`. Rename `app.rename → plugins.rename`, `app.start/stop → plugins.server.start/stop`, `app.access.grant/revoke → plugins.share.grant/revoke`, `app.host.deploy/cancel/remove → plugins.hosted.deploy/cancel/remove`. Rename `integration.server.secrets.set → plugins.server.secrets.set` for the person's secret input and preserve redaction. Keep setup list/review/respond for genuine computer app setup only. Remove the server request variant and savedSecrets from setup responses and secrets from setup.respond.                                                                                                                                                                                                                                                                                                    |
| Command faces                      | Split new/existing publish by resolved target. Install and publish create or widen in their lineage, place/start require shell-equivalent target and Full-access face, rollback may start newly placed code, and edit requires held write and delegation ceilings. For server publication on an already-held device, use the device-placement face at the named computer. Creating a plugin within that placement adds no grant and should run now in Full access, including for a selected caller. Add the explicit predicate in command admission alongside the current selected-new grant rule at `resource-access.ts:1753–1769`. Rename is a preference. Stop/revoke/null are narrowing. Remove remains destruction. Sharing widens a public audience. Keep its lineage face unless revocation is durably cascaded. Hosting is a Full-access persistent effect with exact version, secret fields and external attempt. Selected explicit effects follow the existing grant and lineage faces, including ordinary asks where required. Plugin/account access Off and Read-only remain owner escape limits in centralized admission, with restoration through applicable mode/grant rather than a launch approval. Preserve account link/unlink/create/remove, provider OAuth, schedule/workflow/webhook commands and their credential/identity requirements. |
| Host and client events             | Merge `host.apps.changed` into `host.plugins-changed` with `pluginIds`, inventory/version/runtime/share category and scoped invalidation. Remove `surfacesChanged` and surface resource subscriptions. Re-key app tab and transcript view as `{kind:"plugin",pluginId}` and `app.published → plugin.published`. Update `tab.open` input variant, tab payload and resource ownership. Preserve anchor tab IDs and transcript projection layout. Update public SDK compatibility wrappers as above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Runner HTTP and stdio frames       | Rename `host.app.start/connect/stop/cancel → host.plugin.server.start/connect/stop/cancel`, `host.apps.sync → host.plugin.servers.sync`, `runner.app.result/state → runner.plugin.server.result/state`, `runner.apps.sync.result → runner.plugin.servers.sync.result`. Extend start/spec for runner/boot/version/generation and a digest-based managed preparation (start phases return preparation evidence). Rename `host.integrations.mcp.open/message/close → host.plugin.mcp.open/message/close` and `runner.integrations.mcp.opened/message/closed → runner.plugin.mcp.opened/message/closed`, keyed by exact placement and session. Move `host.integrations.plugin-data.remove`/`runner.integrations.plugin-data.removed` to `host.plugin.data.remove`/`runner.plugin.data.removed`. Retain legacy data-key acknowledgement. Remove local-server-specific approval projection and refresh branches from the generic computer app policy frames. Keep the App/Browser/Files device controls and other phone, OS app and channel frames. Reuse signed snapshot distribution from `plugin-package-service.ts`. Bind its tickets to tracked attempt/digest/Runner in place of the launch-digest check.                                                                                                                                                       |
| Control Plane                      | Keep account-authenticated `/v1/host/hosted-apps` capabilities/list/deploy and GET/PUT/DELETE `/:appId`, logs and access paths (same canonical ID). Use `pluginId` in source DTOs, add the exact-operation status/cancel contract as `GET/DELETE /:appId/operations/:operationId` with durable evidence. Public paths and signed link fields continue to work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Implement protocol changes in `packages/core/src/{apps,agent-grants,events,tabs,requests}.ts`,
`packages/protocol/src/{plugins,apps,computer-apps,host-api,client,runner,tabs,transcript,resources,index,command-review}.ts`
and `packages/control-plane-protocol/src/hosted-apps.ts`. Fold old app-only types into plugin parts
and keep SDK DTO types at their adapter. Update
`apps/host/src/server/{host-api-registration,host-api-handlers,personal-reads,personal-resources}.ts`,
`commands/{registry,agent-door,requests,command-effect}.ts`, Runner frame unions/switches and scoped
replay. Relevant declaration inventories are
`packages/protocol/src/host-api.ts:1080–1099,1739,1890–1970,2068,2457–2482`, `apps.ts:6–222`,
`computer-apps.ts:465–625` and `plugins.ts:446–688`.

Register canonical command rows and user words in `packages/protocol/src/command-{table,words}.ts`.
Update `command-table.rows.json`, `command-table.md`, `command-table.test.ts` and
`apps/host/src/commands/__snapshots__/listing-truth.test.ts.snap` from the implementation. Adjust
per-argument/secret review extraction. Remove door exemptions for app API grants/revoke, rollback
and surface writes (`command-tools.integration.test.ts:1385–1419`). Rename the page-ticket mint
exemption at 1420 and assert it grants an embed only. Assert the owner tool call has a recorded
invocation before handoff and makes no Home writes as the owner through the bridge. Reword the proxy
and webhook exemptions (`:1191–1236`) for program-private work and assert callback mutations reach
the door. Add command/effect assertions for Runner transport and cloud attempts. In
`tool-parity.integration.test.ts:1001–1017,1109–1112` and
`tool-parity.fixture.json:100–176,373–386`, replace old app/local rows, add
publish/placement/start/stop/activate/remove, effective mode and lineage cases, secret omission, and
the ordinary generic command surface. Update the selected command listing so it includes only
reachable resources/variants. Treat a remote source on a held computer and Agent home as different
reach predicates.

### Agent tool declarations and guide text

Delete `app_publish/list/start/stop/delete` and `local_server_add/list/remove` from
`packages/agent-tools/src/tools/{apps,local-servers,index}.ts` and remove
`apps/host/src/mcp/handlers/{apps,local-servers}.ts` after rerouting callers. Use
`tools/plugins.ts`, `tools-for.ts` and `apps/host/src/mcp/handlers/{plugins,commands,product}.ts`
for the common definitions, agents' wrappers and exact command faces. Connected agents retain the
small MCP surface. Discovery is through `discover`/`opensteer_state`. Management goes through
`opensteer_commands` and `opensteer_command`. Retain the already offered direct
`plugin_call/execute/resume` and apply the same handler to the bridge. Agent-visible output must
never include secret values, owner tickets or share URLs. The following is the complete replacement
copy for each added or changed tool description. Keep describe, call/execute/resume, catalogue and
skill descriptions where their existing contracts still apply.

| Tool                               | Description                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin_search`                    | Find tools by path, description or label. Results show exact paths, inputs, linked accounts and any action needed before a call. Use the paths with plugin_call or plugin_describe. Filter by namespace or pass the next input to continue. Device data tools appear under their own namespaces.                  |
| `opensteer_plugin_list`            | List installed plugins you can reach. Filter by name or hasPage, or pass a plugin ID to see its versions and linked accounts. Pass the returned cursor to continue. Use the tool namespace with plugin_search.                                                                                                    |
| `opensteer_plugin_install`         | Install from a catalog ID or an MCP, OpenAPI or GraphQL URL. Use opensteer_plugin_publish for your own code. Installation leaves accounts unlinked. Build errors and import warnings are returned with the result.                                                                                                |
| `opensteer_plugin_publish`         | Publish a sandbox, a page, a server, or a combination. Pass pluginId to publish a new version. Choose pageSource when several parts serve a page. Read opensteer:plugins for source paths, PORT, persistent data and connection grants. A page publication adds a card. Use tab_open with kind plugin to open it. |
| `opensteer_plugin_start`           | Start the plugin server on its assigned computer. It remains running until stopped or its authority ends. Opening its page does not start it.                                                                                                                                                                     |
| `opensteer_plugin_stop`            | Stop this plugin server and keep it stopped on reconnect. Its version, data, and page tabs stay.                                                                                                                                                                                                                  |
| `opensteer_plugin_export`          | Write a plugin version's retained source into a new Agent home folder. Edit it and publish with the same plugin ID. Source export excludes stored secrets and connections.                                                                                                                                        |
| `opensteer_plugin_activate`        | Activate a retained plugin version. This restores that version's code and page while keeping plugin storage. Provider credentials follow their linked account scopes.                                                                                                                                             |
| `opensteer_plugin_remove`          | Remove an installed plugin, close its page tabs and revoke its links. This stops its managed servers and disconnects its plugin connection.                                                                                                                                                                       |
| `plugin_resources`                 | Read a sandbox plugin's schedules, workflows, runs or webhook subscriptions. Use its plugin ID and pass the cursor for older runs. The first page includes current declarations when available.                                                                                                                   |
| `opensteer_plugin_resource_update` | Configure or run a schedule, start or stop a workflow, or remove a webhook subscription. Read plugin_resources for exact names and IDs. Reuse the workflow start key only to recover the same start.                                                                                                              |
| `tab_open`                         | Open a website, desktop window, phone screen or plugin page in the shared tab list. A profile stays on its home computer. Use windowId from computer_use or an approved bundleId for Mac apps. Phone screens and plugin pages reuse their tab. Use the returned tabId with tab tools and show_to_person.          |
| `tab_close`                        | Remove entries from the shared tab list. The underlying program keeps running. The result includes successes and per-tab errors. Use opensteer_plugin_stop to stop a plugin server.                                                                                                                               |
| `plugin_account_request`           | Ask the person in Needs you to link an account to a plugin requirement. Account linking includes use of an existing saved account. Leave credentials to the person. When a request is pending, continue other work and wait for its answer.                                                                       |

For `opensteer_commands` add corresponding command labels to the words/table listing. Place/move,
hosting, sharing, connection edits and metadata rename use that command surface alone. Keep
`plugin_skills` and tool resource references on retained catalogue/device adapters. Update the
`local_server_list` field reference in `packages/agent-tools/src/tools/computer.ts:174` with the
held plugin selector wherever the device capability still takes one. Adjust schema field
descriptions and prompt examples as well as top-level copy.

- `apps/runner/agent-skills/skills/plugins/SKILL.md` becomes the single discovery-to-publish entry.
  `references/writing-a-plugin.md` documents the three parts, page selection, launch/attach,
  in-place versus snapshot source, shell-equivalent placement, persistent paths, connection
  declaration, rollbacks and hosting. `references/code-mode.md` retains direct call batching and
  pending/unknown recovery. `accounts-and-approvals.md` becomes account linking, secret entry and
  mode receipts. Keep Apple Messages references scoped to its device tools. Update
  `agents/openai.yaml`.
- Reduce `tasks/references/apps.md` to opening/embedding plugin pages, cards versus tabs, typed SDK
  and shared pages. Reduce `devices/references/local-server.md` to device selection and a pointer to
  the one plugin publishing reference, with device-local examples only. Change cross-links in Tasks
  and Devices skills. Remove duplicated server formats and approval instructions. In
  `packages/agent-tools/src/guides.ts:24–26,66–112`, replace the separate apps paragraph with “Build
  and publish pages and tools with opensteer:plugins. Open pages from Apps or with tab_open.” Put
  source-based custom UI instructions in the companion workstream's one shared custom UI reference.
  Re-evaluate capability-conditioned guide copy, exported CLI tool registrations and generated tool
  metrics.

## Implementation stages

Each stage boots an upgraded Home and ships with all current entry points working. Where a preceding
stage still exposes an old name, keep only a thin adapter into the new implementation and delete it
at the named cutover. Every stage runs `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm format:check` and
`OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration <the focused files below>`. Move
`hostApiVersion` and `minimumHostApiVersion` together in
`packages/deployment-authority/src/authority.ts:65–66` for each independently shipped wire cutover
(both are 67 at the verified base). Record the why in the commit and run
`OPENSTEER_UPDATE_PERSONAL_WIRE=1 pnpm exec vitest run packages/protocol/src/personal-wire.test.ts`
there, then run the test again without that variable. Reconcile after merging concurrent UI work.
The personal-wire and command-table tests verify the final combined surface.

1. **Registry and migration.** Add registry schema/store, version/ID map and backfill in
   `packages/database/src/{schema,migrations,lock-order,app-store,plugin-store,plugin-settings-store}.ts`
   and engine inventory integration in `apps/host/src/plugins/{engine-storage,plugin-owner-api}.ts`.
   Preserve current wire and behavior. Route old reads and writes through registry adapters within
   the same mutation as their current durable writes, or reconcile the engine's existing durable
   install receipt when the process boundary intervenes. Switch common identity and version reads to
   the registry. Add `packages/database/src/plugin-unification-migration.integration.test.ts` with
   real pre-migration rows, estate-wide ID/ref/capability assertions, rerun/no-op and corrupted
   reference fixtures. Focus integration on that file,
   `packages/database/src/{plugin-store,plugin-settings-store,app-access,app-lifetime,programmable-apps,lock-order-checker}.integration.test.ts`
   and `apps/host/src/runtime/{startup-migrations,personal-hot-paths}.integration.test.ts`. Keep
   engine catalogue/idle and owner versions behavior as pinned by
   `apps/host/src/plugins/{engine-storage,plugin-owner-api,engine-backend,engine-detail}.test.ts`.
2. **One publish and server runtime.** Connect server/start/stop/version/remove/placement commands
   to the registry stores, part validators, fenced Runner handlers, data/cache and tunnel. Handle
   connection-owned server attempts and remove launch approval at the cutover. Translate local
   server grants and legacy tool receipts atomically. Existing clients and the stage-1 wrappers use
   the new service. Old approval views must converge to withdrawn or accepted historical receipts
   without showing a launch prompt. Test remote Home-source install, device-owned source, in-place
   `./data` and dependencies, portable data root, real HTTP/WS and stdio/HTTP MCP through the remote
   Runner, missing secrets, offline intent, failed health, fixed-port collision, replacement and
   crash/stop/disconnect at every handoff. Test the Home shell exception and old local provider
   paths with selected grants. Focus `apps/host/src/apps/app-service.integration.test.ts`,
   `apps/host/src/local-servers/{local-mcp-servers,local-server-plugin-tools,folder-plugin-package,plugin-data-removal,plugin-devices}.integration.test.ts`,
   `apps/host/src/mcp/{computer-placement,selected-grant-listings}.integration.test.ts`,
   `apps/host/src/commands/{command-tools,tool-parity,holds-reach,requests}.integration.test.ts`,
   `packages/database/src/connection-contact-lost.integration.test.ts`. Update
   `apps/runner/src/apps/app-server-manager{,.windows}.test.ts`,
   `apps/runner/src/computer-apps/local-mcp-servers{,.windows}.test.ts`,
   `apps/runner/src/skills/plugin-cache.integration.test.ts` and
   `apps/host/src/server/runner-socket-frame.test.ts` for the same frame union. Pin no lazy launch
   from discovery or page open. Fixture old stopped, waiting, active and blocked installs for
   upgrade and reconnect.
   The folder form of `plugins.install` uses the legacy engine installer until stage 5.
3. **Plugin connection, page serving and owner calls.** Land the internal principal, ancestry and
   cleanup in `agent-connection-store.ts`, `connection-liveness.ts`, `resource-access.ts`,
   `connection-disconnect.ts`, `store.ts`, MCP caller/session/execution code and the runtime. Cut
   owner embedding and legacy SDK over to the canonical gateway. Delete app API tiers and
   Home/Sidebar bindings and migrate dormant connections in the same stage. Binding had required an
   old API approval and cannot survive that cutover safely. Add a focused
   plugin-connections integration test under `apps/host/src/plugins` for owner/Run/connection
   publishing, equal and excessive grant requests, lowered mode, v1 and v2 MCP parent,
   plugin-to-plugin calls, forbidden token issuance, both direct and command mode asks, parent
   revoke-before-send and after-send, child Stop and recursive completion, version handover, legacy
   read-only behavior, grants absent versus unknown IDs, and event filtering. Also run
   `packages/database/src/{agent-connection-store,connection-standing-grant,connection,bridge-connection}.integration.test.ts`,
   `apps/host/src/agent-sessions/agent-sessions.integration.test.ts`,
   `apps/host/src/mcp/{connection-caller,connection-statement-budget,lineage-visibility}.integration.test.ts`,
   `apps/host/src/channels/chat-parity.integration.test.ts`,
   `apps/host/src/apps/{programmable-apps,app-access}.integration.test.ts`,
   `apps/host/src/plugins/supervised-plugin-writes.integration.test.ts` and the hot-path and door
   files above. Update
   `apps/host/src/apps/{app-gateway,app-gateway-bridge,app-bridge,app-routes}.test.ts`,
   `apps/host/src/mcp/connection-contract.test.ts`,
   `apps/host/src/server/host-api-registration.test.ts` and `packages/shared/src/appFrame.test.ts`.
   Prove that a stock owner and a custom owner UI can call and embed one plugin without escalating
   the plugin's own calls.
4. **Hosted versions and shares.** Land the retained artifact pin, Host deploy/start/stop evidence,
   cloud bindings and migration in `hosted-apps-client.ts`, app snapshot/runtime, control-plane
   protocol and `apps/hosted-apps`. Deploy and migrate one live slot, static or server, without
   changing its address, share IDs or volume. Leave current live copy available on failed rollout.
   Test a source edit after publish, exact-operation replay, interrupted initial deploy and
   interrupted replacement, Disconnect before upload and during build, clean removal and
   reconciliation, move/rollback while hosted links stay attached to the live copy, env redaction
   and anonymous page/HTTP traffic. Focus
   `apps/host/src/apps/{hosted-apps,app-access,app-service}.integration.test.ts`,
   `apps/hosted-apps/src/hosted-apps.integration.test.ts`,
   `apps/host/src/commands/{command-tools,tool-parity}.integration.test.ts` and
   `packages/database/src/app-access.integration.test.ts`. Keep
   `apps/host/src/apps/app-snapshot.test.ts`,
   `packages/control-plane-protocol/src/hosted-apps.test.ts` and
   `apps/hosted-apps/src/{builder/builder,runtime/fly-runtime}.test.ts` green, updating assertions
   where the version/digest is now required.
5. **Client and agent cutover.** Move web/mobile/client selectors and agent guides/tools to one
   catalogue. Remove remaining old RPC/tool/command adapters and source tables in the same versioned
   change, after validating the migration fixture across every stage. Remove superseded launch and
   surface code that remained behind migration adapters. Focus the migration test,
   `apps/host/src/commands/{command-tools,tool-parity}.integration.test.ts`,
   `apps/host/src/server/{host,personal-socket,resource-single-row}.integration.test.ts`,
   `apps/host/src/runtime/personal-hot-paths.integration.test.ts`,
   `apps/host/src/apps/{programmable-apps,app-access,hosted-apps}.integration.test.ts`, and
   `packages/database/src/personal-transcript-page.integration.test.ts`. Update
   `apps/web/src/components/apps/{apps-page,app-share,programmable-apps}.interaction.test.tsx`,
   `components/plugins/plugins-area.interaction.test.tsx`,
   `components/workspace/task-app-watch.interaction.test.tsx`,
   `components/settings/sections/connected-agents.interaction.test.tsx`,
   `apps/mobile/src/screens/{apps,plugins}.interaction.test.tsx`,
   `thread/app-frame-links.interaction.test.tsx` and
   `packages/client/src/host/{apps,programmable-apps,transcript-item-view}.test.ts`. Cover Apps
   versus all Plugins, an existing opened and closed tab and legacy transcript card, page isolation,
   share/revoke, hosted state, provider linking and owner escape actions.

Stage 1 leaves these to later stages:

- `app_versions.api_access` is not projected into the registry. Stage 3 (orchestrator decision 1,
  the Supervised `everything` connection for an app whose active version had Read or Read & work)
  must read the legacy column before stage 5 drops it.
- The adapters are never stricter than the legacy tables. A version without a payload projects
  as pruned, an active pointer to a missing version or a foreign engine deployment projects as
  no active version, and the backfill reports them as warnings. The stage 5 drop gate asserts
  integrity before the source tables go.
- `plugin_hosted_deployments` had no version foreign keys at first, because the legacy hosted
  row named versions without one. The stage 4 hosted cutover adds them.

Stage 4 moves cloud publishing onto plugin versions and durable plugin attempts.

- **The hosted service knows each attempt by the Home's operation ID.**
  - Deploy metadata carries `operationId`. Replaying the same ID with the same archive returns the
    same attempt. Replaying it with a different archive is refused.
  - A cancel that names an operation stops only that attempt and releases only that operation's
    upload. If the attempt has not arrived yet, even before the plugin's cloud record exists, the
    cancel fences its ID for the plugin, and a later upload or deploy under that ID is refused.
  - An upload names its operation, so a publisher that crashed after reserving retries at once.
    A replay is recognised only for exactly the same request: archive, start command, data choice
    and a keyed digest of env. A cancelled operation is refused alike before or after arrival.
  - Each cloud record names the attempt whose release is live; only that attempt reads as live.
  - `GET /v1/apps/:appId/operations/:operationId` reports the attempt's exact state and whether it
    is the live copy.
  - The deploy route checks the archive digest the metadata names before anything ships or is
    queued, and the build worker checks it again before building.
- **Each hosted version pins its exact source** in `plugin_hosted_sources`
  (`packages/database/src/plugin-hosted-attempts.ts`): a verified snapshot in the stage 2
  package store and the archive digest built from it, taken once per version. A version with a
  package snapshot ships that snapshot. A static version ships its page blobs. An in-place server
  version is pinned from its folder at its first cloud publish, and only while it is the active
  version, so a later edit of the folder never changes what a rollback ships. Deploy and rollback
  name the exact version. Pinning from Agent home reads the folder, so it needs the computer's
  Files switch, its standing and the caller's grant (`admitPluginHomeSource`), for a person as
  for an agent. A version already pinned ships its snapshot without them.
- **Each hosted attempt is a durable plugin attempt**: a `plugin_server_attempts` row with
  backend `hosted`. Its ID is the operation ID, derived from the owner, plugin, command, asker
  and idempotency key, so a replay of the same command is the same attempt. The plugin is its
  resource, the version its generation and the archive digest its source.
  - `recordHostedAttempt` writes it under the connection row lock, with the agent's admission
    repeated there, before `register()`, any upload or any other request leaves the Home. One
    attempt is open per plugin. A person's attempt has no connection.
  - `connectionAttempts` lists an agent's open hosted attempts, so Disconnect stops them.
    `stopPluginServerAttempt` (`apps/host/src/runtime/plugin-server-stopper.ts`) stops this Home's
    own work on the attempt, cancels the exact operation and asks again until the service
    reports a terminal state. A Home with no account link, or whose link the account refuses,
    can never ask: the attempt ends there with contact lost. Any other failure asks again.
  - Every write of the hosted row's operation is gated, in its transaction, on that attempt still
    being open, so a publish that Disconnect or cancel ended while `register()` was out is never
    shown in flight or shipped.
  - A replay answers exactly what its attempt shows: live is done; failed or cancelled is failed;
    contact lost is unknown; the same key naming another version is refused before anything
    leaves the Home.
  - The Home never sends a deploy twice. It reads the operation's exact status, fences an
    operation the service never received, and settles the attempt with the hosted row in one
    transaction (`AppStore.settleHostedAttempt`): `live`, `failed`, or `cancelled` when it never
    took effect. Contact lost leaves the outcome unknown.
  - A Host that restarts resumes every open attempt the same way.
  - Version pruning keeps every version the hosted row or an open attempt names.
- **`plugins.hosted.deploy`, `plugins.hosted.cancel` and `plugins.hosted.remove`** go through
  `dispatchCommand`. `admitCommand` asks a connection for lineage unless the plugin is its own.
  Deploy and remove need write reach to the plugin (a read-write installed-plugin grant, or
  server placement on its computer) whatever its lineage. Cancel only narrows: its own lineage
  while its grant still names the plugin, or write reach. Outside the grant every one of them
  reads as not found.
- **Migration `0152_hosted_plugin_versions_contract`** drops the legacy `app_hosted_*` tables,
  their adapter and the columns that only repeated the attempt. It adds the live, operation and
  failure version keys, `plugin_hosted_sources` and the hosted attempt shape. A legacy row that
  names a version its plugin no longer has keeps its record without that version, so the keys
  are validated at once and no later write can fail on an old orphan.
- Deleting a plugin while its first publish is out, before its hosted row exists, still owes the
  cloud a removal: the delete queues the cleanup, and a `register()` that lands afterwards is
  queued again.
- Nothing sweeps the package snapshot store yet. Its references live outside the database too
  (the plugin skill cache, `PluginPackageService`), so a database-only sweep would delete live
  packages. A sweep needs one reference registry first. Pinned sources stay until their version
  is removed.

When agent descriptions or guides change (including partial cutovers), update
`tests/agent-context-budget.json` with the repo's measurement in
`tests/agent-context-budget.test.ts` and compare it to the parent using
`node scripts/check-agent-context-budget.mjs <parent-metrics> tests/agent-context-budget.json`.
Compare Run and selected/everything connected profiles, tool schemas, guide bytes and preload. In
stages 2, 3 and 5 run the credential-free `pnpm exec vitest run evals/agent-tools` and add focused
cases in `evals/agent-tools/cases.ts` for publish and open, placed remote/absent grant,
account/input waits, plugin discovery/call and version change. Run each focused real-engine case
with `pnpm eval:agent-tools --engine codex --case <case-id> --samples 1 --out <outside-checkout>`
(`pnpm eval:agent-tools --help` explains the options). Use disposable
fixtures and inspect run/result/summary artifacts. Compare only a baseline with the same authority
contract. Report unavailable real-engine runs as unverified.

## Parallel workstream boundaries

- **Theme removal and custom web publication.** Stages 2–5 intersect
  `packages/protocol/src/{host-api,command-table,command-words,client,resources,personal-wire.baseline.json}`,
  `packages/deployment-authority/src/authority.ts`,
  `apps/host/src/{commands,server,runtime/runtime.ts}`, and
  `packages/database/src/{resource-access,schema,migrations,lock-order}.ts`. Agree migration
  ordering on the merged branch and never overwrite a selected migration number. Re-generate the
  command docs and personal-wire baseline from both inputs after resolving. The custom UI work owns
  `ui.publish/activate/get`, signed source revision, stock fallback and theme-stack removal. This
  plan owns `apps.surface.*`/surface data removal. They share `home-route.tsx`, `app-shell.tsx`,
  client sync/capabilities and `packages/agent-tools/src/guides.ts`/Tasks customize references.
  Preserve the frame-level theme event and tokens when deleting global theme settings. Route custom
  UI builds with the person session and own CSP, retaining distinct per-plugin origins and visitor
  behavior.
- **Desktop and mobile custom UI.** Stage 5 intersects desktop attach/renderer routing and mobile
  `home.tsx`, `new-task.tsx`, plugin/App screen navigation, `thread/app-frame.tsx` and the shared
  client API. Stage 3 already deletes the former surface screens and shares those entry files. Keep
  Expo runtime compatibility independent of the Host wire number. Both stock and installed custom UI
  use `plugins.page.view` and `plugins.call` with the same Home session APIs. A plugin frame remains
  isolated from the desktop system bridge and Expo native modules. Coordinate a test of going stock
  → custom → stock while an owner plugin page is open. Ensure stale custom builds fall back on the
  final minimum version, including legacy page IDs and safe mode.

## Decisions and remaining risk

- **Legacy Read and Read & work.** This plan preserves explicit approvals as old-SDK-only
  delegations to the exact historical version. That adds a bounded migration rule to central
  admission. The alternative is to require affected pages to be republished with a new grant, which
  breaks working owner dashboards on upgrade. Keep that migration unless dropping old dashboard
  integration is an acceptable release tradeoff.
- **Mutable in-place code.** Keep existing HTTP apps working from their folders. Treat changes in
  place as code changes by whoever has shell-equivalent access to that folder. Make cloud and remote
  deployments reproducible with pinned source, and offer explicit snapshot publication for an
  in-place app that needs exact rollback. No additional product decision is needed unless
  publication itself must freeze all code, including existing working directories.
- **Operational risks to prove in stages 2–4.** A genuine device loss cannot prove a process ended.
  Uncertainty must stay visible and prevent implicit replay. An app folder, engine deployment or
  public slot can be replaced while a request is in flight. Fence every boundary and hold artifacts
  until terminal evidence. For cross-device data movement, keep data on the old device by default
  and make explicit transfer a separate Files-authorized action. The migration assumes no access to
  an offline Runner's disk and must work with preserved legacy data keys.
