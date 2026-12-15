import { isDeepStrictEqual } from "node:util";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  CommandRequestPartSchema,
  OpensteerError,
  raisedBeforeEffect,
  accountAccessCovers,
  PluginAccountAccessSchema,
  type PluginAccountAccess,
  pluginAgentAccessWidened,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Insertable, type Transaction } from "kysely";
import type { DatabaseSchema, RequestRow } from "./schema.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { preparePendingCancellation } from "./request-cancellation.js";
import { lockRequestThreads, refreshRequestState } from "./request-persistence.js";
import { jsonValue } from "./store-primitives.js";

/** The person's switch on a plugin for agents: Off, or All (the grant and the mode decide). */
/** A damaged selection cannot make its plugin unrestricted or block unrelated plugins. */
function savedAccountAccess(value: unknown) {
  return value == null ? undefined : (PluginAccountAccessSchema.safeParse(value).data ?? []);
}

export type PluginAgentAccess = "all" | "off";
export type PluginExecutionRecord = Selectable<DatabaseSchema["pluginExecutions"]>;
export const pluginAccountDisconnected =
  "Plugin account disconnected. Reconnect it before starting new work.";
const liveExecutionStates = ["running", "waiting", "answered"] as const;
const pluginRequestKinds = ["plugin.account", "plugin.approval", "plugin.input"] as const;
const expiredPayloadTitle = "Plugin data expired";
const linkCommand = sql<boolean>`command->>'type' = 'plugins.account.link'`;
const isPluginRequest = sql<boolean>`(kind = any(${pluginRequestKinds}::text[]) or ${linkCommand})`;
const linksFor = (pluginIds: readonly string[]) => sql<boolean>`(
  (kind = 'plugin.account' and payload->>'plugin' = any(${pluginIds}::text[]))
  or (${linkCommand} and command #>> '{command,pluginId}' = any(${pluginIds}::text[]))
)`;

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
  request: Pick<RequestRow, "id" | "kind" | "status" | "payload" | "command">,
  title: string,
) {
  // Keep the target and digests for re-admission, deduplication and a remembered
  // decline. No account, consent, free text or approval result belongs here.
  if (request.command?.type === "plugins.account.link") {
    const part = CommandRequestPartSchema.parse(request.command);
    const { pluginId, requirement, scope } = part.command;
    await tx
      .updateTable("requests")
      .set({
        command: jsonValue(
          CommandRequestPartSchema.parse({
            ...part,
            command: { type: part.type, pluginId, requirement, scope },
            agentReason: null,
            notes: [],
            summary: title,
            sentence: title,
            gives: null,
            proposer: { ...part.proposer, taskTitle: null },
            ...(part.outcome?.status === "done" ? { outcome: { status: "done" } } : {}),
          }),
        ),
        presentation: jsonValue({
          kind: "external",
          title,
          subject: { kind: request.kind, id: request.id },
        }),
      })
      .where("id", "=", request.id)
      .execute();
    return;
  }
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
    const rows = await this.database
      .selectFrom("pluginAgentSettings")
      .select(["pluginId", "access", "author", "accountAccess"])
      .where("ownerUserId", "=", owner)
      .execute();
    return rows.map(({ accountAccess, ...row }) => ({
      ...row,
      ...(accountAccess === null ? {} : { accountAccess: savedAccountAccess(accountAccess) }),
    }));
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
    accountAccess?: PluginAccountAccess | null,
    expectedAccountAccess?: PluginAccountAccess | null,
  ) {
    if (!["all", "off"].includes(access))
      throw new OpensteerError({ code: "bad_request", message: "Choose all or off." });
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await requirePersonalOwner(tx, owner);
      const stored = await tx
        .selectFrom("pluginAgentSettings")
        .select(["access", "accountAccess"])
        .where("ownerUserId", "=", owner)
        .where("pluginId", "=", plugin)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const previous = stored?.access ?? "all";
      const current = savedAccountAccess(stored?.accountAccess);
      // Both lists have already been validated and sorted by account ID.
      if (
        expectedAccountAccess !== undefined &&
        (previous !== "all" || !isDeepStrictEqual(current ?? null, expectedAccountAccess))
      )
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "conflict",
            message: "Plugin access changed. Read the plugin again before updating its accounts.",
          }),
        );
      const next = accountAccess === undefined ? current : (accountAccess ?? undefined);
      if (
        widens &&
        (pluginAgentAccessWidened(previous, access) || !accountAccessCovers(current, next))
      )
        await widens(tx);
      const patch =
        accountAccess === undefined
          ? {}
          : {
              accountAccess:
                accountAccess === null
                  ? null
                  : sql<PluginAccountAccess>`${JSON.stringify(accountAccess)}::jsonb`,
            };
      const changed = await tx
        .insertInto("pluginAgentSettings")
        .values({
          ownerUserId: owner,
          pluginId: plugin,
          access,
          ...patch,
          author: "agent",
          versionAuthors: {},
        })
        .onConflict((c) =>
          c
            .columns(["ownerUserId", "pluginId"])
            .doUpdateSet({ access, ...patch })
            .where(
              sql<boolean>`plugin_agent_settings.access <> excluded.access
                or (${accountAccess !== undefined} and plugin_agent_settings.account_access is distinct from excluded.account_access)`,
            ),
        )
        .returning("pluginId")
        .executeTakeFirst();
      if (changed) mutation.bumpResource("plugin");
      return {
        accessChanged: previous !== access,
        narrowed: pluginAgentAccessWidened(access, previous) || !accountAccessCovers(next, current),
      };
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
        .where(isPluginRequest);
      const pluginRequest = sql<boolean>`(
        presentation #>> '{plugin,plugin,id}' = any(${pluginIds}::text[])
        or ${linksFor(pluginIds)}
        or (kind = 'plugin.account' and coalesce((payload #> '{consent,sites}') ?| ${accountSites}::text[], false))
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
        .select([
          "id",
          "kind",
          "status",
          "payload",
          "command",
          "originatingThreadId",
          "originatingNodeId",
        ])
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      for (const request of requests) {
        await scrubRequest(tx, request, title);
        await refreshRequestState(tx, request.id);
        if (request.originatingThreadId) mutation.purge(`thread:${request.originatingThreadId}`);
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
  pendingAccountLinks(owner: UserId, pluginId: string) {
    return this.database
      .selectFrom("requests")
      .select("id")
      .where("requestedBy", "=", owner)
      .where("status", "=", "pending")
      .where(linksFor([pluginId]))
      .execute();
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
        .where(isPluginRequest);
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
            callsToPlugins(plugins),
          ]),
        )
        .execute();
      const ids = executions.map(({ id }) => id);
      const requests = await related
        // The person can unlink A to satisfy an outstanding ask with B.
        // Only an execution is tied to the old account.
        .where(sql<boolean>`not (status = 'pending' and coalesce(${linksFor(pluginIds)},false))`)
        .where((eb) =>
          eb.or([
            linksFor(pluginIds),
            sql<boolean>`presentation #>> '{plugin,plugin,id}' = any(${pluginIds}::text[])`,
            sql<boolean>`payload ->> 'executionId' = any(${ids}::text[])`,
          ]),
        )
        .select([
          "id",
          "kind",
          "status",
          "payload",
          "command",
          "originatingThreadId",
          "originatingNodeId",
        ])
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
            .select(["id", "state", "caller", "mode"])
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
        if (request.originatingThreadId) mutation.purge(`thread:${request.originatingThreadId}`);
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
      >
    >,
    runId?: import("@opensteer/core").RunId | null,
  ) {
    return this.database
      .updateTable("pluginExecutions")
      .set({ ...input, updatedAt: new Date() })
      .where("id", "=", id)
      .where("state", "in", ["running", "waiting", "answered"])
      .$if(runId !== undefined, (query) =>
        query.where("runId", runId === null ? "is" : "=", runId ?? null),
      )
      .returningAll()
      .executeTakeFirst();
  }
  async update(id: string, input: Parameters<PluginAgentStore["updateLive"]>[1]) {
    return (await this.updateLive(id, input)) ?? (await this.execution(id))!;
  }
  unfinished() {
    return this.database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("state", "in", ["running", "waiting", "answered"])
      .execute();
  }
}
