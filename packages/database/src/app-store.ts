import { outsideName } from "@opensteer/shared/outsideName";
import { publishThreadCard } from "./message-visibility.js";
import { itemView } from "./personal-sync-store.js";
import { transcriptPreview } from "./transcript-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import {
  AppApiGrantAccessSchema,
  AppBundleManifestSchema,
  AppIdSchema,
  AppKvKeySchema,
  AppNameSchema,
  AppUiSlotSchema,
  OpensteerError,
  appAccessLimit,
  appBundleMaxBytes,
  appBundleMaxFiles,
  appKvMaxBytesPerApp,
  appKvMaxBytesPerOwner,
  appKvMaxKeysPerApp,
  appKvMaxValueBytes,
  appMaxBytes,
  nonTerminalRunStatuses,
  type AppApiAccess,
  type AppApiGrantAccess,
  type AppBundleManifest,
  type AppHostedDeploymentId,
  type AppHostedKind,
  type AppHostedStage,
  type AppHostedStatus,
  type AppId,
  type AppServerSpec,
  type AppUiSlot,
  type AppVersionSummary,
  type ComputerFolder,
  type EnvironmentId,
  type RunId,
  type RunnerId,
  type TabId,
  type ThreadId,
  type UiSurfaceBinding,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import type { DatabaseSchema } from "./schema.js";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { withDatabaseTransaction } from "./connection.js";
import { jsonValue } from "./store-primitives.js";
import { settleHostedAttempt, type HostedAttemptOutcome } from "./plugin-hosted-attempts.js";

export const appPortFirst = 49_152;
export const appPortCount = 16_384;
export const appListLimit = 500;
export const appVersionRetentionLimit = 20;

export interface AppMcpTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
  readonly annotations: Readonly<Record<string, unknown>>;
}

export interface AppServerRecord {
  readonly port: number;
  readonly desiredState: "running" | "stopped";
  readonly generation: number;
  readonly lastError: string | null;
}
/** The Host's copy of an app's cloud record, with the Host's own stages while it uploads. */
export interface AppHostedRecord {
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

export type HostedDeploymentUpdateOutcome = "updated" | "unchanged" | "missing" | "stale";

function hostedColumns(hosted: AppHostedRecord) {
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
  const named = [held.liveVersion, held.operationVersion, held.failureVersion].filter(
    (version): version is number => version !== null,
  );
  if (!named.length) return held;
  const kept = new Set(
    (
      await tx
        .selectFrom("pluginRegistryVersions")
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
export interface AppVersionRecord {
  readonly version: number;
  readonly sha256: string | null;
  readonly sizeBytes: number | null;
  readonly bundle: AppBundleManifest | null;
  readonly apiAccess: AppApiAccess;
  readonly server: AppServerSpec | null;
}
export interface AppRecord {
  readonly id: AppId;
  readonly ownerId: UserId;
  readonly computerId: RunnerId;
  readonly threadId: ThreadId | null;
  readonly runId: RunId | null;
  readonly name: string;
  readonly latestVersion: number;
  readonly deleting: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** The active publication (`coalesce(active_version, latest_version)`); null only while reserved. */
  readonly version: AppVersionRecord | null;
  /** Kept after conversion to HTML, where it only reserves the app's port. */
  readonly server: AppServerRecord | null;
  /** Cloud-hosted deployment of a server app, when deployed to Opensteer's cloud. */
  readonly hosted?: AppHostedRecord | null;
  /** Read only by a list: whether a live entry of its access list lets someone else open it. */
  readonly shared?: boolean;
  /** Highest version with a non-null API grant, if any (computed in the same query). */
  readonly approvedVersion?: number | null;
}
export interface AppApiStatus {
  readonly appId: AppId;
  readonly name: string;
  readonly kind: "html" | "server";
  readonly version: number;
  readonly latestVersion: number;
  readonly access: AppApiAccess;
  readonly approvedVersion: number | null;
  readonly stale: boolean;
}
export interface AppKvEntry {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: Date;
}
/** A published, live app; reservations and apps being deleted never leave the store as this. */
export type PublishedApp = AppRecord & { readonly version: AppVersionRecord };
export interface AppReservation {
  readonly appId: AppId;
  readonly computerId: RunnerId;
  readonly port: number;
  readonly generation: number;
  readonly published: boolean;
}
export type AppAuthorization = (database: Kysely<DatabaseSchema>) => Promise<void>;

/** One live entry of an app's access list, as its owner reads it. */
export interface AppAccessRecord {
  readonly id: string;
  readonly appId: AppId;
  readonly kind: "link";
  /** The command ledger's record of who granted it (`authority_source`). */
  readonly grantedBy: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
  readonly externalLink: string | null;
}
/** What a grant wrote, as the command ledger keeps it: never the link, which is derived. */
export interface AppAccessGrant {
  readonly accessId: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface AppRunScope {
  readonly threadId: ThreadId | null;
  readonly runId: RunId | null;
  readonly userId: UserId;
  readonly environmentId?: EnvironmentId;
  /** Present when publishing from an automation script (runId === null). */
  readonly accessMode?: import("@opensteer/core").ThreadAccessMode;
  readonly callerKey?: string;
  readonly originConnectionId?: string | undefined;
}

const missing = () => new OpensteerError({ code: "not_found", message: "App not found" });
const runEnded = () =>
  new OpensteerError({ code: "conflict", message: "The publishing Run is no longer active" });

export class AppStore {
  readonly database: Kysely<DatabaseSchema>;
  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async referencedDigests(): Promise<readonly string[]> {
    return (
      await this.database
        .selectFrom("appVersions")
        .select("sha256")
        .distinct()
        .union(
          this.database
            .selectFrom("pluginRegistryVersions")
            .select(sql<string | null>`pages->>'sha256'`.as("sha256"))
            .where("pages", "is not", null),
        )
        .execute()
    ).flatMap((row) => (row.sha256 ? [row.sha256] : []));
  }

  /** Every blob digest referenced by any stored static multi-file bundle version. */
  async referencedBundleDigests(): Promise<readonly string[]> {
    const rows = await this.database
      .selectFrom("appVersions")
      .select("bundle")
      .where("bundle", "is not", null)
      .unionAll(
        this.database
          .selectFrom("pluginRegistryVersions")
          .select(sql<AppBundleManifest | null>`pages->'bundle'`.as("bundle"))
          .where("pages", "is not", null),
      )
      .execute();
    const digests = new Set<string>();
    for (const row of rows) {
      if (!row.bundle) continue;
      for (const file of Object.values(row.bundle)) {
        if (file && typeof file.sha256 === "string") digests.add(file.sha256);
      }
    }
    return [...digests];
  }

  /** A published app the owner can see; deleting apps and reservations are missing. */
  async get(ownerId: UserId, appId: string): Promise<PublishedApp> {
    const parsed = AppIdSchema.safeParse(appId);
    if (!parsed.success) throw missing();
    await requireOwner(this.database, ownerId);
    const [app] = await this.#records(
      this.database,
      (query) => query.where("apps.id", "=", parsed.data).where("apps.ownerId", "=", ownerId),
      undefined,
      true,
    );
    if (!app?.version || app.deleting) throw missing();
    return { ...app, version: app.version };
  }

  /** Includes apps being deleted, for lifecycle work that must finish them. */
  async record(appId: AppId): Promise<AppRecord | undefined> {
    const [app] = await this.#records(
      this.database,
      (query) => query.where("apps.id", "=", appId),
      undefined,
      true,
    );
    return app;
  }

  async list(
    ownerId: UserId,
    query?: string,
    authorize?: AppAuthorization,
  ): Promise<PublishedApp[]> {
    return withPersonalReadTransaction(this.database, async (tx) => {
      await authorize?.(tx);
      await requireOwner(tx, ownerId);
      const pattern = query ? `%${query.replace(/[\\%_]/gu, (c) => `\\${c}`)}%` : undefined;
      const apps = await this.#records(
        tx,
        (select) => {
          let filtered = select
            .where("apps.ownerId", "=", ownerId)
            .where("apps.deleting", "=", false)
            .where("apps.latestVersion", ">", 0)
            .where(({ not, exists, selectFrom }) =>
              not(
                exists(
                  selectFrom("pluginServerComponents as component")
                    .select("component.pluginId")
                    .whereRef("component.pluginId", "=", "apps.id"),
                ),
              ),
            );
          if (pattern)
            filtered = filtered.where((eb) =>
              eb.or([
                eb("apps.name", "ilike", pattern),
                eb(sql<string>`app_versions.server->'folder'->>'path'`, "ilike", pattern),
              ]),
            );
          return filtered
            .orderBy("apps.updatedAt", "desc")
            .orderBy("apps.id")
            .limit(appListLimit + 1);
        },
        new Date(),
        true,
      );
      if (apps.length > appListLimit)
        throw new OpensteerError({
          code: "resource_exhausted",
          message: `More than ${appListLimit} apps match. Narrow the query or delete apps you no longer need.`,
        });
      return apps.flatMap((app) => (app.version ? [{ ...app, version: app.version }] : []));
    });
  }

  /**
   * The live entries of these apps of the owner's access lists (not revoked, not expired), oldest
   * first. An app with none is private.
   */
  async access(
    ownerId: UserId,
    appIds: readonly AppId[],
    at: Date = new Date(),
  ): Promise<AppAccessRecord[]> {
    if (!appIds.length) return [];
    const rows = await this.database
      .selectFrom("appAccess")
      .innerJoin("apps", "apps.id", "appAccess.appId")
      .select([
        "appAccess.id",
        "appAccess.appId",
        "appAccess.kind",
        "appAccess.grantedBy",
        "appAccess.createdAt",
        "appAccess.expiresAt",
        "appAccess.lastUsedAt",
        "appAccess.externalLink",
      ])
      .where("apps.ownerId", "=", ownerId)
      .where("appAccess.appId", "in", appIds)
      .where("appAccess.revokedAt", "is", null)
      .where((eb) =>
        eb.or([eb("appAccess.expiresAt", "is", null), eb("appAccess.expiresAt", ">", at)]),
      )
      .orderBy("appAccess.createdAt")
      .orderBy("appAccess.id")
      .execute();
    return rows;
  }

  /**
   * Adds one cloud share link entry to an app's access list, recorded in the command ledger with
   * who granted it (`identity`): a repeat of the same key answers what the first did.
   */
  async grantAccess(input: {
    readonly ownerId: UserId;
    readonly appId: string;
    readonly kind: "link";
    readonly expiresAt: Date | null;
    readonly identity: CommandIdentity;
    readonly accessId?: string;
    readonly externalLink?: string | null;
  }): Promise<AppAccessGrant> {
    return withDatabaseTransaction(this.database, (tx) =>
      administrationCommand(tx, input.identity, async () => {
        const app = await lockApp(tx, input.ownerId, parseAppId(input.appId));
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
          .selectFrom("appAccess")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .where("appId", "=", app.id)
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
          .insertInto("appAccess")
          .values({
            id: accessId,
            appId: app.id,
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
    readonly appId: string;
    readonly accessId?: string;
    readonly identity: CommandIdentity;
  }): Promise<{ readonly revoked: readonly string[] }> {
    return withDatabaseTransaction(this.database, (tx) =>
      administrationCommand(tx, input.identity, async () => {
        const app = await lockApp(tx, input.ownerId, parseAppId(input.appId));
        let live = tx
          .selectFrom("appAccess")
          .select("id")
          .where("appId", "=", app.id)
          .where("revokedAt", "is", null);
        if (input.accessId !== undefined) {
          if (!uuidPattern.test(input.accessId)) return { revoked: [] };
          live = live.where("id", "=", input.accessId);
        }
        const ids = (await live.orderBy("id").forNoKeyUpdate().execute()).map((row) => row.id);
        if (!ids.length) return { revoked: [] };
        await lockPluginAccess(tx, ids);
        await tx
          .updateTable("appAccess")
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
    appId: AppId,
    hosted: AppHostedRecord,
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, appId);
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
  async queueHostedCleanup(appId: AppId): Promise<void> {
    await this.database
      .insertInto("pluginHostedCleanupQueue")
      .values({ pluginId: appId, createdAt: new Date(), deploymentId: null })
      .onConflict((oc) =>
        oc.column("pluginId").doUpdateSet({
          createdAt: sql<Date>`greatest(excluded.created_at, plugin_hosted_cleanup_queue.created_at + interval '1 millisecond')`,
        }),
      )
      .execute();
  }

  /** Shows the publish in flight as cancelling while its cancel is on its way. */
  async markHostedCancelling(ownerId: UserId, appId: AppId, attemptId: string): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, appId);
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
    appId: AppId,
    hosted: AppHostedRecord,
  ): Promise<HostedDeploymentUpdateOutcome> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, appId).catch(() => null);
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
  async deleteHostedDeployment(ownerId: UserId, appId: AppId): Promise<readonly string[]> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, appId);
      const revoked = await revokeAllAccess(tx, app.id, "hosted");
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
    readonly appId: AppId;
    readonly attemptId: string;
    readonly outcome: HostedAttemptOutcome | "contact-lost";
    readonly hosted?: AppHostedRecord | null;
    readonly failure?: AppHostedRecord["failure"];
  }): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await tx
        .selectFrom("apps")
        .select(["id", "deleting"])
        .where("id", "=", input.appId)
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
        await revokeAllAccess(tx, app!.id, "hosted");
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
              .selectFrom("pluginRegistryVersions")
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

  /** One retained version of the owner's app, exactly as it was published. */
  async versionRecord(ownerId: UserId, appId: AppId, version: number): Promise<AppVersionRecord> {
    const row = await this.database
      .selectFrom("appVersions")
      .innerJoin("apps", "apps.id", "appVersions.appId")
      .select([
        "appVersions.version",
        "appVersions.sha256",
        "appVersions.sizeBytes",
        "appVersions.bundle",
        "appVersions.apiAccess",
        "appVersions.server",
        "appVersions.prunedAt",
      ])
      .where("apps.id", "=", appId)
      .where("apps.ownerId", "=", ownerId)
      .where("apps.deleting", "=", false)
      .where("appVersions.version", "=", version)
      .executeTakeFirst();
    if (!row || row.prunedAt !== null)
      throw new OpensteerError({ code: "not_found", message: "App version not found" });
    return {
      version: row.version,
      sha256: row.sha256,
      sizeBytes: row.sizeBytes,
      bundle: row.bundle,
      apiAccess: row.apiAccess ?? "none",
      server: row.server,
    };
  }

  /**
   * Every app whose cloud deploy began before hosted attempts were recorded, for a starting Host to
   * follow or close. A deploy with an operation ID is its attempt's to resolve.
   */
  async listHostedOperations(): Promise<
    Array<{ readonly ownerId: UserId; readonly appId: AppId; readonly stage: AppHostedStage }>
  > {
    const rows = await this.database
      .selectFrom("pluginHostedDeployments")
      .innerJoin("apps", "apps.id", "pluginHostedDeployments.pluginId")
      .select([
        "apps.ownerId as ownerId",
        "apps.id as appId",
        "pluginHostedDeployments.operationStage as stage",
      ])
      .where("pluginHostedDeployments.operationStage", "is not", null)
      .where("pluginHostedDeployments.operationId", "is", null)
      .where("apps.deleting", "=", false)
      .orderBy("apps.id")
      .execute();
    return rows.flatMap((row) => (row.stage ? [{ ...row, stage: row.stage }] : []));
  }

  /** Pending cloud hosted-app removals that survived local HTML replacement, offline delete, or reconnect. */
  async listPendingHostedCleanups(): Promise<AppId[]> {
    const rows = await this.database
      .selectFrom("pluginHostedCleanupQueue")
      .select("pluginId")
      .orderBy("createdAt", "asc")
      .execute();
    return rows.map((row) => row.pluginId as AppId);
  }

  /** The pending cloud removal's mark, read before a removal begins; null when none is owed. */
  async pendingHostedCleanup(appId: AppId): Promise<Date | null> {
    const row = await this.database
      .selectFrom("pluginHostedCleanupQueue")
      .select("createdAt")
      .where("pluginId", "=", appId)
      .executeTakeFirst();
    return row?.createdAt ?? null;
  }

  /**
   * Clears a pending cloud removal once Control Plane confirms the hosted app is gone: only the
   * entry this removal began with (`mark`). One queued again meanwhile, by a `register()` that
   * landed after the removal, stays owed.
   */
  async completePendingHostedCleanup(appId: AppId, mark: Date | null): Promise<void> {
    if (!mark) return;
    await this.database
      .deleteFrom("pluginHostedCleanupQueue")
      .where("pluginId", "=", appId)
      // The mark came back through a JS Date: compare at its precision.
      .where(sql<Date>`date_trunc('milliseconds', created_at)`, "=", mark)
      .execute();
  }

  /** Server specs to reconcile on one computer, including stopped ones so the Runner fences them. */
  async runtimeSet(
    computerId: RunnerId,
  ): Promise<Array<PublishedApp & { server: AppServerRecord }>> {
    const apps = await this.#records(this.database, (query) =>
      query
        .where("apps.computerId", "=", computerId)
        .where("apps.deleting", "=", false)
        .where("apps.latestVersion", ">", 0)
        .where("appVersions.server", "is not", null)
        .orderBy("apps.id"),
    );
    return apps.flatMap((app) =>
      app.version?.server && app.server
        ? [{ ...app, version: app.version, server: app.server }]
        : [],
    );
  }

  /** Deletions whose termination was not proven, to finish when their computer reconnects. */
  async deleting(computerId?: RunnerId): Promise<AppRecord[]> {
    return this.#records(this.database, (query) => {
      const deleting = query.where("apps.deleting", "=", true);
      return computerId ? deleting.where("apps.computerId", "=", computerId) : deleting;
    });
  }

  /** Unpublished reservations whose admitting Run has ended or was deleted (or expired program reservation). */
  async abandonedReservations(): Promise<AppRecord[]> {
    const programCutoff = new Date(Date.now() - 10 * 60 * 1000);
    return this.#records(this.database, (query) =>
      query
        .where("apps.latestVersion", "=", 0)
        .leftJoin("runs", "runs.id", "apps.runId")
        .where((eb) =>
          eb.or([
            eb.and([eb("apps.runId", "is not", null), eb("runs.id", "is", null)]),
            eb("runs.status", "not in", nonTerminalRunStatuses),
            eb.and([eb("apps.runId", "is", null), eb("apps.createdAt", "<", programCutoff)]),
          ]),
        ),
    );
  }

  publication(runId: RunId | null, publishKey: string) {
    let query = this.database
      .selectFrom("appVersions")
      .select(["appId", "version"])
      .where("publishKey", "=", publishKey);
    query =
      runId === null
        ? query.where("createdByRun", "is", null)
        : query.where("createdByRun", "=", runId);
    return query.executeTakeFirst();
  }

  /** The publishing Run must still be active and belong to the personal owner. */
  async authorizeRun(
    scope: AppRunScope,
    database: Kysely<DatabaseSchema> = this.database,
  ): Promise<{ readonly agentHome: ComputerFolder }> {
    return authorizeRun(database, scope);
  }

  /**
   * Reserves an unpublished app and its fixed port for a first server publication. The
   * creation key makes an interrupted call recover the same reservation.
   */
  async reserve(
    input: {
      readonly scope: AppRunScope;
      readonly creationKey: string;
      readonly name: string;
      readonly computerId: RunnerId;
      readonly componentId?: AppId;
    },
    authorize?: AppAuthorization,
  ): Promise<AppReservation> {
    const name = AppNameSchema.parse(input.name);
    return commitPersonalMutation(this.database, async (tx) => {
      await authorize?.(tx);
      await authorizeRun(tx, input.scope);
      const existing = await tx
        .selectFrom("apps")
        .leftJoin("appServers", "appServers.appId", "apps.id")
        .select([
          "apps.id",
          "apps.computerId",
          "apps.latestVersion",
          "appServers.port",
          "appServers.generation",
        ])
        .where("apps.ownerId", "=", input.scope.userId)
        .where("apps.creationKey", "=", input.creationKey)
        .executeTakeFirst();
      if (existing) {
        if (existing.port === null || existing.generation === null) throw missing();
        return {
          appId: existing.id,
          computerId: existing.computerId,
          port: existing.port,
          generation: Number(existing.generation),
          published: existing.latestVersion > 0,
        };
      }
      const appId = await createApp(tx, { ...input, name });
      const port = await allocatePort(tx, appId, input.computerId);
      await tx
        .insertInto("appServers")
        .values({ appId, computerId: input.computerId, port, desiredState: "stopped" })
        .execute();
      return { appId, computerId: input.computerId, port, generation: 1, published: false };
    });
  }

  /**
   * Prepares an existing app for a server publication on its saved computer: its port is
   * allocated once, then kept, and the new generation fences every older start.
   */
  async prepareServer(
    input: {
      readonly scope: AppRunScope;
      readonly appId: AppId;
      readonly computerId: RunnerId;
    },
    authorize?: AppAuthorization,
  ): Promise<AppReservation> {
    return commitPersonalMutation(this.database, async (tx) => {
      await authorize?.(tx);
      await authorizeRun(tx, input.scope);
      const app = await lockApp(tx, input.scope.userId, input.appId);
      if (app.computerId !== input.computerId)
        throw new OpensteerError({
          code: "conflict",
          message: "This app lives on another computer. Publish it as a new app instead.",
        });
      const server = await tx
        .selectFrom("appServers")
        .select(["port", "generation"])
        .where("appId", "=", app.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!server) {
        const port = await allocatePort(tx, app.id, app.computerId);
        await tx
          .insertInto("appServers")
          .values({ appId: app.id, computerId: app.computerId, port, desiredState: "stopped" })
          .execute();
        return { appId: app.id, computerId: app.computerId, port, generation: 1, published: true };
      }
      const generation = Number(server.generation) + 1;
      await tx
        .updateTable("appServers")
        .set({
          desiredState: "stopped",
          generation,
          launchPending: false,
          launchDigest: null,
          lastError: null,
        })
        .where("appId", "=", app.id)
        .execute();
      return {
        appId: app.id,
        computerId: app.computerId,
        port: server.port,
        generation,
        published: app.latestVersion > 0,
      };
    });
  }

  /**
   * Commits one version after its content or server was verified. Without an appId it
   * creates an HTML app. HTML retires a server by moving it to a new stopped generation,
   * which the caller then stops.
   */
  async commit(
    input: {
      readonly scope: AppRunScope;
      readonly appId?: AppId;
      readonly name: string;
      readonly publishKey: string;
      readonly expectedVersion?: number;
      readonly html?: { readonly sha256: string; readonly sizeBytes: number };
      readonly bundle?: { readonly manifest: AppBundleManifest; readonly totalBytes: number };
      readonly server?: AppServerSpec;
      readonly serverGeneration?: number;
      readonly serverTools?: readonly AppMcpTool[];
      readonly stopAfterPublish?: boolean;
      readonly moveToComputer?: RunnerId;
      readonly resumeAfterMove?: {
        readonly record?: (tx: Kysely<DatabaseSchema>) => Promise<void>;
      };
    },
    authorize?: AppAuthorization,
  ): Promise<{
    readonly appId: AppId;
    readonly version: number;
    readonly destinationPort?: number;

    readonly retiredServer: { readonly generation: number } | null;
    /** A server version closes the app to visitors: the entries it ended. */
    readonly revokedAccess: readonly string[];
  }> {
    const name = AppNameSchema.parse(input.name);
    const pages = Boolean(input.html || input.bundle);
    if (
      (!pages && !input.server) ||
      (input.html && input.bundle) ||
      (input.server?.pageSource === "pages" && !pages)
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "Publish a static page, a server, or both. Choose one static page format.",
      });
    if (input.html && (input.html.sizeBytes < 1 || input.html.sizeBytes > appMaxBytes))
      throw new OpensteerError({
        code: "bad_request",
        message: "App HTML exceeds the 5 MiB limit",
      });
    let parsedBundle: AppBundleManifest | null = null;
    if (input.bundle) {
      parsedBundle = AppBundleManifestSchema.parse(input.bundle.manifest);
      const count = Object.keys(parsedBundle).length;
      if (
        !parsedBundle["index.html"] ||
        count < 1 ||
        count > appBundleMaxFiles ||
        input.bundle.totalBytes < 1 ||
        input.bundle.totalBytes > appBundleMaxBytes
      )
        throw new OpensteerError({
          code: "bad_request",
          message: "App bundle must include index.html and stay within the 500-file, 20 MiB limit",
        });
    }
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await authorize?.(tx);
      const { agentHome } = await authorizeRun(tx, input.scope);
      if (!input.appId && !input.html && !parsedBundle)
        throw new OpensteerError({
          code: "bad_request",
          message: "A server app is reserved before it is published",
        });
      const appId =
        input.appId ??
        (await createApp(tx, {
          scope: input.scope,
          name,
          creationKey: `${input.scope.runId ?? input.scope.callerKey ?? "program"}:${input.publishKey}`,
          computerId: agentHome.computerId,
        }));
      const threadId = input.scope.threadId;
      if (threadId)
        await tx
          .selectFrom("threads")
          .select("id")
          .where("id", "=", threadId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
      const app = await lockApp(tx, input.scope.userId, appId, true);
      let replayQuery = tx
        .selectFrom("appVersions")
        .select(["appId", "version"])
        .where("publishKey", "=", input.publishKey);
      replayQuery =
        input.scope.runId === null
          ? replayQuery.where("createdByRun", "is", null)
          : replayQuery.where("createdByRun", "=", input.scope.runId);
      const replay = await replayQuery.executeTakeFirst();
      if (replay) {
        if (replay.appId !== app.id)
          throw new OpensteerError({
            code: "conflict",
            message: "Publication key already used for another app",
          });
        return { ...replay, retiredServer: null, revokedAccess: [] };
      }

      const computerId = input.moveToComputer ?? app.computerId;
      if (input.server) {
        const inside = relative(agentHome.path, input.server.folder.path);
        const validSource = input.server.sourceOnTarget
          ? input.server.folder.computerId === computerId && !input.server.snapshotDigest
          : input.server.folder.computerId === agentHome.computerId &&
            (input.server.folder.computerId === computerId || !!input.server.snapshotDigest) &&
            inside !== ".." &&
            !inside.startsWith(`..${sep}`) &&
            !inside.startsWith("../") &&
            !isAbsolute(inside);
        if (!validSource)
          throw new OpensteerError({
            code: "bad_request",
            message: "The server source does not match its placement.",
          });
        const server = await tx
          .selectFrom("appServers")
          .select(["generation", "desiredState"])
          .where("appId", "=", app.id)
          .executeTakeFirst();
        // A newer Start, Stop or publication replaced the server this call verified.
        if (
          !server ||
          Number(server.generation) !== input.serverGeneration ||
          (input.moveToComputer && server.desiredState !== "stopped")
        )
          throw new OpensteerError({
            code: "conflict",
            message: "The app changed while its server was starting. Check app_list and retry.",
          });
      }
      const version = app.latestVersion + 1;
      if (input.expectedVersion !== undefined && input.expectedVersion !== version)
        throw new OpensteerError({
          code: "conflict",
          message: "App version changed during publication",
        });
      const now = new Date();
      const cleanName = outsideName(name, 160) || "App";
      await tx
        .updateTable("apps")
        .set({
          name: cleanName,
          latestVersion: version,
          activeVersion: null,
          activeVersionBase: null,
          ...(input.moveToComputer ? { computerId } : {}),
          updatedAt: now,
        })
        .where("id", "=", app.id)
        .execute();
      await tx
        .insertInto("appVersions")
        .values({
          appId: app.id,
          version,
          sha256: input.html?.sha256 ?? null,
          sizeBytes: input.html?.sizeBytes ?? input.bundle?.totalBytes ?? null,
          bundle: parsedBundle ? jsonValue(parsedBundle) : null,
          apiAccess: null,
          server: input.server ?? null,
          createdByRun: input.scope.runId,
          publishKey: input.publishKey,
          createdAt: now,
        })
        .execute();
      const serverTools =
        input.serverTools ??
        (input.moveToComputer && input.server?.mcpPath
          ? await tx
              .selectFrom("pluginServerTools")
              .select([
                "name",
                "title",
                "description",
                "inputSchema",
                "outputSchema",
                "annotations",
              ])
              .where("pluginId", "=", app.id)
              .where(
                "version",
                "=",
                effectiveActiveVersion(app.latestVersion, app.activeVersion, app.activeVersionBase),
              )
              .where("status", "=", "active")
              .execute()
          : []);
      if (serverTools.length) {
        await tx
          .insertInto("pluginServerTools")
          .values(
            serverTools.map((tool) => ({
              ...tool,
              id: randomUUID(),
              pluginId: app.id,
              version,
              generation: input.serverGeneration!,
              definitionNames: [],
              schemaDigest: createHash("sha256").update(JSON.stringify(tool)).digest("hex"),
              status: "active" as const,
              createdAt: now,
              updatedAt: now,
            })),
          )
          .execute();
      }
      // Prune unapproved, inactive version payloads older than the retention window so repeated
      // publishes do not grow disk usage unboundedly while keeping publish_key rows intact for
      // durable idempotency replays. Always retain the newest N, active_version, and granted versions.
      const keepFloor = version - appVersionRetentionLimit + 1;
      if (keepFloor > 1) {
        const prunable = (
          await tx
            .selectFrom("appVersions")
            .select("version")
            .where("appId", "=", app.id)
            .where("version", "<", keepFloor)
            .where("version", "<>", version)
            .where("apiAccess", "is", null)
            .where("prunedAt", "is", null)
            // A version hosted links serve, or a cloud publish or its failure still names, stays
            // whole so the Home can roll back to exactly it.
            .where(({ eb, exists, not, selectFrom }) =>
              not(
                exists(
                  selectFrom("pluginHostedDeployments as hosted")
                    .select("hosted.pluginId")
                    .where("hosted.pluginId", "=", app.id)
                    .where((inner) =>
                      inner.or([
                        inner("hosted.liveVersion", "=", eb.ref("appVersions.version")),
                        inner("hosted.operationVersion", "=", eb.ref("appVersions.version")),
                        inner("hosted.failureVersion", "=", eb.ref("appVersions.version")),
                      ]),
                    )
                    .union(
                      selectFrom("pluginServerAttempts as attempt")
                        .select("attempt.resourceId as pluginId")
                        .where("attempt.backend", "=", "hosted")
                        .where("attempt.resourceId", "=", app.id)
                        .where("attempt.terminalEvidenceAt", "is", null)
                        .where("attempt.generation", "=", eb.ref("appVersions.version")),
                    ),
                ),
              ),
            )
            .orderBy("version")
            // FOR NO KEY UPDATE: clearing pruned app_versions payloads in key order while keeping publish_key.
            .forNoKeyUpdate()
            .execute()
        ).map((row) => row.version);
        if (prunable.length > 0)
          await tx
            .updateTable("appVersions")
            .set({
              sha256: null,
              sizeBytes: null,
              bundle: null,
              server: null,
              prunedAt: now,
            })
            .where("appId", "=", app.id)
            .where("version", "in", prunable)
            .execute();
      }
      const destinationPort = input.moveToComputer
        ? await allocatePort(tx, app.id, computerId)
        : undefined;
      let retiredServer: { generation: number } | null = null;
      if (input.server)
        await tx
          .updateTable("appServers")
          .set(
            destinationPort !== undefined
              ? {
                  computerId,
                  port: destinationPort,
                  desiredState: input.resumeAfterMove ? "running" : "stopped",
                  launchPending: !!input.resumeAfterMove?.record,
                  launchDigest: input.resumeAfterMove?.record
                    ? (input.server.snapshotDigest ?? null)
                    : null,
                }
              : { desiredState: input.stopAfterPublish ? "stopped" : "running" },
          )
          .where("appId", "=", app.id)
          .execute();
      else {
        const retired = await tx
          .updateTable("appServers")
          .set((eb) => ({
            desiredState: "stopped",
            generation: eb("generation", "+", 1),
            lastError: null,
          }))
          .where("appId", "=", app.id)
          .returning("generation")
          .executeTakeFirst();
        if (retired) retiredServer = { generation: Number(retired.generation) };
      }
      // Hosting keeps the explicitly shared version. A local publish only clears legacy local links.
      const revokedAccess = await revokeAllAccess(tx, app.id, "local");
      if (threadId) {
        const existingCard = await tx
          .selectFrom("transcriptItems")
          .select("id")
          .where("threadId", "=", threadId)
          .where("appId", "=", app.id)
          .executeTakeFirst();
        await publishThreadCard(
          tx,
          mutation,
          {
            id:
              existingCard?.id ??
              (app.threadId === threadId ? `app:${app.id}` : `app:${threadId}:${app.id}`),
            threadId: threadId,
            runId: input.scope.runId,
            kind: "app",
            appId: app.id,
            createdAt: mutation.state.now,
            view: transcriptPreview({ title: cleanName, version }),
          },
          true,
        );
      }
      mutation.bumpResource("tab");
      await input.resumeAfterMove?.record?.(tx);
      return {
        appId: app.id,
        version,
        retiredServer,
        revokedAccess,
        ...(destinationPort === undefined ? {} : { destinationPort }),
      };
    });
  }

  async rename(ownerId: UserId, appId: AppId, name: string): Promise<void> {
    const parsed = AppNameSchema.parse(name);
    const cleanName = outsideName(parsed, 160) || "App";
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      const app = await lockApp(tx, ownerId, appId);
      await tx
        .updateTable("apps")
        .set({ name: cleanName, updatedAt: mutation.state.now })
        .where("id", "=", app.id)
        .execute();
      await tx
        .selectFrom("transcriptItems")
        .select("id")
        .where("appId", "=", app.id)
        .where("visible", "=", true)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      const cards = await tx
        .updateTable("transcriptItems")
        .set({ view: transcriptPreview({ title: cleanName }), revision: mutation.sequence })
        .where("appId", "=", app.id)
        .where("visible", "=", true)
        .returningAll()
        .execute();
      for (const card of cards)
        mutation.change(
          {
            scopeKey: `thread:${card.threadId}`,
            entityKind: "item",
            entityId: card.id,
            operation: "upsert",
          },
          () => itemView(card),
        );
      mutation.bumpResource("tab");
    });
  }

  /** Persists server intent with a new generation, before any Runner I/O. */
  async setDesiredState(
    ownerId: UserId,
    appId: AppId,
    desiredState: "running" | "stopped",
    authorize?: AppAuthorization,
    handoff?: {
      readonly previousGeneration: number;
      readonly snapshotDigest: string | undefined;
      readonly record: (tx: Kysely<DatabaseSchema>, generation: number) => Promise<void>;
    },
  ): Promise<PublishedApp & { readonly server: AppServerRecord }> {
    return commitPersonalMutation(this.database, async (tx) => {
      await authorize?.(tx);
      const app = await lockApp(tx, ownerId, appId);
      const [record] = await this.#records(tx, (query) => query.where("apps.id", "=", app.id));
      if (!record?.version) throw missing();
      if (!record.version.server || !record.server)
        throw new OpensteerError({
          code: "bad_request",
          message: "This app is HTML and has no server to start or stop.",
        });
      const generation = record.server.generation + 1;
      if (handoff && record.server.generation !== handoff.previousGeneration)
        throw new OpensteerError({ code: "conflict", message: "The server placement changed." });
      await tx
        .updateTable("appServers")
        .set({
          desiredState,
          generation,
          launchPending: !!handoff,
          launchDigest: handoff?.snapshotDigest ?? null,
          lastError: null,
        })
        .where("appId", "=", app.id)
        .execute();
      await handoff?.record(tx, generation);
      return {
        ...record,
        version: record.version,
        server: { ...record.server, desiredState, generation, lastError: null },
      };
    });
  }

  /** Fence one generation without changing a newer start, stop, or placement. */
  async fenceServerGeneration(appId: AppId, generation: number, error: string | null) {
    await commitPersonalMutation(this.database, async (tx) => {
      await tx
        .updateTable("appServers")
        .set({
          desiredState: "stopped",
          generation: generation + 1,
          launchPending: false,
          launchDigest: null,
          lastError: error,
        })
        .where("appId", "=", appId)
        .where("generation", "=", generation)
        .execute();
    });
  }

  /** A new transport cannot restart work admitted on a previous transport. */
  async abandonServerStream(computerId: RunnerId, connectionId: string, reconnect: boolean) {
    const attempts = await this.database
      .selectFrom("pluginServerAttempts")
      .select(["id", "resourceId", "generation", "backend"])
      .where("backend", "in", ["http", "http-mcp"])
      .where("runnerId", "=", computerId)
      .where("runnerConnectionId", reconnect ? "<>" : "=", connectionId)
      .where("terminalEvidenceAt", "is", null)
      .orderBy("resourceId")
      .orderBy("id")
      .execute();
    const resources = Map.groupBy(attempts, ({ resourceId }) => resourceId);
    // Each app's deferred mirror takes its registry locks at commit.
    for (const [appId, pending] of resources) {
      await commitPersonalMutation(this.database, async (tx) => {
        for (const { generation, backend } of pending) {
          if (backend !== "http") continue;
          await tx
            .updateTable("appServers")
            .set({
              desiredState: "stopped",
              generation: generation + 1,
              launchPending: false,
              launchDigest: null,
              lastError: "The previous server start is unconfirmed.",
            })
            .where("appId", "=", appId as AppId)
            .where("generation", "=", generation)
            .execute();
        }
        const now = new Date();
        for (const { id } of pending)
          await tx
            .updateTable("pluginServerAttempts")
            .set({ terminalEvidenceAt: now, contactLostAt: now })
            .where("id", "=", id)
            .where("terminalEvidenceAt", "is", null)
            .execute();
      });
    }
  }

  managedMcpTools(owner: UserId, appId?: string) {
    let query = this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginServers as server", "server.pluginId", "plugin.id")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .innerJoin("pluginServerTools as tool", (join) =>
        join.onRef("tool.pluginId", "=", "plugin.id").onRef("tool.version", "=", "version.version"),
      )
      .select([
        "plugin.id as appId",
        "plugin.name as appName",
        "server.computerId",
        "server.desiredState",
        "server.lastError",
        "version.version",
        "tool.name",
        "tool.description",
        "tool.inputSchema",
        "tool.outputSchema",
        "tool.annotations",
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("tool.status", "=", "active")
      .where(sql<boolean>`version.server->'spec'->>'mcpPath' is not null`);
    if (appId) query = query.where("plugin.id", "=", appId);
    return query.orderBy("plugin.id").orderBy("tool.name").execute();
  }

  /** Marks the exact generation before handing a start to the Runner. */
  async beginServerLaunch(
    appId: AppId,
    generation: number,
    snapshotDigest: string | undefined,
  ): Promise<boolean> {
    const outcome = await this.database
      .updateTable("appServers")
      .set({ launchPending: true, launchDigest: snapshotDigest ?? null })
      .where("appId", "=", appId)
      .where("generation", "=", generation)
      .where("launchPending", "=", false)
      .executeTakeFirst();
    return outcome.numUpdatedRows !== 0n;
  }

  async confirmServerLaunch(appId: AppId, generation: number, error: string | null) {
    const outcome = await this.database
      .updateTable("appServers")
      .set({ launchPending: false, launchDigest: null, lastError: error?.slice(0, 2_000) ?? null })
      .where("appId", "=", appId)
      .where("generation", "=", generation)
      .where("launchPending", "=", true)
      .executeTakeFirst();
    return outcome.numUpdatedRows !== 0n;
  }

  async canFetchServerSnapshot(
    appId: AppId,
    runnerId: RunnerId,
    generation: number,
    digest: string,
  ) {
    const attempt = await this.database
      .selectFrom("appServers as server")
      .innerJoin("apps as app", "app.id", "server.appId")
      .select("server.appId")
      .where("server.appId", "=", appId)
      .where("server.computerId", "=", runnerId)
      .where("server.generation", "=", generation)
      .where("app.deleting", "=", false)
      .where((eb) =>
        eb.or([
          eb.and([eb("server.launchPending", "=", true), eb("server.launchDigest", "=", digest)]),
          eb.and([
            eb("server.desiredState", "=", "running"),
            eb("server.lastError", "is", null),
            eb.exists(
              eb
                .selectFrom("appVersions as version")
                .select("version.version")
                .whereRef("version.appId", "=", "app.id")
                .where("version.prunedAt", "is", null)
                .whereRef(
                  "version.version",
                  "=",
                  sql<number>`case when app.active_version_base = app.latest_version
              then coalesce(app.active_version, app.latest_version) else app.latest_version end`,
                )
                .where(sql<boolean>`version.server->>'snapshotDigest' = ${digest}`),
            ),
          ]),
        ]),
      )
      .executeTakeFirst();
    return !!attempt;
  }

  /** Fences in-flight starts before reconnect can reconcile running intent. */
  async fenceUnconfirmedServerLaunches(computerId: RunnerId) {
    await commitPersonalMutation(this.database, async (tx) => {
      const pending = await tx
        .selectFrom("appServers")
        .select("appId")
        .where("computerId", "=", computerId)
        .where("launchPending", "=", true)
        .orderBy("appId")
        // FOR NO KEY UPDATE: fence unconfirmed launches in app ID order.
        .forNoKeyUpdate()
        .execute();
      if (!pending.length) return;
      await tx
        .updateTable("appServers")
        .set((eb) => ({
          desiredState: "stopped",
          generation: eb("generation", "+", 1),
          launchPending: false,
          launchDigest: null,
          lastError: "The previous server start is unconfirmed.",
        }))
        .where(
          "appId",
          "in",
          pending.map(({ appId }) => appId),
        )
        .execute();
    });
  }

  /** Records the outcome of one generation; a newer generation's intent is never overwritten. */
  async setLastError(appId: AppId, generation: number, lastError: string | null): Promise<boolean> {
    const result = await this.database
      .updateTable("appServers")
      .set({ lastError: lastError?.slice(0, 2_000) ?? null })
      .where("appId", "=", appId)
      .where("generation", "=", generation)
      .where((eb) =>
        lastError === null
          ? eb("lastError", "is not", null)
          : eb("lastError", "is distinct from", lastError),
      )
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /** Withdraws only the failed generation's intent; newer lifecycle work keeps its authority. */
  async cancelStart(
    appId: AppId,
    generation: number,
    lastError: string | null = null,
  ): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      await tx
        .updateTable("appServers")
        .set({
          desiredState: "stopped",
          generation: generation + 1,
          launchPending: false,
          launchDigest: null,
          lastError,
        })
        .where("appId", "=", appId)
        .where("generation", "=", generation)
        .execute();
    });
  }

  /** Refuses new publication, start and viewing while atomically withdrawing tab membership. */
  async markDeleting(
    ownerId: UserId,
    appId: AppId,
    removeTabs: (tx: Transaction<DatabaseSchema>, appId: AppId) => Promise<TabId[]>,
    authorize?: AppAuthorization,
  ): Promise<AppRecord> {
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await authorize?.(tx);
      await removeTabs(tx, appId);
      const appCards = tx
        .selectFrom("transcriptItems")
        .where("appId", "=", appId)
        .where("visible", "=", true);
      await tx
        .selectFrom("threads")
        .select("id")
        .where("id", "in", appCards.select("threadId"))
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      const app = await lockApp(tx, ownerId, appId, true);
      await tx.updateTable("apps").set({ deleting: true }).where("id", "=", app.id).execute();
      await tx
        .updateTable("appServers")
        .set((eb) => ({ desiredState: "stopped", generation: eb("generation", "+", 1) }))
        .where("appId", "=", app.id)
        .execute();
      // Unbind any UI surface immediately so deleting apps never remain bound (rank: apps -> app_servers -> ui_surfaces -> plugin_hosted_deployments -> plugin_hosted_cleanup_queue -> transcript_items).
      const boundSlots = (
        await tx
          .selectFrom("uiSurfaces")
          .select("slot")
          .where("ownerId", "=", ownerId)
          .where("appId", "=", app.id)
          .orderBy("slot")
          // FOR UPDATE: deleting ui_surfaces rows for a deleting app in key order.
          .forUpdate()
          .execute()
      ).map((row) => row.slot);
      if (boundSlots.length > 0)
        await tx
          .deleteFrom("uiSurfaces")
          .where("ownerId", "=", ownerId)
          .where("slot", "in", boundSlots)
          .execute();
      const hostedToCleanup = await tx
        .selectFrom("pluginHostedDeployments")
        .select("deploymentId")
        .where("pluginId", "=", app.id)
        .executeTakeFirst();
      // A publish in flight may have reached the cloud before the app's copy of its record was
      // written: its attempt is enough to owe the cloud a cleanup.
      const inFlight = hostedToCleanup
        ? undefined
        : await tx
            .selectFrom("pluginServerAttempts")
            .select("id")
            .where("backend", "=", "hosted")
            .where("resourceId", "=", app.id)
            .where("terminalEvidenceAt", "is", null)
            .executeTakeFirst();
      if (hostedToCleanup || inFlight) {
        await tx
          .insertInto("pluginHostedCleanupQueue")
          .values({
            pluginId: app.id,
            createdAt: mutation.state.now,
            deploymentId: hostedToCleanup?.deploymentId ?? null,
          })
          .onConflict((oc) => oc.column("pluginId").doNothing())
          .execute();
      }
      await appCards.select("id").orderBy("id").forNoKeyUpdate().execute();
      const cards = await tx
        .updateTable("transcriptItems")
        .set({ visible: false, position: null, revision: mutation.sequence })
        .where("appId", "=", appId)
        .where("visible", "=", true)
        .returning(["id", "threadId"])
        .execute();
      if (cards.length) {
        for (const card of cards)
          mutation.change({
            scopeKey: `thread:${card.threadId}`,
            entityKind: "item",
            entityId: card.id,
            operation: "remove",
          });
      }
      // Not a revocation: viewers see the cards and tabs go. Sign-ins and place authority re-check.
      mutation.react({ type: "authorityChanged", scopes: new Set(["deployment"]) });
      mutation.bumpResource("tab");
      mutation.bumpResource("tab-layout");
      const [record] = await this.#records(
        tx,
        (query) => query.where("apps.id", "=", app.id),
        undefined,
        true,
      );
      if (!record) throw missing();
      return record;
    });
  }

  /** Removes the app's tabs and records in one personal transaction; its folder stays. */
  async remove(
    appId: AppId,
    removeTabs: (tx: Transaction<DatabaseSchema>, appId: AppId) => Promise<TabId[]>,
  ): Promise<TabId[]> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await tx
        .selectFrom("apps")
        .select(["id", "deleting"])
        .where("id", "=", appId)
        .executeTakeFirst();
      if (!app) return [];
      const tabs = app.deleting ? [] : await removeTabs(tx, appId);
      const hostedToCleanup = await tx
        .selectFrom("pluginHostedDeployments")
        .select("deploymentId")
        .where("pluginId", "=", appId)
        .executeTakeFirst();
      // A publish in flight may have reached the cloud before the app's copy of its record was
      // written: its attempt, which outlives the app, is enough to owe the cloud a cleanup.
      const inFlight = hostedToCleanup
        ? undefined
        : await tx
            .selectFrom("pluginServerAttempts")
            .select("id")
            .where("backend", "=", "hosted")
            .where("resourceId", "=", appId)
            .where("terminalEvidenceAt", "is", null)
            .executeTakeFirst();
      await tx.deleteFrom("apps").where("id", "=", appId).execute();
      if (hostedToCleanup || inFlight) {
        await tx
          .insertInto("pluginHostedCleanupQueue")
          .values({
            pluginId: appId,
            createdAt: new Date(),
            deploymentId: hostedToCleanup?.deploymentId ?? null,
          })
          .onConflict((oc) => oc.column("pluginId").doNothing())
          .execute();
      }
      return tabs;
    });
  }

  /** All stored versions of an app, newest first, for version history and rollback. */
  async listVersions(ownerId: UserId, appId: string): Promise<AppVersionSummary[]> {
    const id = parseAppId(appId);
    return withPersonalReadTransaction(this.database, async (tx) => {
      await requireOwner(tx, ownerId);
      const app = await tx
        .selectFrom("pluginRegistryPlugins")
        .select(["id", "activeVersion", "deleting"])
        .where("id", "=", id)
        .where("ownerId", "=", ownerId)
        .executeTakeFirst();
      if (!app || app.deleting || app.activeVersion === null) throw missing();
      const activeVersion = app.activeVersion;
      const rows = await tx
        .selectFrom("pluginRegistryVersions as version")
        // Stage 5 drops the app API tier projection.
        .innerJoin("appVersions as legacy", (join) =>
          join
            .onRef("legacy.appId", "=", "version.pluginId")
            .onRef("legacy.version", "=", "version.version"),
        )
        .select([
          "version.version",
          "version.pages",
          "version.server",
          "legacy.apiAccess",
          "version.createdAt",
        ])
        .where("version.pluginId", "=", app.id)
        .where("version.prunedAt", "is", null)
        .orderBy("version.version", "desc")
        .limit(200)
        .execute();
      return rows.map((row) => {
        const fileCount = row.pages?.bundle ? Object.keys(row.pages.bundle).length : undefined;
        return {
          version: row.version,
          kind: row.server ? "server" : "html",
          ...(fileCount !== undefined ? { fileCount } : {}),
          sizeBytes: row.pages?.sizeBytes ?? null,
          createdAt: row.createdAt.toISOString(),
          active: row.version === activeVersion,
          approvedAccess: row.apiAccess ?? "none",
        };
      });
    });
  }

  /** Grants Opensteer App Bridge API access to one immutable static version of an app. */
  async grantApiAccess(
    ownerId: UserId,
    appId: string,
    version: number,
    access: AppApiGrantAccess,
  ): Promise<PublishedApp> {
    const id = parseAppId(appId);
    const parsedAccess = AppApiGrantAccessSchema.parse(access);
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, id);
      const target = await tx
        .selectFrom("appVersions")
        .select(["version", "server", "prunedAt"])
        .where("appId", "=", app.id)
        .where("version", "=", version)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!target || target.prunedAt !== null)
        throw new OpensteerError({ code: "not_found", message: "App version not found" });
      if (target.server)
        throw new OpensteerError({
          code: "conflict",
          reason: "app-api-server-unsupported",
          message:
            "Opensteer API access is only available for static HTML and bundle apps, not mutable server processes.",
        });
      await tx
        .updateTable("appVersions")
        .set({ apiAccess: parsedAccess })
        .where("appId", "=", app.id)
        .where("version", "=", version)
        .execute();
      await tx
        .updateTable("apps")
        .set({ updatedAt: new Date() })
        .where("id", "=", app.id)
        .execute();
      const [record] = await this.#records(tx, (query) => query.where("apps.id", "=", app.id));
      if (!record?.version) throw missing();
      return { ...record, version: record.version };
    });
  }

  /** Revokes Opensteer App Bridge API access for one version or all versions of an app. */
  async revokeApiAccess(ownerId: UserId, appId: string, version?: number): Promise<PublishedApp> {
    const id = parseAppId(appId);
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, id);
      let versionsQuery = tx
        .selectFrom("appVersions")
        .select("version")
        .where("appId", "=", app.id)
        .where("apiAccess", "is not", null);
      if (version !== undefined) versionsQuery = versionsQuery.where("version", "=", version);
      const versions = (await versionsQuery.orderBy("version").forNoKeyUpdate().execute()).map(
        (row) => row.version,
      );
      if (versions.length > 0) {
        await tx
          .updateTable("appVersions")
          .set({ apiAccess: null })
          .where("appId", "=", app.id)
          .where("version", "in", versions)
          .execute();
        await tx
          .updateTable("apps")
          .set({ updatedAt: new Date() })
          .where("id", "=", app.id)
          .execute();
      }
      const [record] = await this.#records(tx, (query) => query.where("apps.id", "=", app.id));
      if (!record?.version) throw missing();
      return { ...record, version: record.version };
    });
  }

  /** Fast live authorization read for the App Bridge on an app's isolated origin. */
  async checkApiAccess(ownerId: UserId, appId: string): Promise<AppApiStatus> {
    const id = parseAppId(appId);
    await requireOwner(this.database, ownerId);
    const [app] = await this.#records(this.database, (query) =>
      query.where("apps.id", "=", id).where("apps.ownerId", "=", ownerId),
    );
    if (!app?.version || app.deleting) throw missing();
    const kind = app.version.server ? "server" : "html";
    const access: AppApiAccess = kind === "server" ? "none" : app.version.apiAccess;
    const approvedVersion = app.approvedVersion ?? null;
    const stale =
      kind === "html" &&
      access === "none" &&
      approvedVersion !== null &&
      approvedVersion !== app.version.version;
    return {
      appId: app.id,
      name: app.name,
      kind,
      version: app.version.version,
      latestVersion: app.latestVersion,
      access,
      approvedVersion,
      stale,
    };
  }

  async validateRollback(ownerId: UserId, appId: AppId, version: number, component: boolean) {
    const app = await this.get(ownerId, appId);
    await this.#rollbackTarget(this.database, app.id, app.computerId, version, component);
    return app;
  }

  async #rollbackTarget(
    db: Kysely<DatabaseSchema>,
    appId: AppId,
    computerId: RunnerId,
    version: number,
    component: boolean,
  ) {
    const target = await db
      .selectFrom("appVersions")
      .select(["server", "sha256", "bundle", "prunedAt"])
      .where("appId", "=", appId)
      .where("version", "=", version)
      .executeTakeFirst();
    if (!target || target.prunedAt !== null)
      throw new OpensteerError({ code: "not_found", message: "App version not found" });
    if (
      target.server &&
      !target.server.snapshotDigest &&
      component &&
      target.server.folder.computerId !== computerId
    )
      throw new OpensteerError({
        code: "conflict",
        reason: "source-required",
        message: "This version runs in place on its original computer.",
      });
    if (
      target.server ? !target.server.snapshotDigest && !component : !target.sha256 && !target.bundle
    )
      throw new OpensteerError({
        code: "conflict",
        reason: "app-rollback-server-unsupported",
        message:
          "Only static HTML and bundle versions can be rolled back without a server snapshot.",
      });
  }

  /**
   * Switches an app to an immutable version and stops the current server.
   * A retained server snapshot can be started explicitly after rollback.
   */
  async rollback(
    ownerId: UserId,
    appId: string,
    targetVersion: number,
    component = false,
  ): Promise<{
    readonly app: PublishedApp;
    readonly retiredServer: { readonly generation: number } | null;
    readonly retiredHosted: boolean;
    readonly revokedAccess: readonly string[];
  }> {
    const id = parseAppId(appId);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const app = await lockApp(tx, ownerId, id);
      await this.#rollbackTarget(tx, app.id, app.computerId, targetVersion, component);
      const pinned = targetVersion !== app.latestVersion;
      await tx
        .updateTable("apps")
        .set({
          activeVersion: pinned ? targetVersion : null,
          activeVersionBase: pinned ? app.latestVersion : null,
          updatedAt: mutation.state.now,
        })
        .where("id", "=", app.id)
        .execute();
      let retiredServer: { generation: number } | null = null;
      const retired = await tx
        .updateTable("appServers")
        .set((eb) => ({
          desiredState: "stopped",
          generation: eb("generation", "+", 1),
          launchPending: false,
          launchDigest: null,
          lastError: null,
        }))
        .where("appId", "=", app.id)
        .where("desiredState", "=", "running")
        .returning("generation")
        .executeTakeFirst();
      if (retired) retiredServer = { generation: Number(retired.generation) };
      // Local version rollback never silently deletes or breaks the cloud-shared copy;
      // the owner explicitly updates or removes the cloud copy when ready.
      const revokedAccess = await revokeAllAccess(tx, app.id, "local");
      mutation.bumpResource("tab");
      const [record] = await this.#records(tx, (query) => query.where("apps.id", "=", app.id));
      if (!record?.version) throw missing();
      return {
        app: { ...record, version: record.version },
        retiredServer,
        retiredHosted: false,
        revokedAccess,
      };
    });
  }

  async kvGet(ownerId: UserId, appId: string, key: string): Promise<AppKvEntry | null> {
    const id = parseAppId(appId);
    const parsedKey = AppKvKeySchema.parse(key);
    await this.get(ownerId, id);
    const row = await this.database
      .selectFrom("appKv")
      .select(["key", "value", "updatedAt"])
      .where("appId", "=", id)
      .where("key", "=", parsedKey)
      .executeTakeFirst();
    return row ?? null;
  }

  async kvList(ownerId: UserId, appId: string, prefix?: string): Promise<AppKvEntry[]> {
    const id = parseAppId(appId);
    await this.get(ownerId, id);
    let query = this.database
      .selectFrom("appKv")
      .select(["key", "value", "updatedAt"])
      .where("appId", "=", id);
    if (prefix) {
      const escaped = prefix.replace(/[\\%_]/gu, (c) => `\\${c}`);
      query = query.where("key", "like", `${escaped}%`);
    }
    return query.orderBy("key").limit(appKvMaxKeysPerApp).execute();
  }

  async kvSet(ownerId: UserId, appId: string, key: string, value: unknown): Promise<AppKvEntry> {
    const id = parseAppId(appId);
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
    return withDatabaseTransaction(this.database, async (tx) => {
      await lockApp(tx, ownerId, id);
      const existing = await tx
        .selectFrom("appKv")
        .select(["sizeBytes"])
        .where("appId", "=", id)
        .where("key", "=", parsedKey)
        .executeTakeFirst();
      const appStats = await tx
        .selectFrom("appKv")
        .select((eb) => [
          eb.fn.countAll<string>().as("count"),
          sql<string>`coalesce(sum(size_bytes), 0)`.as("bytes"),
        ])
        .where("appId", "=", id)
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
          .selectFrom("appKv")
          .innerJoin("apps", "apps.id", "appKv.appId")
          .select(sql<string>`coalesce(sum(app_kv.size_bytes), 0)`.as("bytes"))
          .where("apps.ownerId", "=", ownerId)
          .executeTakeFirstOrThrow();
        if (Number(ownerStats.bytes) + delta > appKvMaxBytesPerOwner)
          throw new OpensteerError({
            code: "resource_exhausted",
            message: "You reached the 25 MiB total KV storage limit across apps",
          });
      }
      const now = new Date();
      await tx
        .insertInto("appKv")
        .values({
          appId: id,
          key: parsedKey,
          value: jsonValue(JSON.parse(serialized)),
          sizeBytes,
          updatedAt: now,
        })
        .onConflict((oc) =>
          oc.columns(["appId", "key"]).doUpdateSet({
            value: jsonValue(JSON.parse(serialized)),
            sizeBytes,
            updatedAt: now,
          }),
        )
        .execute();
      return { key: parsedKey, value: JSON.parse(serialized) as unknown, updatedAt: now };
    });
  }

  async kvDelete(ownerId: UserId, appId: string, key: string): Promise<boolean> {
    const id = parseAppId(appId);
    const parsedKey = AppKvKeySchema.parse(key);
    return withDatabaseTransaction(this.database, async (tx) => {
      await lockApp(tx, ownerId, id);
      const deleted = await tx
        .deleteFrom("appKv")
        .where("appId", "=", id)
        .where("key", "=", parsedKey)
        .executeTakeFirst();
      return deleted.numDeletedRows > 0n;
    });
  }

  async listSurfaces(ownerId: UserId): Promise<UiSurfaceBinding[]> {
    return withPersonalReadTransaction(this.database, async (tx) => {
      await requireOwner(tx, ownerId);
      const rows = await tx
        .selectFrom("uiSurfaces")
        .innerJoin("apps", "apps.id", "uiSurfaces.appId")
        .select(["uiSurfaces.slot", "uiSurfaces.appId", "apps.name", "uiSurfaces.updatedAt"])
        .where("uiSurfaces.ownerId", "=", ownerId)
        .where("apps.ownerId", "=", ownerId)
        .where("apps.deleting", "=", false)
        .where("apps.latestVersion", ">", 0)
        .orderBy("uiSurfaces.slot")
        .execute();
      return rows.map((row) => ({
        slot: row.slot,
        appId: row.appId,
        appName: row.name,
        updatedAt: row.updatedAt.toISOString(),
      }));
    });
  }

  async boundSlotsByApp(
    ownerId: UserId,
    appIds: readonly AppId[],
  ): Promise<ReadonlyMap<AppId, readonly AppUiSlot[]>> {
    const byApp = new Map<AppId, AppUiSlot[]>();
    if (!appIds.length) return byApp;
    const rows = await this.database
      .selectFrom("uiSurfaces")
      .select(["appId", "slot"])
      .where("ownerId", "=", ownerId)
      .where("appId", "in", appIds)
      .orderBy("slot")
      .execute();
    for (const row of rows) {
      const existing = byApp.get(row.appId) ?? [];
      existing.push(row.slot);
      byApp.set(row.appId, existing);
    }
    return byApp;
  }

  async bindSurface(
    ownerId: UserId,
    slot: AppUiSlot,
    appId: string,
  ): Promise<{ readonly surfaces: UiSurfaceBinding[]; readonly affectedAppIds: readonly AppId[] }> {
    const parsedSlot = AppUiSlotSchema.parse(slot);
    const id = parseAppId(appId);
    const affected = await commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, id);
      const previous = await tx
        .selectFrom("uiSurfaces")
        .select("appId")
        .where("ownerId", "=", ownerId)
        .where("slot", "=", parsedSlot)
        .executeTakeFirst();
      const now = new Date();
      await tx
        .insertInto("uiSurfaces")
        .values({ ownerId, slot: parsedSlot, appId: app.id, updatedAt: now })
        .onConflict((oc) =>
          oc.columns(["ownerId", "slot"]).doUpdateSet({ appId: app.id, updatedAt: now }),
        )
        .execute();
      return [...new Set([app.id, ...(previous ? [previous.appId] : [])])];
    });
    return { surfaces: await this.listSurfaces(ownerId), affectedAppIds: affected };
  }

  async resetSurface(
    ownerId: UserId,
    slot: AppUiSlot,
  ): Promise<{ readonly surfaces: UiSurfaceBinding[]; readonly affectedAppIds: readonly AppId[] }> {
    const parsedSlot = AppUiSlotSchema.parse(slot);
    const affected = await commitPersonalMutation(this.database, async (tx) => {
      await requireOwner(tx, ownerId);
      const removed = await tx
        .deleteFrom("uiSurfaces")
        .where("ownerId", "=", ownerId)
        .where("slot", "=", parsedSlot)
        .returning("appId")
        .executeTakeFirst();
      return removed ? [removed.appId] : [];
    });
    return { surfaces: await this.listSurfaces(ownerId), affectedAppIds: affected };
  }

  async #records(
    database: Kysely<DatabaseSchema>,
    filter: (query: AppQuery) => AppQuery,
    /** Also whether each is shared, as of this moment, in the same statement. */
    sharedAt?: Date,
    /** Also whether each server app has a cloud-hosted deployment projection. */
    includeHosted = false,
  ): Promise<AppRecord[]> {
    const rows = await filter(appQuery(database, sharedAt, includeHosted)).execute();
    return rows.map((row) => {
      const servedVersion = effectiveActiveVersion(
        row.latestVersion,
        row.activeVersion,
        row.activeVersionBase,
      );
      return {
        id: row.id,
        ownerId: row.ownerId,
        computerId: row.computerId,
        threadId: row.threadId,
        runId: row.runId,
        name: row.name,
        latestVersion: row.latestVersion,
        deleting: row.deleting,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(row.shared === undefined ? {} : { shared: row.shared }),
        ...(row.approvedVersion === undefined
          ? {}
          : { approvedVersion: row.approvedVersion === null ? null : Number(row.approvedVersion) }),
        version:
          row.latestVersion > 0
            ? {
                version: servedVersion,
                sha256: row.sha256,
                sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
                bundle: row.bundle ?? null,
                apiAccess: row.apiAccess ?? "none",
                server: row.server,
              }
            : null,
        server:
          row.port !== null && row.desiredState !== null && row.generation !== null
            ? {
                port: row.port,
                desiredState: row.desiredState,
                generation: Number(row.generation),
                lastError: row.lastError,
              }
            : null,
        ...(includeHosted
          ? {
              hosted:
                row.hostedDeploymentId != null &&
                row.hostedUrl != null &&
                row.hostedPersistentData != null &&
                row.hostedUpdatedAt != null
                  ? {
                      deploymentId: row.hostedDeploymentId,
                      kind: row.hostedKind ?? "server",
                      status:
                        row.hostedStatus ?? (row.hostedLiveVersion != null ? "live" : "draft"),
                      url: row.hostedUrl,
                      live:
                        row.hostedLiveVersion != null && row.hostedDeployedAt != null
                          ? {
                              sourceVersion: row.hostedLiveVersion,
                              deployedAt: row.hostedDeployedAt,
                              sourceSha256: row.hostedLiveSourceDigest ?? null,
                            }
                          : null,
                      operation:
                        row.hostedOperationStage != null && row.hostedOperationVersion != null
                          ? {
                              stage: row.hostedOperationStage,
                              sourceVersion: row.hostedOperationVersion,
                              startedAt: row.hostedOperationStartedAt ?? row.hostedUpdatedAt,
                              ...(row.hostedOperationCancelling ? { cancelling: true } : {}),
                              operationId: row.hostedOperationId ?? null,
                              sourceSha256: row.hostedOperationSourceDigest ?? null,
                            }
                          : null,
                      failure:
                        row.hostedFailureStage != null && row.hostedFailureVersion != null
                          ? {
                              stage: row.hostedFailureStage,
                              sourceVersion: row.hostedFailureVersion,
                              message: row.hostedFailureMessage ?? "",
                              at: row.hostedFailedAt ?? row.hostedUpdatedAt,
                              sourceSha256: row.hostedFailureSourceDigest ?? null,
                            }
                          : null,
                      persistentData: row.hostedPersistentData,
                      envKeys: Array.isArray(row.hostedEnvKeys) ? row.hostedEnvKeys : [],
                      unsharedAt: row.hostedUnsharedAt ?? null,
                      cleanupAt: row.hostedCleanupAt ?? null,
                      archivedAt: row.hostedArchivedAt ?? null,
                      updatedAt: row.hostedUpdatedAt,
                    }
                  : null,
            }
          : {}),
      };
    });
  }
}

function effectiveActiveVersion(
  latestVersion: number,
  activeVersion: number | null,
  activeVersionBase: number | null,
): number {
  return activeVersion !== null && activeVersionBase === latestVersion
    ? activeVersion
    : latestVersion;
}

type AppQuery = ReturnType<typeof appQuery>;
function appQuery(database: Kysely<DatabaseSchema>, sharedAt?: Date, includeHosted = false) {
  return database
    .selectFrom("apps")
    .leftJoin("appVersions", (join) =>
      join
        .onRef("appVersions.appId", "=", "apps.id")
        .on(
          sql<boolean>`app_versions.version = coalesce(case when apps.active_version_base = apps.latest_version then apps.active_version else null end, apps.latest_version)`,
        ),
    )
    .leftJoin("appServers", "appServers.appId", "apps.id")
    .$if(includeHosted, (query) =>
      query
        .leftJoin("pluginHostedDeployments", "pluginHostedDeployments.pluginId", "apps.id")
        .select([
          "pluginHostedDeployments.deploymentId as hostedDeploymentId",
          "pluginHostedDeployments.kind as hostedKind",
          "pluginHostedDeployments.status as hostedStatus",
          "pluginHostedDeployments.url as hostedUrl",
          "pluginHostedDeployments.persistentData as hostedPersistentData",
          "pluginHostedDeployments.envKeys as hostedEnvKeys",
          "pluginHostedDeployments.liveVersion as hostedLiveVersion",
          "pluginHostedDeployments.deployedAt as hostedDeployedAt",
          "pluginHostedDeployments.operationStage as hostedOperationStage",
          "pluginHostedDeployments.operationVersion as hostedOperationVersion",
          "pluginHostedDeployments.operationStartedAt as hostedOperationStartedAt",
          "pluginHostedDeployments.operationCancelling as hostedOperationCancelling",
          "pluginHostedDeployments.failureStage as hostedFailureStage",
          "pluginHostedDeployments.failureVersion as hostedFailureVersion",
          "pluginHostedDeployments.failureMessage as hostedFailureMessage",
          "pluginHostedDeployments.failedAt as hostedFailedAt",
          "pluginHostedDeployments.unsharedAt as hostedUnsharedAt",
          "pluginHostedDeployments.cleanupAt as hostedCleanupAt",
          "pluginHostedDeployments.archivedAt as hostedArchivedAt",
          "pluginHostedDeployments.updatedAt as hostedUpdatedAt",
          "pluginHostedDeployments.liveSourceDigest as hostedLiveSourceDigest",
          "pluginHostedDeployments.operationId as hostedOperationId",
          "pluginHostedDeployments.operationSourceDigest as hostedOperationSourceDigest",
          "pluginHostedDeployments.failureSourceDigest as hostedFailureSourceDigest",
        ]),
    )
    .select([
      "apps.id",
      "apps.ownerId",
      "apps.computerId",
      "apps.threadId",
      "apps.runId",
      "apps.name",
      "apps.latestVersion",
      "apps.activeVersion",
      "apps.activeVersionBase",
      "apps.deleting",
      "apps.createdAt",
      "apps.updatedAt",
      "appVersions.sha256",
      "appVersions.sizeBytes",
      "appVersions.bundle",
      "appVersions.apiAccess",
      "appVersions.server",
      "appServers.port",
      "appServers.desiredState",
      "appServers.generation",
      "appServers.lastError",
      sql<
        number | null
      >`(select max(v.version) from app_versions v where v.app_id = apps.id and v.api_access is not null)`.as(
        "approvedVersion",
      ),
    ])
    .$if(sharedAt !== undefined, (query) =>
      query.select(
        sql<boolean>`exists (select 1 from app_access where app_access.app_id = apps.id
          and app_access.revoked_at is null
          and (app_access.expires_at is null or app_access.expires_at > ${sharedAt}))`.as("shared"),
      ),
    );
}

async function createApp(
  tx: Transaction<DatabaseSchema>,
  input: {
    readonly scope: AppRunScope;
    readonly name: string;
    readonly creationKey: string;
    readonly computerId: RunnerId;
    readonly componentId?: AppId;
  },
): Promise<AppId> {
  const { count } = await tx
    .selectFrom("apps")
    .select((eb) => eb.fn.countAll<string>().as("count"))
    .where("ownerId", "=", input.scope.userId)
    .executeTakeFirstOrThrow();
  if (Number(count) >= appListLimit)
    throw new OpensteerError({
      code: "resource_exhausted",
      message: `You can store at most ${appListLimit} apps, including pending deletions. Delete an app and confirm its server stopped before publishing another.`,
    });
  const appId = input.componentId ?? AppIdSchema.parse(`app_${randomUUID()}`);
  const now = new Date();
  await tx
    .insertInto("apps")
    .values({
      id: appId,
      ownerId: input.scope.userId,
      computerId: input.computerId,
      threadId: input.scope.threadId,
      runId: input.scope.runId,
      originConnectionId:
        input.scope.originConnectionId ??
        (input.scope.runId
          ? (
              await tx
                .selectFrom("runs")
                .innerJoin("agentConnections", "agentConnections.id", "runs.connectionId")
                .select("agentConnections.id")
                .where("runs.id", "=", input.scope.runId)
                .where("agentConnections.userId", "=", input.scope.userId)
                .executeTakeFirst()
            )?.id
          : null) ??
        null,
      // An agent names its app: the name enters clean, as every name from outside.
      name: outsideName(input.name, 160) || "App",
      creationKey: input.creationKey,
      latestVersion: 0,
      createdAt: now,
      updatedAt: now,
    })
    .execute();
  return appId;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Ends every live entry of an app's access list, in the caller's transaction under the app's
 * row, and answers which ended.
 */
async function revokeAllAccess(
  tx: Transaction<DatabaseSchema>,
  appId: AppId,
  scope: "all" | "local" | "hosted" = "all",
): Promise<string[]> {
  let query = tx
    .selectFrom("appAccess")
    .select("id")
    .where("appId", "=", appId)
    .where("revokedAt", "is", null);
  if (scope === "local") {
    query = query.where("externalLink", "is", null);
  } else if (scope === "hosted") {
    query = query.where("externalLink", "is not", null);
  }
  const ids = (await query.orderBy("id").forNoKeyUpdate().execute()).map((row) => row.id);
  if (ids.length) {
    await lockPluginAccess(tx, ids);
    await tx
      .updateTable("appAccess")
      .set({ revokedAt: new Date() })
      .where("id", "in", ids)
      .execute();
  }
  return ids;
}

/** Stage 5 removes the paired lock when the legacy access table goes away. */
async function lockPluginAccess(tx: Transaction<DatabaseSchema>, ids: string[]) {
  await tx
    .selectFrom("pluginAccess")
    .select("id")
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

function parseAppId(appId: string): AppId {
  const parsed = AppIdSchema.safeParse(appId);
  if (!parsed.success) throw missing();
  return parsed.data;
}

async function requireOwner(database: Kysely<DatabaseSchema>, ownerId: UserId): Promise<void> {
  const owner = await database
    .selectFrom("personalSettings")
    .innerJoin("users", "users.id", "personalSettings.ownerId")
    .select("personalSettings.ownerId")
    .where("personalSettings.ownerId", "=", ownerId)
    .where("users.disabledAt", "is", null)
    .executeTakeFirst();
  if (!owner) throw missing();
}

async function authorizeRun(
  database: Kysely<DatabaseSchema>,
  scope: AppRunScope,
): Promise<{ readonly agentHome: ComputerFolder }> {
  await requireOwner(database, scope.userId);
  if (scope.threadId === null && scope.runId === null) {
    const settings = await database
      .selectFrom("personalSettings")
      .select(["agentHomeComputerId", "agentHomePath"])
      .where("ownerId", "=", scope.userId)
      .executeTakeFirstOrThrow();
    return {
      agentHome: { computerId: settings.agentHomeComputerId, path: settings.agentHomePath },
    };
  }
  if (scope.threadId === null) throw runEnded();
  if (scope.runId === null) {
    const thread = await database
      .selectFrom("threads")
      .innerJoin("personalSettings", "personalSettings.ownerId", "threads.createdBy")
      .select(["personalSettings.agentHomeComputerId", "personalSettings.agentHomePath"])
      .where("threads.id", "=", scope.threadId)
      .where("threads.createdBy", "=", scope.userId)
      .where("threads.removedAt", "is", null)
      .executeTakeFirst();
    if (!thread) throw missing();
    return { agentHome: { computerId: thread.agentHomeComputerId, path: thread.agentHomePath } };
  }
  let query = database
    .selectFrom("threads")
    .innerJoin("runs", "runs.threadId", "threads.id")
    .innerJoin("personalSettings", "personalSettings.ownerId", "runs.requestedBy")
    .select([
      "personalSettings.agentHomeComputerId",
      "personalSettings.agentHomePath",
      "runs.status",
    ])
    .where("runs.id", "=", scope.runId)
    .where("threads.id", "=", scope.threadId)
    .where("runs.requestedBy", "=", scope.userId)
    .where("threads.createdBy", "=", scope.userId)
    .where("threads.removedAt", "is", null)
    .where("runs.finishIntent", "is", null);
  // Inside a publication's transaction the Run cannot end before commit.
  if (database.isTransaction) query = query.forShare("runs");
  const run = await query.executeTakeFirst();
  if (!run || !nonTerminalRunStatuses.some((status) => status === run.status)) throw runEnded();
  return { agentHome: { computerId: run.agentHomeComputerId, path: run.agentHomePath } };
}

async function lockApp(
  tx: Transaction<DatabaseSchema>,
  ownerId: UserId,
  appId: AppId,
  allowUnpublished = false,
) {
  await requireOwner(tx, ownerId);
  const app = await tx
    .selectFrom("apps")
    .select([
      "id",
      "computerId",
      "latestVersion",
      "activeVersion",
      "activeVersionBase",
      "deleting",
      "threadId",
    ])
    .where("id", "=", appId)
    .where("ownerId", "=", ownerId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!app || app.deleting || (!allowUnpublished && app.latestVersion === 0)) throw missing();
  return app;
}

/** Starts at a stable per-app port and scans cyclically past this computer's reservations. */
async function allocatePort(
  tx: Transaction<DatabaseSchema>,
  appId: AppId,
  computerId: RunnerId,
): Promise<number> {
  const taken = new Set(
    (
      await tx
        .selectFrom("appServers")
        .select("port")
        .where("computerId", "=", computerId)
        .execute()
    ).map((row) => row.port),
  );
  const start = createHash("md5").update(appId).digest().readUInt32BE(0) % appPortCount;
  for (let offset = 0; offset < appPortCount; offset++) {
    const port = appPortFirst + ((start + offset) % appPortCount);
    if (!taken.has(port)) return port;
  }
  throw new OpensteerError({
    code: "resource_exhausted",
    message: "This computer has no free app ports left. Delete apps you no longer need.",
  });
}

// Other stores still type the facade on the pre-0026 schema; the event tables are identical.
