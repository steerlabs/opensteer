import type { UserId } from "@opensteer/core";
import { sql, type Kysely, type NotNull, type Selectable } from "kysely";
import { commitPersonalMutation } from "./personal-mutation.js";
import type {
  DatabaseSchema,
  PluginHostParkedRuns,
  PluginHostRunError,
  PluginHostRunStatus,
  PluginHostStartFailure,
} from "./schema.js";
import { jsonValue } from "./store-primitives.js";

export type PluginHostTool = Selectable<DatabaseSchema["pluginHostTools"]>;
export type PluginHostState = Selectable<DatabaseSchema["pluginHostState"]>;
export type PluginHostRun = Selectable<DatabaseSchema["pluginHostRuns"]>;
// A run key can be longer than an owner command's ID, and two jobs can share a slot.
const runId = sql<string>`encode(sha256(convert_to(json_build_array(plugin_id, kind, name, run_key)::text, 'UTF8')), 'hex')`;
export type IdentifiedHostRun = PluginHostRun & { id: string };
export type PluginHostRunKind = PluginHostRun["kind"];

/** One tool as the plugin's MCP server listed it. */
export interface PluginHostToolListing {
  readonly name: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly annotations: Readonly<Record<string, unknown>>;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly blocked: { readonly message: string } | null;
}

/** What one report says about the plugin as a whole. */
export interface PluginHostReport {
  readonly nextWakeAt: Date | null;
  readonly failure: PluginHostStartFailure | null;
  readonly parked: readonly PluginHostParkedRuns[];
}

/** One change to a run, in the order the plugin reported it. */
export interface PluginHostRunUpdate {
  readonly kind: PluginHostRunKind;
  readonly name: string;
  readonly runKey: string;
  readonly status: PluginHostRunStatus;
  readonly time: Date;
  readonly payload?: unknown;
  readonly error?: PluginHostRunError | null;
  readonly wakeAt?: Date | null;
  readonly forUser?: string | null;
  /** The plugin removed the ended run's state: the record stays, and `status` is not applied. */
  readonly stateCleared?: true;
}

export interface PluginHostRunCursor {
  readonly updatedAt: Date;
  readonly name: string;
  readonly runKey: string;
}

/** A run that has ended; its record is kept for the retention period after its last change. */
export const pluginHostEndedRunStatuses = [
  "completed",
  "failed",
  "cancelled",
  "skipped",
] as const satisfies readonly PluginHostRunStatus[];

export const pluginHostRunRetentionDays = 30;

interface FoldedRun {
  kind: PluginHostRunKind;
  name: string;
  runKey: string;
  firstTime: Date;
  last?: PluginHostRunUpdate;
  payload?: unknown;
  forUser?: string;
  stateCleared: boolean;
}

/** A batch's updates to each run, applied in report order: one write per run. */
function foldRuns(updates: readonly PluginHostRunUpdate[]): FoldedRun[] {
  const runs = new Map<string, FoldedRun>();
  for (const update of updates) {
    const key = JSON.stringify([update.kind, update.name, update.runKey]);
    const run = runs.get(key) ?? {
      kind: update.kind,
      name: update.name,
      runKey: update.runKey,
      firstTime: update.time,
      stateCleared: false,
    };
    runs.set(key, run);
    if (update.stateCleared) {
      run.stateCleared = true;
      continue;
    }
    run.last = update;
    // The plugin sends the payload once, with the first `running`, and the member once, first.
    if (run.payload === undefined && update.payload !== undefined) run.payload = update.payload;
    if (run.forUser === undefined && update.forUser) run.forUser = update.forUser;
  }
  // Ascending key order, so rows are locked in the order the lock checker requires.
  return [...runs.values()].sort((left, right) =>
    compareKeys([left.kind, left.name, left.runKey], [right.kind, right.name, right.runKey]),
  );
}

function compareKeys(left: readonly string[], right: readonly string[]) {
  for (const [index, value] of left.entries()) {
    const other = right[index]!;
    if (value !== other) return value < other ? -1 : 1;
  }
  return 0;
}

/**
 * What the Home keeps for plugins that run on the plugin host: each build's description, the
 * active build's tools, what the plugin last reported, its runs and its generated settings. Every
 * row but a build's goes with its plugin.
 */
export class PluginHostStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  /**
   * Records a build's description before a version names it. A build seen again counts as recorded
   * now, so a version committed right after is never left naming a collected build.
   */
  async recordBuild(digest: string, description: Readonly<Record<string, unknown>>) {
    await this.database
      .insertInto("pluginHostBuilds")
      .values({ digest, description: jsonValue(description), createdAt: new Date() })
      .onConflict((conflict) =>
        conflict.column("digest").doUpdateSet({ createdAt: (eb) => eb.ref("excluded.createdAt") }),
      )
      .execute();
  }

  async build(digest: string): Promise<Readonly<Record<string, unknown>> | null> {
    const row = await this.database
      .selectFrom("pluginHostBuilds")
      .select("description")
      .where("digest", "=", digest)
      .executeTakeFirst();
    return row?.description ?? null;
  }

  /** The builds and source snapshots a kept version names: their files are not garbage. */
  async referencedDigests(): Promise<{
    readonly builds: readonly string[];
    readonly sources: readonly string[];
  }> {
    const rows = await this.database
      .selectFrom("pluginVersions")
      .select([
        sql<string>`host->>'build'`.as("build"),
        sql<string>`host->>'sourceDigest'`.as("source"),
      ])
      .where("host", "is not", null)
      .where("prunedAt", "is", null)
      .execute();
    return {
      builds: [...new Set(rows.map(({ build }) => build))].sort(),
      sources: [...new Set(rows.map(({ source }) => source))].sort(),
    };
  }

  /** Forgets builds recorded before `before` that no version or listing names. */
  async deleteUnreferencedBuilds(before: Date): Promise<readonly string[]> {
    return this.database.transaction().execute(async (tx) => {
      const rows = await tx
        .selectFrom("pluginHostBuilds")
        .select("digest")
        .where("createdAt", "<", before)
        .where(
          sql<boolean>`not exists (
            select 1 from plugin_versions version where version.host->>'build' = plugin_host_builds.digest
          ) and not exists (
            select 1 from plugin_host_tools tool where tool.build = plugin_host_builds.digest
          )`,
        )
        .orderBy("digest")
        // FOR UPDATE: the builds found are deleted, in key order.
        .forUpdate()
        .execute();
      const digests = rows.map(({ digest }) => digest);
      if (digests.length)
        await tx.deleteFrom("pluginHostBuilds").where("digest", "in", digests).execute();
      return digests;
    });
  }

  /**
   * Replaces a plugin's listed tools with what `build` listed, whole. False, and nothing written,
   * when `build` is no longer the plugin's active build: a slower listing of a build an activation
   * replaced never overwrites the newer one.
   */
  async replaceTools(
    pluginId: string,
    build: string,
    tools: readonly PluginHostToolListing[],
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const active = await tx
        .selectFrom("plugins as plugin")
        .innerJoin("pluginVersions as version", (join) =>
          join
            .onRef("version.pluginId", "=", "plugin.id")
            .onRef("version.version", "=", "plugin.activeVersion"),
        )
        .select(sql<string | null>`version.host->>'build'`.as("build"))
        .where("plugin.id", "=", pluginId)
        .where("plugin.deleting", "=", false)
        .forShare("plugin")
        .executeTakeFirst();
      if (active?.build !== build) return false;
      await tx
        .selectFrom("pluginHostTools")
        .select("name")
        .where("pluginId", "=", pluginId)
        .orderBy("name")
        // FOR UPDATE: the listing is deleted whole before the new one is written.
        .forUpdate()
        .execute();
      await tx.deleteFrom("pluginHostTools").where("pluginId", "=", pluginId).execute();
      const listedAt = new Date();
      if (tools.length)
        await tx
          .insertInto("pluginHostTools")
          .values(
            tools.map((tool) => ({
              pluginId,
              build,
              name: tool.name,
              title: tool.title,
              description: tool.description,
              annotations: jsonValue(tool.annotations),
              inputSchema: jsonValue(tool.inputSchema),
              outputSchema: tool.outputSchema && jsonValue(tool.outputSchema),
              meta: jsonValue(tool.meta),
              blocked: tool.blocked && jsonValue(tool.blocked),
              listedAt,
            })),
          )
          .execute();
      mutation.bumpResource("plugin");
      return true;
    });
  }

  /** The listed tools of the person's plugins, all of them or the named ones, by plugin and name. */
  tools(owner: UserId, pluginIds?: readonly string[]): Promise<PluginHostTool[]> {
    return this.database
      .selectFrom("pluginHostTools as tool")
      .innerJoin("plugins as plugin", "plugin.id", "tool.pluginId")
      .selectAll("tool")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .$if(pluginIds !== undefined, (query) =>
        query.where(sql<boolean>`tool.plugin_id = any(${pluginIds}::text[])`),
      )
      .orderBy("tool.pluginId")
      .orderBy("tool.name")
      .execute();
  }

  tool(owner: UserId, pluginId: string, name: string): Promise<PluginHostTool | undefined> {
    return this.database
      .selectFrom("pluginHostTools as tool")
      .innerJoin("plugins as plugin", "plugin.id", "tool.pluginId")
      .selectAll("tool")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("tool.pluginId", "=", pluginId)
      .where("tool.name", "=", name)
      .executeTakeFirst();
  }

  /** The activation and removal paths lock the plugin for writing. Hold it through both
   * mirrors so a late report cannot update the next build or resurrect a removed plugin. */
  async acceptReport(
    pluginId: string,
    build: string,
    report: PluginHostReport,
    updates: readonly PluginHostRunUpdate[],
    earlierOnly = false,
  ): Promise<UserId | undefined> {
    return this.#underActiveBuild(pluginId, build, async (store) => {
      await store.report(pluginId, report, earlierOnly);
      await store.recordRuns(pluginId, updates);
    });
  }

  /** Runs `write` while `build` is the plugin's active build, holding the plugin shared. */
  #underActiveBuild(
    pluginId: string,
    build: string,
    write: (store: PluginHostStore) => Promise<unknown>,
  ): Promise<UserId | undefined> {
    return this.database.transaction().execute(async (tx) => {
      const active = await tx
        .selectFrom("plugins as plugin")
        .innerJoin("pluginVersions as version", (join) =>
          join
            .onRef("version.pluginId", "=", "plugin.id")
            .onRef("version.version", "=", "plugin.activeVersion"),
        )
        .select(["plugin.ownerId", sql<string | null>`version.host->>'build'`.as("build")])
        .where("plugin.id", "=", pluginId)
        .where("plugin.deleting", "=", false)
        .forShare("plugin")
        .executeTakeFirst();
      if (active?.build !== build) return;
      await write(new PluginHostStore(tx));
      return active.ownerId;
    });
  }

  /**
   * A version with host code became active, in the transaction that made it so: its first wake
   * is due now, and nothing reported for the build before, or the stop of its background work,
   * carries over. A crash right after the commit still leaves a wake, which starts the host.
   */
  async activated(pluginId: string): Promise<void> {
    const values = {
      nextWakeAt: new Date(),
      failure: null,
      parked: jsonValue([]),
      backgroundStopped: null,
      updatedAt: new Date(),
    };
    await this.database
      .insertInto("pluginHostState")
      .values({ pluginId, ...values })
      .onConflict((conflict) => conflict.column("pluginId").doUpdateSet(values))
      .execute();
  }

  /** Brings the plugin's next wake to `at` or earlier while `build` is active. */
  async wakeBy(pluginId: string, build: string, at: Date): Promise<boolean> {
    const owner = await this.#underActiveBuild(pluginId, build, (store) =>
      store.database
        .insertInto("pluginHostState")
        .values({ pluginId, nextWakeAt: at, parked: jsonValue([]), updatedAt: new Date() })
        .onConflict((conflict) =>
          conflict
            .column("pluginId")
            .doUpdateSet({
              nextWakeAt: sql<Date>`least(plugin_host_state.next_wake_at, excluded.next_wake_at)`,
              updatedAt: (eb) => eb.ref("excluded.updatedAt"),
            })
            .where(
              sql<boolean>`plugin_host_state.next_wake_at is null or plugin_host_state.next_wake_at > excluded.next_wake_at`,
            ),
        )
        .execute(),
    );
    return owner !== undefined;
  }

  /** Stops waking the plugin's background work while `build` is active, saying why. Its next
   * activation starts it again. */
  stopBackground(pluginId: string, build: string, reason: string): Promise<UserId | undefined> {
    return this.#underActiveBuild(pluginId, build, (store) =>
      store.database
        .insertInto("pluginHostState")
        .values({
          pluginId,
          parked: jsonValue([]),
          backgroundStopped: reason,
          updatedAt: new Date(),
        })
        .onConflict((conflict) =>
          conflict.column("pluginId").doUpdateSet({
            backgroundStopped: reason,
            updatedAt: (eb) => eb.ref("excluded.updatedAt"),
          }),
        )
        .execute(),
    );
  }

  /** Wakes the plugin's background work again, now, while `build` is active: the person activated
   * the version already active. */
  resumeBackground(pluginId: string, build: string): Promise<UserId | undefined> {
    return this.#underActiveBuild(pluginId, build, (store) =>
      store.database
        .updateTable("pluginHostState")
        .set({ backgroundStopped: null, nextWakeAt: new Date(), updatedAt: new Date() })
        .where("pluginId", "=", pluginId)
        .where("backgroundStopped", "is not", null)
        .execute(),
    );
  }

  /** Mirrors what the plugin reported about itself: when it next wakes, and why it cannot start. */
  async report(pluginId: string, report: PluginHostReport, earlierOnly = false): Promise<void> {
    const values = {
      nextWakeAt: report.nextWakeAt,
      failure: report.failure && jsonValue(report.failure),
      parked: jsonValue(report.parked),
      updatedAt: new Date(),
    };
    // Only a wake sees the whole schedule. A concurrent foreground report
    // can bring that alarm forward but cannot postpone or cancel it.
    const nextWakeAt = earlierOnly
      ? sql<Date | null>`least(plugin_host_state.next_wake_at, excluded.next_wake_at)`
      : sql<Date | null>`excluded.next_wake_at`;
    await this.database
      .insertInto("pluginHostState")
      .values({ pluginId, ...values })
      .onConflict((conflict) =>
        conflict.column("pluginId").doUpdateSet({ ...values, nextWakeAt })
          .where(sql<boolean>`(plugin_host_state.next_wake_at, plugin_host_state.failure, plugin_host_state.parked)
          is distinct from (${nextWakeAt}, excluded.failure, excluded.parked)`),
      )
      .execute();
  }

  state(pluginId: string): Promise<PluginHostState | undefined> {
    return this.database
      .selectFrom("pluginHostState")
      .selectAll()
      .where("pluginId", "=", pluginId)
      .executeTakeFirst();
  }

  #wakeable(except: readonly string[]) {
    return this.database
      .selectFrom("pluginHostState as state")
      .innerJoin("plugins as plugin", "plugin.id", "state.pluginId")
      .innerJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .where("plugin.deleting", "=", false)
      .leftJoin("pluginAgentSettings as settings", (join) =>
        join
          .onRef("settings.ownerUserId", "=", "plugin.ownerId")
          .onRef("settings.pluginId", "=", "plugin.id"),
      )
      .where("settings.access", "is distinct from", "off")
      .$if(except.length > 0, (query) => query.where("state.pluginId", "not in", except))
      .where("version.host", "is not", null)
      .where("state.backgroundStopped", "is", null)
      .where("state.nextWakeAt", "is not", null);
  }

  /** The earliest time any active host plugin is due, or null when none is. */
  async nextWakeAt(except: readonly string[] = []): Promise<Date | null> {
    const row = await this.#wakeable(except)
      .select((eb) => eb.fn.min("state.nextWakeAt").as("at"))
      .executeTakeFirst();
    return row?.at ?? null;
  }

  /** The active host plugins due at `now`, earliest first. */
  due(
    now: Date,
    except: readonly string[] = [],
  ): Promise<{ pluginId: string; ownerId: UserId; nextWakeAt: Date }[]> {
    return this.#wakeable(except)
      .select(["state.pluginId", "plugin.ownerId", "state.nextWakeAt"])
      .where("state.nextWakeAt", "<=", now)
      .orderBy("state.nextWakeAt")
      .orderBy("state.pluginId")
      .$narrowType<{ nextWakeAt: NotNull }>()
      .execute();
  }

  /**
   * Applies a report's run updates. Updates older than what a run already shows (a report that
   * overtook another) change only what was never recorded: the start, payload and member.
   */
  async recordRuns(pluginId: string, updates: readonly PluginHostRunUpdate[]): Promise<void> {
    const runs = foldRuns(updates);
    if (!runs.length) return;
    const write = async (tx: Kysely<DatabaseSchema>) => {
      for (const run of runs) {
        const key = { pluginId, kind: run.kind, name: run.name, runKey: run.runKey };
        if (!run.last) {
          await tx
            .updateTable("pluginHostRuns")
            .set({ stateCleared: true })
            .where("pluginId", "=", pluginId)
            .where("kind", "=", run.kind)
            .where("name", "=", run.name)
            .where("runKey", "=", run.runKey)
            .execute();
          continue;
        }
        const newer = sql<boolean>`excluded.updated_at >= plugin_host_runs.updated_at`;
        const latest = <T>(column: string) =>
          sql<T>`case when ${newer} then excluded.${sql.ref(column)} else plugin_host_runs.${sql.ref(column)} end`;
        await tx
          .insertInto("pluginHostRuns")
          .values({
            ...key,
            status: run.last.status,
            startedAt: run.firstTime,
            updatedAt: run.last.time,
            wakeAt: run.last.wakeAt ?? null,
            error: run.last.error ? jsonValue(run.last.error) : null,
            payload: run.payload === undefined ? null : jsonValue(run.payload),
            forUser: run.forUser ?? null,
            stateCleared: run.stateCleared,
          })
          .onConflict((conflict) =>
            conflict.columns(["pluginId", "kind", "name", "runKey"]).doUpdateSet({
              status: latest("status"),
              wakeAt: latest("wake_at"),
              error: latest("error"),
              updatedAt: sql`greatest(plugin_host_runs.updated_at, excluded.updated_at)`,
              startedAt: sql`least(plugin_host_runs.started_at, excluded.started_at)`,
              payload: sql`coalesce(plugin_host_runs.payload, excluded.payload)`,
              forUser: sql`coalesce(plugin_host_runs.for_user, excluded.for_user)`,
              stateCleared: sql`plugin_host_runs.state_cleared or excluded.state_cleared`,
            }),
          )
          .execute();
      }
    };
    return this.database.isTransaction
      ? write(this.database)
      : this.database.transaction().execute(write);
  }

  run(pluginId: string, id: string) {
    return this.database
      .selectFrom("pluginHostRuns")
      .selectAll()
      .select(runId.as("id"))
      .where("pluginId", "=", pluginId)
      .where(runId, "=", id)
      .executeTakeFirst();
  }

  /** One live or retrying slot per job, independent of the history page being viewed. */
  activeJobs(pluginId: string) {
    return this.database
      .selectFrom("pluginHostRuns")
      .distinctOn("name")
      .select(["name", "status", "error", "wakeAt", runId.as("id")])
      .where("pluginId", "=", pluginId)
      .where("kind", "=", "scheduled")
      .where("status", "not in", pluginHostEndedRunStatuses)
      .orderBy("name")
      .orderBy("updatedAt", "desc")
      .execute();
  }

  /** A page of a plugin's runs of one kind, optionally of one job or workflow, latest change first. */
  async runs(
    pluginId: string,
    input: {
      readonly kind: PluginHostRunKind;
      readonly name?: string;
      readonly limit: number;
      readonly cursor?: PluginHostRunCursor;
      readonly ids?: readonly string[];
    },
  ): Promise<{ items: IdentifiedHostRun[]; nextCursor: PluginHostRunCursor | null }> {
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit)));
    const rows = await this.database
      .selectFrom("pluginHostRuns")
      .selectAll()
      .where("pluginId", "=", pluginId)
      .where("kind", "=", input.kind)
      .select(runId.as("id"))
      .$if(input.ids !== undefined, (query) => query.where(runId, "in", input.ids!))
      .$if(input.name !== undefined, (query) => query.where("name", "=", input.name!))
      .$if(input.cursor !== undefined, (query) =>
        query.where(
          sql<boolean>`(updated_at, name, run_key) < (${input.cursor!.updatedAt}, ${input.cursor!.name}, ${input.cursor!.runKey})`,
        ),
      )
      .orderBy("updatedAt", "desc")
      .orderBy("name", "desc")
      .orderBy("runKey", "desc")
      .limit(limit + 1)
      .execute();
    const items = rows.slice(0, limit);
    const last = rows.length > limit ? items.at(-1) : undefined;
    return {
      items,
      nextCursor: last ? { updatedAt: last.updatedAt, name: last.name, runKey: last.runKey } : null,
    };
  }

  /** Deletes ended runs whose last change was before `before`; how many it deleted. */
  async deleteEndedRuns(before: Date): Promise<number> {
    return this.database.transaction().execute(async (tx) => {
      await tx
        .selectFrom("pluginHostRuns")
        .select("runKey")
        .where("status", "in", pluginHostEndedRunStatuses)
        .where("updatedAt", "<", before)
        .orderBy("pluginId")
        .orderBy("kind")
        .orderBy("name")
        .orderBy("runKey")
        // FOR UPDATE: the runs found are deleted, in key order.
        .forUpdate()
        .execute();
      const deleted = await tx
        .deleteFrom("pluginHostRuns")
        .where("status", "in", pluginHostEndedRunStatuses)
        .where("updatedAt", "<", before)
        .executeTakeFirst();
      return Number(deleted.numDeletedRows);
    });
  }

  /** The plugin's generated settings, sealed, by name. */
  settings(pluginId: string): Promise<{ name: string; encryptedValue: string }[]> {
    return this.database
      .selectFrom("pluginHostSettings")
      .select(["name", "encryptedValue"])
      .where("pluginId", "=", pluginId)
      .orderBy("name")
      .execute();
  }

  /**
   * Stores generated values for settings that have none, once: a value already stored is kept,
   * so a repeated or concurrent first activation never changes a value the plugin has used.
   * Answers every stored setting.
   */
  async generateSettings(
    pluginId: string,
    values: readonly { readonly name: string; readonly encryptedValue: string }[],
  ): Promise<{ name: string; encryptedValue: string }[]> {
    if (values.length)
      await this.database
        .insertInto("pluginHostSettings")
        .values(
          values.map(({ name, encryptedValue }) => ({
            pluginId,
            name,
            encryptedValue,
            updatedAt: new Date(),
          })),
        )
        .onConflict((conflict) => conflict.columns(["pluginId", "name"]).doNothing())
        .execute();
    return this.settings(pluginId);
  }
}
