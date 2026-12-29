import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  appBundleMaxBytes,
  appBundleMaxFiles,
  appFolderSegments,
  OpensteerError,
  raisedBeforeEffect,
  type UserId,
} from "@opensteer/core";
import {
  administrationCommand,
  holdStandingConnections,
  PluginStore,
  personalDeploymentOwner,
  replayAdministrationCommand,
  requirePersonalOwner,
  subjectAgentConnectionId,
  type CommandIdentity,
  type DatabaseSchema,
  type PluginStaticPages,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import {
  hostApiVersion,
  interfaceEpoch,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import {
  PhoneLayoutSchema,
  phoneLayoutFile,
  phoneLayoutMaxBytes,
  phoneLayoutVersions,
  phoneScreensAppId,
  readPhoneTree,
  UiBuildFileSchema,
  UiBuildIdSchema,
  UiBuildStampSchema,
  uiBuildAuthorLabelMax,
  uiBuildMaximumBytes,
  uiBuildMaximumFiles,
  uiBuildStampPath,
  type PhoneLayout,
  type PhoneSurface,
  type UiBuild,
  type RunnerHomeFileData,
  type UiBuildFile,
  type UiBuildManifest,
  type UiPlatform,
  type UiState,
} from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import { forEachBoundedResponseChunk } from "@opensteer/shared/boundedJson";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import { sql, type Kysely, type Selectable } from "kysely";
import { z } from "zod";
import { staticBundleFiles } from "../threads/static-bundle-files.js";
import type { Actor } from "../commands/actor.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import { staticContentType } from "../server/static-distribution.js";
import type { AgentHomeFiles } from "../threads/agent-home-files.js";
import { archivedTreeDeletions } from "../transfer/archived-tree-deletions.js";
import { hostSourceRevision } from "./source-revision.js";
import type { PagesPart } from "../plugins/parts/pages-part.js";
import type { PluginOwnerApi } from "../plugins/plugin-owner-api.js";
import { behind, served, type UiRelease } from "./ui-updates.js";

/** The active phone interface's screens: their page id, stored files, and activation count. */
export interface ActiveScreens {
  readonly appId: string;
  readonly stored: PluginStaticPages;
  readonly activation: number;
}

export type UiCommand = Command<"ui.publish" | "ui.activate">;
type Merge = Extract<RunnerHomeFileData, { kind: "interface" }>;
type Rebuild = (custom: string, release: string, signal: AbortSignal) => Promise<Merge | null>;
type BuildRow = Selectable<DatabaseSchema["uiBuilds"]>;
/** A build as staged, before the transaction that records it knows the connections behind it. */
type StagedBuild = Omit<
  BuildRow,
  | "publisherConnectionId"
  | "activatorConnectionId"
  | "carriedConnectionIds"
  | "activations"
  | "previous"
  | "revoked"
>;
type WebBuild = { readonly key: string; readonly files: ReadonlyMap<string, UiBuildFile> };
type StoredManifest = { manifest: UiBuildManifest; byPath: ReadonlyMap<string, UiBuildFile> };
const retainedBuilds = 10;
/** Files an earlier release kept beside the blobs, which nothing reads now: the phone's runtimes. */
const retiredFiles = new Set(["phone-runtime-versions.json"]);
/** As for an app bundle: a minute to list the files, and a minute per app bundle's worth of bytes. */
const stagingStepMs = 60_000;
const stagingTimeoutMs = (sizeBytes: number) =>
  stagingStepMs * Math.max(1, Math.ceil(sizeBytes / appBundleMaxBytes));
/** As long as the phone waits for a surface's tree before it shows why it has none. */
const surfaceReadMs = 15_000;
/** The most characters of what an agent must change that one refusal lists. */
const refusalDetailMax = 1_500;
/** Where an agent reads how a phone interface is written. */
const phoneGuide = "references/phone.md of opensteer:interface";
const invalid = (message: string) => new OpensteerError({ code: "bad_request", message });
const notFound = () =>
  new OpensteerError({ code: "not_found", message: "That item is unavailable." });
/** A file's name here is the checksum of its bytes, as each build's row keeps it. */
const checksum = UiBuildFileSchema.shape.sha256;
const StoredBuildSchema = z.object({
  buildId: UiBuildIdSchema,
  files: z.array(z.object({ sha256: checksum })),
});
/** Whether a row names its build and its files as this Home does; any other is not served. */
const namesItsFiles = (row: unknown) => StoredBuildSchema.safeParse(row).success;
const unique = (ids: readonly (string | null)[]) =>
  [...new Set(ids.filter((id): id is string => id !== null))].sort();

export class UiBuildService {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #directory: string;
  /** Files still downloading, beside the folder an archive carries: that one has finished files only. */
  readonly #arriving: string;
  readonly #files: Pick<AgentHomeFiles, "list" | "download">;
  readonly #mutations = new MutationQueue();
  /** Partial files a publication is still staging, which collection leaves alone. */
  readonly #staging = new Set<string>();
  #manifests = new Map<string, StoredManifest>();
  #web: Promise<{ active: WebBuild | null; kept: WebBuild[] }> | undefined;
  /** The active phone interface's screens, while it has any: what its page origin serves. */
  #screens: Promise<ActiveScreens | null> | undefined;
  /** Reads of the active screens started, and the newest whose answer is in `#served`. */
  #screensReads = 0;
  #screensSettled = 0;
  /** The screens' page id last served, so it is revoked the moment it is no longer the answer. */
  #served: { readonly appId: string; readonly activation: number } | null = null;
  readonly #revocations = new Set<(appId: string) => void>();
  readonly #pages: Pick<PagesPart, "prepare">;
  readonly #ownerTools: Pick<PluginOwnerApi, "callTool">;
  readonly #appAddresses: boolean;
  readonly #release: UiRelease;
  readonly #rebuild: Rebuild | undefined;
  readonly #restorePending: () => boolean;
  readonly #stop = new AbortController();
  #running: Promise<void> | undefined;
  #again = false;
  constructor(options: {
    database: Kysely<DatabaseSchema>;
    dataDirectory: string;
    files: Pick<AgentHomeFiles, "list" | "download">;
    /** Where a phone interface's screens are stored: the plugin pages' own static store. */
    pages: Pick<PagesPart, "prepare">;
    /** The person's plugin calls: a layout's sidebar tool is read through them as it is published. */
    ownerTools: Pick<PluginOwnerApi, "callTool">;
    /**
     * Whether this Home serves pages at an address of their own. Without one, a page can't open
     * and a phone interface can't have screens.
     */
    appAddresses?: boolean;
    /** The shipped release unless a test names another. */
    release?: UiRelease;
    rebuild?: Rebuild;
    /** Whether a restored Home waits for its owner's Resume. Nothing is rebuilt until then. */
    restorePending?: () => boolean;
  }) {
    this.#database = options.database;
    this.#rebuild = options.rebuild;
    this.#restorePending = options.restorePending ?? (() => false);
    this.#directory = join(options.dataDirectory, "ui-builds");
    this.#arriving = join(options.dataDirectory, "ui-builds-arriving");
    this.#files = options.files;
    this.#pages = options.pages;
    this.#ownerTools = options.ownerTools;
    this.#appAddresses = options.appAddresses ?? true;
    this.#release = options.release ?? {
      hostApiVersion,
      minimumHostApiVersion,
      interfaceEpoch,
      sourceRevision: hostSourceRevision(),
    };
  }

  async get(owner: Actor["userId"]): Promise<UiState> {
    await requirePersonalOwner(this.#database, owner);
    const rows =
      // Settings, the shell and the native sidebar share this read. Keep asset manifests and
      // screens on the Home, even when a release contains thousands of chunks.
      await this.#database
        .selectFrom("uiBuilds")
        .select([
          "buildId",
          "platform",
          "createdAt",
          "hostApiVersion",
          "epoch",
          "sourceRevision",
          "layout",
          "replaces",
          "customRevision",
          "desktopBridgeVersion",
          "revoked",
          "active",
          "activations",
          "previous",
          "sizeBytes",
          "author",
        ])
        .select(
          sql<number>`case when platform = 'web' then jsonb_array_length(files)
          when screens is null then 1
          when screens ? 'bundle' then 1 + (select count(*)::int from jsonb_object_keys(screens->'bundle'))
          else 2 end`.as("fileCount"),
        )
        .orderBy("createdAt", "desc")
        .orderBy("buildId", "desc")
        .execute();
    const platforms: UiState["platforms"] = {
      web: { active: null, builds: [] },
      mobile: { active: null, builds: [] },
    };
    for (const row of rows) {
      const build = this.#view(row);
      platforms[row.platform].builds.push(build);
      if (row.previous && !row.active) platforms[row.platform].restoreBuildId = row.buildId;
      if (!row.active) continue;
      platforms[row.platform].active = build;
      // What the phone draws: the active layout, while it is one this Home reads.
      if (row.layout && build.compatible) {
        platforms.mobile.layout = row.layout;
        if (row.fileCount > 1) platforms.mobile.screens = true;
      }
    }
    const active = platforms.web.active?.buildId;
    const update =
      active &&
      this.#release.sourceRevision &&
      (await this.#database
        .selectFrom("uiReleaseJobs")
        .select(["source", "release", "result", "merged", "reason"])
        .where("release", "=", this.#release.sourceRevision)
        .where((eb) =>
          eb.or([
            eb.and([eb("outcome", "=", "updated"), eb("result", "=", active)]),
            eb.and([eb("outcome", "=", "failed"), eb("source", "=", active)]),
          ]),
        )
        .executeTakeFirst());
    return {
      ...(update ? { update } : {}),
      sourceRevision: this.#release.sourceRevision,
      hostApiVersion: this.#release.hostApiVersion,
      platforms,
    };
  }

  web() {
    this.#web ??= this.#database
      .selectFrom("uiBuilds")
      .select([
        "buildId",
        "activations",
        "epoch",
        "hostApiVersion",
        "platform",
        "layout",
        "active",
        "files",
      ])
      .where("platform", "=", "web")
      .where("revoked", "=", false)
      .where((eb) => eb.or([eb("active", "=", true), eb("activations", ">", 0)]))
      .orderBy("createdAt", "desc")
      .orderBy("buildId", "desc")
      .execute()
      .then((rows) => {
        const kept: WebBuild[] = [];
        let active: WebBuild | null = null;
        for (const row of rows) {
          if (!namesItsFiles(row)) continue;
          const build = {
            key: row.buildId + "." + row.activations,
            files: new Map(row.files.map((file) => [file.path, file])),
          };
          kept.push(build);
          if (row.active && served(row, this.#release)) active = build;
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
      .select(["buildId", "platform", "files", "active", "activations", "desktopBridgeVersion"])
      .where("buildId", "=", buildId)
      .where("revoked", "=", false)
      .executeTakeFirst();
    if (!row || (!row.active && !row.activations) || !namesItsFiles(row)) throw notFound();
    const files = row.files;
    const stored = {
      manifest: {
        buildId,
        platform: row.platform,
        files,
        ...(row.desktopBridgeVersion ? { desktopBridgeVersion: row.desktopBridgeVersion } : {}),
      },
      byPath: new Map(files.map((file) => [file.path, file])),
    };
    cache.set(buildId, stored);
    return stored;
  }

  /** Where the file with this checksum is kept. Nothing else has a place here. */
  blobPath(sha256: string): string {
    if (!checksum.safeParse(sha256).success) throw notFound();
    return join(this.#directory, sha256);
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
    const direct = actor.kind === "person" && !actor.proposal && !subject;
    if (!direct && (command.type !== "ui.publish" || command.activate === true))
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "forbidden",
          message: "Only the owner can switch interfaces. Publish without activating.",
        }),
      );
    if (command.type === "ui.activate")
      return this.#mutations.run(() => this.#activate(actor, command, identity));
    return this.#publish(actor, command, identity, subject, signal);
  }

  async #activate(actor: Actor, command: Command<"ui.activate">, identity: CommandIdentity) {
    const result = await this.#commit(identity, async (tx) => {
      await requirePersonalOwner(tx, actor.userId);
      const { platform, buildId } = command;
      // Disconnect locks connections before interface rows. Use the same order.
      const proposed = buildId
        ? await tx
            .selectFrom("uiBuilds")
            .select(["publisherConnectionId", "activatorConnectionId", "carriedConnectionIds"])
            .where("buildId", "=", buildId)
            .where("platform", "=", platform)
            .executeTakeFirst()
        : null;
      if (
        proposed &&
        !(await holdStandingConnections(
          tx,
          actor.userId,
          unique([
            proposed.publisherConnectionId,
            proposed.activatorConnectionId,
            ...proposed.carriedConnectionIds,
          ]),
        ))
      )
        throw invalid("The publisher is no longer connected. Ask for a new build.");
      await this.#lockPlatform(tx, platform);
      const activeId = (await this.#activeRow(tx, platform))?.buildId ?? null;
      if (command.expectedActiveBuildId !== undefined && command.expectedActiveBuildId !== activeId)
        throw invalid("The interface changed. Refresh and try again.");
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
      if (row && !row.activations && row.replaces !== activeId)
        throw invalid("The interface changed. Ask for a new build.");
      const undo =
        row?.previous &&
        activeId &&
        this.#release.sourceRevision &&
        (await tx
          .updateTable("uiReleaseJobs")
          .set({ outcome: "skipped" })
          .where("result", "=", activeId)
          .where("source", "=", row.buildId)
          .where("release", "=", this.#release.sourceRevision)
          .where("outcome", "=", "updated")
          .returning("source")
          .executeTakeFirst());
      if (row && !undo && !served(row, this.#release))
        throw invalid(
          platform === "mobile"
            ? `That layout has a version this Home does not read (it reads ${phoneLayoutVersions.join(", ")}). Write it again and publish it.`
            : "That build was made for an interface epoch or Opensteer API this Home does not serve. Rebuild it with the repository's own build and publish it again.",
        );
      if (buildId !== activeId) await this.#setActive(tx, platform, buildId, null);
      await this.#prune(tx, platform);
      return {
        type: command.type,
        platform,
        active: row
          ? this.#view({
              ...row,
              active: true,
              activations: row.activations + (row.active ? 0 : 1),
            })
          : null,
      };
    });
    this.#invalidate();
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
    subject: import("@opensteer/database").AuthoritySubject | undefined,
    signal: AbortSignal | undefined,
  ) {
    const prior = await replayAdministrationCommand(this.#database, identity);
    if (prior) return prior.result as { type: "ui.publish"; build: UiBuild };
    // Each staged file, by its partial path, until it is moved to its content address.
    const staged = new Map<string, string>();
    const created: string[] = [];
    try {
      const replaces = (await this.#activeRow(this.#database, command.platform))?.buildId ?? null;
      const staging =
        command.platform === "mobile"
          ? this.#stageLayout(actor.userId, command, author(actor), signal)
          : this.#stage(command, author(actor), { staged, created }, signal);
      const row = await staging.catch((error: unknown) => {
        throw raisedBeforeEffect(error instanceof Error ? error : new Error(String(error)));
      });
      // A build is served only as what it was made from: an earlier dist published again is not.
      const release = this.#release;
      if (!served(row, release) && (command.activate === true || row.author.kind !== "person"))
        throw raisedBeforeEffect(
          invalid(
            `That build was made for interface epoch ${row.epoch} and Opensteer API ${row.hostApiVersion}, which this Home does not serve (interface epoch ${release.interfaceEpoch}, Opensteer API ${release.minimumHostApiVersion} to ${release.hostApiVersion}). Rebase its source onto the Home's sourceRevision, build it with the repository's own build and publish it again.`,
          ),
        );
      return await this.#mutations.run(async () => {
        try {
          await this.#move(staged);
          const parents = unique([replaces, command.fromBuildId ?? null]);
          let carried: string[] = [];
          const result = await this.#commit(
            {
              ...identity,
              admit: async (tx) => {
                if (parents.length) {
                  const rows = await tx
                    .selectFrom("uiBuilds")
                    .select([
                      "publisherConnectionId",
                      "activatorConnectionId",
                      "carriedConnectionIds",
                    ])
                    .where("buildId", "in", parents)
                    .where("platform", "=", row.platform)
                    .where("revoked", "=", false)
                    .execute();
                  carried = unique(
                    rows.flatMap((b) => [
                      b.publisherConnectionId,
                      b.activatorConnectionId,
                      ...b.carriedConnectionIds,
                    ]),
                  );
                  if (
                    rows.length !== parents.length ||
                    !(await holdStandingConnections(tx, actor.userId, carried))
                  )
                    throw invalid("The original interface is unavailable.");
                }
                await identity.admit?.(tx);
              },
            },
            async (tx) => {
              await requirePersonalOwner(tx, actor.userId);
              const own = subject ? await subjectAgentConnectionId(tx, subject) : null;
              await this.#lockPlatform(tx, row.platform);
              const current = (await this.#activeRow(tx, row.platform))?.buildId ?? null;
              if (current !== replaces)
                throw invalid("The active interface changed during publication. Publish again.");
              row.replaces = replaces;
              await this.#insert(tx, row, own, carried, command.activate === true);
              return {
                type: command.type,
                build: this.#view({ ...row, active: command.activate === true }),
              };
            },
          );
          this.#invalidate();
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

  async #move(staged: Map<string, string>) {
    if (!staged.size) return;
    for (const [partial, digest] of staged) {
      await rename(partial, this.blobPath(digest));
      staged.delete(partial);
    }
    await syncDirectory(this.#directory);
  }

  async #insert(
    tx: Kysely<DatabaseSchema>,
    row: StagedBuild,
    own: string | null,
    carried: string[],
    activate: boolean,
  ) {
    await tx
      .insertInto("uiBuilds")
      .values({
        ...row,
        files: sql<UiBuildFile[]>`${JSON.stringify(row.files)}::jsonb`,
        layout: row.layout && sql<PhoneLayout>`${JSON.stringify(row.layout)}::jsonb`,
        screens: row.screens && sql<PluginStaticPages>`${JSON.stringify(row.screens)}::jsonb`,
        publisherConnectionId: own,
        carriedConnectionIds: carried,
      })
      .execute();
    if (activate) await this.#setActive(tx, row.platform, row.buildId, own);
    await this.#prune(tx, row.platform);
  }

  /** Coalesce settings changes. A pending row survives a Home restart or a dropped Runner. */
  wake() {
    if (!this.#rebuild || this.#restorePending() || this.#stop.signal.aborted) return;
    this.#again = true;
    if (!this.#running)
      this.#running = (async () => {
        while (this.#again && !this.#stop.signal.aborted) {
          this.#again = false;
          try {
            await this.#update(this.#rebuild!);
          } catch (error) {
            if (!this.#stop.signal.aborted) console.warn("Interface update interrupted", error);
          }
        }
        this.#running = undefined;
      })();
    return this.#running;
  }
  async close() {
    this.#stop.abort();
    await this.#running;
  }

  async #update(rebuild: Rebuild) {
    const release = this.#release.sourceRevision;
    if (!release) return;
    const active = await this.#activeRow(this.#database, "web");
    if (!active || active.sourceRevision === release) return;
    const source = active.buildId;
    const job = this.#database
      .selectFrom("uiReleaseJobs")
      .select("outcome")
      .where("source", "=", source)
      .where("release", "=", release);
    const prior = await job.executeTakeFirst();
    if (prior && prior.outcome !== "pending") return;
    if (!prior)
      await this.#database
        .insertInto("uiReleaseJobs")
        .values({ source, release })
        .onConflict((c) => c.doNothing())
        .execute();
    const signal = this.#stop.signal;
    const merge = active.customRevision
      ? await rebuild(active.customRevision, release, signal)
      : ({
          kind: "interface" as const,
          reason: "This interface has no saved source commit.",
        } as Merge);
    if (!merge) return;
    const staged = new Map<string, string>();
    const created: string[] = [];
    let row: StagedBuild | undefined;
    let reason = merge.reason;
    try {
      if (merge.path && merge.merged) {
        try {
          const built = await this.#stage(
            { type: "ui.publish", platform: "web", path: merge.path, idempotencyKey: randomUUID() },
            active.author,
            { staged, created },
            signal,
            "interface-update",
          );
          if (
            built.customRevision === merge.merged &&
            built.sourceRevision === release &&
            served(built, this.#release)
          ) {
            row = { ...built, replaces: source };
          } else reason = "The build didn’t match the merged source.";
        } catch (error) {
          if (
            error instanceof OpensteerError &&
            (error.code === "runner_offline" || error.code === "folder_unavailable")
          )
            return;
          reason = "The Home couldn’t read the updated build.";
        }
      }
      await this.#mutations.run(async () => {
        try {
          if (row) await this.#move(staged);
          await commitPersonalMutation(this.#database, async (tx, mutation) => {
            const ids = unique([
              active.publisherConnectionId,
              active.activatorConnectionId,
              ...active.carriedConnectionIds,
            ]);
            const owner = await personalDeploymentOwner(tx);
            const connected = owner && (await holdStandingConnections(tx, owner, ids));
            await this.#lockPlatform(tx, "web");
            const current = await this.#activeRow(tx, "web");
            signal.throwIfAborted();
            const stale =
              !connected ||
              current?.buildId !== source ||
              current.activations !== active.activations ||
              this.#release.sourceRevision !== release;
            const result = await tx
              .updateTable("uiReleaseJobs")
              .set({
                outcome: stale ? "superseded" : row ? "updated" : "failed",
                reason: row || stale ? null : (reason ?? "The interface couldn’t update."),
                merged: merge.merged ?? null,
                result: stale ? null : (row?.buildId ?? null),
              })
              .where("source", "=", source)
              .where("release", "=", release)
              .where("outcome", "=", "pending")
              .returning("source")
              .executeTakeFirst();
            if (!result || stale) return;
            if (row) await this.#insert(tx, row, null, ids, true);
            mutation.bumpResource("settings");
          });
          this.#invalidate();
        } finally {
          await this.#cleanBlobs();
        }
      });
    } finally {
      for (const path of staged.keys()) await rm(path, { force: true });
      for (const path of created) this.#staging.delete(path);
    }
  }

  #activeRow(tx: Kysely<DatabaseSchema>, platform: UiPlatform) {
    return tx
      .selectFrom("uiBuilds")
      .select([
        "buildId",
        "author",
        "activations",
        "publisherConnectionId",
        "activatorConnectionId",
        "carriedConnectionIds",
        "platform",
        "layout",
        "replaces",
        "customRevision",
        "desktopBridgeVersion",
        "revoked",
        "epoch",
        "hostApiVersion",
        "sourceRevision",
      ])
      .where("platform", "=", platform)
      .where("active", "=", true)
      .executeTakeFirst();
  }

  #view(
    row: (StagedBuild | (Omit<StagedBuild, "files" | "screens"> & { fileCount: number })) & {
      activations?: number;
    },
  ): UiBuild {
    return {
      replaces: row.replaces,
      ...(row.desktopBridgeVersion ? { desktopBridgeVersion: row.desktopBridgeVersion } : {}),
      ...(row.platform === "web" && row.active ? { activation: row.activations || 1 } : {}),
      ...(row.customRevision ? { customRevision: row.customRevision } : {}),
      ...(row.active || row.activations ? { used: true } : {}),
      ...("revoked" in row && row.revoked ? { revoked: true } : {}),
      ...(row.layout && "sidebar" in row.layout && row.layout.version === 2
        ? { sidebar: (row.layout as PhoneLayout).sidebar }
        : {}),
      buildId: row.buildId,
      platform: row.platform,
      createdAt: row.createdAt.toISOString(),
      hostApiVersion: row.hostApiVersion,
      compatible: served(row, this.#release),
      ...(row.platform === "web" ? { behind: behind(row, this.#release) } : {}),
      // A layout is its layout.json and its screens' files.
      fileCount:
        "fileCount" in row
          ? row.fileCount
          : row.platform === "mobile"
            ? 1 + screenFiles(row.screens)
            : row.files.length,
      sizeBytes: row.sizeBytes,
      author: row.author,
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
    return this.#mutations.run(async () => {
      await this.#cleanBlobs();
      // What a Host was still downloading when it stopped.
      for (const name of await readdir(this.#arriving).catch(() => [])) {
        const partial = join(this.#arriving, name);
        if (!this.#staging.has(partial)) await rm(partial, { force: true });
      }
    });
  }

  /** The Home's settings moved (a Disconnect may have put the stock interface back): read again. */
  changed() {
    this.#invalidate();
    void this.wake();
  }

  /**
   * The active phone interface's screens, when `appId` is theirs: what the plugin page gateway
   * serves at that origin, and the activation they belong to. Any other build's, including one
   * active before, is no page at all. An answer read while the interface changed is read again.
   */
  async screens(appId: string): Promise<ActiveScreens | null> {
    for (;;) {
      const read = this.#activeScreens();
      const screens = await read;
      if (this.#screens !== read) continue;
      return screens?.appId === appId ? screens : null;
    }
  }

  /**
   * Calls `listener` with the screens' page id when they stop being served: another build is
   * active, the standard interface is, a Disconnect put the one before back, or the Home could
   * not read which is active.
   */
  onScreensRevoked(listener: (appId: string) => void): () => void {
    this.#revocations.add(listener);
    return () => this.#revocations.delete(listener);
  }

  #activeScreens(): Promise<ActiveScreens | null> {
    if (this.#screens) return this.#screens;
    const order = ++this.#screensReads;
    const read = this.#database
      .selectFrom("uiBuilds")
      .select([
        "buildId",
        "layout",
        "screens",
        "activations",
        "platform",
        "epoch",
        "hostApiVersion",
      ])
      .where("platform", "=", "mobile")
      .where("active", "=", true)
      .executeTakeFirst()
      .then(
        (row) => {
          const screens =
            row?.screens && served(row, this.#release)
              ? {
                  appId: phoneScreensAppId(row.buildId),
                  stored: row.screens,
                  activation: row.activations,
                }
              : null;
          this.#settleScreens(order, screens);
          return screens;
        },
        (error: unknown) => {
          // Unread, nothing is served: whatever was is revoked, and the next request reads again.
          this.#settleScreens(order, null);
          if (this.#screens === read) this.#screens = undefined;
          throw error;
        },
      );
    this.#screens = read;
    return read;
  }

  /**
   * The newest answer of which screens are served; an older read finishing later changes nothing.
   * Screens that were served and are not the answer are revoked at once. The same build activated
   * again is another answer: the read between its two activations may have been set aside as
   * older, and what the earlier activation opened must not last into the later one.
   */
  #settleScreens(
    order: number,
    screens: { readonly appId: string; readonly activation: number } | null,
  ) {
    if (order < this.#screensSettled) return;
    this.#screensSettled = order;
    const before = this.#served;
    this.#served = screens && { appId: screens.appId, activation: screens.activation };
    if (
      before !== null &&
      (before.appId !== screens?.appId || before.activation !== screens.activation)
    )
      for (const listener of this.#revocations) listener(before.appId);
  }

  #invalidate() {
    // Read at once, so screens no longer active are revoked now, not at their next request. A
    // Home that has served none and is reading none has nothing to revoke: its first request reads.
    const revocable = this.#served !== null || this.#screens !== undefined;
    this.#screens = undefined;
    if (revocable) void this.#activeScreens().catch(() => undefined);
    this.#web = undefined;
    this.#manifests = new Map();
  }

  async #stage(
    command: Command<"ui.publish">,
    author: UiBuild["author"],
    into: { readonly staged: Map<string, string>; readonly created: string[] },
    caller: AbortSignal | undefined,
    root?: "interface-update",
  ): Promise<StagedBuild> {
    const within = (ms: number) =>
      caller ? AbortSignal.any([caller, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
    const platform = "web";

    const files = await staticBundleFiles(this.#files, command.path, {
      signal: within(stagingStepMs),
      root,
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
    if (!paths.has("index.html"))
      throw invalid("Interface build must contain index.html at its root");
    const sizeBytes = files.reduce((total, file) => total + file.sizeBytes, 0);
    if (sizeBytes > uiBuildMaximumBytes)
      throw invalid("Interface build exceeds the 256 MiB total limit");
    const signal = within(stagingTimeoutMs(sizeBytes));

    for (const directory of [this.#directory, this.#arriving])
      await mkdir(directory, { recursive: true, mode: 0o700 });
    const manifest: UiBuildFile[] = [];
    let stampFile: string | undefined;
    // Pipeline a few transfers through the Runner, waiting for them before pruning any blobs.
    for (let offset = 0; offset < files.length; offset += 8) {
      const batch = await Promise.allSettled(
        files.slice(offset, offset + 8).map((file) => this.#stageFile(file, into, signal, root)),
      );
      for (const result of batch) {
        if (result.status === "rejected") throw result.reason;
        manifest.push(result.value.file);
        if (result.value.file.path === uiBuildStampPath) stampFile = result.value.partial;
      }
    }

    // What it was made from, as its stamp says.
    const stamp = UiBuildStampSchema.safeParse(await readJson(stampFile!));
    if (!stamp.success)
      throw invalid(
        `${uiBuildStampPath} does not say what the build was made from: build it again with the repository's own build`,
      );
    return {
      buildId: `uib_${randomUUID()}`,
      active: false,
      replaces: null,
      customRevision: stamp.data.customRevision ?? null,
      desktopBridgeVersion: stamp.data.desktopBridgeVersion ?? null,
      platform,
      createdAt: new Date(),
      hostApiVersion: stamp.data.hostApiVersion,
      epoch: stamp.data.interfaceEpoch,
      sourceRevision: stamp.data.sourceRevision,
      files: manifest,
      sizeBytes,
      author,
      layout: null,
      screens: null,
    };
  }

  /**
   * A phone interface: a folder in Agent home holding `layout.json`, read whole, checked against
   * the layout schema and kept on the build's row, and, when the folder has `index.html`, the
   * interface's own web screens: every file in it, stored as a plugin's static page is, under the
   * same bounds. The plugin the layout names must be one of the owner's, and its sidebar tool is
   * read once, as the phone reads it, so a tree the phone would not draw whole is refused here,
   * where the agent that wrote it learns what to change without a phone. Every refusal says what
   * to change.
   */
  async #stageLayout(
    owner: UserId,
    command: Command<"ui.publish">,
    author: UiBuild["author"],
    caller: AbortSignal | undefined,
  ): Promise<StagedBuild> {
    const signal = caller
      ? AbortSignal.any([caller, AbortSignal.timeout(stagingStepMs)])
      : AbortSignal.timeout(stagingStepMs);
    let folder: string;
    try {
      folder = appFolderSegments(command.path).join("/");
    } catch {
      folder = "";
    }
    if (!folder || command.path.toLowerCase().endsWith(".json"))
      throw invalid(
        `Name the interface's folder in Agent home, such as ui/phone: it holds ${phoneLayoutFile} and any screens.`,
      );
    const missing = () =>
      invalid(
        `No ${phoneLayoutFile} is in ${command.path} in Agent home. Write the layout there and publish the folder.`,
      );
    let folders = false;
    const top = await staticBundleFiles(this.#files, folder, {
      signal,
      maximumFiles: appBundleMaxFiles,
      maximumDepth: 0,
      include: (entry) => {
        if (entry.kind === "directory") folders = true;
        return entry.kind === "file";
      },
    }).catch((error: unknown) => {
      throw error instanceof OpensteerError && error.code === "bad_request" ? missing() : error;
    });
    const file = top.find(({ relPath }) => relPath === phoneLayoutFile);
    if (!file) throw missing();
    if (file.sizeBytes > phoneLayoutMaxBytes)
      throw invalid(
        `${phoneLayoutFile} is ${Math.ceil(file.sizeBytes / 1_024)} KiB; a layout is at most ${phoneLayoutMaxBytes / 1_024} KiB. Leave out what the phone doesn't draw.`,
      );
    const response = await this.#files.download(file.key, signal, "ui-build", file.revision);
    if (!response.ok) {
      await response.body?.cancel();
      throw missing();
    }
    const chunks: Uint8Array[] = [];
    await forEachBoundedResponseChunk(
      response,
      {
        maximumBytes: file.sizeBytes,
        signal,
        sizeError: () => invalid(`${phoneLayoutFile} changed while publishing. Publish it again.`),
      },
      (chunk) => void chunks.push(chunk),
    );
    const text = Buffer.concat(chunks).toString("utf8");
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw invalid(`${phoneLayoutFile} is not JSON: ${(error as Error).message}`);
    }
    const version = (value as { version?: unknown } | null)?.version;
    if (typeof version === "number" && !phoneLayoutVersions.includes(version))
      throw invalid(
        `This Home reads layout version ${phoneLayoutVersions.join(", ")}, and the layout says ${version}. Version ${phoneLayoutVersions.join(", ")} is described in ${phoneGuide}.`,
      );
    const parsed = PhoneLayoutSchema.safeParse(value);
    if (!parsed.success)
      throw invalid(
        `The layout is not valid. ${z.prettifyError(parsed.error).slice(0, refusalDetailMax)}\nThe layout and the sidebar's tree are described in ${phoneGuide}.`,
      );
    const { sidebar } = parsed.data;
    if (!(await new PluginStore(this.#database).get(owner, sidebar.plugin)))
      throw invalid(
        `No plugin ${sidebar.plugin} is on this Home. Name an installed plugin's id (plugins list shows each).`,
      );
    // The interface's own screens: the whole folder, served from its index.html.
    const others = folders || top.some(({ relPath }) => relPath !== phoneLayoutFile);
    if (others && !top.some(({ relPath }) => relPath === "index.html"))
      throw invalid(
        `The interface's screens need index.html at the root of ${command.path}: it answers every screen path without a file of its own.`,
      );
    if (others && !this.#appAddresses)
      throw invalid(
        `This Home has no separate address for pages, so a phone interface here can't have screens. Publish ${phoneLayoutFile} alone in its folder: its sidebar still shows, and its actions open tasks and links and call its tools.`,
      );
    await this.#readSidebar(owner, sidebar, caller);
    // As for an app bundle: a minute to list the files and one for its most bytes.
    const screensWithin = stagingStepMs + stagingTimeoutMs(appBundleMaxBytes);
    const screens = others
      ? await this.#pages.prepare(
          { path: folder, static: true },
          caller
            ? AbortSignal.any([caller, AbortSignal.timeout(screensWithin)])
            : AbortSignal.timeout(screensWithin),
        )
      : null;
    const release = this.#release;
    return {
      buildId: `uib_${randomUUID()}`,
      active: false,
      replaces: null,
      customRevision: null,
      desktopBridgeVersion: null,
      platform: "mobile",
      createdAt: new Date(),
      // A layout depends on no source: it records this Home's, which nothing reads back.
      hostApiVersion: release.hostApiVersion,
      epoch: release.interfaceEpoch,
      sourceRevision: null,
      files: [],
      sizeBytes: Buffer.byteLength(text) + (screens?.sizeBytes ?? 0),
      author,
      layout: parsed.data,
      screens,
    };
  }

  /**
   * The sidebar's tree, read as the phone reads it: its tool called once with `{}` as the owner,
   * as a read, for as long as the phone waits. Refused, saying what to change, unless it answers
   * a tree the phone draws whole.
   */
  async #readSidebar(owner: UserId, sidebar: PhoneSurface, caller: AbortSignal | undefined) {
    const tool = `The sidebar tool ${sidebar.tool} of ${sidebar.plugin}`;
    const refuse = (what: string) =>
      invalid(`${what}\nThe sidebar's tree is described in ${phoneGuide}.`);
    caller?.throwIfAborted();
    const late = new Error("The sidebar tool did not answer in time");
    // Waiting ends the call: a tool that never answers ends here, whether or not it heeds this.
    const stop = new AbortController();
    let answer;
    try {
      answer = await withTimeout(
        this.#ownerTools.callTool(
          owner,
          {
            pluginId: sidebar.plugin,
            tool: sidebar.tool,
            input: {},
            idempotencyKey: randomUUID(),
            readOnly: true,
          },
          caller ? AbortSignal.any([caller, stop.signal]) : stop.signal,
        ),
        surfaceReadMs,
        { ...(caller ? { signal: caller } : {}), timeoutError: () => late },
      );
    } catch (error) {
      if (caller?.aborted) throw error;
      if (error === late)
        throw refuse(
          `${tool} did not answer within ${surfaceReadMs / 1_000} s, which is as long as the phone waits for it. Make it answer sooner.`,
        );
      // The plugin is the owner's, so what is missing is the tool, or the plugin went meanwhile.
      if (error instanceof OpensteerError && error.code === "not_found")
        throw refuse(
          `${sidebar.plugin} has no tool ${sidebar.tool}, or is no longer on this Home. Name one of its read tools as the sidebar's tool.`,
        );
      throw error;
    } finally {
      stop.abort();
    }
    const { result } = answer;
    if (result.status !== "completed") {
      const reason = result.reason.slice(0, refusalDetailMax);
      throw refuse(
        result.status === "refused" && result.code === "plugin_off"
          ? `${sidebar.plugin} isn’t set to Allow, so its sidebar tool was not called. Change it in Plugins, then publish again.`
          : result.status === "refused" && result.code === "tool_off"
            ? `${tool} isn’t one of the tools the person allows for that plugin, so it was not called. They can change it in Plugins, or you can name a tool they allow.`
            : result.status === "refused" && result.code === "not_read_only"
              ? `${tool} is not a read tool, and the phone calls it only as a read. Mark it read-only (readOnly, or readOnlyHint for an MCP tool).`
              : result.status === "failed"
                ? `${tool} failed: ${reason}`
                : `${tool} did not answer a value (${result.status}): ${reason}`,
      );
    }
    const read = readPhoneTree(result.value);
    if (!read)
      throw refuse(
        `${tool} answered without a tree. It answers { "tree": <a node or a list of nodes> }: the standard sidebar is [{ "type": "Tabs" }, { "type": "Tasks" }, { "type": "Done" }].`,
      );
    if (read.dropped.length > 0)
      throw refuse(
        `${tool} answered a tree the phone does not draw whole. It leaves out:\n${listed(read.dropped, refusalDetailMax)}\nChange each and publish again.`,
      );
  }

  async #stageFile(
    file: Awaited<ReturnType<typeof staticBundleFiles>>[number],
    into: { readonly staged: Map<string, string>; readonly created: string[] },
    signal: AbortSignal,
    root?: "interface-update",
  ): Promise<{ file: UiBuildFile; partial: string }> {
    const partial = join(this.#arriving, randomUUID());
    this.#staging.add(partial);
    into.created.push(partial);
    into.staged.set(partial, "");
    const handle = await open(partial, "wx", 0o600);
    const hash = createHash("sha256");
    let length: number;
    try {
      const response = await this.#files.download(
        file.key,
        signal,
        "ui-build",
        file.revision,
        root,
      );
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
      .set({ previous: false })
      .where("platform", "=", platform)
      .where("previous", "=", true)
      .execute();
    const before = await tx
      .updateTable("uiBuilds")
      .set({
        active: false,
        previous: true,
      })
      .where("platform", "=", platform)
      .where("active", "=", true)
      .returning("buildId")
      .execute();
    if (buildId !== null) {
      // Each time a build becomes active is a new activation; one that stays active keeps its own.
      const again = before.some((row) => row.buildId === buildId);
      await tx
        .updateTable("uiBuilds")
        .set({
          active: true,
          activatorConnectionId: activator ?? sql<string | null>`activator_connection_id`,
          activations: again ? sql<number>`activations` : sql<number>`activations + 1`,
        })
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
      .orderBy("previous", "desc")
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
    // An export copies these files. The next publish, activation or start collects them instead.
    if (archivedTreeDeletions.held) return;
    try {
      const names = await readdir(this.#directory);
      const { rows } = await sql<{ sha256: string }>`
        select distinct asset->>'sha256' as sha256
        from ui_builds cross join lateral jsonb_array_elements(files) as asset
      `.execute(this.#database);
      const referenced = new Set(rows.map(({ sha256 }) => sha256));
      for (const name of names) {
        if (
          retiredFiles.has(name) ||
          // Earlier releases downloaded into this folder too, under `.partial-` names.
          (!referenced.has(name) && /^(?:[a-f0-9]{64}|\.partial-[a-f0-9-]{36})$/u.test(name))
        )
          await rm(join(this.#directory, name), { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("Could not clean up unused interface assets", error);
    }
  }
}

/** How many files a phone interface's screens are: none without any, one for a single page. */
function screenFiles(screens: PluginStaticPages | null): number {
  if (screens === null) return 0;
  return screens.bundle ? Object.keys(screens.bundle).length : 1;
}

/** `lines` as a list of at most about `max` characters, saying how many it leaves out. */
function listed(lines: readonly string[], max: number): string {
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    size += line.length + 3;
    if (size > max && kept.length > 0) break;
    kept.push(`- ${line}`);
  }
  if (kept.length < lines.length) kept.push(`- and ${lines.length - kept.length} more lines`);
  return kept.join("\n");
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
