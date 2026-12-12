import { commitPersonalMutation } from "./personal-mutation.js";
import { OpensteerError, pluginAgentAccessWidened, type UserId } from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Insertable, type Transaction } from "kysely";
import type { DatabaseSchema, RequestRow } from "./schema.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { preparePendingCancellation } from "./request-cancellation.js";
import { lockRequestThreads, refreshRequestState } from "./request-persistence.js";
import { jsonValue } from "./store-primitives.js";

/** The person's switch on a plugin for agents: Off, or All (the grant and the mode decide). */
export type PluginAgentAccess = "all" | "off";
export type PluginExecutionRecord = Selectable<DatabaseSchema["pluginExecutions"]>;
export const pluginAccountDisconnected =
  "Plugin account disconnected. Reconnect it before starting new work.";
const liveExecutionStates = ["running", "waiting", "answered"] as const;
const pluginRequestKinds = ["plugin.account", "plugin.approval", "plugin.input"] as const;
const expiredPayloadTitle = "Plugin data expired";

type PluginToolNamespace = { namespace: string; path: string };
type PluginPayloadTarget = PluginToolNamespace & { id: string };

function callsToPlugins(plugins: readonly PluginToolNamespace[]) {
  return sql<boolean>`exists (
    select 1 from jsonb_array_elements(
      coalesce(result #> '{data,execution,toolCalls}', result #> '{execution,toolCalls}', '[]'::jsonb)
    ) as call
    where split_part(call ->> 'name', '.', 1) = any(${plugins.map(({ namespace }) => namespace)}::text[])
      or exists (
        select 1 from unnest(${plugins.map(({ path }) => path)}::text[]) as prefix
        where starts_with(call ->> 'name', prefix || '.')
          or starts_with(call ->> 'name', prefix || '[')
      )
  )`;
}

async function scrubRequest(
  tx: Transaction<DatabaseSchema>,
  request: Pick<RequestRow, "id" | "kind" | "status" | "payload">,
  title: string,
) {
  // Keep a valid historical receipt. Drop its message, schema, arguments, consent and answer.
  const payload =
    request.payload.kind === "plugin.account"
      ? {
          kind: request.payload.kind,
          plugin: "disconnected",
          requirement: "disconnected",
          scope: request.payload.scope,
          consent: { digest: "0".repeat(64), sites: [], credential: "sealed" as const },
        }
      : request.payload;
  await tx
    .updateTable("requests")
    .set({
      payload: jsonValue(payload),
      presentation: jsonValue({
        kind: "external",
        title,
        subject: { kind: request.kind, id: request.id },
      }),
      response:
        request.status === "fulfilled" || request.status === "declined"
          ? jsonValue({ kind: "external", value: { decision: request.status } })
          : null,
    })
    .where("id", "=", request.id)
    .execute();
}

export class PluginAgentStore {
  readonly database: Kysely<DatabaseSchema>;
  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }
  /** Every plugin's access, read on each authorization; per-version provenance stays out of it. */
  async settings(owner: UserId) {
    await requirePersonalOwner(this.database, owner);
    return this.database
      .selectFrom("pluginAgentSettings")
      .select(["pluginId", "access", "author"])
      .where("ownerUserId", "=", owner)
      .execute();
  }
  /**
   * Who wrote each named version, keyed `plugin\u0000version` by the name the reader gave; unnamed
   * versions are not read. An author is recorded under the plugin's version number. A reader that
   * holds the engine's deployment ID instead has it resolved to that number in the same statement.
   */
  async versionAuthors(
    owner: UserId,
    versions: readonly { pluginId: string; version: string | number }[],
  ): Promise<ReadonlyMap<string, "catalog" | "agent">> {
    await requirePersonalOwner(this.database, owner);
    if (!versions.length) return new Map();
    const named = versions.map(({ pluginId, version }) => ({ pluginId, version: String(version) }));
    const { rows } = await sql<{ pluginId: string; version: string; author: string | null }>`
      select v."pluginId", v.version,
        s.version_authors ->> coalesce(deployed.version::text, v.version) as author
      from jsonb_to_recordset(${JSON.stringify(named)}::jsonb) as v("pluginId" text, version text)
      join plugin_agent_settings s on s.plugin_id = v."pluginId" and s.owner_user_id = ${owner}
      left join plugin_versions deployed on deployed.plugin_id = v."pluginId"
        and deployed.sandbox->>'deploymentId' = v.version`.execute(this.database);
    return new Map(
      rows.flatMap((row) =>
        row.author === "catalog" || row.author === "agent"
          ? [[`${row.pluginId}\u0000${row.version}`, row.author] as const]
          : [],
      ),
    );
  }
  /**
   * `widens` is called under the setting's row lock when the change lets agents do more
   * (`pluginAgentAccessWidened`, against what is stored): the person's door asks them present.
   */
  async setAccess(
    owner: UserId,
    plugin: string,
    access: PluginAgentAccess,
    widens?: (tx: Kysely<DatabaseSchema>) => Promise<void>,
  ) {
    if (!["all", "off"].includes(access))
      throw new OpensteerError({ code: "bad_request", message: "Choose all or off." });
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      await requirePersonalOwner(tx, owner);
      if (widens) {
        const stored = await tx
          .selectFrom("pluginAgentSettings")
          .select("access")
          .where("ownerUserId", "=", owner)
          .where("pluginId", "=", plugin)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (pluginAgentAccessWidened(stored?.access ?? "all", access)) await widens(tx);
      }
      const changed = await tx
        .insertInto("pluginAgentSettings")
        .values({
          ownerUserId: owner,
          pluginId: plugin,
          access,
          author: "agent",
          versionAuthors: {},
        })
        .onConflict((c) =>
          c
            .columns(["ownerUserId", "pluginId"])
            .doUpdateSet({ access })
            .where("pluginAgentSettings.access", "!=", access),
        )
        .returning("pluginId")
        .executeTakeFirst();
      if (changed) mutation.bumpResource("plugin");
    });
  }
  unfinishedRequest(requestId: import("@opensteer/core").RequestId) {
    return this.database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("requestId", "=", requestId)
      .where("state", "in", ["running", "waiting", "answered"])
      .executeTakeFirst();
  }
  execution(id: string) {
    return this.database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
  }
  async scrubWorkspacePayloads(
    owner: UserId,
    targets: {
      versions: readonly string[];
      pluginIds: readonly string[];
      namespaces: readonly PluginToolNamespace[];
      accountSites?: readonly string[];
    },
    cutoff?: Date,
  ) {
    const accountSites = targets.accountSites ?? [];
    if (!targets.versions.length && !accountSites.length) return;
    const { pluginIds } = targets;
    const removedPluginIds = cutoff ? [] : pluginIds;
    const title = cutoff ? expiredPayloadTitle : "Plugin removed";
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      await requirePersonalOwner(tx, owner);
      const related = tx
        .selectFrom("requests")
        .where("requestedBy", "=", owner)
        .where("kind", "in", pluginRequestKinds);
      const pluginRequest = sql<boolean>`(
        presentation #>> '{plugin,plugin,id}' = any(${pluginIds}::text[])
        or (kind = 'plugin.account' and (
          payload ->> 'plugin' = any(${pluginIds}::text[])
          or coalesce((payload #> '{consent,sites}') ?| ${accountSites}::text[], false)
        ))
      )`;
      const executionId = sql<string>`payload ->> 'executionId'`;
      const workspaceExecutions = tx
        .selectFrom("pluginExecutions")
        .select("id")
        .where("ownerUserId", "=", owner)
        .where((eb) => (cutoff ? eb("createdAt", "<=", cutoff) : eb.val(true)))
        .where("state", "not in", liveExecutionStates)
        .where((eb) =>
          eb.or([
            eb("id", "in", related.where(pluginRequest).select(executionId.as("execution"))),
            sql<boolean>`exists (
              select 1 from jsonb_array_elements(coalesce(result -> 'targets', '[]'::jsonb)) as target
              where target ->> 'version' = any(${targets.versions}::text[])
                or target ->> 'plugin' = any(${removedPluginIds}::text[])
            )`,
            sql<boolean>`result -> 'targets' is null and ${callsToPlugins(targets.namespaces)}`,
          ]),
        );
      const ids = targets.versions.length
        ? (await workspaceExecutions.execute()).map(({ id }) => id)
        : [];
      const requestsToScrub = related
        .where("status", "!=", "pending")
        .where(
          sql<boolean>`not (
          presentation ->> 'title' = ${title}
          and coalesce(presentation #>> '{subject,id}' = id, false)
          and not (presentation ? 'plugin')
        )`,
        )
        .where((eb) =>
          eb.or([
            cutoff ? eb.and([pluginRequest, eb("createdAt", "<=", cutoff)]) : pluginRequest,
            sql<boolean>`${executionId} = any(${ids}::text[])`,
          ]),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("pluginExecutions as live")
                .whereRef("live.ownerUserId", "=", "requests.requestedBy")
                .where("live.state", "in", liveExecutionStates)
                .where((eb) =>
                  eb.or([
                    eb("live.id", "=", executionId),
                    eb("live.requestId", "=", eb.ref("requests.id")),
                  ]),
                )
                .select("live.id"),
            ),
          ),
        );
      await lockRequestThreads(
        tx,
        (await requestsToScrub.select("originatingThreadId").execute()).map(
          ({ originatingThreadId }) => originatingThreadId,
        ),
      );
      const requests = await requestsToScrub
        .select(["id", "kind", "status", "payload", "originatingThreadId", "originatingNodeId"])
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      for (const request of requests) {
        await scrubRequest(tx, request, title);
        await refreshRequestState(tx, request.id);
        mutation.purge(`thread:${request.originatingThreadId}`);
        if (request.originatingNodeId) mutation.fence(`node:${request.originatingNodeId}`);
      }
      if (requests.length) mutation.fence("shell");
      if (ids.length) {
        // Match the disconnect lock order: requests first, then executions in ID order.
        const completed = await tx
          .selectFrom("pluginExecutions")
          .select("id")
          .where(sql<boolean>`id = any(${ids}::text[])`)
          .where("state", "=", "completed")
          .where("result", "is not", null)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        if (completed.length)
          await tx
            .updateTable("pluginExecutions")
            .set({ result: null })
            .where(sql<boolean>`id = any(${completed.map(({ id }) => id)}::text[])`)
            .execute();
      }
    });
  }
  async purgeAccountData(
    owner: UserId,
    plugins: readonly PluginPayloadTarget[],
    active: readonly string[],
  ) {
    if (!plugins.length) return [];
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await requirePersonalOwner(tx, owner);
      const related = tx
        .selectFrom("requests")
        .where("requestedBy", "=", owner)
        .where("kind", "in", pluginRequestKinds);
      const pluginIds = plugins.map(({ id }) => id);
      const requestsForPlugins = related.where(
        sql<boolean>`presentation #>> '{plugin,plugin,id}' = any(${pluginIds}::text[])`,
      );
      // Older executions have no app ID. The engine's trusted call log names their tool namespace.
      const executions = await tx
        .selectFrom("pluginExecutions")
        .select("id")
        .where("ownerUserId", "=", owner)
        .where((eb) =>
          eb.or([
            ...(active.length ? [eb("id", "in", [...active])] : []),
            eb(
              "id",
              "in",
              requestsForPlugins.select(sql<string>`payload ->> 'executionId'`.as("execution")),
            ),
            sql<boolean>`exists (
              select 1 from jsonb_array_elements(coalesce(result -> 'targets', '[]'::jsonb)) as target
              where target ->> 'plugin' = any(${pluginIds}::text[])
            )`,
            sql<boolean>`host_call->>'plugin' = any(${pluginIds}::text[])
              or (host_call->'plugins') ?| ${pluginIds}::text[]`,
            callsToPlugins(plugins),
          ]),
        )
        .execute();
      const ids = executions.map(({ id }) => id);
      const requests = await related
        .where((eb) =>
          eb.or([
            sql<boolean>`presentation #>> '{plugin,plugin,id}' = any(${pluginIds}::text[])`,
            sql<boolean>`payload ->> 'executionId' = any(${ids}::text[])`,
          ]),
        )
        .select(["id", "kind", "status", "payload", "originatingThreadId", "originatingNodeId"])
        .orderBy("id")
        .execute();
      const now = mutation.state.now;
      const cancellation = requests.length
        ? await preparePendingCancellation(tx, {
            requestIds: requests.map(({ id }) => id),
            reason: "plugin-interrupted",
            resolvedAt: now,
          })
        : undefined;
      await lockRequestThreads(
        tx,
        requests.map(({ originatingThreadId }) => originatingThreadId),
      );
      for (const request of requests) {
        await scrubRequest(tx, request, "Plugin account disconnected");
      }
      // Request rows precede executions, which precede any response commands locked by cancellation.
      const lockedExecutions = ids.length
        ? await tx
            .selectFrom("pluginExecutions")
            .select(["id", "state", "caller", "mode", "runner"])
            .where("id", "in", ids)
            .orderBy("id")
            .forNoKeyUpdate()
            .execute()
        : [];
      if (lockedExecutions.length)
        await tx
          .updateTable("pluginExecutions")
          .set({
            result: null,
            hostCall: sql`host_call - 'sealed'`,
            reason: pluginAccountDisconnected,
            state: "interrupted",
            updatedAt: now,
          })
          .where(
            "id",
            "in",
            lockedExecutions.map(({ id }) => id),
          )
          .execute();
      const cancelled = new Set(await cancellation?.apply());
      for (const request of requests) {
        if (!cancelled.has(request.id)) await refreshRequestState(tx, request.id);
        mutation.purge(`thread:${request.originatingThreadId}`);
        if (request.originatingNodeId) mutation.fence(`node:${request.originatingNodeId}`);
      }
      if (requests.length) mutation.fence("shell");
      return lockedExecutions.filter(({ state }) =>
        ["running", "waiting", "answered"].includes(state),
      );
    });
  }
  takeForRun(row: PluginExecutionRecord, runId: import("@opensteer/core").RunId) {
    return this.database
      .updateTable("pluginExecutions")
      .set({ runId, handoff: false, updatedAt: new Date() })
      .where("id", "=", row.id)
      .where("runId", "=", row.runId!)
      .where("state", "=", "answered")
      .where((eb) => eb.or([eb("handoff", "=", true), eb("runId", "=", runId)]))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("runs")
            .select("id")
            .where("id", "=", runId)
            .where("status", "in", ["starting", "running", "waiting"]),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("commands")
              .select("id")
              .whereRef("commands.runId", "=", "pluginExecutions.runId")
              .where("type", "=", "run.interrupt")
              .where(sql<boolean>`authority_source ->> 'kind' <> 'request-hold'`),
          ),
        ),
      )
      .returningAll()
      .executeTakeFirst();
  }
  async insert(input: Insertable<DatabaseSchema["pluginExecutions"]>) {
    return this.database
      .insertInto("pluginExecutions")
      .values(input)
      .onConflict((c) => c.column("id").doNothing())
      .returning("id")
      .executeTakeFirst();
  }
  attachInteraction(
    transaction: Transaction<DatabaseSchema>,
    previous: PluginExecutionRecord,
    requestId: NonNullable<PluginExecutionRecord["requestId"]>,
    interactionId: string,
  ) {
    return transaction
      .updateTable("pluginExecutions")
      .set({ requestId, interactionId, updatedAt: new Date() })
      .where("id", "=", previous.id)
      .where("state", "=", "waiting")
      .where("runId", previous.runId === null ? "is" : "=", previous.runId)
      .where("interactionId", previous.interactionId === null ? "is" : "=", previous.interactionId)
      .returningAll()
      .executeTakeFirst();
  }
  updateLive(
    id: string,
    input: Partial<
      Pick<
        PluginExecutionRecord,
        | "state"
        | "requestId"
        | "interactionId"
        | "handoff"
        | "result"
        | "reason"
        | "terminalEvidenceAt"
        | "contactLostAt"
        | "hostCall"
      >
    >,
    runId?: import("@opensteer/core").RunId | null,
    expiringInteraction?: string,
  ) {
    return this.database
      .updateTable("pluginExecutions")
      .set({ ...input, updatedAt: new Date() })
      .where("id", "=", id)
      .where("state", "in", ["running", "waiting", "answered"])
      .$if(expiringInteraction !== undefined, (query) =>
        query
          .where("interactionId", "=", expiringInteraction!)
          .where("state", "in", ["waiting", "answered"]),
      )
      .$if(runId !== undefined, (query) =>
        query.where("runId", runId === null ? "is" : "=", runId ?? null),
      )
      .returningAll()
      .executeTakeFirst();
  }
  async update(id: string, input: Parameters<PluginAgentStore["updateLive"]>[1]) {
    return (await this.updateLive(id, input)) ?? (await this.execution(id))!;
  }
  /** Advance exactly the host round we read. A concurrent cancellation, answer or
   * driver changing that round always wins over a stale continuation. */
  moveHostCall(
    previous: PluginExecutionRecord,
    state: "waiting" | "answered" | "running",
    hostCall: NonNullable<PluginExecutionRecord["hostCall"]>,
    interaction?: Pick<PluginExecutionRecord, "requestId" | "interactionId">,
  ) {
    return this.database
      .updateTable("pluginExecutions")
      .set({ state, hostCall, ...interaction, updatedAt: new Date() })
      .where("id", "=", previous.id)
      .where("runner", "=", "host")
      .where("state", "=", previous.state)
      .where("runId", previous.runId === null ? "is" : "=", previous.runId)
      .where("requestId", previous.requestId === null ? "is" : "=", previous.requestId)
      .where(sql<boolean>`host_call = ${JSON.stringify(previous.hostCall)}::jsonb`)
      .returningAll()
      .executeTakeFirst();
  }
  /** Unfinished executions, of one runner when named. */
  unfinished(runner?: PluginExecutionRecord["runner"]) {
    return this.database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("state", "in", ["running", "waiting", "answered"])
      .$if(runner !== undefined, (query) => query.where("runner", "=", runner!))
      .execute();
  }
  /**
   * Claims a host execution's send for `round`: once, while it still runs and nothing was sent in
   * that round. Undefined when it was claimed, ended or moved to another round: do not send.
   */
  claimHostSend(id: string, round: number, expected?: PluginExecutionRecord["hostCall"]) {
    return this.database
      .updateTable("pluginExecutions")
      .set({
        hostCall: sql`jsonb_set(host_call, '{sentAt}', to_jsonb(now()))`,
        updatedAt: new Date(),
      })
      .where("id", "=", id)
      .where("runner", "=", "host")
      .where("state", "=", "running")
      .$if(expected !== undefined, (query) =>
        query.where(sql<boolean>`host_call = ${JSON.stringify(expected)}::jsonb`),
      )
      .where(sql<boolean>`(host_call->>'round')::integer = ${round}`)
      .where(sql<boolean>`coalesce(host_call->'sentAt', 'null'::jsonb) = 'null'::jsonb`)
      .returningAll()
      .executeTakeFirst();
  }
}
