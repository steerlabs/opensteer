import { randomUUID } from "node:crypto";
import {
  AppKvKeySchema,
  OpensteerError,
  appAccessLimit,
  appKvMaxBytesPerApp,
  appKvMaxBytesPerOwner,
  appKvMaxKeysPerApp,
  appKvMaxValueBytes,
  type AppHostedDeploymentId,
  type AppHostedKind,
  type AppHostedStage,
  type AppHostedStatus,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { withDatabaseTransaction } from "./connection.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import { settleHostedAttempt, type HostedAttemptOutcome } from "./plugin-hosted-attempts.js";
import { assertPluginSourceAllowed } from "./plugin-company.js";
import { lockPlugin, pluginMissing } from "./plugin-store.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

export interface PluginHostedRecord {
  readonly deploymentId: AppHostedDeploymentId;
  readonly kind: AppHostedKind;
  readonly status: AppHostedStatus;
  readonly url: string;
  readonly live: {
    readonly sourceVersion: number;
    readonly deployedAt: Date;
    /** The archive links serve, when the service named it. */
    readonly sourceSha256?: string | null;
  } | null;
  readonly operation: {
    readonly stage: AppHostedStage;
    readonly sourceVersion: number;
    readonly startedAt: Date;
    readonly cancelling?: boolean;
    /** The Home attempt this is, by its operation ID. */
    readonly operationId?: string | null;
    readonly sourceSha256?: string | null;
  } | null;
  readonly failure: {
    readonly stage: AppHostedStage;
    readonly sourceVersion: number;
    readonly message: string;
    readonly at: Date;
    readonly sourceSha256?: string | null;
  } | null;
  readonly persistentData: boolean;
  readonly envKeys: readonly string[];
  readonly unsharedAt: Date | null;
  readonly cleanupAt: Date | null;
  readonly archivedAt: Date | null;
  readonly updatedAt: Date;
}

type HostedDeploymentUpdateOutcome = "updated" | "unchanged" | "missing" | "stale";

function hostedColumns(hosted: PluginHostedRecord) {
  return {
    deploymentId: hosted.deploymentId,
    kind: hosted.kind,
    status: hosted.status,
    url: hosted.url,
    persistentData: hosted.persistentData,
    envKeys: jsonValue(hosted.envKeys),
    liveVersion: hosted.live?.sourceVersion ?? null,
    liveSourceDigest: hosted.live?.sourceSha256 ?? null,
    deployedAt: hosted.live?.deployedAt ?? null,
    operationStage: hosted.operation?.stage ?? null,
    operationVersion: hosted.operation?.sourceVersion ?? null,
    operationStartedAt: hosted.operation?.startedAt ?? null,
    operationCancelling: Boolean(hosted.operation?.cancelling),
    operationId: hosted.operation?.operationId ?? null,
    operationSourceDigest: hosted.operation?.sourceSha256 ?? null,
    failureStage: hosted.failure?.stage ?? null,
    failureVersion: hosted.failure?.sourceVersion ?? null,
    failureMessage: hosted.failure?.message ?? null,
    failedAt: hosted.failure?.at ?? null,
    failureSourceDigest: hosted.failure?.sourceSha256 ?? null,
    unsharedAt: hosted.unsharedAt,
    cleanupAt: hosted.cleanupAt,
    archivedAt: hosted.archivedAt,
    updatedAt: hosted.updatedAt,
  };
}

type HostedColumnKey = keyof ReturnType<typeof hostedColumns>;

const hostedColumnKeys = {
  deploymentId: true,
  kind: true,
  status: true,
  url: true,
  persistentData: true,
  envKeys: true,
  liveVersion: true,
  liveSourceDigest: true,
  deployedAt: true,
  operationStage: true,
  operationVersion: true,
  operationStartedAt: true,
  operationCancelling: true,
  operationId: true,
  operationSourceDigest: true,
  failureStage: true,
  failureVersion: true,
  failureMessage: true,
  failedAt: true,
  failureSourceDigest: true,
  unsharedAt: true,
  cleanupAt: true,
  archivedAt: true,
  updatedAt: true,
} as const satisfies Record<HostedColumnKey, true>;

const hostedSelectColumns = Object.keys(hostedColumnKeys) as HostedColumnKey[];

function sameColumnValue(left: unknown, right: unknown): boolean {
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }
  return left === right;
}

function sameHostedRow(
  existing: Record<HostedColumnKey, unknown>,
  next: HostedColumns,
  envKeys: readonly string[],
): boolean {
  const target: Record<HostedColumnKey, unknown> = { ...next, envKeys };
  for (const key of hostedSelectColumns) {
    if (!sameColumnValue(existing[key], target[key])) return false;
  }
  return true;
}

type HostedColumns = ReturnType<typeof hostedColumns>;

const endedHostedOperation = {
  operationStage: null,
  operationVersion: null,
  operationStartedAt: null,
  operationCancelling: false,
  operationId: null,
  operationSourceDigest: null,
} as const;

/**
 * The hosted columns as the plugin may hold them, read under its app row lock, which orders every
 * writer and every settler of its hosted attempts. The durable attempt decides: an operation that
 * names an attempt is written only while that attempt is still open, and a version is named only
 * while the plugin still has it, so neither a late answer nor a version the cloud remembers from
 * before can wedge a commit or bring back a publish that already ended.
 */
async function heldHostedColumns(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  columns: HostedColumns,
): Promise<HostedColumns> {
  let held = columns;
  if (held.operationId !== null) {
    const open = await tx
      .selectFrom("pluginServerAttempts")
      .select("id")
      .where("id", "=", held.operationId)
      .where("backend", "=", "hosted")
      .where("resourceId", "=", pluginId)
      .where("terminalEvidenceAt", "is", null)
      .executeTakeFirst();
    if (!open) held = { ...held, ...endedHostedOperation };
  }
  // A failure is its version's: only that version's publish or a later one clears it, so a
  // restart of an earlier release neither hides it nor lets a shared link retry it on its own.
  if (held.failureVersion === null) {
    const prior = await tx
      .selectFrom("pluginHostedDeployments")
      .select([
        "failureStage",
        "failureVersion",
        "failureMessage",
        "failedAt",
        "failureSourceDigest",
      ])
      .where("pluginId", "=", pluginId)
      .executeTakeFirst();
    if (
      prior?.failureVersion != null &&
      Math.max(held.liveVersion ?? 0, held.operationVersion ?? 0) < prior.failureVersion
    )
      held = { ...held, ...prior };
  }
  const named = [held.liveVersion, held.operationVersion, held.failureVersion].filter(
    (version): version is number => version !== null,
  );
  if (!named.length) return held;
  const kept = new Set(
    (
      await tx
        .selectFrom("pluginVersions")
        .select("version")
        .where("pluginId", "=", pluginId)
        .where("version", "in", named)
        .execute()
    ).map(({ version }) => version),
  );
  if (held.liveVersion !== null && !kept.has(held.liveVersion))
    held = { ...held, liveVersion: null, liveSourceDigest: null };
  if (held.operationVersion !== null && !kept.has(held.operationVersion))
    held = { ...held, ...endedHostedOperation };
  if (held.failureVersion !== null && !kept.has(held.failureVersion))
    held = { ...held, failureVersion: null, failureSourceDigest: null };
  return held;
}
export interface PluginAccessRecord {
  readonly id: string;
  readonly pluginId: string;
  readonly kind: "link";
  /** The command ledger's record of who granted it (`authority_source`). */
  readonly grantedBy: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
  readonly externalLink: string | null;
}
/** What a grant wrote, as the command ledger keeps it: never the link, which is derived. */
export interface PluginAccessGrant {
  readonly accessId: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface PluginKvEntry {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: Date;
}
/** A published, live app; reservations and apps being deleted never leave the store as this. */
export type PluginHostedSource = Selectable<DatabaseSchema["pluginHostedSources"]>;

export class PluginHostingStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async get(ownerId: UserId, pluginId: string): Promise<PluginHostedRecord | null> {
    const row = await this.database
      .selectFrom("pluginHostedDeployments as hosted")
      .innerJoin("plugins as plugin", "plugin.id", "hosted.pluginId")
      .where("plugin.ownerId", "=", ownerId)
      .where("hosted.pluginId", "=", pluginId)
      .selectAll("hosted")
      .executeTakeFirst();
    return row ? pluginHostedRecord(row) : null;
  }

  /** Whether the plugin has a cloud copy on record, whoever asks and even while it is removed. */
  async hasHostedDeployment(pluginId: string): Promise<boolean> {
    const row = await this.database
      .selectFrom("pluginHostedDeployments")
      .select("pluginId")
      .where("pluginId", "=", pluginId)
      .executeTakeFirst();
    return row !== undefined;
  }

  async source(pluginId: string, version: number): Promise<PluginHostedSource | null> {
    const row = await this.database
      .selectFrom("pluginHostedSources")
      .selectAll()
      .where("pluginId", "=", pluginId)
      .where("version", "=", version)
      .executeTakeFirst();
    return row ?? null;
  }

  async retainSource(
    tx: Transaction<DatabaseSchema>,
    source: Omit<PluginHostedSource, "createdAt">,
  ): Promise<void> {
    await tx
      .insertInto("pluginHostedSources")
      .values(source)
      .onConflict((conflict) => conflict.columns(["pluginId", "version"]).doNothing())
      .execute();
    const stored = await new PluginHostingStore(tx).source(source.pluginId, source.version);
    if (
      stored?.kind !== source.kind ||
      stored.snapshotDigest !== source.snapshotDigest ||
      stored.archiveSha256 !== source.archiveSha256
    )
      throw new OpensteerError({
        code: "conflict",
        message: "This version's hosted source changed.",
      });
  }

  async access(
    ownerId: UserId,
    pluginIds: readonly string[],
    at: Date = new Date(),
  ): Promise<PluginAccessRecord[]> {
    if (!pluginIds.length) return [];
    const rows = await this.database
      .selectFrom("pluginAccess")
      .innerJoin("plugins", "plugins.id", "pluginAccess.pluginId")
      .select([
        "pluginAccess.id",
        "pluginAccess.kind",
        "pluginAccess.grantedBy",
        "pluginAccess.createdAt",
        "pluginAccess.expiresAt",
        "pluginAccess.lastUsedAt",
        "pluginAccess.externalLink",
      ])
      .select("pluginAccess.pluginId")
      .where("plugins.ownerId", "=", ownerId)
      .where("pluginAccess.pluginId", "in", pluginIds)
      .where("pluginAccess.revokedAt", "is", null)
      .where((eb) =>
        eb.or([eb("pluginAccess.expiresAt", "is", null), eb("pluginAccess.expiresAt", ">", at)]),
      )
      .orderBy("pluginAccess.createdAt")
      .orderBy("pluginAccess.id")
      .execute();
    return rows;
  }

  /**
   * Adds one cloud share link entry to an app's access list, recorded in the command ledger with
   * who granted it (`identity`): a repeat of the same key answers what the first did.
   */
  async grantAccess(input: {
    readonly ownerId: UserId;
    readonly pluginId: string;
    readonly kind: "link";
    readonly expiresAt: Date | null;
    readonly identity: CommandIdentity;
    readonly accessId?: string;
    readonly externalLink?: string | null;
  }): Promise<PluginAccessGrant> {
    // An agent's grant is admitted where it commits, under the Personal commit fence Stop takes
    // too, so its admission and its write are ordered with a Stop as one.
    const commit = input.identity.admit
      ? (action: (tx: Transaction<DatabaseSchema>) => Promise<PluginAccessGrant>) =>
          commitPersonalMutation(this.database, action)
      : (action: (tx: Transaction<DatabaseSchema>) => Promise<PluginAccessGrant>) =>
          withDatabaseTransaction(this.database, action);
    return commit((tx) =>
      administrationCommand(tx, input.identity, async () => {
        const app = await lockPlugin(tx, input.ownerId, input.pluginId);
        assertPluginSourceAllowed(tx, app.source, "shared");
        const version = await tx
          .selectFrom("pluginVersions")
          .select("pageSource")
          .where("pluginId", "=", app.id)
          .where("version", "=", app.activeVersion!)
          .executeTakeFirst();
        if (!isShareablePage(version?.pageSource)) throw pluginMissing();
        if (!input.externalLink) {
          throw new OpensteerError({
            code: "conflict",
            reason: "app-share-not-published",
            message: "Publish this app to Opensteer's cloud before sharing it.",
          });
        }
        const hosted = await tx
          .selectFrom("pluginHostedDeployments")
          .select("pluginId")
          .where("pluginId", "=", app.id)
          .executeTakeFirst();
        if (!hosted) {
          throw new OpensteerError({
            code: "conflict",
            reason: "app-share-not-published",
            message: "Publish this app to Opensteer's cloud before sharing it.",
          });
        }
        const now = new Date();
        if (input.expiresAt && input.expiresAt <= now)
          throw new OpensteerError({
            code: "bad_request",
            message: "Choose an end for this link that is still to come.",
          });
        const { count } = await tx
          .selectFrom("pluginAccess")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .where("pluginId", "=", app.id)
          .where("revokedAt", "is", null)
          .where((eb) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]))
          .executeTakeFirstOrThrow();
        if (Number(count) >= appAccessLimit)
          throw new OpensteerError({
            code: "resource_exhausted",
            message: `An app can have at most ${appAccessLimit} share links. Turn some off first.`,
          });
        const accessId = input.accessId ?? randomUUID();
        await tx
          .insertInto("pluginAccess")
          .values({
            id: accessId,
            pluginId: app.id,
            kind: input.kind,
            grantedBy: jsonValue(input.identity.authoritySource),
            createdAt: now,
            expiresAt: input.expiresAt,
            externalLink: input.externalLink ?? null,
          })
          .execute();
        return {
          accessId,
          createdAt: now.toISOString(),
          expiresAt: input.expiresAt?.toISOString() ?? null,
        };
      }),
    );
  }

  /**
   * Ends one entry of an app's access list, or every entry ("make private"), and answers which
   * ended. Revoked rows stay, and never admit again.
   */
  async revokeAccess(input: {
    readonly ownerId: UserId;
    readonly pluginId: string;
    readonly accessId?: string;
    readonly identity: CommandIdentity;
  }): Promise<{ readonly revoked: readonly string[] }> {
    return withDatabaseTransaction(this.database, (tx) =>
      administrationCommand(tx, input.identity, async () => {
        const app = await lockPlugin(tx, input.ownerId, input.pluginId);
        let live = tx
          .selectFrom("pluginAccess")
          .select("id")
          .where("pluginId", "=", app.id)
          .where("revokedAt", "is", null);
        if (input.accessId !== undefined) {
          if (!uuidPattern.test(input.accessId)) return { revoked: [] };
          live = live.where("id", "=", input.accessId);
        }
        const ids = (await live.orderBy("id").forNoKeyUpdate().execute()).map((row) => row.id);
        if (!ids.length) return { revoked: [] };
        await tx
          .updateTable("pluginAccess")
          .set({ revokedAt: new Date() })
          .where("id", "in", ids)
          .execute();
        return { revoked: ids };
      }),
    );
  }

  /**
   * Persists the app's copy of its cloud record. Answers whether the operation it names is still
   * the app's: false once that attempt ended (a Disconnect or cancel got there first), and the
   * row is then written without it.
   */
  async upsertHostedDeployment(
    ownerId: UserId,
    pluginId: string,
    hosted: PluginHostedRecord,
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockPlugin(tx, ownerId, pluginId);
      const columns = await heldHostedColumns(tx, app.id, hostedColumns(hosted));
      await tx
        .insertInto("pluginHostedDeployments")
        .values({ pluginId: app.id, ...columns })
        .onConflict((oc) => oc.column("pluginId").doUpdateSet(columns))
        .execute();
      await tx.deleteFrom("pluginHostedCleanupQueue").where("pluginId", "=", app.id).execute();
      return columns.operationId === (hosted.operation?.operationId ?? null);
    });
  }

  /**
   * Owes the cloud a removal of this app's record, which outlives the app itself. An entry already
   * queued moves forward, so a removal that began before this call never clears it.
   */
  async queueHostedCleanup(pluginId: string): Promise<void> {
    await this.database
      .insertInto("pluginHostedCleanupQueue")
      .values({ pluginId: pluginId, createdAt: new Date(), deploymentId: null })
      .onConflict((oc) =>
        oc.column("pluginId").doUpdateSet({
          createdAt: sql<Date>`greatest(excluded.created_at, plugin_hosted_cleanup_queue.created_at + interval '1 millisecond')`,
        }),
      )
      .execute();
  }

  /** Shows the publish in flight as cancelling while its cancel is on its way. */
  async markHostedCancelling(ownerId: UserId, pluginId: string, attemptId: string): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      const app = await lockPlugin(tx, ownerId, pluginId);
      await tx
        .updateTable("pluginHostedDeployments")
        .set({ operationCancelling: true, updatedAt: new Date() })
        .where("pluginId", "=", app.id)
        .where("operationId", "=", attemptId)
        .execute();
    });
  }

  /**
   * Rewrites an app's copy of its cloud record only when it still has one and a field changed:
   * - `"missing"` once the app was deleted, published as a page, or had its cloud copy removed;
   * - `"stale"` when the record names a publish attempt that already ended: the attempt's
   *   settlement wrote the row, and a snapshot read before it never rewrites it;
   * - `"unchanged"` when the persisted row already matches `hosted` (skips the write);
   * - `"updated"` when the row changed and was persisted.
   * A record never clears or replaces the operation of an open attempt it does not name.
   */
  async updateHostedDeployment(
    ownerId: UserId,
    pluginId: string,
    hosted: PluginHostedRecord,
  ): Promise<HostedDeploymentUpdateOutcome> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockPlugin(tx, ownerId, pluginId).catch(() => null);
      if (!app) return "missing";
      const existing = await tx
        .selectFrom("pluginHostedDeployments")
        .select(hostedSelectColumns)
        .where("pluginId", "=", app.id)
        .executeTakeFirst();
      if (!existing) return "missing";
      const existingEnvKeys = Array.isArray(existing.envKeys)
        ? existing.envKeys.filter((value): value is string => typeof value === "string")
        : [];
      const attempt = (id: string) =>
        tx
          .selectFrom("pluginServerAttempts")
          .select("terminalEvidenceAt")
          .where("id", "=", id)
          .where("backend", "=", "hosted")
          .where("resourceId", "=", app.id)
          .executeTakeFirst();
      const named = hosted.operation?.operationId ?? null;
      if (named !== null && (await attempt(named))?.terminalEvidenceAt) return "stale";
      let columns = await heldHostedColumns(tx, app.id, hostedColumns(hosted));
      const own = existing.operationId as string | null;
      // Asked to end here, it stays so until it is settled, whether or not the cloud says it yet.
      if (own !== null && own === columns.operationId && existing.operationCancelling)
        columns = { ...columns, operationCancelling: true };
      if (own !== null && own !== named) {
        const held = await attempt(own);
        if (held && !held.terminalEvidenceAt)
          columns = {
            ...columns,
            operationStage: existing.operationStage as HostedColumns["operationStage"],
            operationVersion: existing.operationVersion as HostedColumns["operationVersion"],
            operationStartedAt: existing.operationStartedAt as HostedColumns["operationStartedAt"],
            operationCancelling:
              existing.operationCancelling as HostedColumns["operationCancelling"],
            operationId: own,
            operationSourceDigest:
              existing.operationSourceDigest as HostedColumns["operationSourceDigest"],
          };
      }
      if (sameHostedRow({ ...existing, envKeys: existingEnvKeys }, columns, hosted.envKeys))
        return "unchanged";
      const result = await tx
        .updateTable("pluginHostedDeployments")
        .set(columns)
        .where("pluginId", "=", app.id)
        .executeTakeFirst();
      return Number(result.numUpdatedRows ?? 0n) > 0 ? "updated" : "missing";
    });
  }

  /** Removes a server app's cloud-hosted deployment projection and revokes its hosted links. */
  async deleteHostedDeployment(ownerId: UserId, pluginId: string): Promise<readonly string[]> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockPlugin(tx, ownerId, pluginId, { deleting: true });
      const revoked = await revokePluginAccess(tx, app.id, "hosted");
      await tx.deleteFrom("pluginHostedDeployments").where("pluginId", "=", app.id).execute();
      await tx.deleteFrom("pluginHostedCleanupQueue").where("pluginId", "=", app.id).execute();
      return revoked;
    });
  }

  /**
   * Ends exactly this hosted attempt on terminal evidence and, in the same commit, writes the app's
   * copy of its cloud record: the record the service answered with; none (`null`) once the service
   * confirmed it has no record, which removes the copy and its hosted links; or, without either,
   * the row with this attempt's operation ended and `failure` recorded. The app's row lock orders
   * settlers. An attempt that already ended is left as it is, but a row that still shows it in
   * flight (a late write that lost the race) is cleared. Answers whether this call ended it.
   */
  async settleHostedAttempt(input: {
    readonly pluginId: string;
    readonly attemptId: string;
    readonly outcome: HostedAttemptOutcome | "contact-lost";
    readonly hosted?: PluginHostedRecord | null;
    readonly failure?: PluginHostedRecord["failure"];
  }): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await tx
        .selectFrom("plugins")
        .select(["id", "deleting"])
        .where("id", "=", input.pluginId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      // The apps row lock above already orders every hosted writer; locking this row too would
      // take it before the access rows `revokeAllAccess` locks, against their rank.
      const existing =
        app && !app.deleting
          ? await tx
              .selectFrom("pluginHostedDeployments")
              .select(["operationId"])
              .where("pluginId", "=", app.id)
              .executeTakeFirst()
          : undefined;
      const open = await tx
        .selectFrom("pluginServerAttempts")
        .select("id")
        .where("id", "=", input.attemptId)
        .where("resourceId", "=", input.pluginId)
        .where("backend", "=", "hosted")
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst();
      if (!open) {
        if (existing?.operationId === input.attemptId)
          await tx
            .updateTable("pluginHostedDeployments")
            .set({ ...endedHostedOperation, updatedAt: new Date() })
            .where("pluginId", "=", app!.id)
            .execute();
        return false;
      }
      if (existing && input.hosted === null) {
        await revokePluginAccess(tx, app!.id, "hosted");
        await tx.deleteFrom("pluginHostedDeployments").where("pluginId", "=", app!.id).execute();
      } else if (existing) {
        const failure =
          input.failure === undefined
            ? {}
            : {
                failureStage: input.failure?.stage ?? null,
                failureVersion: input.failure?.sourceVersion ?? null,
                failureMessage: input.failure?.message ?? null,
                failedAt: input.failure?.at ?? null,
                failureSourceDigest: input.failure?.sourceSha256 ?? null,
              };
        if (input.hosted) {
          // This attempt is still open here: ending it below is what closes its operation.
          let columns = await heldHostedColumns(tx, app!.id, {
            ...hostedColumns(input.hosted),
            ...failure,
          });
          if (columns.operationId === input.attemptId)
            columns = { ...columns, ...endedHostedOperation };
          await tx
            .updateTable("pluginHostedDeployments")
            .set(columns)
            .where("pluginId", "=", app!.id)
            .execute();
        } else if (existing.operationId === input.attemptId) {
          const version = "failureVersion" in failure ? failure.failureVersion : null;
          const kept =
            version === null ||
            (await tx
              .selectFrom("pluginVersions")
              .select("version")
              .where("pluginId", "=", app!.id)
              .where("version", "=", version)
              .executeTakeFirst()) !== undefined;
          await tx
            .updateTable("pluginHostedDeployments")
            .set({
              ...endedHostedOperation,
              ...failure,
              ...(kept ? {} : { failureVersion: null, failureSourceDigest: null }),
              updatedAt: new Date(),
            })
            .where("pluginId", "=", app!.id)
            .execute();
        }
      }
      return settleHostedAttempt(tx, input.attemptId, input.outcome);
    });
  }

  async listHostedOperations(): Promise<
    Array<{ readonly ownerId: UserId; readonly pluginId: string; readonly stage: AppHostedStage }>
  > {
    const rows = await this.database
      .selectFrom("pluginHostedDeployments")
      .innerJoin("plugins", "plugins.id", "pluginHostedDeployments.pluginId")
      .select(["plugins.ownerId as ownerId", "pluginHostedDeployments.operationStage as stage"])
      .select("plugins.id as pluginId")
      .where("pluginHostedDeployments.operationStage", "is not", null)
      .where("pluginHostedDeployments.operationId", "is", null)
      .where("plugins.deleting", "=", false)
      .orderBy("plugins.id")
      .execute();
    return rows.flatMap((row) => (row.stage ? [{ ...row, stage: row.stage }] : []));
  }

  /**
   * Shared apps whose links do not serve their active version yet: a live link, a shareable page,
   * no publish in flight, and an active version that is neither live nor the last one that failed.
   * A failed version waits for the next version or the person's retry, never a loop.
   */
  async listSharedBehind(): Promise<
    Array<{ readonly ownerId: UserId; readonly pluginId: string; readonly version: number }>
  > {
    const rows = await this.database
      .selectFrom("pluginHostedDeployments as hosted")
      .innerJoin("plugins as plugin", "plugin.id", "hosted.pluginId")
      .innerJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .select(["plugin.ownerId as ownerId", "plugin.id as pluginId", "version.version as version"])
      .where("plugin.deleting", "=", false)
      .where("version.pageSource", "in", ["pages", "server"])
      .where("hosted.operationStage", "is", null)
      .where(sql<boolean>`hosted.live_version is distinct from plugin.active_version`)
      .where(sql<boolean>`hosted.failure_version is distinct from plugin.active_version`)
      .where(
        sql<boolean>`exists (
        select 1 from plugin_access access where access.plugin_id = plugin.id
          and access.revoked_at is null
          and (access.expires_at is null or access.expires_at > now())
      )`,
      )
      .orderBy("plugin.id")
      .execute();
    return rows;
  }

  /** Pending cloud hosted-app removals that survived local HTML replacement, offline delete, or reconnect. */
  async listPendingHostedCleanups(): Promise<string[]> {
    const rows = await this.database
      .selectFrom("pluginHostedCleanupQueue")
      .select("pluginId")
      .orderBy("createdAt", "asc")
      .execute();
    return rows.map((row) => row.pluginId);
  }

  /** The pending cloud removal's mark, read before a removal begins; null when none is owed. */
  async pendingHostedCleanup(pluginId: string): Promise<Date | null> {
    const row = await this.database
      .selectFrom("pluginHostedCleanupQueue")
      .select("createdAt")
      .where("pluginId", "=", pluginId)
      .executeTakeFirst();
    return row?.createdAt ?? null;
  }

  /**
   * Clears a pending cloud removal once Control Plane confirms the hosted app is gone: only the
   * entry this removal began with (`mark`). One queued again meanwhile, by a `register()` that
   * landed after the removal, stays owed.
   */
  async completePendingHostedCleanup(pluginId: string, mark: Date | null): Promise<void> {
    if (!mark) return;
    await this.database
      .deleteFrom("pluginHostedCleanupQueue")
      .where("pluginId", "=", pluginId)
      // The mark came back through a JS Date: compare at its precision.
      .where(sql<Date>`date_trunc('milliseconds', created_at)`, "=", mark)
      .execute();
  }

  async kvGet(ownerId: UserId, pluginId: string, key: string): Promise<PluginKvEntry | null> {
    const parsedKey = AppKvKeySchema.parse(key);
    await this.#kvOwner(this.database, ownerId, pluginId);
    const row = await this.database
      .selectFrom("pluginKv")
      .select(["key", "value", "updatedAt"])
      .where("pluginId", "=", pluginId)
      .where("key", "=", parsedKey)
      .executeTakeFirst();
    return row ?? null;
  }

  async kvList(ownerId: UserId, pluginId: string, prefix?: string): Promise<PluginKvEntry[]> {
    await this.#kvOwner(this.database, ownerId, pluginId);
    let query = this.database
      .selectFrom("pluginKv")
      .select(["key", "value", "updatedAt"])
      .where("pluginId", "=", pluginId);
    if (prefix) {
      const escaped = prefix.replace(/[\\%_]/gu, (c) => `\\${c}`);
      query = query.where("key", "like", `${escaped}%`);
    }
    return query.orderBy("key").limit(appKvMaxKeysPerApp).execute();
  }

  async kvSet(
    ownerId: UserId,
    pluginId: string,
    key: string,
    value: unknown,
  ): Promise<PluginKvEntry> {
    const parsedKey = AppKvKeySchema.parse(key);
    const serialized = JSON.stringify(value);
    if (serialized === undefined)
      throw new OpensteerError({ code: "bad_request", message: "KV value must be valid JSON" });
    if (serialized.includes("\\u0000"))
      throw new OpensteerError({
        code: "bad_request",
        message: "KV value cannot contain NUL characters",
      });
    const sizeBytes = Buffer.byteLength(serialized, "utf8");
    if (sizeBytes > appKvMaxValueBytes)
      throw new OpensteerError({
        code: "bad_request",
        message: `KV value exceeds the ${appKvMaxValueBytes} byte limit`,
      });
    return withPersonalTransaction(this.database, async (tx) => {
      await this.#kvOwner(tx, ownerId, pluginId);
      const existing = await tx
        .selectFrom("pluginKv")
        .select(["sizeBytes"])
        .where("pluginId", "=", pluginId)
        .where("key", "=", parsedKey)
        .executeTakeFirst();
      const appStats = await tx
        .selectFrom("pluginKv")
        .select((eb) => [
          eb.fn.countAll<string>().as("count"),
          sql<string>`coalesce(sum(size_bytes), 0)`.as("bytes"),
        ])
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow();
      const currentCount = Number(appStats.count);
      const currentAppBytes = Number(appStats.bytes);
      const delta = sizeBytes - (existing?.sizeBytes ?? 0);
      if (!existing && currentCount >= appKvMaxKeysPerApp)
        throw new OpensteerError({
          code: "resource_exhausted",
          message: `This app reached the ${appKvMaxKeysPerApp}-key KV limit`,
        });
      if (currentAppBytes + delta > appKvMaxBytesPerApp)
        throw new OpensteerError({
          code: "resource_exhausted",
          message: "This app reached its 2 MiB KV storage limit",
        });
      if (delta > 0) {
        const ownerStats = await tx
          .selectFrom("pluginKv")
          .innerJoin("plugins as plugin", "plugin.id", "pluginKv.pluginId")
          .select(sql<string>`coalesce(sum(plugin_kv.size_bytes), 0)`.as("bytes"))
          .where("plugin.ownerId", "=", ownerId)
          .executeTakeFirstOrThrow();
        if (Number(ownerStats.bytes) + delta > appKvMaxBytesPerOwner)
          throw new OpensteerError({
            code: "resource_exhausted",
            message: "You reached the 25 MiB total KV storage limit across apps",
          });
      }
      const now = new Date();
      await tx
        .insertInto("pluginKv")
        .values({
          pluginId,
          key: parsedKey,
          value: jsonValue(JSON.parse(serialized)),
          sizeBytes,
          updatedAt: now,
        })
        .onConflict((oc) =>
          oc.columns(["pluginId", "key"]).doUpdateSet({
            value: jsonValue(JSON.parse(serialized)),
            sizeBytes,
            updatedAt: now,
          }),
        )
        .execute();
      return { key: parsedKey, value: JSON.parse(serialized) as unknown, updatedAt: now };
    });
  }

  async kvDelete(ownerId: UserId, pluginId: string, key: string): Promise<boolean> {
    const parsedKey = AppKvKeySchema.parse(key);
    return withPersonalTransaction(this.database, async (tx) => {
      await this.#kvOwner(tx, ownerId, pluginId);
      const deleted = await tx
        .deleteFrom("pluginKv")
        .where("pluginId", "=", pluginId)
        .where("key", "=", parsedKey)
        .executeTakeFirst();
      return deleted.numDeletedRows > 0n;
    });
  }

  async #kvOwner(database: Kysely<DatabaseSchema>, owner: UserId, pluginId: string) {
    const plugin = await database
      .selectFrom("plugins")
      .select("id")
      .where("ownerId", "=", owner)
      .where("id", "=", pluginId)
      .where("deleting", "=", false)
      .where("activeVersion", "is not", null)
      .executeTakeFirst();
    if (!plugin) throw pluginMissing();
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Ends the live entries of an app's access list that are the Home's own (`local`) or its cloud
 * copy's (`hosted`), in the caller's transaction under the app's row, and answers which ended.
 * A cloud copy's links end only with the cloud's word: the person revokes them there, or the
 * copy is removed.
 */
export async function revokePluginAccess(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  scope: "local" | "hosted",
): Promise<string[]> {
  const query = tx
    .selectFrom("pluginAccess")
    .select("id")
    .where("pluginId", "=", pluginId)
    .where("revokedAt", "is", null)
    .where("externalLink", scope === "hosted" ? "is not" : "is", null);
  const ids = (await query.orderBy("id").forNoKeyUpdate().execute()).map((row) => row.id);
  if (ids.length) {
    await tx
      .updateTable("pluginAccess")
      .set({ revokedAt: new Date() })
      .where("id", "in", ids)
      .execute();
  }
  return ids;
}

export function isShareablePage(pageSource: "sandbox" | "pages" | "server" | null | undefined) {
  return pageSource === "pages" || pageSource === "server";
}

export function pluginHostedRecord(
  row: Selectable<DatabaseSchema["pluginHostedDeployments"]>,
): PluginHostedRecord {
  const {
    deploymentId,
    kind,
    status,
    url,
    liveVersion,
    deployedAt,
    liveSourceDigest,
    operationStage,
    operationVersion,
    operationStartedAt,
    operationCancelling,
    operationId,
    operationSourceDigest,
    failureStage,
    failureVersion,
    failureMessage,
    failedAt,
    failureSourceDigest,
    persistentData,
    envKeys,
    unsharedAt,
    cleanupAt,
    archivedAt,
    updatedAt,
  } = row;
  return {
    deploymentId,
    kind,
    status,
    url,
    persistentData,
    envKeys,
    unsharedAt,
    cleanupAt,
    archivedAt,
    updatedAt,
    live:
      liveVersion === null || !deployedAt
        ? null
        : {
            sourceVersion: liveVersion,
            deployedAt,
            sourceSha256: liveSourceDigest,
          },
    operation:
      operationStage && operationVersion !== null
        ? {
            stage: operationStage,
            sourceVersion: operationVersion,
            startedAt: operationStartedAt ?? updatedAt,
            cancelling: operationCancelling,
            operationId,
            sourceSha256: operationSourceDigest,
          }
        : null,
    failure:
      failureStage && failureVersion !== null
        ? {
            stage: failureStage,
            sourceVersion: failureVersion,
            message: failureMessage ?? "",
            at: failedAt ?? updatedAt,
            sourceSha256: failureSourceDigest,
          }
        : null,
  };
}
