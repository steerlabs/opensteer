import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  appBundleMaxBytes,
  OpensteerError,
  raisedBeforeEffect,
  type ThreadId,
} from "@opensteer/core";
import {
  administrationCommand,
  holdConnections,
  personalDeploymentOwner,
  replayAdministrationCommand,
  requirePersonalOwner,
  subjectAgentConnectionId,
  type AuthoritySubject,
  type CommandIdentity,
  type DatabaseSchema,
  type UiUpdateCause,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import {
  hostApiVersion,
  interfaceEpoch,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import {
  UiBuildFileSchema,
  UiBuildIdSchema,
  UiBuildStampSchema,
  uiBuildAuthorLabelMax,
  uiBuildMaximumBytes,
  uiBuildMaximumFiles,
  uiBuildStampPath,
  type UiBuild,
  type UiBuildFile,
  type UiBuildManifest,
  type UiPlatform,
  type UiState,
} from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import { forEachBoundedResponseChunk } from "@opensteer/shared/boundedJson";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import { sql, type Kysely, type Selectable } from "kysely";
import {
  mobileExportProblem,
  type ActiveMobileUiBuild,
  type MobileUiBuildSource,
} from "./expo-updates.js";
import { staticBundleFiles } from "../threads/static-bundle-files.js";
import type { Actor } from "../commands/actor.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import { staticContentType } from "../server/static-distribution.js";
import type { AgentHomeFiles } from "../threads/agent-home-files.js";
import { PhoneRuntimes } from "./phone-runtimes.js";
import { hostSourceRevision } from "./source-revision.js";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";
import {
  behind,
  lineageUpdate,
  served,
  updateCause,
  updateTaskMessage,
  updateTaskTitle,
  type StartUiUpdateTask,
  type UiRelease,
  type UiUpdateRow,
} from "./ui-updates.js";

export type UiCommand = Command<"ui.publish" | "ui.activate" | "ui.update">;
type BuildRow = Selectable<DatabaseSchema["uiBuilds"]>;
/** A build as staged, before the transaction that records it knows the connections behind it. */
type StagedBuild = Omit<
  BuildRow,
  "publisherConnectionId" | "activatorConnectionId" | "carriedConnectionIds"
>;
type WebBuild = { readonly files: ReadonlyMap<string, UiBuildFile> };
type StoredManifest = { manifest: UiBuildManifest; byPath: ReadonlyMap<string, UiBuildFile> };
/**
 * The connections a build an update publishes keeps: those behind the build it replaces, and the
 * agents that asked for the update and are still connected.
 */
type Carried = Pick<
  UiUpdateRow,
  | "publisherConnectionId"
  | "activatorConnectionId"
  | "carriedConnectionIds"
  | "requesterConnectionIds"
>;
/** The connection behind a command (null: the person's own), and those an update carries. */
type BuildConnections = (
  tx: Kysely<DatabaseSchema>,
) => Promise<{ own: string | null; carried: Carried | null }>;

const retainedBuilds = 10;
/** As for an app bundle: a minute to list the files, and a minute per app bundle's worth of bytes. */
const stagingStepMs = 60_000;
const stagingTimeoutMs = (sizeBytes: number) =>
  stagingStepMs * Math.max(1, Math.ceil(sizeBytes / appBundleMaxBytes));
/** What `expo export` writes beside the bundles, and the app config the agent exports with it. */
const mobileExportFiles = ["metadata.json", "expoConfig.json"];
const invalid = (message: string) => new OpensteerError({ code: "bad_request", message });
const notFound = () =>
  new OpensteerError({ code: "not_found", message: "That item is unavailable." });
/**
 * Refusals that clear by themselves, after which the update starts: no AI account, the Home's
 * computer not connected, Agent home not ready. Any other refusal is recorded on the update.
 */
const clearingCodes = new Set(["conflict", "folder_unavailable"]);
const waits = (error: unknown): error is OpensteerError =>
  error instanceof OpensteerError && clearingCodes.has(error.code);
const refusedForGood = (error: unknown): error is OpensteerError =>
  error instanceof OpensteerError && !error.retryable && !clearingCodes.has(error.code);
const unique = (ids: readonly (string | null)[]) =>
  [...new Set(ids.filter((id): id is string => id !== null))].sort();

export class UiBuildService {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #directory: string;
  readonly #files: Pick<AgentHomeFiles, "list" | "download">;
  readonly #mutations = new MutationQueue();
  /** Partial files a publication is still staging, which collection leaves alone. */
  readonly #staging = new Set<string>();
  #manifests = new Map<string, StoredManifest>();
  #web: Promise<{ active: WebBuild | null; kept: WebBuild[] }> | undefined;
  #mobile: Promise<ActiveMobileUiBuild | null> | undefined;
  readonly #phones: PhoneRuntimes;
  readonly #release: UiRelease;
  readonly #startTask: StartUiUpdateTask | undefined;
  readonly #updates: DeadlineDrain;
  /** An update is recorded but could not start yet: the next wake tries it again. */
  #waiting = false;

  constructor(options: {
    database: Kysely<DatabaseSchema>;
    dataDirectory: string;
    files: Pick<AgentHomeFiles, "list" | "download">;
    /** Starts an update's task; without it, updates are recorded and wait. */
    startTask?: StartUiUpdateTask;
    onError?: (error: unknown) => void;
    /** The shipped release unless a test names another. */
    release?: UiRelease;
  }) {
    this.#database = options.database;
    this.#directory = join(options.dataDirectory, "ui-builds");
    this.#files = options.files;
    this.#release = options.release ?? {
      hostApiVersion,
      minimumHostApiVersion,
      interfaceEpoch,
      sourceRevision: hostSourceRevision(),
    };
    this.#startTask = options.startTask;
    this.#phones = new PhoneRuntimes(this.#directory);
    const onError = options.onError ?? ((error) => console.warn("Interface update failed", error));
    this.#updates = new DeadlineDrain({
      drain: async () => ((await this.#reconcileUpdates(onError)) ? retryWithBackoff : null),
      onError,
    });
  }

  async get(owner: Actor["userId"]): Promise<UiState> {
    await requirePersonalOwner(this.#database, owner);
    const [rows, tasks] = await Promise.all([
      this.#builds(),
      // The latest update task of each active build that is still listed.
      this.#database
        .selectFrom("uiUpdates")
        .innerJoin("uiBuilds", "uiBuilds.buildId", "uiUpdates.buildId")
        .innerJoin("threads", "threads.id", "uiUpdates.threadId")
        .select(["uiUpdates.platform", "uiUpdates.threadId"])
        .where("uiBuilds.active", "=", true)
        .where("threads.removedAt", "is", null)
        .orderBy("uiUpdates.createdAt", "desc")
        .execute(),
    ]);
    const platforms: UiState["platforms"] = {
      web: { active: null, builds: [] },
      mobile: { active: null, builds: [] },
    };
    for (const row of rows) {
      const build = this.#view(row);
      platforms[row.platform].builds.push(build);
      if (row.active) platforms[row.platform].active = build;
    }
    for (const task of tasks.toReversed())
      if (task.threadId) platforms[task.platform].updateTaskId = task.threadId;
    const phones = await this.#phones.read();
    if (phones.ios || phones.android) platforms.mobile.phoneRuntimeVersions = phones;
    return {
      sourceRevision: this.#release.sourceRevision,
      hostApiVersion: this.#release.hostApiVersion,
      platforms,
    };
  }

  web() {
    this.#web ??= this.#builds("web")
      .then((rows) => {
        const kept: WebBuild[] = [];
        let active: WebBuild | null = null;
        for (const row of rows) {
          if (!served(row, this.#release)) continue;
          const build = { files: new Map(row.files.map((file) => [file.path, file])) };
          kept.push(build);
          if (row.active) active = build;
        }
        return { active, kept };
      })
      .catch((error: unknown) => {
        this.#web = undefined;
        throw error;
      });
    return this.#web;
  }

  async manifest(owner: Actor["userId"], buildId: string): Promise<UiBuildManifest> {
    return (await this.#storedManifest(owner, buildId)).manifest;
  }

  async file(
    owner: Actor["userId"],
    buildId: string,
    path: string,
  ): Promise<UiBuildFile | undefined> {
    return (await this.#storedManifest(owner, buildId)).byPath.get(path);
  }

  async #storedManifest(owner: Actor["userId"], buildId: string): Promise<StoredManifest> {
    await requirePersonalOwner(this.#database, owner);
    if (!UiBuildIdSchema.safeParse(buildId).success) throw notFound();
    const cache = this.#manifests;
    const found = cache.get(buildId);
    if (found) return found;
    const row = await this.#database
      .selectFrom("uiBuilds")
      .select(["buildId", "platform", "files"])
      .where("buildId", "=", buildId)
      .executeTakeFirst();
    if (!row) throw notFound();
    const stored = { manifest: row, byPath: new Map(row.files.map((file) => [file.path, file])) };
    cache.set(buildId, stored);
    return stored;
  }

  blobPath(sha256: string): string {
    return join(this.#directory, sha256);
  }

  /**
   * What the phone's updater serves: the active mobile build while this Home accepts it. The
   * update routes admit only the owner before asking.
   */
  mobileUpdates(): MobileUiBuildSource {
    return {
      // Read once per activation, as `web()` is: a phone asks for a manifest and every asset.
      active: () => {
        this.#mobile ??= this.#database
          .selectFrom("uiBuilds")
          .select(["buildId", "createdAt", "runtimeVersions", "files", "hostApiVersion", "epoch"])
          .where("platform", "=", "mobile")
          .where("active", "=", true)
          .executeTakeFirst()
          .then((row) => {
            if (!row || !served(row, this.#release)) return null;
            const { ios, android } = row.runtimeVersions ?? {};
            return {
              buildId: row.buildId,
              createdAt: row.createdAt.toISOString(),
              runtimeVersions: { ...(ios ? { ios } : {}), ...(android ? { android } : {}) },
              files: new Map(row.files.map((file) => [file.path, file])),
            };
          })
          .catch((error: unknown) => {
            this.#mobile = undefined;
            throw error;
          });
        return this.#mobile;
      },
      open: (file) => createReadStream(this.blobPath(file.sha256)),
      // What phones run is one of the facts the Home updates an interface for: look again.
      sawRuntime: (platform, runtimeVersion) =>
        void this.#phones.saw(platform, runtimeVersion).then(() => this.#updates.wake()),
    };
  }

  async command(
    actor: Actor,
    command: UiCommand,
    authority: CommandAuthority | null,
    signal?: AbortSignal,
  ) {
    const { type, idempotencyKey, ...request } = command;
    const identity: CommandIdentity = authority?.identity ?? {
      type,
      requestedBy: actor.userId,
      idempotencyKey,
      request,
      authoritySource: { kind: "person" },
      ...(actor.kind === "person" && actor.proposal?.readmit
        ? { admit: actor.proposal.readmit }
        : {}),
    };
    // An interface acts with the person's session, so the connection behind one is recorded:
    // its Disconnect puts the stock interface back. That is the agent the door admitted, or the
    // agent whose ask the person approved. Read after admission, in the same transaction.
    const subject =
      authority?.subject ?? (actor.kind === "person" ? actor.proposal?.subject : undefined);
    if (command.type === "ui.update") return this.#requestUpdate(actor, command, identity, subject);
    const { held, admit } = this.#carry(actor.userId, subject, command.platform, identity);
    const connection: BuildConnections = async (tx) => ({
      own: subject ? await subjectAgentConnectionId(tx, subject) : null,
      carried: held(),
    });
    if (command.type === "ui.activate")
      return this.#mutations.run(() => this.#activate(actor, command, admit, connection));
    return this.#publish(actor, command, admit, connection, signal);
  }

  /**
   * A build a Run in an update's task, or in a task it descends from, publishes or activates keeps
   * every connection behind the build it replaces and of the agents that asked for the update: an
   * update never makes an agent's interface the person's, and each of those Disconnects still
   * reverts it. Their rows are held as the command is admitted, before the Run's own. An ended one
   * behind the replaced build refuses: its Disconnect already put the stock interface back. An
   * ended one that only asked is left out: the update is the Home's work, and still publishes.
   */
  #carry(
    owner: Actor["userId"],
    subject: AuthoritySubject | undefined,
    platform: UiPlatform,
    identity: CommandIdentity,
  ) {
    let carried: Carried | null = null;
    // Only a Run can work on an update: anyone else's command is admitted as it was.
    if (subject?.kind !== "binding" || !subject.bindingId.startsWith("run:"))
      return { held: () => null, admit: identity };
    const admit: CommandIdentity = {
      ...identity,
      admit: async (tx) => {
        carried = null;
        const update = await lineageUpdate(tx, subject, platform);
        if (update) {
          const replaced = unique([
            update.publisherConnectionId,
            update.activatorConnectionId,
            ...update.carriedConnectionIds,
          ]);
          const ended = await holdConnections(tx, owner, [
            ...replaced,
            ...update.requesterConnectionIds,
          ]);
          if (replaced.some((id) => ended.has(id)))
            throw raisedBeforeEffect(
              new OpensteerError({
                code: "conflict",
                reason: "interface-connection-ended",
                message:
                  "An agent behind the interface this task updates was disconnected, so the interface is not updated.",
              }),
            );
          carried = {
            ...update,
            requesterConnectionIds: update.requesterConnectionIds.filter((id) => !ended.has(id)),
          };
        }
        await identity.admit?.(tx);
      },
    };
    return { held: () => carried as Carried | null, admit };
  }

  async #activate(
    actor: Actor,
    command: Command<"ui.activate">,
    identity: CommandIdentity,
    connection: BuildConnections,
  ) {
    const result = await this.#commit(identity, async (tx) => {
      await requirePersonalOwner(tx, actor.userId);
      const { own, carried } = await connection(tx);
      const activator = carried ? carried.activatorConnectionId : own;
      const { platform, buildId } = command;
      await this.#lockPlatform(tx, platform);
      const row =
        buildId === null
          ? null
          : await tx
              .selectFrom("uiBuilds")
              .selectAll()
              .where("platform", "=", platform)
              .where("buildId", "=", buildId)
              .executeTakeFirst();
      if (row === undefined) throw notFound();
      if (row && !served(row, this.#release))
        throw invalid(
          "That build was made for an interface epoch or Opensteer API this Home does not serve. Rebuild it with the repository's own build and publish it again.",
        );
      await this.#setActive(tx, platform, buildId, activator);
      // An update that makes a kept build active keeps every connection behind the one it replaces.
      if (row && carried)
        await tx
          .updateTable("uiBuilds")
          .set({
            carriedConnectionIds: unique([
              ...row.carriedConnectionIds,
              carried.publisherConnectionId,
              ...carried.carriedConnectionIds,
              ...carried.requesterConnectionIds,
            ]),
          })
          .where("buildId", "=", row.buildId)
          .execute();
      await this.#prune(tx, platform);
      return { type: command.type, platform, active: row ? this.#view(row) : null };
    });
    this.#invalidate();
    this.#updates.wake();
    await this.#cleanBlobs();
    return result;
  }

  /**
   * Files are staged outside the mutation queue, so an activation (the person's way back to the
   * standard interface included) never waits behind a transfer; the queue is taken only to move
   * them into place, commit and collect.
   */
  async #publish(
    actor: Actor,
    command: Command<"ui.publish">,
    identity: CommandIdentity,
    connection: BuildConnections,
    signal: AbortSignal | undefined,
  ) {
    const prior = await replayAdministrationCommand(this.#database, identity);
    if (prior) return prior.result as { type: "ui.publish"; build: UiBuild };
    // Each staged file, by its partial path, until it is moved to its content address.
    const staged = new Map<string, string>();
    const created: string[] = [];
    try {
      const row = await this.#stage(command, author(actor), { staged, created }, signal).catch(
        (error: unknown) => {
          throw raisedBeforeEffect(error instanceof Error ? error : new Error(String(error)));
        },
      );
      // A build is served only as what it was made from: an earlier dist published again is not.
      const release = this.#release;
      if (command.activate !== false && !served(row, release))
        throw raisedBeforeEffect(
          invalid(
            `That build was made for interface epoch ${row.epoch} and Opensteer API ${row.hostApiVersion}, which this Home does not serve (interface epoch ${release.interfaceEpoch}, Opensteer API ${release.minimumHostApiVersion} to ${release.hostApiVersion}). Rebase its source onto the Home's sourceRevision, build it with the repository's own build and publish it again.`,
          ),
        );
      return await this.#mutations.run(async () => {
        try {
          for (const [partial, sha256] of staged) {
            await rename(partial, this.blobPath(sha256));
            staged.delete(partial);
          }
          await syncDirectory(this.#directory);
          const result = await this.#commit(identity, async (tx) => {
            await requirePersonalOwner(tx, actor.userId);
            const { own, carried } = await connection(tx);
            await this.#lockPlatform(tx, row.platform);
            await tx
              .insertInto("uiBuilds")
              .values({
                ...row,
                files: sql<UiBuildFile[]>`${JSON.stringify(row.files)}::jsonb`,
                publisherConnectionId: carried ? carried.publisherConnectionId : own,
                carriedConnectionIds: carried
                  ? unique([...carried.carriedConnectionIds, ...carried.requesterConnectionIds])
                  : [],
              })
              .execute();
            if (command.activate !== false)
              await this.#setActive(
                tx,
                row.platform,
                row.buildId,
                carried ? carried.activatorConnectionId : own,
              );
            await this.#prune(tx, row.platform);
            return { type: command.type, build: this.#view(row) };
          });
          this.#invalidate();
          this.#updates.wake();
          return result;
        } finally {
          await this.#cleanBlobs();
        }
      });
    } finally {
      for (const partial of staged.keys()) await rm(partial, { force: true });
      for (const partial of created) this.#staging.delete(partial);
    }
  }

  /**
   * `ui.update`: an update of the platform's active build, started now. While an update of that
   * build is still at work (its task running or asking, or waiting to start), that task is the
   * answer. A connection that asks is recorded on the update: the build it publishes keeps that
   * connection, whose Disconnect reverts it. Disconnected before then, it is dropped from the
   * update, which still publishes.
   */
  async #requestUpdate(
    actor: Actor,
    command: Command<"ui.update">,
    identity: CommandIdentity,
    subject: AuthoritySubject | undefined,
  ) {
    const { platform } = command;
    const { updateId } = await this.#commit(identity, async (tx) => {
      await requirePersonalOwner(tx, actor.userId);
      const requester = subject ? await subjectAgentConnectionId(tx, subject) : null;
      await this.#lockPlatform(tx, platform);
      const active = await this.#activeRow(tx, platform);
      if (!active)
        throw invalid("The standard interface is active, so there is nothing to update.");
      const working = await tx
        .selectFrom("uiUpdates")
        .leftJoin("threads", "threads.id", "uiUpdates.threadId")
        .select(["uiUpdates.id", "uiUpdates.requesterConnectionIds"])
        .where("uiUpdates.platform", "=", platform)
        .where("uiUpdates.buildId", "=", active.buildId)
        .where((eb) =>
          eb.or([
            eb.and([eb("uiUpdates.threadId", "is", null), eb("uiUpdates.refusal", "is", null)]),
            eb.and([
              eb("threads.removedAt", "is", null),
              eb("threads.doneAt", "is", null),
              eb("threads.status", "in", ["running", "waiting"]),
            ]),
          ]),
        )
        .orderBy("uiUpdates.createdAt", "desc")
        .executeTakeFirst();
      if (!working) return { updateId: (await this.#recordUpdate(tx, active, null, requester))! };
      if (requester && !working.requesterConnectionIds.includes(requester))
        await tx
          .updateTable("uiUpdates")
          .set({ requesterConnectionIds: unique([...working.requesterConnectionIds, requester]) })
          .where("id", "=", working.id)
          .execute();
      return { updateId: working.id };
    });
    const update = await this.#database
      .selectFrom("uiUpdates")
      .selectAll()
      .where("id", "=", updateId)
      .executeTakeFirst();
    const taskId =
      update &&
      (await this.#startUpdate(update).catch((error: unknown) => {
        if (!waits(error)) throw error;
        // It stays recorded, like an update the Home starts, and starts once it can.
        this.#updates.wake();
        throw new OpensteerError({
          code: error.code,
          message: `${error.message} The update starts by itself once it can.`,
        });
      }));
    if (!taskId) throw invalid("The interface to update is no longer active.");
    return { type: command.type, platform, taskId };
  }

  /** Looks for updates to start: at startup, and when something they wait for arrives. */
  wakeUpdates(): void {
    this.#updates.wake();
  }

  /** Wakes the updates only while one waits for the Home: what a Runner or a finished Run brings. */
  updatesMayProceed(): void {
    if (this.#waiting) this.#updates.wake();
  }

  async updatesIdle(): Promise<void> {
    await this.#updates.settled();
  }

  close(): Promise<void> {
    return this.#updates.close();
  }

  /**
   * The one rule, read from state: records the update each platform's active build needs now (a
   * new epoch, a Host API minimum past it, phones on another runtime) and starts every recorded
   * update with no task and no refusal. It runs at startup, when a phone reports, when a build is
   * activated, and when what a waiting update needs arrives. True owes a retry.
   */
  async #reconcileUpdates(onError: (error: unknown) => void): Promise<boolean> {
    // A Home serving only the standard interface, with no update waiting, has nothing to do.
    const work = await this.#database
      .selectFrom("uiBuilds")
      .select("platform")
      .where("active", "=", true)
      .union(
        this.#database
          .selectFrom("uiUpdates")
          .select("platform")
          .where("threadId", "is", null)
          .where("refusal", "is", null),
      )
      .limit(1)
      .executeTakeFirst();
    if (!work) return false;
    const phones = await this.#phones.read();
    for (const platform of ["web", "mobile"] as const)
      await this.#mutations.run(() =>
        commitPersonalMutation(this.#database, async (tx) => {
          await this.#lockPlatform(tx, platform);
          const active = await this.#activeRow(tx, platform);
          const cause = active ? updateCause(active, this.#release, phones) : null;
          if (active && cause) await this.#recordUpdate(tx, active, cause, null);
        }),
      );
    const pending = await this.#database
      .selectFrom("uiUpdates")
      .selectAll()
      .where("threadId", "is", null)
      .where("refusal", "is", null)
      .orderBy("createdAt")
      .execute();
    let retry = false;
    let waiting = false;
    for (const update of pending) {
      try {
        await this.#startUpdate(update);
      } catch (error) {
        if (waits(error)) waiting = true;
        else {
          onError(error);
          // A refusal that will not clear is recorded and not tried again; a failure is.
          retry ||= !refusedForGood(error);
        }
      }
    }
    this.#waiting = waiting;
    return retry;
  }

  /**
   * The update of `active` for `cause` (null: asked for), as a new row, with every connection
   * behind that build and the agent that asked; null when the cause already has one.
   */
  async #recordUpdate(
    tx: Kysely<DatabaseSchema>,
    active: BuildRow,
    cause: UiUpdateCause | null,
    requester: string | null,
  ): Promise<string | null> {
    const id = `uiu_${randomUUID()}`;
    const inserted = await tx
      .insertInto("uiUpdates")
      .values({
        id,
        platform: active.platform,
        cause: cause && sql<UiUpdateCause>`${JSON.stringify(cause)}::jsonb`,
        buildId: active.buildId,
        publisherConnectionId: active.publisherConnectionId,
        activatorConnectionId: active.activatorConnectionId,
        carriedConnectionIds: active.carriedConnectionIds,
        requesterConnectionIds: unique([requester]),
        threadId: null,
        refusal: null,
        createdAt: new Date(),
      })
      .onConflict((conflict) =>
        conflict.columns(["platform", "cause"]).where("cause", "is not", null).doNothing(),
      )
      .returning("id")
      .executeTakeFirst();
    return inserted?.id ?? null;
  }

  /**
   * Starts an update's task, once. A recorded update whose build is no longer the active one is
   * dropped instead, and null: the person chose another interface, or a Disconnect put the stock
   * one back. A refusal that will not clear is recorded on the update before it is thrown.
   */
  async #startUpdate(update: UiUpdateRow): Promise<ThreadId | null> {
    if (update.threadId) return update.threadId;
    const owner = await personalDeploymentOwner(this.#database);
    const build = await this.#activeRow(this.#database, update.platform);
    if (!owner || build?.buildId !== update.buildId) {
      await this.#database
        .deleteFrom("uiUpdates")
        .where("id", "=", update.id)
        .where("threadId", "is", null)
        .execute();
      return null;
    }
    if (!this.#startTask)
      throw new OpensteerError({ code: "conflict", message: "Updates cannot start here." });
    let threadId: ThreadId;
    try {
      threadId = await this.#startTask({
        ownerId: owner,
        updateId: update.id,
        title: updateTaskTitle(update.platform),
        message: updateTaskMessage({
          platform: update.platform,
          cause: update.cause,
          build,
          release: this.#release,
        }),
      });
    } catch (error) {
      if (refusedForGood(error))
        await this.#database
          .updateTable("uiUpdates")
          .set({ refusal: error.message.slice(0, 2_000) })
          .where("id", "=", update.id)
          .where("threadId", "is", null)
          .execute();
      throw error;
    }
    await commitPersonalMutation(this.#database, async (tx, mutation) => {
      await tx
        .updateTable("uiUpdates")
        .set({ threadId })
        .where("id", "=", update.id)
        .where("threadId", "is", null)
        .execute();
      // Settings shows the task updating the interface.
      mutation.bumpResource("settings");
    });
    return threadId;
  }

  #activeRow(tx: Kysely<DatabaseSchema>, platform: UiPlatform) {
    return tx
      .selectFrom("uiBuilds")
      .selectAll()
      .where("platform", "=", platform)
      .where("active", "=", true)
      .executeTakeFirst();
  }

  #view(row: StagedBuild): UiBuild {
    return {
      buildId: row.buildId,
      platform: row.platform,
      createdAt: row.createdAt.toISOString(),
      hostApiVersion: row.hostApiVersion,
      compatible: served(row, this.#release),
      behind: behind(row, this.#release),
      fileCount: row.files.length,
      sizeBytes: row.sizeBytes,
      author: row.author,
      ...(row.runtimeVersions ? { runtimeVersions: row.runtimeVersions } : {}),
    };
  }

  /** One administration command that also tells open clients the Home's settings moved. */
  #commit<Result>(
    identity: CommandIdentity,
    mutate: (tx: Kysely<DatabaseSchema>) => Promise<Result>,
  ): Promise<Result> {
    return commitPersonalMutation(this.#database, (tx, mutation) =>
      administrationCommand(tx, identity, async () => {
        const result = await mutate(tx);
        mutation.bumpResource("settings");
        return result;
      }),
    );
  }

  cleanup() {
    return this.#mutations.run(() => this.#cleanBlobs());
  }

  /** The Home's settings moved (a Disconnect may have put the stock interface back): read again. */
  changed() {
    this.#invalidate();
  }

  #invalidate() {
    this.#web = undefined;
    this.#mobile = undefined;
    this.#manifests = new Map();
  }

  #builds(platform?: UiPlatform) {
    let query = this.#database
      .selectFrom("uiBuilds")
      .selectAll()
      .orderBy("uiBuilds.createdAt", "desc")
      .orderBy("uiBuilds.buildId", "desc");
    if (platform) query = query.where("uiBuilds.platform", "=", platform);
    return query.execute();
  }

  async #stage(
    command: Command<"ui.publish">,
    author: UiBuild["author"],
    into: { readonly staged: Map<string, string>; readonly created: string[] },
    caller: AbortSignal | undefined,
  ): Promise<StagedBuild> {
    const within = (ms: number) =>
      caller ? AbortSignal.any([caller, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
    const { platform } = command;
    const runtimeVersions = platform === "mobile" ? command.runtimeVersions : undefined;
    if (platform === "mobile" && !runtimeVersions)
      throw invalid("Name at least one mobile runtime version");

    const files = await staticBundleFiles(this.#files, command.path, {
      signal: within(stagingStepMs),
      maximumFiles: uiBuildMaximumFiles,
      maximumDepth: 256,
      include(entry, path) {
        if (entry.kind !== "file" && entry.kind !== "directory")
          throw invalid(`Build entries must be regular files or directories: ${path}`);
        if (!UiBuildFileSchema.shape.path.safeParse(path).success)
          throw invalid(`Invalid file path in interface build: ${path}`);
        return true;
      },
    });
    const paths = new Set(files.map((file) => file.relPath));
    if (paths.size !== files.length) throw invalid("Interface build has duplicate file names");
    // The stamp says what the build was made from; the repository's own build writes it.
    if (!paths.has(uiBuildStampPath))
      throw invalid(
        `Interface build must contain ${uiBuildStampPath} at its root: build it with the repository's own build, which writes it, and publish the build as it is.`,
      );
    for (const required of platform === "web" ? ["index.html"] : mobileExportFiles)
      if (!paths.has(required))
        throw invalid(`Interface build must contain ${required} at its root`);
    const sizeBytes = files.reduce((total, file) => total + file.sizeBytes, 0);
    if (sizeBytes > uiBuildMaximumBytes)
      throw invalid("Interface build exceeds the 256 MiB total limit");
    const signal = within(stagingTimeoutMs(sizeBytes));

    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const manifest: UiBuildFile[] = [];
    // The files the Home reads, by path: the build's stamp, and for mobile what `expo export` wrote.
    const read = [uiBuildStampPath, ...(runtimeVersions ? mobileExportFiles : [])];
    const exported = new Map<string, string>();
    // Pipeline a few transfers through the Runner, waiting for them before pruning any blobs.
    for (let offset = 0; offset < files.length; offset += 8) {
      const batch = await Promise.allSettled(
        files.slice(offset, offset + 8).map((file) => this.#stageFile(file, into, signal)),
      );
      for (const result of batch) {
        if (result.status === "rejected") throw result.reason;
        manifest.push(result.value.file);
        if (read.includes(result.value.file.path))
          exported.set(result.value.file.path, result.value.partial);
      }
    }

    if (runtimeVersions) {
      const [metadata, expoConfig] = await Promise.all(
        mobileExportFiles.map((path) => readJson(exported.get(path)!)),
      );
      const problem = mobileExportProblem({ metadata, expoConfig }, paths, runtimeVersions);
      if (problem) throw invalid(problem);
    }
    // What it was made from, as its stamp says.
    const stamp = UiBuildStampSchema.safeParse(await readJson(exported.get(uiBuildStampPath)!));
    if (!stamp.success)
      throw invalid(
        `${uiBuildStampPath} does not say what the build was made from: build it again with the repository's own build`,
      );
    return {
      buildId: `uib_${randomUUID()}`,
      active: false,
      platform,
      createdAt: new Date(),
      hostApiVersion: stamp.data.hostApiVersion,
      epoch: stamp.data.interfaceEpoch,
      sourceRevision: stamp.data.sourceRevision,
      files: manifest,
      sizeBytes,
      author,
      runtimeVersions: runtimeVersions ?? null,
    };
  }

  async #stageFile(
    file: Awaited<ReturnType<typeof staticBundleFiles>>[number],
    into: { readonly staged: Map<string, string>; readonly created: string[] },
    signal: AbortSignal,
  ): Promise<{ file: UiBuildFile; partial: string }> {
    const partial = join(this.#directory, `.partial-${randomUUID()}`);
    this.#staging.add(partial);
    into.created.push(partial);
    into.staged.set(partial, "");
    const handle = await open(partial, "wx", 0o600);
    const hash = createHash("sha256");
    let length: number;
    try {
      const response = await this.#files.download(file.key, signal, "ui-build", file.revision);
      if (!response.ok) {
        await response.body?.cancel();
        throw notFound();
      }
      length = await forEachBoundedResponseChunk(
        response,
        {
          maximumBytes: file.sizeBytes,
          signal,
          sizeError: () => invalid(`File changed while publishing: ${file.relPath}`),
        },
        async (chunk) => {
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.byteLength) {
            offset += (await handle.write(chunk, offset)).bytesWritten;
          }
        },
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (length !== file.sizeBytes) throw invalid(`File changed while publishing: ${file.relPath}`);
    const sha256 = hash.digest("hex");
    into.staged.set(partial, sha256);
    return {
      file: {
        path: file.relPath,
        sha256,
        sizeBytes: length,
        contentType: staticContentType(file.relPath),
      },
      partial,
    };
  }

  async #lockPlatform(tx: Kysely<DatabaseSchema>, platform: UiPlatform) {
    // Activation and pruning can touch the same builds in different orders.
    await tx
      .selectFrom("uiBuilds")
      .select("buildId")
      .where("platform", "=", platform)
      .orderBy("buildId")
      .forNoKeyUpdate()
      .execute();
  }

  async #setActive(
    tx: Kysely<DatabaseSchema>,
    platform: UiPlatform,
    buildId: string | null,
    activator: string | null,
  ) {
    await tx
      .updateTable("uiBuilds")
      .set({ active: false, activatorConnectionId: null })
      .where("platform", "=", platform)
      .where("active", "=", true)
      .execute();
    if (buildId !== null) {
      await tx
        .updateTable("uiBuilds")
        .set({ active: true, activatorConnectionId: activator })
        .where("platform", "=", platform)
        .where("buildId", "=", buildId)
        .execute();
    }
  }

  async #prune(tx: Kysely<DatabaseSchema>, platform: UiPlatform) {
    const stale = tx
      .selectFrom("uiBuilds")
      .select("buildId")
      .where("platform", "=", platform)
      .orderBy("createdAt", "desc")
      .orderBy("buildId", "desc")
      .offset(retainedBuilds);
    await tx
      .deleteFrom("uiBuilds")
      .where("buildId", "in", stale)
      .where("active", "=", false)
      .execute();
  }

  async #cleanBlobs() {
    try {
      const names = await readdir(this.#directory);
      const { rows } = await sql<{ sha256: string }>`
        select distinct asset->>'sha256' as sha256
        from ui_builds cross join lateral jsonb_array_elements(files) as asset
      `.execute(this.#database);
      const referenced = new Set(rows.map(({ sha256 }) => sha256));
      for (const name of names) {
        if (
          !referenced.has(name) &&
          !this.#staging.has(join(this.#directory, name)) &&
          /^(?:[a-f0-9]{64}|\.partial-[a-f0-9-]{36})$/u.test(name)
        )
          await rm(join(this.#directory, name), { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("Could not clean up unused interface assets", error);
    }
  }
}

/** A staged JSON file, or undefined when it is not JSON; the export check says what is wrong. */
async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function author(actor: Actor): UiBuild["author"] {
  const labelled = (kind: UiBuild["author"]["kind"], label: unknown): UiBuild["author"] =>
    typeof label === "string" && label
      ? { kind, label: label.slice(0, uiBuildAuthorLabelMax) }
      : { kind };
  switch (actor.kind) {
    case "person": {
      const proposer = actor.proposal?.proposedBy;
      const kind = proposer?.kind === "program" ? "automation" : proposer?.kind;
      if (kind === "run" || kind === "connection" || kind === "automation")
        return labelled(kind, proposer?.name);
      return { kind: "person" };
    }
    case "run":
      return labelled("run", actor.thread.title);
    case "connection":
      return labelled("connection", actor.label);
    case "program":
      return { kind: "automation" };
  }
}
