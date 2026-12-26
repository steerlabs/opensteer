import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  pluginSnapshotDigest,
  readVerifiedPluginSnapshot,
  storePluginSnapshot,
} from "@opensteer/agent-plugins";
import {
  HostedAppIdSchema,
  type HostedAppOperationStatus,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import {
  hiddenTarget,
  AppHostedDeploymentIdSchema,
  AppIdSchema,
  OpensteerError,
  hostedAppMaxFailureMessageBytes,
  isRaisedBeforeEffect,
  raisedBeforeEffect,
  type AppAccessGrantor,
  type AppAccessView,
  type AppHostedKind,
  type AppHostedStage,
  type AppHostedView,
  type AppId,
  type AppServerSpec,
  type ComputerFolder,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  admitCommand,
  admitExecution,
  admitPluginHomeSource,
  admitPluginServerCommand,
  assertHomeMayStartWork,
  commandNotFoundMessage,
  hostedAttempt,
  hostedSource,
  isShareablePage,
  openHostedAttempt,
  openHostedAttempts,
  recordHostedAttempt,
  replayAdministrationCommand,
  type CommandIdentity,
  type DatabaseSchema,
  type HostedAttempt,
  type HostedSource,
  type PluginAccessGrant,
  type PluginHostedRecord,
  type PluginHostingStore,
  type PluginPageSource,
  type PluginRecord,
  type PluginStore,
  type PluginVersion,
} from "@opensteer/database";
import type { AppHostedLogsResult, PluginCommandResult } from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import {
  AppArchiveError,
  createAppArchive,
  shouldExcludeHostedAppPath,
  type AppArchiveEntry,
  type CreatedAppArchive,
} from "@opensteer/shared/appArchive";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import type { Kysely } from "kysely";
import { confirmedCommandFailure } from "../commands/command-effect.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import { hostedAppsBlocked, type HostedAppsClientPort } from "./hosted-apps-client.js";
import type { PagesPart } from "./parts/pages-part.js";
import { serverFolderRelativeSegments } from "./parts/server-source.js";

/**
 * Who asks for a cloud copy or a share link: the person on their session, or an agent the door
 * admitted, whose authority is admitted again where each effect is written.
 */
export type HostingActor =
  | { readonly kind: "person"; readonly ownerId: UserId }
  | { readonly kind: "agent"; readonly authority: CommandAuthority };
type AccessCommand<K extends "plugins.share.grant" | "plugins.share.revoke"> = Extract<
  Command,
  { readonly type: K }
>;
type HostedInspectCommand = Command<"plugins.hosted.inspect">;
type HostedDeployCommand = Extract<Command, { readonly type: "plugins.hosted.deploy" }>;
type HostedCancelCommand = Extract<Command, { readonly type: "plugins.hosted.cancel" }>;
type HostedRemoveCommand = Extract<Command, { readonly type: "plugins.hosted.remove" }>;
interface HostedDeployResult {
  readonly version: number;
  readonly operationId: string;
}
type HostedPlugin = PluginRecord & { readonly version: PluginVersion };
/** A version's pinned hosted source, with the exact archive that ships it. */
interface PinnedHostedSource {
  readonly source: HostedSource;
  readonly archive: Uint8Array;
  readonly server: AppServerSpec | null;
}

export interface PluginHostingOptions {
  readonly restorePending?: () => boolean;
  readonly dataDirectory: string;
  readonly plugins: PluginStore;
  readonly hosting: PluginHostingStore;
  readonly pages: Pick<PagesPart, "entries">;
  /** The files of a server folder in Agent home, as a cloud copy of it ships them. */
  readonly collectSources: (input: {
    readonly agentHome: ComputerFolder;
    readonly folder: ComputerFolder;
  }) => Promise<AppArchiveEntry[]>;
  /** The hosting computer's Agent home, which every server folder lives in. */
  readonly agentHome: () => Promise<ComputerFolder>;
  readonly runnerActivity?: (runnerId: RunnerId) => { asleep: boolean; stopped: boolean };
  /** The plugin's record changed: its cloud copy or who it is shared with. */
  readonly changed: (ownerId: UserId, pluginId: AppId) => void;
  /** Cloud publishing client backed by the linked Opensteer Account. */
  readonly hostedApps: HostedAppsClientPort;
}

/**
 * A plugin's copy in Opensteer's cloud and its share links. Hosting follows the version's page
 * source: static pages ship as files, a server's page as the server. A Home is never reached by
 * a visitor.
 */
export class PluginHosting {
  readonly #locks = new KeyedMutationQueue();
  /** Deploys this Host follows; closing the Host stops following, never the cloud's deploy. */
  readonly #hostedJobs = new Set<Promise<unknown>>();
  readonly #hostedControllers = new Map<AppId, AbortController>();
  readonly #hostedClosing = new AbortController();
  /** The answers of static publishes still uploading, by operation, for a repeat of the request. */
  readonly #uploads = new Map<string, Promise<HostedDeployResult>>();
  /** Shares that publish their app first. Turning sharing off meanwhile takes one out. */
  readonly #sharing = new Map<AppId, object>();
  #hostedCleanupRetryTimer: ReturnType<typeof setTimeout> | undefined;
  #following: Promise<void> | null = null;
  #followAgain = false;
  /** A follow publish that could not go out, by app: that version waits out `followCooldownMs`. */
  readonly #followHeld = new Map<AppId, { readonly version: number; readonly until: number }>();
  #followRetryTimer: ReturnType<typeof setTimeout> | undefined;
  #followRetryAt = 0;
  readonly #revocations = new Set<(pluginId: AppId, accessIds?: readonly string[]) => void>();
  readonly #options: PluginHostingOptions;
  readonly #plugins: PluginStore;
  readonly #hosting: PluginHostingStore;
  readonly #database: Kysely<DatabaseSchema>;

  constructor(options: PluginHostingOptions) {
    this.#options = options;
    this.#plugins = options.plugins;
    this.#hosting = options.hosting;
    this.#database = options.hosting.database;
  }

  /**
   * Shares an app with anyone who has the link, recorded with who granted it. An app with no
   * cloud copy serving or on its way publishes its active version first, as the owner's own
   * publish: sharing is the one step. A server's link works at once and shows "Starting…" until
   * its first build answers. Its result holds no link, for anyone: the link exists only in the
   * person's own reads of the app and on their screen.
   */
  async grantAccess(
    actor: HostingActor,
    command: AccessCommand<"plugins.share.grant">,
    release?: () => void,
  ): Promise<PluginAccessGrant> {
    const appId = parseAppId(command.pluginId);
    const share = {};
    try {
      const granted =
        (await this.#grantInTurn(actor, command, share, { release })) ??
        (await this.#grantInTurn(actor, command, share));
      if (!granted) throw outcomeUnknown("Opensteer could not confirm the cloud copy.");
      // A copy kept from an earlier share may serve an older version: bring it to the active one.
      this.followShared();
      return granted;
    } finally {
      if (this.#sharing.get(appId) === share) this.#sharing.delete(appId);
    }
  }

  /**
   * One turn of a share. The first publishes the app when it has no copy; a publish that gives the
   * turn up answers null, and the link is made in a second one, unless sharing was turned off.
   */
  async #grantInTurn(
    actor: HostingActor,
    command: AccessCommand<"plugins.share.grant">,
    share: object,
    first?: { readonly release: (() => void) | undefined },
  ): Promise<PluginAccessGrant | null> {
    const { ownerId, identity } = accessIdentity(actor, command);
    const appId = parseAppId(command.pluginId);
    return this.#locks.run(appId, async (releaseLock) => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const replay = await this.#replayAccessCommand<PluginAccessGrant>(identity);
      if (replay) return replay;
      const hostedApps = this.#options.hostedApps;
      const expiresAt = command.expiresAt ? new Date(command.expiresAt) : null;
      if (expiresAt && expiresAt <= new Date()) {
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "bad_request",
            message: "Choose an end for this link that is still to come.",
          }),
        );
      }
      let current = await this.#plugin(ownerId, appId, "shareable");
      const hosted = current.hosted;
      // The cloud's own state: a copy it archived while unshared wakes rather than sleeps.
      const cloud = hosted ? await hostedApps.get(appId).catch(() => null) : null;
      const status = cloud?.status ?? hosted?.status;
      if (!first) {
        if (this.#sharing.get(appId) !== share)
          throw confirmedCommandFailure(
            new OpensteerError({
              code: "conflict",
              message: "Sharing was turned off while this app was being published.",
            }),
          );
      } else if (!hosted || status === "archived" || (!hosted.live && !hosted.operation)) {
        const blocker = await hostedApps.blocker();
        if (blocker) throw raisedBeforeEffect(hostedAppsBlocked(blocker));
        const version = current.version.version;
        let released = false;
        this.#sharing.set(appId, share);
        await this.#deployLocked(
          { kind: "person", ownerId },
          {
            type: "plugins.hosted.deploy",
            pluginId: appId,
            idempotencyKey: `share:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`,
            version,
            ...retainedRelease(cloud?.releases, version),
          },
          () => {
            released = true;
            releaseLock();
            first.release?.();
          },
        );
        if (released) return null;
        current = await this.#plugin(ownerId, appId, "shareable");
      }
      const copy = current.hosted;
      if (!copy) throw outcomeUnknown("Opensteer could not confirm the cloud copy.");
      const proposedAccessId = randomUUID();
      const remote = await hostedApps.grantAccess(appId, {
        accessId: proposedAccessId,
        expiresAt: expiresAt?.toISOString() ?? null,
      });
      let grant: PluginAccessGrant;
      try {
        grant = await this.#hosting.grantAccess({
          ownerId,
          pluginId: appId,
          kind: command.kind,
          expiresAt,
          identity,
          accessId: proposedAccessId,
          externalLink: remote.link,
        });
      } catch (error) {
        await hostedApps.revokeAccess(appId, proposedAccessId).catch(() => undefined);
        throw error;
      }
      // Idempotent replay returned an earlier accessId: revoke the unused remote entry.
      if (grant.accessId !== proposedAccessId) {
        await hostedApps.revokeAccess(appId, proposedAccessId).catch(() => undefined);
      }
      if (copy.status === "unshared" && copy.live) {
        await this.#hosting
          .updateHostedDeployment(ownerId, appId, {
            ...copy,
            status: "live",
            unsharedAt: null,
            cleanupAt: null,
            updatedAt: new Date(),
          })
          .catch(() => undefined);
      }
      this.#options.changed(ownerId, appId);
      return grant;
    });
  }

  /** Ends one entry of an app's access list, or every one: the app is private again. */
  async revokeAccess(
    actor: HostingActor,
    command: AccessCommand<"plugins.share.revoke">,
  ): Promise<{ revoked: number }> {
    const { ownerId, identity } = accessIdentity(actor, command);
    const appId = parseAppId(command.pluginId);
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const replay = await this.#replayAccessCommand<{ revoked: readonly string[] }>(identity);
      if (replay) return { revoked: replay.revoked.length };
      if (!command.accessId) this.#sharing.delete(appId);
      const current = await this.#plugin(ownerId, appId, "linked");
      const hostedApps = this.#options.hostedApps;
      let remote: HostedAppSummary | null | undefined;
      if (current.hosted) {
        try {
          ({ hostedApp: remote } = await hostedApps.revokeAccess(appId, command.accessId));
        } catch {
          throw outcomeUnknown("Opensteer could not confirm that sharing stopped in the cloud.");
        }
      }
      const { revoked } = await this.#hosting.revokeAccess({
        ownerId,
        pluginId: appId,
        ...(command.accessId ? { accessId: command.accessId } : {}),
        identity,
      });
      // Ending visitor access never cancels a release or discards the cloud copy.
      if (remote && !current.hosted?.operation) await this.#saveHosted(ownerId, appId, remote);
      if (revoked.length) this.endVisits(appId, revoked);
      this.#options.changed(ownerId, appId);
      return { revoked: revoked.length };
    });
  }

  /**
   * Publishes one exact version to Opensteer's cloud. The version's source is
   * pinned once, and its attempt is recorded, under the agent connection's lock when an agent
   * asks, before `register()` or any upload leaves the Home. A static version is live before this
   * answers, and gives the plugin's turn up once its upload began, here and with `release`; a
   * server version is built and started in the cloud while this Host follows the attempt by its
   * operation ID to the service's terminal answer.
   */
  async deploy(
    actor: HostingActor,
    command: HostedDeployCommand,
    release?: () => void,
  ): Promise<HostedDeployResult> {
    return this.#locks.run(parseAppId(command.pluginId), (releaseLock) =>
      this.#deployLocked(
        actor,
        command,
        () => {
          releaseLock();
          release?.();
        },
        { followsActive: true },
      ),
    );
  }

  /**
   * `deploy` under the app's lock, which sharing and following hold already. A shared app's links
   * serve its active version, so with `followsActive` a publish naming another version is refused:
   * making that version active is what publishes it. A static publish calls `release` when only
   * its upload is left. From there its recorded operation orders it: another publish is refused
   * while it is open, and a cancel or removal takes the turn and ends exactly that operation.
   */
  async #deployLocked(
    actor: HostingActor,
    command: HostedDeployCommand,
    release: () => void,
    options?: { readonly followsActive?: boolean },
  ): Promise<HostedDeployResult> {
    const ownerId = accessOwner(actor);
    const appId = parseAppId(command.pluginId);
    const hostedApps = this.#options.hostedApps;
    const database = this.#database;
    const operationId = hostedOperationId(ownerId, appId, actor, command);
    const uploading = this.#uploads.get(operationId);
    if (uploading) {
      release();
      return uploading;
    }
    const prepared = await (async () => {
      const app = await this.#plugin(ownerId, appId);
      const version = command.version ?? app.version.version;
      if (
        options?.followsActive &&
        app.shared &&
        !command.previewOnly &&
        version !== app.version.version &&
        // Restarting the release links serve now changes nothing they show.
        !(command.reuse && command.reuse.id === command.reuse.expectedCurrentId)
      )
        throw new OpensteerError({
          code: "conflict",
          reason: "app-share-follows-active",
          message: `This app is shared, so its link shows its current version. Make version ${version} current to publish it.`,
        });
      // The same request names the same version; a replay is never a way to ship another.
      const prior = await hostedAttempt(database, operationId);
      if (prior) {
        if (prior.pluginId !== app.id || prior.version !== version) throw namedAnotherVersion();
        return { prior };
      }
      if (app.hosted?.operation) {
        const own = app.hosted.operation.operationId;
        const ended = own && (await hostedAttempt(database, own))?.terminalEvidenceAt;
        if (!ended) throw publishInProgress();
      }
      return {
        app,
        pinned: await this.#pinHostedSource(actor, command, ownerId, app, version),
      };
    })().catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
    if ("prior" in prepared) return this.#hostedAnswer(ownerId, appId, prepared.prior);
    const { app, pinned } = prepared;
    const recorded = await recordHostedAttempt(
      database,
      actor.kind === "person"
        ? { kind: "person", ownerId }
        : { kind: "command", ownerId, subject: actor.authority.subject, command },
      { operationId, pluginId: app.id, source: pinned.source },
    ).catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
    if (recorded.replayed) return this.#hostedAnswer(ownerId, appId, recorded.attempt);

    const version = pinned.source.version;
    let registered: HostedAppSummary;
    try {
      registered = await hostedApps.register(app.id, app.name, pinned.source.kind);
    } catch (error) {
      if (isRaisedBeforeEffect(error)) {
        // Refused before anything was kept: the attempt ends here, never sent.
        await this.#hosting.settleHostedAttempt({
          pluginId: app.id,
          attemptId: operationId,
          outcome: "cancelled",
        });
        throw error;
      }
      // The cloud may have kept the registration. The attempt ends with its outcome unknown
      // and is never sent again; a draft the cloud kept becomes this plugin's cloud copy now,
      // or on its next publish, which registers the same record, or goes with its removal.
      await this.#hosting.settleHostedAttempt({
        pluginId: app.id,
        attemptId: operationId,
        outcome: "contact-lost",
      });
      await this.#adoptDraft(ownerId, app.id).catch(() => undefined);
      throw outcomeUnknown(
        "Opensteer lost contact with its cloud while registering the publish. Nothing was shipped; publish again.",
      );
    }
    const operation = {
      stage: "uploading" as const,
      sourceVersion: version,
      startedAt: new Date(),
      operationId,
      sourceSha256: pinned.source.archiveSha256,
    };
    // Written only while the attempt is still open: a Disconnect or cancel that ended it while
    // `register()` was out leaves it ended, and it is never shipped.
    const open = await this.#hosting
      .upsertHostedDeployment(ownerId, app.id, hostedRecord(registered, { operation }))
      .catch(async (error: unknown) => {
        if (!(error instanceof OpensteerError && error.code === "not_found")) throw error;
        // The app was deleted while `register()` was out: its cloud record, which may have
        // just been made, is owed a removal, and this publish never ships.
        await this.#hosting.queueHostedCleanup(app.id);
        await this.#hosting.settleHostedAttempt({
          pluginId: app.id,
          attemptId: operationId,
          outcome: "cancelled",
        });
        this.#scheduleHostedCleanupRetry();
        throw confirmedCommandFailure(error);
      });
    this.#options.changed(ownerId, app.id);
    const answer = async () => {
      const attempt = await hostedAttempt(database, operationId);
      if (!attempt) throw outcomeUnknown("Opensteer could not confirm the cloud publish finished.");
      return this.#hostedAnswer(ownerId, app.id, attempt, { shipped: true });
    };
    if (!open) return answer();
    const ship = (signal: AbortSignal) =>
      this.#shipHosted(ownerId, app, registered, pinned, command, operation, signal);
    if (pinned.source.kind === "server") {
      this.#startHostedJob(app.id, ship);
      return answer();
    }
    // A cancel or removal that stops the upload has the turn, so this reads how it ended.
    const uploaded = this.#runHostedJob(app.id, ship)
      .then(() => this.#locks.run(app.id, answer))
      .finally(() => this.#uploads.delete(operationId));
    this.#uploads.set(operationId, uploaded);
    release();
    return uploaded;
  }

  /** Writes the cloud's record of a plugin that has no cloud copy here, when the cloud has one. */
  async #adoptDraft(ownerId: UserId, appId: AppId): Promise<void> {
    if ((await this.#plugins.get(ownerId, appId))?.hosted) return;
    const draft = await this.#options.hostedApps.get(appId);
    await this.#hosting.upsertHostedDeployment(ownerId, appId, hostedRecord(draft));
    this.#options.changed(ownerId, appId);
  }

  /**
   * What one recorded publish answers, every time it is asked: live is done; failed or cancelled
   * failed; contact lost unknown. One still in flight is followed, never sent again: a server
   * version's publish was accepted and runs on in the cloud, a static one answers once the
   * service says.
   */
  async #hostedAnswer(
    ownerId: UserId,
    appId: AppId,
    recorded: HostedAttempt,
    options?: { readonly shipped?: boolean },
  ): Promise<HostedDeployResult> {
    const database = this.#database;
    let attempt = recorded;
    const kind = (await hostedSource(database, attempt.pluginId, attempt.version))?.kind;
    if (!attempt.terminalEvidenceAt && kind === "static" && !options?.shipped) {
      await this.#resolveHostedAttempt(ownerId, appId, attempt.id, this.#hostedClosing.signal, {
        once: true,
      });
      attempt = (await hostedAttempt(database, attempt.id)) ?? attempt;
    }
    const answered = { version: attempt.version, operationId: attempt.id };
    if (attempt.outcome === "live" || attempt.outcome === "verified") return answered;
    if (attempt.outcome === "failed" || attempt.outcome === "cancelled") {
      const failure = (await this.#hosting.get(ownerId, appId).catch(() => null))?.failure;
      throw confirmedCommandFailure(
        new OpensteerError({
          code: "conflict",
          message:
            failure?.sourceSha256 === attempt.sourceDigest
              ? failure.message
              : "The cloud publish did not go live.",
        }),
      );
    }
    if (attempt.terminalEvidenceAt)
      throw outcomeUnknown(
        "Opensteer lost contact with its cloud before the publish finished. Check the app.",
      );
    if (!this.#hostedControllers.has(appId))
      this.#startHostedJob(appId, (signal) =>
        this.#resolveHostedAttempt(ownerId, appId, attempt.id, signal),
      );
    if (kind === "static")
      throw outcomeUnknown("Opensteer could not confirm the cloud publish finished.");
    return answered;
  }

  /**
   * Cancels the publish in flight by its operation ID: the service stops that attempt, or fences it
   * when it has not arrived, and its answer ends the attempt here. Links keep the live copy.
   */
  async cancel(actor: HostingActor, command: HostedCancelCommand): Promise<void> {
    const ownerId = accessOwner(actor);
    const appId = parseAppId(command.pluginId);
    return this.#locks.run(appId, async () => {
      const ownStopId = await this.#readmitCommandActor(actor, ownerId, command);
      const app = await this.#plugin(ownerId, appId);
      const attempt = await openHostedAttempt(this.#database, appId);
      if (ownStopId !== undefined && attempt?.id !== ownStopId) return;
      if (!app.hosted && !attempt) return;
      const hostedApps = this.#options.hostedApps;
      this.#abortHostedJob(app.id);
      if (attempt) {
        await this.#hosting.markHostedCancelling(ownerId, app.id, attempt.id);
        this.#options.changed(ownerId, app.id);
      }
      const removeIfNeverLive =
        ownStopId === undefined &&
        (command.removeIfNeverLive ?? (!app.hosted?.live && app.hosted?.status === "draft"));
      let cancelled: Awaited<ReturnType<HostedAppsClientPort["cancel"]>>;
      try {
        cancelled = await hostedApps.cancel(app.id, {
          removeIfNeverLive,
          ...(attempt ? { operationId: attempt.id } : {}),
        });
      } catch (error) {
        if (!attempt && error instanceof OpensteerError && error.code === "not_found") {
          await this.#hosting.deleteHostedDeployment(ownerId, app.id);
          this.#options.changed(ownerId, app.id);
          return;
        }
        if (attempt)
          this.#startHostedJob(app.id, (signal) =>
            this.#resolveHostedAttempt(ownerId, app.id, attempt.id, signal),
          );
        else if (app.hosted?.operation)
          this.#startHostedJob(app.id, (signal) =>
            this.#followHosted(ownerId, app.id, null, signal),
          );
        throw outcomeUnknown(
          "Opensteer could not confirm the publish was cancelled in the cloud. Try again.",
        );
      }
      if (attempt)
        await this.#settleOrFollow(
          ownerId,
          app.id,
          attempt.id,
          cancelled.operation,
          cancelled.removed ? null : (cancelled.hostedApp ?? undefined),
        );
      if (cancelled.removed) {
        await this.#hosting.deleteHostedDeployment(ownerId, app.id).catch(() => undefined);
      } else if (cancelled.hostedApp && !attempt) {
        await this.#saveHosted(ownerId, app.id, cancelled.hostedApp);
        if (cancelled.hostedApp.operation) {
          this.#startHostedJob(app.id, (signal) =>
            this.#followHosted(ownerId, app.id, cancelled.hostedApp, signal),
          );
        }
      }
      this.#options.changed(ownerId, app.id);
    });
  }

  /**
   * The exact files and archive a version ships, pinned the first time it ships. A version with a
   * package snapshot ships that snapshot; a static version its stored files; a server version that
   * runs in place is snapshotted from its folder. Every later deploy or rollback of the version
   * ships these same bytes, whatever its folder holds by then.
   */
  async #pinHostedSource(
    actor: HostingActor,
    command: HostedDeployCommand | HostedInspectCommand,
    ownerId: UserId,
    app: HostedPlugin,
    version: number,
  ): Promise<PinnedHostedSource> {
    const root = join(this.#options.dataDirectory, "plugins", "data", "packages");
    const record =
      version === app.version.version
        ? app.version
        : (await this.#plugin(ownerId, app.id, "any", version)).version;
    // A cloud copy is the version's page, so its page source says what ships.
    const server =
      record.pageSource === "server" && record.server?.kind === "start" ? record.server.spec : null;
    if (!server && !(record.pageSource === "pages" && record.pages)) throw notFound();
    const kind: AppHostedKind = server ? "server" : "static";
    const pinned = await hostedSource(this.#database, app.id, version);
    if (
      command.type === "plugins.hosted.deploy" &&
      ((command.previewOnly &&
        (!server ||
          command.reuse ||
          command.fromPreview ||
          command.env ||
          command.persistentData !== undefined)) ||
        (command.fromPreview && (!server || command.reuse)))
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message:
          "Preview a server by itself, without live settings, or publish one verified server preview.",
      });
    }
    if (command.type === "plugins.hosted.deploy" && (command.reuse || command.fromPreview)) {
      if (
        !pinned ||
        command.version === undefined ||
        (command.reuse && (command.env || command.persistentData !== undefined)) ||
        (command.expectedSourceSha256 && command.expectedSourceSha256 !== pinned.archiveSha256)
      )
        throw new OpensteerError({
          code: "conflict",
          message: "Choose a retained release and its version without changing settings.",
        });
      // The service already holds this release. Never re-read a mutable folder to restart it.
      return { source: pinned, archive: new Uint8Array(), server };
    }
    let digest = pinned?.snapshotDigest ?? server?.snapshotDigest;
    let files: Array<{ readonly path: string; readonly mode: number; readonly bytes: Buffer }>;
    if (digest) {
      const stored = digest;
      files = await readVerifiedPluginSnapshot(join(root, stored), stored).catch(() => {
        throw unavailable();
      });
    } else {
      let entries: AppArchiveEntry[];
      if (server) {
        const agentHome = await this.#options.agentHome();
        if (
          version !== app.version.version ||
          (server.sourceOnTarget && !folderInAgentHome(agentHome, server.folder))
        )
          throw new OpensteerError({
            code: "conflict",
            reason: "source-required",
            message:
              "This version runs in place on its computer. Publish it again from Agent home to share it.",
          });
        // Its folder in Agent home is read now: admitted again, as a publish is, just before.
        await this.#admitHomeSource(actor, ownerId, command);
        entries = await this.#options.collectSources({
          agentHome,
          folder: server.folder,
        });
      } else entries = await this.#options.pages.entries(record.pages!);
      entries = entries.filter(({ path }) => publishable(path, kind));
      try {
        files = entries.map(({ path, content, mode }) => ({
          path,
          mode: mode ?? 0o644,
          bytes: Buffer.from(content),
        }));
        if (command.type === "plugins.hosted.inspect") {
          digest = pluginSnapshotDigest(files);
        } else {
          const stored = await storePluginSnapshot(root, files);
          digest = basename(stored);
          // The store clears what it was given. Ship exactly what it kept.
          files = await readVerifiedPluginSnapshot(stored, digest);
        }
      } catch (error) {
        // The package store holds less than a cloud archive may: say so, as a request to fix.
        if (!(error instanceof OpensteerError) && /exceeds/u.test(String(error)))
          throw new OpensteerError({
            code: "bad_request",
            message:
              "This version is too large to keep for the cloud: at most 64 MiB, and 16 MiB per file.",
          });
        throw error;
      }
    }
    let archive: CreatedAppArchive;
    try {
      archive = createAppArchive(
        files
          .filter(({ path }) => publishable(path, kind))
          .map(({ path, mode, bytes }) => ({ path, mode, content: bytes })),
      );
    } catch (error) {
      if (error instanceof AppArchiveError)
        throw new OpensteerError({ code: "bad_request", message: error.message });
      throw error;
    }
    if (pinned && pinned.archiveSha256 !== archive.sha256)
      throw new OpensteerError({
        code: "conflict",
        message:
          "This stored version contains files excluded from publishing. Create a clean version or reuse its retained release.",
      });
    if (
      command.type === "plugins.hosted.deploy" &&
      command.expectedSourceSha256 &&
      command.expectedSourceSha256 !== archive.sha256
    )
      throw new OpensteerError({
        code: "conflict",
        message: "The files changed after the preview. Preview them again before publishing.",
      });
    return {
      source: {
        pluginId: app.id,
        version,
        kind,
        snapshotDigest: digest,
        archiveSha256: archive.sha256,
      },
      archive: archive.archive,
      server,
    };
  }

  /**
   * A read of Agent home for a pin, as a publish admits it: the Files switch for anyone, and an
   * agent's standing and grant.
   */
  async #admitHomeSource(
    actor: HostingActor,
    ownerId: UserId,
    command: HostedDeployCommand | HostedInspectCommand,
  ): Promise<void> {
    const execution =
      actor.kind === "agent"
        ? await admitPluginServerCommand(this.#database, ownerId, actor.authority.subject, command)
        : await admitExecution(this.#database, {
            ownerUserId: ownerId,
            subject: { kind: "person" },
          });
    const admission = await admitPluginHomeSource(this.#database, execution, (runnerId) =>
      this.#options.runnerActivity?.(runnerId),
    );
    if (admission.answer !== "now") throw notFound();
  }

  /**
   * Picks up what a stopped Host left: each recorded attempt is resolved by its operation ID, and
   * a deploy begun before attempts were recorded is followed or closed as before.
   */
  async resume(): Promise<void> {
    // Drain any orphaned cloud cleanups shortly after boot without adding startup hot-path queries.
    this.#scheduleHostedCleanupRetry(15_000);
    for (const attempt of await openHostedAttempts(this.#database)) {
      const appId = parseAppId(attempt.pluginId);
      const ownerId = await this.#plugins.owner(appId);
      this.#startHostedJob(appId, (signal) =>
        this.#resolveHostedAttempt(ownerId, appId, attempt.id, signal),
      );
    }
    for (const { ownerId, pluginId, stage } of await this.#hosting.listHostedOperations()) {
      const appId = parseAppId(pluginId);
      if (stage === "packaging") {
        // Packaging never reached the cloud; reconcile once and settle as interrupted if idle.
        this.#startHostedJob(appId, (signal) => this.#settleInterrupted(ownerId, appId, signal));
      } else {
        // `uploading` may have landed before restart, and cloud stages continue on the server:
        // keep polling across transient offline startups and reconcile once reachable.
        const settleIfIdle = stage === "uploading";
        this.#startHostedJob(appId, async (signal) => {
          let initial: HostedAppSummary | null = null;
          try {
            initial = await this.#options.hostedApps.get(appId, signal);
          } catch (error) {
            if (signal.aborted) return;
            if (error instanceof OpensteerError && error.code === "not_found") {
              await this.#clearRemovedHosted(ownerId, appId);
              return;
            }
          }
          await this.#followHosted(ownerId, appId, initial, signal, { settleIfIdle });
        });
      }
    }
    this.followShared();
  }

  /** Stops following deploys; the cloud carries them on and the next start picks them up. */
  async close(): Promise<void> {
    if (this.#hostedCleanupRetryTimer) {
      clearTimeout(this.#hostedCleanupRetryTimer);
      this.#hostedCleanupRetryTimer = undefined;
    }
    this.#hostedClosing.abort();
    for (const controller of this.#hostedControllers.values()) controller.abort();
    this.#hostedControllers.clear();
    clearTimeout(this.#followRetryTimer);
    await this.followed();
    await Promise.allSettled(this.#hostedJobs);
  }

  #abortHostedJob(appId: AppId): void {
    const existing = this.#hostedControllers.get(appId);
    if (existing) {
      this.#hostedControllers.delete(appId);
      existing.abort();
    }
  }

  #startHostedJob(appId: AppId, run: (signal: AbortSignal) => Promise<unknown>): void {
    void this.#runHostedJob(appId, run).catch(() => undefined);
  }

  /**
   * Runs one app's hosted work under its own controller, so a Disconnect or cancel that ends the
   * attempt stops this Home's part of it, whether a caller awaits it or not.
   */
  #runHostedJob<T>(appId: AppId, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.#abortHostedJob(appId);
    const controller = new AbortController();
    this.#hostedControllers.set(appId, controller);
    const signal = AbortSignal.any([this.#hostedClosing.signal, controller.signal]);
    const job = run(signal);
    const tracked = job
      .catch(() => undefined)
      .finally(() => {
        if (this.#hostedControllers.get(appId) === controller) {
          this.#hostedControllers.delete(appId);
        }
        this.#hostedJobs.delete(tracked);
      });
    this.#hostedJobs.add(tracked);
    return job;
  }

  #scheduleHostedCleanupRetry(delayMs = 15_000): void {
    if (this.#hostedClosing.signal.aborted || this.#hostedCleanupRetryTimer) return;
    this.#hostedCleanupRetryTimer = setTimeout(() => {
      this.#hostedCleanupRetryTimer = undefined;
      if (this.#hostedClosing.signal.aborted) return;
      void this.drainCleanups()
        .then(async () => {
          const remaining = await this.#hosting.listPendingHostedCleanups().catch(() => []);
          if (remaining.length > 0) {
            this.#scheduleHostedCleanupRetry(Math.min(delayMs * 2, 60_000));
          }
        })
        .catch(() => undefined);
    }, delayMs);
    this.#hostedCleanupRetryTimer.unref();
  }

  /**
   * Sends a recorded attempt: the upload and the deploy, both naming its operation ID. Whatever
   * answers, the attempt then ends only on the service's own word about that operation; a request
   * whose answer was lost is never sent again.
   */
  async #shipHosted(
    ownerId: UserId,
    app: HostedPlugin,
    registered: HostedAppSummary,
    pinned: PinnedHostedSource,
    command: HostedDeployCommand,
    operation: NonNullable<PluginHostedRecord["operation"]>,
    signal: AbortSignal,
  ): Promise<void> {
    const hostedApps = this.#options.hostedApps;
    const server = pinned.server;
    const persistentData =
      command.reuse || command.previewOnly
        ? undefined
        : (command.persistentData ?? server?.persistentData);
    const base = {
      appId: app.id,
      expectedHostedAppId: registered.hostedAppId,
      ...(command.reuse ? { reuse: command.reuse } : {}),
      operationId: operation.operationId!,
      name: app.name,
      sourceVersion: pinned.source.version,
      sourceSha256: pinned.source.archiveSha256,
    };
    let interrupted: HostedInterruption | undefined;
    try {
      const accepted = await hostedApps.deploy(
        server
          ? {
              ...base,
              kind: "server",
              ...(command.previewOnly ? { previewOnly: command.previewOnly } : {}),
              ...(command.fromPreview ? { fromPreview: command.fromPreview } : {}),
              startCommand: server.command,
              ...(persistentData !== undefined ? { persistentData } : {}),
              ...(command.env !== undefined ? { env: command.env } : {}),
            }
          : { ...base, kind: "static" },
        pinned.archive,
        signal,
      );
      if (!signal.aborted && accepted.operation?.operationId === operation.operationId)
        await this.#saveHosted(ownerId, app.id, accepted).catch(() => undefined);
    } catch (error) {
      // Refused or unanswered: the operation's own status says which.
      interrupted = { stage: "uploading", message: failureWords(error) };
    }
    // Stopped: a Disconnect or cancel ended the attempt, or the Host is closing.
    if (signal.aborted) return;
    await this.#resolveHostedAttempt(ownerId, app.id, operation.operationId!, signal, {
      once: pinned.source.kind === "static",
      ...(interrupted ? { interrupted } : {}),
    });
  }

  /**
   * Follows one attempt to the service's terminal answer about it and ends it with that answer.
   * An operation the service has no record of is cancelled by ID first, which fences it: from then
   * on it can never start, and the fence is the evidence. A Host that cannot reach the service
   * keeps asking, more slowly; it never sends the attempt again.
   */
  async #resolveHostedAttempt(
    ownerId: UserId | null,
    appId: AppId,
    attemptId: string,
    signal: AbortSignal,
    options?: {
      readonly once?: boolean;
      /** What the person reads when the attempt never arrived and this Home fenced it. */
      readonly interrupted?: HostedInterruption;
    },
  ): Promise<boolean> {
    const hostedApps = this.#options.hostedApps;
    let waitMs = hostedFollowIntervalMs;
    for (;;) {
      if (signal.aborted) return false;
      try {
        let status = await hostedApps.operation(appId, attemptId, signal);
        let summary: HostedAppSummary | null | undefined;
        let fenced = false;
        if (!status) {
          const cancelled = await hostedApps.cancel(appId, { operationId: attemptId });
          status = cancelled.operation ?? null;
          summary = cancelled.removed ? null : (cancelled.hostedApp ?? undefined);
          fenced = true;
        }
        if (status?.terminal) {
          await this.#settleHosted(
            ownerId,
            appId,
            attemptId,
            status,
            summary,
            fenced ? (options?.interrupted ?? interruptedBeforeArrival) : undefined,
          );
          return true;
        }
        if (ownerId) {
          const current = await hostedApps.get(appId, signal).catch(() => null);
          // Stopped while the read was out: the attempt's own settlement writes the row.
          if (current && !signal.aborted)
            await this.#saveHosted(ownerId, appId, current).catch(() => undefined);
        }
        waitMs = hostedFollowIntervalMs;
      } catch {
        if (signal.aborted) return false;
        waitMs = Math.min(waitMs * 2, hostedFollowMaxIntervalMs);
      }
      if (options?.once) return false;
      try {
        await sleep(waitMs, undefined, { signal });
      } catch {
        return false;
      }
    }
  }

  /**
   * Ends an attempt on the service's terminal answer and writes the app's copy of its cloud record
   * in the same commit: `summary` when the answer carried it, null once the cloud has none, or
   * the record read now.
   */
  async #settleHosted(
    ownerId: UserId | null,
    appId: AppId,
    attemptId: string,
    status: HostedAppOperationStatus,
    summary?: HostedAppSummary | null,
    interrupted?: HostedInterruption,
  ): Promise<void> {
    const outcome =
      status.state === "succeeded"
        ? status.previewOnly
          ? "verified"
          : "live"
        : status.state === "failed"
          ? "failed"
          : "cancelled";
    let current = summary;
    // The record goes with the attempt into one commit, so it must be read: a service that does
    // not answer now leaves the attempt open for the next try, and only its confirmed "none"
    // removes the app's copy.
    if (current === undefined && ownerId)
      current = await this.#options.hostedApps.get(appId).catch((error: unknown) => {
        if (error instanceof OpensteerError && error.code === "not_found") return null;
        throw error;
      });
    if (outcome === "cancelled" && !interrupted && !status.previewOnly && ownerId) {
      const operation = (await this.#hosting.get(ownerId, appId))?.operation;
      if (operation?.cancelling && operation.operationId === attemptId)
        interrupted = { stage: operation.stage, message: cancelledWords };
    }
    const attempt =
      outcome === "cancelled" && interrupted
        ? await hostedAttempt(this.#database, attemptId)
        : undefined;
    const failure = attempt
      ? {
          stage: interrupted!.stage,
          sourceVersion: attempt.version,
          message: interrupted!.message,
          at: new Date(),
          sourceSha256: attempt.sourceDigest,
        }
      : !current && status.failure && status.sourceVersion !== null
        ? {
            stage: status.failure.stage,
            sourceVersion: status.sourceVersion,
            message: status.failure.message,
            at: new Date(status.finishedAt ?? Date.now()),
            sourceSha256: status.sourceSha256,
          }
        : undefined;
    const settled = await this.#hosting.settleHostedAttempt({
      pluginId: appId,
      attemptId,
      outcome,
      // `null` is the service's confirmed "no record": the copy and its links go with the attempt.
      ...(current === undefined ? {} : { hosted: current && hostedRecord(current) }),
      ...(failure ? { failure } : {}),
    });
    const owner = ownerId ?? (await this.#plugins.owner(appId));
    if (settled && owner) this.#options.changed(owner, appId);
    // A newer version may have arrived while this one was in flight.
    if (settled) this.followShared();
  }

  /** Settles on a terminal answer, or follows the attempt until there is one. */
  async #settleOrFollow(
    ownerId: UserId,
    appId: AppId,
    attemptId: string,
    status: HostedAppOperationStatus | null | undefined,
    summary: HostedAppSummary | null | undefined,
  ): Promise<void> {
    try {
      if (status?.terminal) {
        await this.#settleHosted(ownerId, appId, attemptId, status, summary);
        return;
      }
    } catch {
      // The record could not be read or written now; the follower settles it.
    }
    this.#startHostedJob(appId, (signal) =>
      this.#resolveHostedAttempt(ownerId, appId, attemptId, signal),
    );
  }

  /**
   * Disconnect's stopper for an agent's hosted attempt: stops this Home's own work on it, then
   * cancels exactly that operation. The service's terminal answer ends it; without one it stays in
   * flight and Disconnect asks again. A Home that lost its account (signed out, refused, or no
   * longer publishing) can neither cancel nor follow it: the attempt ends with its outcome
   * unknown, and the app's copy stops showing it in flight.
   */
  async stopAttempt(attemptId: string): Promise<"ended" | "contact-lost" | undefined> {
    const attempt = await hostedAttempt(this.#database, attemptId);
    if (!attempt || attempt.terminalEvidenceAt) return "ended";
    const appId = parseAppId(attempt.pluginId);
    this.#abortHostedJob(appId);
    const contactLost = async () => {
      await this.#hosting.settleHostedAttempt({
        pluginId: appId,
        attemptId,
        outcome: "contact-lost",
      });
      const owner = await this.#plugins.owner(appId);
      if (owner) this.#options.changed(owner, appId);
      return "contact-lost" as const;
    };
    const hostedApps = this.#options.hostedApps;
    try {
      const cancelled = await hostedApps.cancel(appId, { operationId: attempt.id });
      if (!cancelled.operation?.terminal) return;
      const owner = await this.#plugins.owner(appId);
      await this.#settleHosted(
        owner,
        appId,
        attempt.id,
        cancelled.operation,
        cancelled.removed ? null : (cancelled.hostedApp ?? undefined),
      );
      return "ended";
    } catch {
      if (await hostedApps.contactLost().catch(() => false)) return contactLost();
      return;
    }
  }

  /** True when the cloud record already advanced to live or failed after `startedAt`. */
  #summarySettledOperation(summary: HostedAppSummary, startedAt: Date): boolean {
    const startMs = startedAt.getTime();
    if (summary.live && Date.parse(summary.live.deployedAt) >= startMs) return true;
    if (summary.failure && Date.parse(summary.failure.at) >= startMs) return true;
    return false;
  }

  /**
   * Copies the cloud's record of a deploy into the app's until the deploy finishes. A Host that
   * cannot reach the cloud keeps trying, more slowly: the cloud finishes the deploy either way.
   */
  async #followHosted(
    ownerId: UserId,
    appId: AppId,
    summary: HostedAppSummary | null,
    signal: AbortSignal,
    options?: { readonly settleIfIdle?: boolean },
  ): Promise<void> {
    const hostedApps = this.#options.hostedApps;
    let waitMs = hostedFollowIntervalMs;
    for (;;) {
      if (signal.aborted) return;
      if (summary) {
        try {
          if (!summary.operation && options?.settleIfIdle) {
            await this.#reconcileIdleAfterRestart(ownerId, appId, summary);
            return;
          }
          if (!(await this.#saveHosted(ownerId, appId, summary))) return;
          if (!summary.operation) return;
        } catch {
          // Transient DB write error: keep following and retry rather than stranding the operation.
          waitMs = Math.min(waitMs * 2, hostedFollowMaxIntervalMs);
        }
      }
      try {
        await sleep(waitMs, undefined, { signal });
      } catch {
        return;
      }
      try {
        summary = await hostedApps.get(appId, signal);
        waitMs = hostedFollowIntervalMs;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof OpensteerError && error.code === "not_found") {
          await this.#clearRemovedHosted(ownerId, appId);
          return;
        }
        summary = null;
        waitMs = Math.min(waitMs * 2, hostedFollowMaxIntervalMs);
      }
    }
  }

  async #reconcileIdleAfterRestart(
    ownerId: UserId,
    appId: AppId,
    summary: HostedAppSummary,
  ): Promise<void> {
    const hosted = await this.#hosting.get(ownerId, appId).catch(() => null);
    if (!hosted?.operation) {
      await this.#saveHosted(ownerId, appId, summary);
      return;
    }
    if (this.#summarySettledOperation(summary, hosted.operation.startedAt)) {
      await this.#saveHosted(ownerId, appId, summary);
      return;
    }
    const outcome = await this.#hosting.updateHostedDeployment(ownerId, appId, {
      ...hostedRecord(summary),
      operation: null,
      failure: {
        stage: hosted.operation.stage,
        sourceVersion: hosted.operation.sourceVersion,
        message: "Interrupted before it finished. Try again.",
        at: new Date(),
      },
      updatedAt: new Date(),
    });
    if (outcome === "updated") this.#options.changed(ownerId, appId);
  }

  async #clearRemovedHosted(ownerId: UserId, appId: AppId): Promise<void> {
    await this.#hosting.deleteHostedDeployment(ownerId, appId).catch(() => undefined);
    this.#options.changed(ownerId, appId);
  }

  /** Ends a deploy the Host can no longer follow, unless the cloud still runs it. */
  async #settleInterrupted(
    ownerId: UserId,
    appId: AppId,
    signal: AbortSignal,
    message = "Interrupted before it finished. Try again.",
  ): Promise<void> {
    let summary: HostedAppSummary | null = null;
    try {
      summary = await this.#options.hostedApps.get(appId, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof OpensteerError && error.code === "not_found") {
        await this.#clearRemovedHosted(ownerId, appId);
        return;
      }
    }
    if (signal.aborted) return;
    if (summary?.operation) {
      await this.#followHosted(ownerId, appId, summary, signal);
      return;
    }
    const hosted = await this.#hosting.get(ownerId, appId).catch(() => null);
    if (!hosted?.operation) return;
    if (summary && this.#summarySettledOperation(summary, hosted.operation.startedAt)) {
      await this.#saveHosted(ownerId, appId, summary);
      return;
    }
    const outcome = await this.#hosting.updateHostedDeployment(ownerId, appId, {
      ...(summary ? hostedRecord(summary) : hosted),
      operation: null,
      failure: {
        stage: hosted.operation.stage,
        sourceVersion: hosted.operation.sourceVersion,
        message,
        at: new Date(),
      },
      updatedAt: new Date(),
    });
    if (outcome === "updated") this.#options.changed(ownerId, appId);
  }

  /**
   * Writes the app's copy of its cloud record when it changed. Returns false once the app no
   * longer has one (removed, deleted or published as a page meanwhile): its deploy is no longer
   * this app's to follow. Broadcasts only when a field actually changed, never on unchanged polls.
   * Transient database errors throw so callers retry rather than abandoning tracking.
   */
  async #saveHosted(
    ownerId: UserId,
    appId: AppId,
    summary: HostedAppSummary,
    operation?: PluginHostedRecord["operation"],
    failure?: PluginHostedRecord["failure"],
  ): Promise<boolean> {
    const outcome = await this.#hosting.updateHostedDeployment(
      ownerId,
      appId,
      hostedRecord(summary, { operation, failure }),
    );
    if (outcome === "updated") this.#options.changed(ownerId, appId);
    return outcome !== "missing" && outcome !== "stale";
  }

  /**
   * Destroys the cloud copy (static or server) and revokes its share links. A publish in flight is
   * cancelled by its operation ID first, and the service's answer about it ends it here.
   */
  async remove(actor: HostingActor, command: HostedRemoveCommand): Promise<void> {
    const ownerId = accessOwner(actor);
    const appId = parseAppId(command.pluginId);
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const app = await this.#plugin(ownerId, appId);
      const attempt = await openHostedAttempt(this.#database, appId);
      if (app.hosted || attempt) {
        this.#abortHostedJob(app.id);
        try {
          await this.#endHosted(ownerId, app.id, attempt);
        } catch {
          if (attempt)
            this.#startHostedJob(app.id, (signal) =>
              this.#resolveHostedAttempt(ownerId, app.id, attempt.id, signal),
            );
          throw outcomeUnknown(
            "Opensteer could not confirm the hosted app was removed from the cloud. Try again.",
          );
        }
        await this.#hosting.deleteHostedDeployment(ownerId, app.id);
        this.#options.changed(ownerId, app.id);
      }
    });
  }

  /**
   * Removes an app's cloud copy and ends its attempt in flight: cancelled by ID before the removal,
   * so it cannot go live after it, and fenced after, which is terminal even with no cloud record.
   */
  async #endHosted(ownerId: UserId | null, appId: AppId, attempt?: HostedAttempt): Promise<void> {
    const hostedApps = this.#options.hostedApps;
    if (attempt) {
      const cancelled = await hostedApps
        .cancel(appId, { operationId: attempt.id })
        .catch(() => null);
      if (cancelled?.operation?.terminal)
        await this.#settleHosted(
          ownerId,
          appId,
          attempt.id,
          cancelled.operation,
          cancelled.removed ? null : (cancelled.hostedApp ?? undefined),
        );
    }
    await hostedApps.remove(appId);
    if (!attempt || (await hostedAttempt(this.#database, attempt.id))?.terminalEvidenceAt) return;
    const fenced = await hostedApps.cancel(appId, { operationId: attempt.id });
    if (!fenced.operation?.terminal)
      throw new OpensteerError({ code: "internal", message: "The publish is still in flight." });
    await this.#settleHosted(ownerId, appId, attempt.id, fenced.operation, null);
  }

  async exec(
    actor: HostingActor,
    command: Command<"plugins.hosted.exec">,
  ): Promise<Extract<PluginCommandResult, { type: "plugins.hosted.exec" }>> {
    const ownerId = accessOwner(actor);
    const app = await this.#plugin(ownerId, parseAppId(command.pluginId));
    if (!app.hosted) throw notFound();
    const operationId = hostedOperationId(ownerId, app.id, actor, command);
    await this.#readmitCommandActor(actor, ownerId, command);
    const result = await this.#options.hostedApps.exec(
      app.id,
      {
        hostedAppId: HostedAppIdSchema.parse(app.hosted.deploymentId),
        operationId,
        expectedReleaseId: command.expectedReleaseId,
        command: command.command,
        ...(command.timeoutSeconds !== undefined ? { timeoutSeconds: command.timeoutSeconds } : {}),
      },
      this.#hostedClosing.signal,
    );
    // A disconnected agent must not receive the output of a command already sent.
    await this.#readmitCommandActor(actor, ownerId, command);
    if (
      result.hostedAppId !== app.hosted.deploymentId ||
      result.operationId !== operationId ||
      result.releaseId !== command.expectedReleaseId
    )
      throw notFound();
    const { releaseId, exitCode, stdout, stderr, truncated } = result;
    return { type: command.type, releaseId, exitCode, stdout, stderr, truncated };
  }

  /** A fresh, scoped read. A preview never registers, uploads, or alters the active version. */
  async inspect(
    actor: HostingActor,
    command: HostedInspectCommand,
  ): Promise<Extract<PluginCommandResult, { type: "plugins.hosted.inspect" }>> {
    const ownerId = accessOwner(actor);
    await this.#readmitCommandActor(actor, ownerId, command);
    const app = await this.#plugin(ownerId, parseAppId(command.pluginId));
    const result: Extract<PluginCommandResult, { type: "plugins.hosted.inspect" }> = {
      type: command.type,
      hosted: null,
      shared: false,
    };
    if (command.previewVersion !== undefined) {
      // Preview-only requests also work offline. Never report cached access as confirmed.
      if (app.hosted && !command.logs && !command.operationId) result.shared = null;
      const { source, archive } = await this.#pinHostedSource(
        actor,
        command,
        ownerId,
        app,
        command.previewVersion,
      );
      result.preview = {
        version: source.version,
        kind: source.kind,
        sourceSha256: source.archiveSha256,
        archiveBytes: archive.byteLength,
      };
    }
    if (
      command.operationId ||
      (app.hosted && (command.logs || command.previewVersion === undefined))
    ) {
      const client = this.#options.hostedApps;
      if (command.operationId) {
        const id = command.operationId;
        const deadline = Date.now() + (command.waitMs ?? 0);
        for (;;) {
          const status = await client.operation(app.id, id);
          result.operation = {
            id,
            state: status?.state ?? "unknown",
            terminal: status?.terminal ?? false,
            ...(status?.previewOnly ? { previewOnly: true } : {}),
            live: status?.live ?? false,
            ...(status?.failure ? { message: status.failure.message } : {}),
          };
          if (status?.terminal || Date.now() >= deadline) break;
          await sleep(Math.min(750, deadline - Date.now()), undefined, {
            signal: this.#hostedClosing.signal,
          });
          await this.#readmitCommandActor(actor, ownerId, command);
        }
      }
      const summary = await client.get(app.id).catch((error: unknown) => {
        if (error instanceof OpensteerError && error.code === "not_found") return null;
        throw error;
      });
      if (summary) {
        if (app.hosted && summary.hostedAppId !== app.hosted.deploymentId) throw notFound();
        result.hosted = hostedView(hostedRecord(summary), summary.releases);
        result.shared = summary.access.length > 0;
        if (summary.live?.operationId) result.liveOperationId = summary.live.operationId;
        const pending = summary.operation?.operationId ?? app.hosted?.operation?.operationId;
        if (
          pending &&
          pending !== result.liveOperationId &&
          !(result.operation?.id === pending && result.operation.terminal)
        )
          result.pendingOperationId = pending;
        if (command.logs) {
          const report = await client.logs(app.id);
          if (
            report.hostedAppId !== summary.hostedAppId ||
            (report.releaseId !== summary.releases?.current?.id && report.releaseId != null)
          )
            throw new OpensteerError({
              code: "conflict",
              message: "The release changed during inspection. Inspect it again.",
            });
          result.diagnostics = {
            health: report.health ?? "unknown",
            logs: report.logs.slice(-8192),
            truncated: report.truncated || report.logs.length > 8192,
          };
        }
      }
    }
    await this.#readmitCommandActor(actor, ownerId, command);
    return result;
  }

  /** Fetches recent runtime logs/events for a cloud-hosted server app (owner only). */
  async logs(ownerId: UserId, pluginId: string): Promise<Omit<AppHostedLogsResult, "appId">> {
    const app = await this.#plugin(ownerId, parseAppId(pluginId));
    if (!app.hosted) {
      throw new OpensteerError({
        code: "not_found",
        message: "This app is not hosted in the cloud.",
      });
    }
    const result = await this.#options.hostedApps.logs(app.id);
    return {
      deploymentId: AppHostedDeploymentIdSchema.parse(result.hostedAppId),
      logs: result.logs,
      truncated: result.truncated,
    };
  }

  async #readmitCommandActor(
    actor: HostingActor,
    ownerId: UserId,
    command: Command,
  ): Promise<string | undefined> {
    if (actor.kind !== "agent") return;
    const admission = await admitCommand(this.#database, {
      ownerUserId: ownerId,
      subject: actor.authority.subject,
      command,
    });
    if (admission.answer !== "now") {
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "conflict",
          reason: "asks-person",
          message: "This needs the person in Opensteer.",
        }),
      );
    }
    return admission.ownStopId;
  }

  async #replayAccessCommand<Result>(identity: CommandIdentity): Promise<Result | undefined> {
    try {
      const replay = await replayAdministrationCommand(this.#database, identity);
      return replay?.result as Result | undefined;
    } catch (error) {
      throw error instanceof OpensteerError ? raisedBeforeEffect(error) : error;
    }
  }

  /**
   * Who other than the person may open the page, and the plugin's cloud copy, as the person's own
   * detail shows them. Only a page the Home's gateway or a server serves can be shared. A cloud
   * copy keeps the links it has whatever the active version's page is, so the person always sees
   * every link that works; with no such link, `share` is null for any other page source. Links
   * are a capability: only the person's reads carry them.
   */
  async detail(
    ownerId: UserId,
    plugin: Pick<PluginRecord, "id" | "hosted"> & { readonly pageSource: PluginPageSource },
    options?: { readonly refreshCloud?: boolean },
  ): Promise<{ share: AppAccessView | null; hosted: AppHostedView | null }> {
    const pluginId = parseAppId(plugin.id);
    const shareable = isShareablePage(plugin.pageSource);
    const linked = shareable || Boolean(plugin.hosted);
    const [records, hostedBlocker] = await Promise.all([
      linked ? this.#hosting.access(ownerId, [pluginId]) : [],
      linked ? this.#options.hostedApps.blocker() : null,
    ]);
    const hostedAvailable = linked && hostedBlocker === null;
    let entries = records.flatMap((entry) =>
      entry.externalLink
        ? [
            {
              accessId: entry.id,
              kind: entry.kind,
              link: entry.externalLink,
              createdAt: entry.createdAt.toISOString(),
              grantedBy: grantor(entry.grantedBy),
              lastUsedAt: entry.lastUsedAt?.toISOString() ?? null,
              expiresAt: entry.expiresAt?.toISOString() ?? null,
            },
          ]
        : [],
    );
    let hosted = plugin.hosted;
    let releases: HostedAppSummary["releases"];
    if (options?.refreshCloud && hostedAvailable && hosted && !hosted.operation) {
      const remote = await this.#options.hostedApps
        .get(pluginId, AbortSignal.timeout(2_000))
        .catch(() => null);
      if (remote?.hostedAppId === hosted.deploymentId) {
        const byId = new Map(remote.access.map((entry) => [entry.accessId, entry]));
        entries = entries.flatMap((entry) => {
          const current = byId.get(entry.accessId);
          return current ? [{ ...entry, lastUsedAt: current.lastUsedAt }] : [];
        });
        hosted = hostedRecord(remote);
        releases = remote.releases;
      }
    }
    return {
      share:
        shareable || entries.length
          ? {
              available: shareable && Boolean(hosted),
              hostedAvailable,
              ...(hostedBlocker ? { hostedBlocker } : {}),
              entries,
            }
          : null,
      hosted: hosted ? hostedView(hosted, releases) : null,
    };
  }

  /**
   * The plugin with an active version, or the one refusal an ungranted or absent one reads as.
   * `shareable` asks for a page that can be shared; `linked` also takes a plugin whose cloud copy
   * may still hold links, which are the person's to end whatever its page is now.
   */
  async #plugin(
    ownerId: UserId,
    pluginId: string,
    page: "any" | "shareable" | "linked" = "any",
    version?: number,
  ): Promise<HostedPlugin> {
    const record = await this.#plugins.get(ownerId, pluginId, version);
    if (
      !record?.version ||
      record.deleting ||
      (page !== "any" &&
        !isShareablePage(record.version.pageSource) &&
        !(page === "linked" && record.hosted))
    )
      throw notFound();
    return record as HostedPlugin;
  }

  /**
   * Ends viewing: of these access entries' visitors, or with none named of the whole plugin (a
   * removal, or a version whose page is no longer shared).
   */
  endVisits(pluginId: string, accessIds?: readonly string[]): void {
    for (const listener of this.#revocations) listener(parseAppId(pluginId), accessIds);
  }

  /**
   * A removed plugin's cloud copy is owed a removal, which is retried until the cloud confirms.
   * A copy the cloud did not confirm gone may still serve its links: the removal reads unknown,
   * the plugin stays hidden, and the sweep finishes it once the cloud answers.
   */
  async removed(pluginId: string): Promise<void> {
    const appId = parseAppId(pluginId);
    const copied =
      (await this.#hosting.hasHostedDeployment(appId)) ||
      Boolean(await openHostedAttempt(this.#database, appId));
    this.#abortHostedJob(appId);
    await this.#hosting.queueHostedCleanup(pluginId);
    await this.drainCleanups();
    // A publish that held the plugin may have registered it again meanwhile: once it lets go,
    // what it left is removed too.
    await this.#locks.run(appId, () => this.drainCleanups());
    if (!copied) return;
    if ((await this.#hosting.pendingHostedCleanup(appId)) === null) return;
    this.#scheduleHostedCleanupRetry();
    throw outcomeUnknown(
      "Opensteer could not confirm this plugin's cloud copy was removed. The plugin is hidden, and its removal finishes once the cloud answers.",
    );
  }

  /**
   * Brings every shared app's links to its active version: a new version publishes on its own,
   * one at a time per app, the newest once the one in flight settles. Calls coalesce; a failed
   * version stays failed until the next version or the person's retry. A Home that cannot
   * publish now (signed out, cloud away) looks again in a while.
   */
  followShared(): void {
    if (this.#hostedClosing.signal.aborted) return;
    if (this.#following) {
      this.#followAgain = true;
      return;
    }
    this.#following = this.#followOnce()
      .catch(() => undefined)
      .finally(() => {
        this.#following = null;
        if (this.#followAgain) {
          this.#followAgain = false;
          this.followShared();
        }
      });
  }

  /** Settles once no follow pass runs or is owed: for tests and an orderly close. */
  async followed(): Promise<void> {
    while (this.#following) await this.#following;
  }

  async #followOnce(): Promise<void> {
    const behind = await this.#hosting.listSharedBehind();
    if (!behind.length) return;
    // The lease keeper or the end of a move wakes this pass again.
    await assertHomeMayStartWork(this.#database);
    // A Home that cannot publish now (signed out, cloud away) looks again in a while.
    if (await this.#options.hostedApps.blocker()) return this.#followLater();
    for (const { ownerId, pluginId } of behind) {
      if (this.#hostedClosing.signal.aborted) return;
      const appId = parseAppId(pluginId);
      await this.#locks
        .run(appId, async (release) => {
          const app = await this.#plugin(ownerId, appId, "shareable").catch(() => null);
          const hosted = app?.hosted;
          if (!app?.shared || !hosted || hosted.operation) return;
          const version = app.version.version;
          if (hosted.live?.sourceVersion === version || hosted.failure?.sourceVersion === version)
            return;
          if (await openHostedAttempt(this.#database, appId)) return;
          const held = this.#followHeld.get(appId);
          if (held?.version === version && held.until > Date.now())
            return this.#followLater(held.until);
          await this.#deployLocked(
            { kind: "person", ownerId },
            {
              type: "plugins.hosted.deploy",
              pluginId: appId,
              idempotencyKey: `follow:${randomUUID()}`,
              version,
              ...retainedRelease(
                (await this.#options.hostedApps.get(appId).catch(() => null))?.releases,
                version,
              ),
            },
            release,
          ).then(
            () => this.#followHeld.delete(appId),
            (error: unknown) => {
              // Refused or lost before it shipped: this version waits rather than retrying at
              // once, which the refusal's own change notice would otherwise start.
              this.#followHeld.set(appId, { version, until: Date.now() + followCooldownMs });
              this.#followLater();
              throw error;
            },
          );
        })
        // One app's refusal never holds back the others.
        .catch(() => undefined);
    }
  }

  /**
   * One later pass, by `at`, for an app held back or a Home that could not publish. The earliest
   * one owed wins; a pass that still finds an app held owes the next.
   */
  #followLater(at = Date.now() + followCooldownMs): void {
    if (this.#hostedClosing.signal.aborted) return;
    if (this.#followRetryTimer && this.#followRetryAt <= at) return;
    clearTimeout(this.#followRetryTimer);
    this.#followRetryAt = at;
    this.#followRetryTimer = setTimeout(
      () => {
        this.#followRetryTimer = undefined;
        this.followShared();
      },
      Math.max(0, at - Date.now()),
    );
    this.#followRetryTimer.unref?.();
  }

  async drainCleanups(): Promise<void> {
    if (this.#options.restorePending?.()) return;
    for (const pending of await this.#hosting.listPendingHostedCleanups()) {
      const appId = parseAppId(pending);
      try {
        const mark = await this.#hosting.pendingHostedCleanup(appId);
        const attempt = await openHostedAttempt(this.#database, appId);
        await this.#endHosted(null, appId, attempt);
        await this.#hosting.completePendingHostedCleanup(appId, mark);
      } catch {
        // Leave queued for the next sweep/reconnect/delete retry.
      }
    }
  }

  /** Ending viewing: of the whole plugin, or of the visitors of these entries. */
  onRevoked(listener: (pluginId: AppId, accessIds?: readonly string[]) => void): () => void {
    this.#revocations.add(listener);
    return () => this.#revocations.delete(listener);
  }
}

/**
 * Who changes an access list, as the command ledger records it: the person's session, or the
 * agent's identity the door made (rechecked where the store writes).
 */
function accessIdentity(
  actor: HostingActor,
  command: AccessCommand<"plugins.share.grant" | "plugins.share.revoke">,
): { ownerId: UserId; identity: CommandIdentity } {
  if (actor.kind === "agent")
    return { ownerId: actor.authority.caller.userId, identity: actor.authority.identity };
  const { type, idempotencyKey, ...request } = command;
  return {
    ownerId: actor.ownerId,
    identity: {
      requestedBy: actor.ownerId,
      idempotencyKey,
      type,
      request,
      authoritySource: { kind: "user-session", userId: actor.ownerId },
    },
  };
}

/**
 * The cloud's retained release of `version`, to start again instead of building: waking an
 * archived copy, or a rollback to the version before, ships its exact image and keeps its disk.
 */
/** How long a shared app's version waits after its follow publish could not go out. */
const followCooldownMs = 60_000;

function retainedRelease(releases: HostedAppSummary["releases"], version: number) {
  const current = releases?.current;
  const release = [current, releases?.previous].find((each) => each?.sourceVersion === version);
  return current && release ? { reuse: { id: release.id, expectedCurrentId: current.id } } : {};
}

/**
 * The app's copy of its cloud record. While the Host itself packages and uploads, its own stage
 * stands in for the cloud's, and a new deploy hides the last one's failure.
 */
function hostedRecord(
  summary: HostedAppSummary,
  local: {
    readonly operation?: PluginHostedRecord["operation"] | undefined;
    readonly failure?: PluginHostedRecord["failure"] | undefined;
  } = {},
): PluginHostedRecord {
  const operation =
    local.operation !== undefined
      ? local.operation
      : summary.operation && {
          stage: summary.operation.stage,
          sourceVersion: summary.operation.sourceVersion,
          startedAt: new Date(summary.operation.startedAt),
          cancelling: summary.operation.cancelling === true,
          operationId: summary.operation.operationId ?? null,
          sourceSha256: summary.operation.sourceSha256 ?? null,
        };
  const failure =
    local.failure !== undefined
      ? local.failure
      : local.operation
        ? null
        : summary.failure && {
            stage: summary.failure.stage,
            sourceVersion: summary.failure.sourceVersion,
            message: summary.failure.message,
            at: new Date(summary.failure.at),
            sourceSha256: summary.failure.sourceSha256 ?? null,
          };
  return {
    deploymentId: AppHostedDeploymentIdSchema.parse(summary.hostedAppId),
    url: summary.url,
    kind: summary.kind,
    status: summary.status,
    live: summary.live && {
      sourceVersion: summary.live.sourceVersion,
      deployedAt: new Date(summary.live.deployedAt),
      sourceSha256: summary.live.sourceSha256 ?? null,
    },
    operation,
    failure,
    persistentData: summary.persistentData,
    envKeys: [...summary.envKeys],
    unsharedAt: summary.unsharedAt ? new Date(summary.unsharedAt) : null,
    cleanupAt: summary.cleanupAt ? new Date(summary.cleanupAt) : null,
    archivedAt: summary.archivedAt ? new Date(summary.archivedAt) : null,
    updatedAt: new Date(summary.updatedAt),
  };
}

function hostedView(
  hosted: PluginHostedRecord,
  releases?: HostedAppSummary["releases"],
): AppHostedView {
  return {
    ...(releases ? { releases } : {}),
    deploymentId: hosted.deploymentId,
    url: hosted.url,
    ...(hosted.kind ? { kind: hosted.kind } : {}),
    ...(hosted.status ? { status: hosted.status } : {}),
    live: hosted.live && {
      sourceVersion: hosted.live.sourceVersion,
      deployedAt: hosted.live.deployedAt.toISOString(),
    },
    operation: hosted.operation && {
      stage: hosted.operation.stage,
      sourceVersion: hosted.operation.sourceVersion,
      startedAt: hosted.operation.startedAt.toISOString(),
      ...(hosted.operation.cancelling ? { cancelling: true } : {}),
    },
    failure: hosted.failure && {
      stage: hosted.failure.stage,
      sourceVersion: hosted.failure.sourceVersion,
      message: hosted.failure.message.slice(-hostedAppMaxFailureMessageBytes),
      at: hosted.failure.at.toISOString(),
    },
    persistentData: hosted.persistentData,
    envKeys: [...hosted.envKeys],
    ...(hosted.unsharedAt !== undefined
      ? { unsharedAt: hosted.unsharedAt?.toISOString() ?? null }
      : {}),
    ...(hosted.cleanupAt !== undefined
      ? { cleanupAt: hosted.cleanupAt?.toISOString() ?? null }
      : {}),
    ...(hosted.archivedAt !== undefined
      ? { archivedAt: hosted.archivedAt?.toISOString() ?? null }
      : {}),
    updatedAt: hosted.updatedAt.toISOString(),
  };
}

const hostedFollowIntervalMs = 1_500;
const hostedFollowMaxIntervalMs = 15_000;

/**
 * Who granted an entry, in the person's words, from the ledger's record of its sender. A
 * connected agent's grant is always the person's approval of its ask, so it reads as the person.
 */
function grantor(source: Readonly<Record<string, unknown>>): AppAccessGrantor {
  if (source.kind !== "mcp") return { kind: "person" };
  return source.callerKind === "program" ? { kind: "automation" } : { kind: "your-own-agent" };
}

interface HostedInterruption {
  readonly stage: AppHostedStage;
  readonly message: string;
}
/** Recorded as the version's failure, which keeps a shared link from publishing it on its own. */
const cancelledWords = "Cancelled before it finished. Publish it again when you want it live.";
const interruptedBeforeArrival: HostedInterruption = {
  stage: "uploading",
  message: "Interrupted before it finished. Try again.",
};

function failureWords(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    -hostedAppMaxFailureMessageBytes,
  );
}

function accessOwner(actor: HostingActor): UserId {
  return actor.kind === "person" ? actor.ownerId : actor.authority.caller.userId;
}

function folderInAgentHome(agentHome: ComputerFolder, folder: ComputerFolder): boolean {
  try {
    serverFolderRelativeSegments(agentHome, folder);
    return true;
  } catch {
    return false;
  }
}

// Apply the same boundary to fresh folders and stored package snapshots. A server's
// working data and credential files are never seed material for a cloud release.
function publishable(path: string, kind: AppHostedKind): boolean {
  return (
    !shouldExcludeHostedAppPath(path) &&
    !(kind === "server" && /^data(?:\/|$)/iu.test(path)) &&
    !/(?:^|\/)(?:\.npmrc|\.netrc|\.pypirc|\.aws|\.ssh|\.gnupg|id_rsa|id_ed25519)(?:\/|$)|\.(?:pem|key|p12|pfx|sqlite3?|db)(?:-wal|-shm|-journal)?$/iu.test(
      path,
    )
  );
}

/** The same caller and key identify a retry of the same publish. */
function hostedOperationId(
  ownerId: UserId,
  appId: AppId,
  actor: HostingActor,
  command: HostedDeployCommand | Command<"plugins.hosted.exec">,
): string {
  const asker =
    actor.kind === "person" ? { kind: "person" } : actor.authority.identity.authoritySource;
  const hex = createHash("sha256")
    .update(
      JSON.stringify([
        "hosted-operation",
        ownerId,
        appId,
        command.type,
        asker,
        command.idempotencyKey,
      ]),
    )
    .digest("hex");
  // An RFC 9562 version 8 UUID: custom bits, with the version and variant set.
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `${((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

function namedAnotherVersion(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: "This publish already named another version. Start a new publish instead.",
  });
}

function publishInProgress(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message:
      "A cloud publish is already in progress. Cancel it or wait for it to finish before making another change.",
  });
}

function notFound(): OpensteerError {
  return raisedBeforeEffect(hiddenTarget(commandNotFoundMessage, "not_found"));
}

const unavailable = () => hiddenTarget("App content is unavailable", "not_found");

function outcomeUnknown(message: string): OpensteerError {
  return new OpensteerError({ code: "conflict", reason: "outcome_unknown", message });
}

function parseAppId(pluginId: string): AppId {
  const parsed = AppIdSchema.safeParse(pluginId);
  if (!parsed.success) throw notFound();
  return parsed.data;
}
