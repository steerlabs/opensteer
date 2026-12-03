import { outsideName } from "@opensteer/shared/outsideName";
import { publishThreadCard } from "./message-visibility.js";
import { itemView } from "./personal-sync-store.js";
import { transcriptPreview } from "./transcript-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import {
  AppIdSchema,
  AppNameSchema,
  OpensteerError,
  appAccessLimit,
  appMaxBytes,
  nonTerminalRunStatuses,
  type AppHostedDeploymentId,
  type AppHostedState,
  type AppId,
  type AppServerSpec,
  type ComputerFolder,
  type EnvironmentId,
  type RunId,
  type RunnerId,
  type TabId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import type { DatabaseSchema } from "./schema.js";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { withDatabaseTransaction } from "./connection.js";
import { jsonValue } from "./store-primitives.js";

export const appPortFirst = 49_152;
export const appPortCount = 16_384;
export const appListLimit = 500;

export interface AppServerRecord {
  readonly port: number;
  readonly desiredState: "running" | "stopped";
  readonly generation: number;
  readonly lastError: string | null;
}
export interface AppHostedRecord {
  readonly deploymentId: AppHostedDeploymentId;
  readonly state: AppHostedState;
  readonly url: string;
  readonly sourceVersion: number;
  readonly persistentData: boolean;
  readonly envKeys: readonly string[];
  readonly lastError: string | null;
  readonly deployedAt: Date | null;
  readonly updatedAt: Date;
}
export interface AppVersionRecord {
  readonly version: number;
  readonly sha256: string | null;
  readonly sizeBytes: number | null;
  readonly server: AppServerSpec | null;
}
export interface AppRecord {
  readonly id: AppId;
  readonly ownerId: UserId;
  readonly computerId: RunnerId;
  readonly threadId: ThreadId | null;
  readonly runId: RunId | null;
  readonly name: string;
  readonly deleting: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** The current publication; null only while a first server publication is reserved. */
  readonly version: AppVersionRecord | null;
  /** Kept after conversion to HTML, where it only reserves the app's port. */
  readonly server: AppServerRecord | null;
  /** Cloud-hosted deployment of a server app, when deployed to Opensteer's cloud. */
  readonly hosted?: AppHostedRecord | null;
  /** Read only by a list: whether a live entry of its access list lets someone else open it. */
  readonly shared?: boolean;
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
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly userId: UserId;
  /** Present when publishing from an automation script (runId === null). */
  readonly accessMode?: import("@opensteer/core").ThreadAccessMode;
  readonly callerKey?: string;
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
      await this.database.selectFrom("appVersions").select("sha256").distinct().execute()
    ).flatMap((row) => (row.sha256 ? [row.sha256] : []));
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
            .where("apps.latestVersion", ">", 0);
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
   * Adds one entry to a page app's access list, recorded in the command ledger with who granted
   * it (`identity`): a repeat of the same key answers what the first did.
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
        const current = await tx
          .selectFrom("appVersions")
          .select("server")
          .where("appId", "=", app.id)
          .where("version", "=", app.latestVersion)
          .executeTakeFirstOrThrow();
        if (current.server) {
          if (!input.externalLink) {
            throw new OpensteerError({
              code: "conflict",
              reason: "app-share-server",
              message:
                "Only page apps can be shared for now: this app runs a server on your computer.",
            });
          }
          const hosted = await tx
            .selectFrom("appHostedDeployments")
            .select("appId")
            .where("appId", "=", app.id)
            .executeTakeFirst();
          if (!hosted) {
            throw new OpensteerError({
              code: "conflict",
              reason: "app-share-server",
              message:
                "Host this server app in Opensteer's cloud before sharing it: local servers stay private on your computer.",
            });
          }
        } else if (input.externalLink) {
          throw new OpensteerError({
            code: "bad_request",
            message: "Page apps cannot store external cloud share links.",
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
        await tx
          .updateTable("appAccess")
          .set({ revokedAt: new Date() })
          .where("id", "in", ids)
          .execute();
        return { revoked: ids };
      }),
    );
  }

  /** Persists the current cloud-hosted deployment projection for a server app. */
  async upsertHostedDeployment(
    ownerId: UserId,
    appId: AppId,
    hosted: AppHostedRecord,
  ): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, appId);
      await tx
        .insertInto("appHostedDeployments")
        .values({
          appId: app.id,
          deploymentId: hosted.deploymentId,
          state: hosted.state,
          url: hosted.url,
          sourceVersion: hosted.sourceVersion,
          persistentData: hosted.persistentData,
          envKeys: jsonValue(hosted.envKeys),
          lastError: hosted.lastError,
          deployedAt: hosted.deployedAt,
          updatedAt: hosted.updatedAt,
        })
        .onConflict((oc) =>
          oc.column("appId").doUpdateSet({
            deploymentId: hosted.deploymentId,
            state: hosted.state,
            url: hosted.url,
            sourceVersion: hosted.sourceVersion,
            persistentData: hosted.persistentData,
            envKeys: jsonValue(hosted.envKeys),
            lastError: hosted.lastError,
            deployedAt: hosted.deployedAt,
            updatedAt: hosted.updatedAt,
          }),
        )
        .execute();
      await tx.deleteFrom("appHostedCleanupQueue").where("appId", "=", app.id).execute();
    });
  }

  /** Removes a server app's cloud-hosted deployment projection and revokes its hosted links. */
  async deleteHostedDeployment(ownerId: UserId, appId: AppId): Promise<readonly string[]> {
    return commitPersonalMutation(this.database, async (tx) => {
      const app = await lockApp(tx, ownerId, appId);
      const revoked = await revokeAllAccess(tx, app.id, "hosted");
      await tx.deleteFrom("appHostedDeployments").where("appId", "=", app.id).execute();
      await tx.deleteFrom("appHostedCleanupQueue").where("appId", "=", app.id).execute();
      return revoked;
    });
  }

  /** Pending cloud hosted-app removals that survived local HTML replacement, offline delete, or reconnect. */
  async listPendingHostedCleanups(): Promise<AppId[]> {
    const rows = await this.database
      .selectFrom("appHostedCleanupQueue")
      .select("appId")
      .orderBy("createdAt", "asc")
      .execute();
    return rows.map((row) => row.appId);
  }

  /** Clears a pending cloud removal once Control Plane confirms the hosted app is gone. */
  async completePendingHostedCleanup(appId: AppId): Promise<void> {
    await this.database.deleteFrom("appHostedCleanupQueue").where("appId", "=", appId).execute();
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
    fullAccess: boolean,
    database: Kysely<DatabaseSchema> = this.database,
  ): Promise<{ readonly agentHome: ComputerFolder }> {
    return authorizeRun(database, scope, fullAccess);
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
    },
    authorize?: AppAuthorization,
  ): Promise<AppReservation> {
    const name = AppNameSchema.parse(input.name);
    return commitPersonalMutation(this.database, async (tx) => {
      await authorize?.(tx);
      await authorizeRun(tx, input.scope, true);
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
      await authorizeRun(tx, input.scope, true);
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
        .set({ desiredState: "stopped", generation, lastError: null })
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
      readonly scope: AppRunScope & { readonly environmentId: EnvironmentId };
      readonly appId?: AppId;
      readonly name: string;
      readonly publishKey: string;
      readonly expectedVersion?: number;
      readonly html?: { readonly sha256: string; readonly sizeBytes: number };
      readonly server?: AppServerSpec;
      readonly serverGeneration?: number;
    },
    authorize?: AppAuthorization,
  ): Promise<{
    readonly appId: AppId;
    readonly version: number;

    readonly retiredServer: { readonly generation: number } | null;
    /** A server version closes the app to visitors: the entries it ended. */
    readonly revokedAccess: readonly string[];
  }> {
    const name = AppNameSchema.parse(input.name);
    if (
      input.html &&
      (input.html.sizeBytes < 1 || input.html.sizeBytes > appMaxBytes || input.server)
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "App HTML exceeds the 5 MiB limit",
      });
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await authorize?.(tx);
      const { agentHome } = await authorizeRun(tx, input.scope, Boolean(input.server));
      if (!input.appId && !input.html)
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
      await tx
        .selectFrom("threads")
        .select("id")
        .where("id", "=", input.scope.threadId)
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

      if (input.server) {
        const inside = relative(agentHome.path, input.server.folder.path);
        if (
          input.server.folder.computerId !== agentHome.computerId ||
          input.server.folder.computerId !== app.computerId ||
          inside.startsWith("..") ||
          isAbsolute(inside)
        )
          throw new OpensteerError({
            code: "bad_request",
            message: "App servers run in a folder inside Agent home",
          });
        const server = await tx
          .selectFrom("appServers")
          .select("generation")
          .where("appId", "=", app.id)
          .executeTakeFirst();
        // A newer Start, Stop or publication replaced the server this call verified.
        if (!server || Number(server.generation) !== input.serverGeneration)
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
        .set({ name: cleanName, latestVersion: version, updatedAt: now })
        .where("id", "=", app.id)
        .execute();
      await tx
        .insertInto("appVersions")
        .values({
          appId: app.id,
          version,
          sha256: input.html?.sha256 ?? null,
          sizeBytes: input.html?.sizeBytes ?? null,
          server: input.server ?? null,
          createdByRun: input.scope.runId,
          publishKey: input.publishKey,
          createdAt: now,
        })
        .execute();
      let retiredServer: { generation: number } | null = null;
      if (input.server)
        await tx
          .updateTable("appServers")
          .set({ desiredState: "running" })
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
      // A server is a program on the person's computer answering whoever reaches it: publishing
      // one revokes every local page link so nothing is shared unseen on the person's computer,
      // while publishing HTML over a hosted server revokes hosted cloud links and clears its
      // hosted projection. (After its server row: the lock order.)
      const revokedAccess = input.server
        ? await revokeAllAccess(tx, app.id, "local")
        : await revokeAllAccess(tx, app.id, "hosted");
      if (!input.server) {
        const deletedHosted = await tx
          .deleteFrom("appHostedDeployments")
          .where("appId", "=", app.id)
          .returning("appId")
          .executeTakeFirst();
        if (deletedHosted) {
          await tx
            .insertInto("appHostedCleanupQueue")
            .values({ appId: app.id, createdAt: mutation.state.now })
            .onConflict((oc) => oc.column("appId").doNothing())
            .execute();
        }
      }
      const existingCard = await tx
        .selectFrom("transcriptItems")
        .select("id")
        .where("threadId", "=", input.scope.threadId)
        .where("appId", "=", app.id)
        .executeTakeFirst();
      await publishThreadCard(
        tx,
        mutation,
        {
          id:
            existingCard?.id ??
            (app.threadId === input.scope.threadId
              ? `app:${app.id}`
              : `app:${input.scope.threadId}:${app.id}`),
          threadId: input.scope.threadId,
          runId: input.scope.runId,
          kind: "app",
          appId: app.id,
          createdAt: mutation.state.now,
          view: transcriptPreview({ title: cleanName, version }),
        },
        true,
      );
      mutation.bumpResource("tab");
      return { appId: app.id, version, retiredServer, revokedAccess };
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
      await tx
        .updateTable("appServers")
        .set({ desiredState, generation, lastError: null })
        .where("appId", "=", app.id)
        .execute();
      return {
        ...record,
        version: record.version,
        server: { ...record.server, desiredState, generation, lastError: null },
      };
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
  async cancelStart(appId: AppId, generation: number): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      await tx
        .updateTable("appServers")
        .set({ desiredState: "stopped", generation: generation + 1, lastError: null })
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
      const hostedToCleanup = await tx
        .selectFrom("appHostedDeployments")
        .select("appId")
        .where("appId", "=", app.id)
        .executeTakeFirst();
      if (hostedToCleanup) {
        await tx
          .insertInto("appHostedCleanupQueue")
          .values({ appId: app.id, createdAt: mutation.state.now })
          .onConflict((oc) => oc.column("appId").doNothing())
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
        .selectFrom("appHostedDeployments")
        .select("appId")
        .where("appId", "=", appId)
        .executeTakeFirst();
      await tx.deleteFrom("apps").where("id", "=", appId).execute();
      if (hostedToCleanup) {
        await tx
          .insertInto("appHostedCleanupQueue")
          .values({ appId, createdAt: new Date() })
          .onConflict((oc) => oc.column("appId").doNothing())
          .execute();
      }
      return tabs;
    });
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
    return rows.map((row) => ({
      id: row.id,
      ownerId: row.ownerId,
      computerId: row.computerId,
      threadId: row.threadId,
      runId: row.runId,
      name: row.name,
      deleting: row.deleting,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.shared === undefined ? {} : { shared: row.shared }),
      version:
        row.latestVersion > 0
          ? {
              version: row.latestVersion,
              sha256: row.sha256,
              sizeBytes: row.sizeBytes,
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
              row.hostedState != null &&
              row.hostedUrl != null &&
              row.hostedSourceVersion != null &&
              row.hostedPersistentData != null &&
              row.hostedUpdatedAt != null
                ? {
                    deploymentId: row.hostedDeploymentId,
                    state: row.hostedState,
                    url: row.hostedUrl,
                    sourceVersion: row.hostedSourceVersion,
                    persistentData: row.hostedPersistentData,
                    envKeys: Array.isArray(row.hostedEnvKeys) ? row.hostedEnvKeys : [],
                    lastError: row.hostedLastError ?? null,
                    deployedAt: row.hostedDeployedAt ?? null,
                    updatedAt: row.hostedUpdatedAt,
                  }
                : null,
          }
        : {}),
    }));
  }
}

type AppQuery = ReturnType<typeof appQuery>;
function appQuery(database: Kysely<DatabaseSchema>, sharedAt?: Date, includeHosted = false) {
  return database
    .selectFrom("apps")
    .leftJoin("appVersions", (join) =>
      join
        .onRef("appVersions.appId", "=", "apps.id")
        .onRef("appVersions.version", "=", "apps.latestVersion"),
    )
    .leftJoin("appServers", "appServers.appId", "apps.id")
    .$if(includeHosted, (query) =>
      query
        .leftJoin("appHostedDeployments", "appHostedDeployments.appId", "apps.id")
        .select([
          "appHostedDeployments.deploymentId as hostedDeploymentId",
          "appHostedDeployments.state as hostedState",
          "appHostedDeployments.url as hostedUrl",
          "appHostedDeployments.sourceVersion as hostedSourceVersion",
          "appHostedDeployments.persistentData as hostedPersistentData",
          "appHostedDeployments.envKeys as hostedEnvKeys",
          "appHostedDeployments.lastError as hostedLastError",
          "appHostedDeployments.deployedAt as hostedDeployedAt",
          "appHostedDeployments.updatedAt as hostedUpdatedAt",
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
      "apps.deleting",
      "apps.createdAt",
      "apps.updatedAt",
      "appVersions.sha256",
      "appVersions.sizeBytes",
      "appVersions.server",
      "appServers.port",
      "appServers.desiredState",
      "appServers.generation",
      "appServers.lastError",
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
  const appId = AppIdSchema.parse(`app_${randomUUID()}`);
  const now = new Date();
  await tx
    .insertInto("apps")
    .values({
      id: appId,
      ownerId: input.scope.userId,
      computerId: input.computerId,
      threadId: input.scope.threadId,
      runId: input.scope.runId,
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
  if (ids.length)
    await tx
      .updateTable("appAccess")
      .set({ revokedAt: new Date() })
      .where("id", "in", ids)
      .execute();
  return ids;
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
  fullAccess: boolean,
): Promise<{ readonly agentHome: ComputerFolder }> {
  await requireOwner(database, scope.userId);
  if (scope.runId === null) {
    const thread = await database
      .selectFrom("threads")
      .innerJoin("personalSettings", "personalSettings.ownerId", "threads.createdBy")
      .select([
        "personalSettings.agentHomeComputerId",
        "personalSettings.agentHomePath",
        "threads.accessMode",
      ])
      .where("threads.id", "=", scope.threadId)
      .where("threads.createdBy", "=", scope.userId)
      .where("threads.removedAt", "is", null)
      .executeTakeFirst();
    if (!thread) throw missing();
    if (fullAccess && (scope.accessMode ?? thread.accessMode) !== "full-access")
      throw new OpensteerError({
        code: "forbidden",
        message: "App servers require a full-access Run",
        next: "Publish HTML instead, or ask the person to run this task with full access.",
      });
    return { agentHome: { computerId: thread.agentHomeComputerId, path: thread.agentHomePath } };
  }
  let query = database
    .selectFrom("threads")
    .innerJoin("runs", "runs.threadId", "threads.id")
    .innerJoin("personalSettings", "personalSettings.ownerId", "runs.requestedBy")
    .select([
      "personalSettings.agentHomeComputerId",
      "personalSettings.agentHomePath",
      "runs.accessMode",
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
  if (fullAccess && run.accessMode !== "full-access")
    throw new OpensteerError({
      code: "forbidden",
      message: "App servers require a full-access Run",
      next: "Publish HTML instead, or ask the person to run this task with full access.",
    });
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
    .select(["id", "computerId", "latestVersion", "deleting", "threadId"])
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
