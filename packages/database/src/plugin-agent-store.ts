import { commitPersonalMutation } from "./personal-mutation.js";
import { OpensteerError, type UserId } from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Insertable, type Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { preparePendingCancellation } from "./request-cancellation.js";
import { lockRequestThreads, refreshRequestState } from "./request-persistence.js";
import { jsonValue } from "./store-primitives.js";

export type PluginAgentAccess = "all" | "read-only" | "off";
export type PluginExecutionRecord = Selectable<DatabaseSchema["pluginExecutions"]>;
export const pluginAccountDisconnected =
  "Plugin account disconnected. Reconnect it before starting new work.";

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
  /** Who wrote each named version, keyed `plugin\u0000version`; unnamed versions are not read. */
  async versionAuthors(
    owner: UserId,
    versions: readonly { pluginId: string; version: string }[],
  ): Promise<ReadonlyMap<string, "catalog" | "agent">> {
    await requirePersonalOwner(this.database, owner);
    if (!versions.length) return new Map();
    const { rows } = await sql<{ pluginId: string; version: string; author: string | null }>`
      select v."pluginId", v.version, s.version_authors ->> v.version as author
      from jsonb_to_recordset(${JSON.stringify(versions)}::jsonb) as v("pluginId" text, version text)
      join plugin_agent_settings s on s.plugin_id = v."pluginId" and s.owner_user_id = ${owner}`.execute(
      this.database,
    );
    return new Map(
      rows.flatMap((row) =>
        row.author === "catalog" || row.author === "agent"
          ? [[`${row.pluginId}\u0000${row.version}`, row.author] as const]
          : [],
      ),
    );
  }
  async setAccess(owner: UserId, plugin: string, access: PluginAgentAccess) {
    if (!["all", "read-only", "off"].includes(access))
      throw new OpensteerError({ code: "bad_request", message: "Choose all, read-only or off." });
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      await requirePersonalOwner(tx, owner);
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
  async purgeAccountData(
    owner: UserId,
    plugins: readonly { id: string; namespace: string; path: string }[],
    active: readonly string[],
  ) {
    if (!plugins.length) return [];
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await requirePersonalOwner(tx, owner);
      const related = tx
        .selectFrom("requests")
        .where("requestedBy", "=", owner)
        .where("kind", "in", ["plugin.account", "plugin.approval", "plugin.input"]);
      const pluginIds = plugins.map(({ id }) => id);
      const requestsForPlugins = related.where(
        sql<boolean>`presentation #>> '{plugin,plugin,id}' = any(${pluginIds}::text[])`,
      );
      const paths = plugins.map(({ namespace }) => namespace);
      const expressions = plugins.map(({ path }) => path);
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
            sql<boolean>`exists (
              select 1 from jsonb_array_elements(
                coalesce(result #> '{data,execution,toolCalls}', result #> '{execution,toolCalls}', '[]'::jsonb)
              ) as call
              where split_part(call ->> 'name', '.', 1) = any(${paths}::text[])
                or exists (
                  select 1 from unnest(${expressions}::text[]) as prefix
                  where starts_with(call ->> 'name', prefix || '.')
                    or starts_with(call ->> 'name', prefix || '[')
                )
            )`,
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
      // Keep a valid historical receipt. Drop its message, schema, arguments, consent and answer.
      for (const request of requests) {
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
              title: "Plugin account disconnected",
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
    await this.database
      .insertInto("pluginExecutions")
      .values(input)
      .onConflict((c) => c.column("id").doNothing())
      .execute();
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
        "state" | "requestId" | "interactionId" | "handoff" | "result" | "reason"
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
