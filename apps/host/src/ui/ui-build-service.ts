import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appBundleMaxBytes, OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import {
  administrationCommand,
  replayAdministrationCommand,
  requirePersonalOwner,
  type CommandIdentity,
  type DatabaseSchema,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { hostApiVersion, minimumHostApiVersion } from "@opensteer/deployment-authority";
import {
  UiBuildFileSchema,
  UiBuildIdSchema,
  UiPhoneRuntimeVersionsSchema,
  uiBuildAuthorLabelMax,
  uiBuildMaximumBytes,
  uiBuildMaximumFiles,
  type UiBuild,
  type UiBuildFile,
  type UiBuildManifest,
  type UiPhoneRuntimeVersions,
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
  type MobileUiPlatform,
} from "./expo-updates.js";
import { staticBundleFiles } from "../apps/static-bundle-files.js";
import type { Actor } from "../commands/actor.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import { staticContentType } from "../server/static-distribution.js";
import type { AgentHomeFiles } from "../threads/agent-home-files.js";
import { hostSourceRevision } from "./source-revision.js";

export type UiCommand = Command<"ui.publish" | "ui.activate">;
type BuildRow = Selectable<DatabaseSchema["uiBuilds"]>;
type WebBuild = { readonly files: ReadonlyMap<string, UiBuildFile> };
type StoredManifest = { manifest: UiBuildManifest; byPath: ReadonlyMap<string, UiBuildFile> };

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
/** A phone that keeps reporting the same runtime refreshes when it was seen at most this often. */
const runtimeSeenRefreshMs = 24 * 60 * 60 * 1_000;

export class UiBuildService {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #directory: string;
  readonly #files: Pick<AgentHomeFiles, "list" | "download">;
  readonly #mutations = new MutationQueue();
  /** Partial files a publication is still staging, which collection leaves alone. */
  readonly #staging = new Set<string>();
  readonly #sourceRevision = hostSourceRevision();
  #manifests = new Map<string, StoredManifest>();
  #web: Promise<{ active: WebBuild | null; kept: WebBuild[] }> | undefined;
  #mobile: Promise<ActiveMobileUiBuild | null> | undefined;
  #phones: Promise<UiPhoneRuntimeVersions> | undefined;
  #phonesWrite: Promise<void> = Promise.resolve();

  constructor(options: {
    database: Kysely<DatabaseSchema>;
    dataDirectory: string;
    files: Pick<AgentHomeFiles, "list" | "download">;
  }) {
    this.#database = options.database;
    this.#directory = join(options.dataDirectory, "ui-builds");
    this.#files = options.files;
  }

  async get(owner: Actor["userId"]): Promise<UiState> {
    await requirePersonalOwner(this.#database, owner);
    const rows = await this.#builds();
    const platforms: UiState["platforms"] = {
      web: { active: null, builds: [] },
      mobile: { active: null, builds: [] },
    };
    for (const row of rows) {
      const build = buildView(row);
      platforms[row.platform].builds.push(build);
      if (row.active) platforms[row.platform].active = build;
    }
    // A phone's report a moment ago is part of what it reads.
    await this.#phonesWrite;
    const phones = await this.#phoneRuntimes();
    if (phones.ios || phones.android) platforms.mobile.phoneRuntimeVersions = phones;
    return { sourceRevision: this.#sourceRevision, hostApiVersion, platforms };
  }

  web() {
    this.#web ??= this.#builds("web")
      .then((rows) => {
        const kept: WebBuild[] = [];
        let active: WebBuild | null = null;
        for (const row of rows) {
          if (row.hostApiVersion < minimumHostApiVersion) continue;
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
          .select(["buildId", "createdAt", "runtimeVersions", "files", "hostApiVersion"])
          .where("platform", "=", "mobile")
          .where("active", "=", true)
          .executeTakeFirst()
          .then((row) => {
            if (!row || row.hostApiVersion < minimumHostApiVersion) return null;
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
      sawRuntime: (platform, runtimeVersion) => {
        this.#phonesWrite = this.#phonesWrite
          .then(() => this.#sawRuntime(platform, runtimeVersion))
          .catch((error: unknown) =>
            console.warn("Could not record the runtime version a phone reported", error),
          );
      },
    };
  }

  /**
   * The runtime version each platform's phones last reported, kept beside the builds: what an
   * agent publishes for. It is only ever refreshed by the next phone that checks in, so a file
   * written when it changes (and at most daily otherwise) is all it needs.
   */
  #phoneRuntimes(): Promise<UiPhoneRuntimeVersions> {
    this.#phones ??= readFile(this.#phonesPath, "utf8").then(
      (text) => {
        const parsed = UiPhoneRuntimeVersionsSchema.safeParse(JSON.parse(text));
        return parsed.success ? parsed.data : {};
      },
      () => ({}),
    );
    return this.#phones;
  }

  get #phonesPath() {
    return join(this.#directory, "phone-runtime-versions.json");
  }

  async #sawRuntime(platform: MobileUiPlatform, runtimeVersion: string) {
    const phones = await this.#phoneRuntimes();
    const seen = phones[platform];
    const now = new Date();
    if (
      seen?.runtimeVersion === runtimeVersion &&
      now.getTime() - Date.parse(seen.seenAt) < runtimeSeenRefreshMs
    )
      return;
    const next = { ...phones, [platform]: { runtimeVersion, seenAt: now.toISOString() } };
    this.#phones = Promise.resolve(next);
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const partial = `${this.#phonesPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(partial, JSON.stringify(next), { mode: 0o600 });
      await rename(partial, this.#phonesPath);
    } finally {
      await rm(partial, { force: true });
    }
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
    if (command.type === "ui.activate")
      return this.#mutations.run(() => this.#activate(actor, command, identity));
    return this.#publish(actor, command, identity, signal);
  }

  async #activate(actor: Actor, command: Command<"ui.activate">, identity: CommandIdentity) {
    const result = await this.#commit(identity, async (tx) => {
      await requirePersonalOwner(tx, actor.userId);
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
      if (row && row.hostApiVersion < minimumHostApiVersion)
        throw invalid("That build was made for an older Home. Rebuild it and publish it again.");
      await this.#setActive(tx, platform, buildId);
      await this.#prune(tx, platform);
      return { type: command.type, platform, active: row ? buildView(row) : null };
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
      return await this.#mutations.run(async () => {
        try {
          for (const [partial, sha256] of staged) {
            await rename(partial, this.blobPath(sha256));
            staged.delete(partial);
          }
          await syncDirectory(this.#directory);
          const result = await this.#commit(identity, async (tx) => {
            await requirePersonalOwner(tx, actor.userId);
            await this.#lockPlatform(tx, row.platform);
            await tx
              .insertInto("uiBuilds")
              .values({
                ...row,
                files: sql<UiBuildFile[]>`${JSON.stringify(row.files)}::jsonb`,
              })
              .execute();
            if (command.activate !== false) await this.#setActive(tx, row.platform, row.buildId);
            await this.#prune(tx, row.platform);
            return { type: command.type, build: buildView(row) };
          });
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
  ): Promise<BuildRow> {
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
    for (const required of platform === "web" ? ["index.html"] : mobileExportFiles)
      if (!paths.has(required))
        throw invalid(`Interface build must contain ${required} at its root`);
    const sizeBytes = files.reduce((total, file) => total + file.sizeBytes, 0);
    if (sizeBytes > uiBuildMaximumBytes)
      throw invalid("Interface build exceeds the 256 MiB total limit");
    const signal = within(stagingTimeoutMs(sizeBytes));

    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const manifest: UiBuildFile[] = [];
    const exported = new Map<string, string>();
    // Pipeline a few transfers through the Runner, waiting for them before pruning any blobs.
    for (let offset = 0; offset < files.length; offset += 8) {
      const batch = await Promise.allSettled(
        files.slice(offset, offset + 8).map((file) => this.#stageFile(file, into, signal)),
      );
      for (const result of batch) {
        if (result.status === "rejected") throw result.reason;
        manifest.push(result.value.file);
        if (runtimeVersions && mobileExportFiles.includes(result.value.file.path))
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
    return {
      buildId: `uib_${randomUUID()}`,
      active: false,
      platform,
      createdAt: new Date(),
      hostApiVersion,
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

  async #setActive(tx: Kysely<DatabaseSchema>, platform: UiPlatform, buildId: string | null) {
    await tx
      .updateTable("uiBuilds")
      .set({ active: false })
      .where("platform", "=", platform)
      .where("active", "=", true)
      .execute();
    if (buildId !== null) {
      await tx
        .updateTable("uiBuilds")
        .set({ active: true })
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

function buildView(row: BuildRow): UiBuild {
  return {
    buildId: row.buildId,
    platform: row.platform,
    createdAt: row.createdAt.toISOString(),
    hostApiVersion: row.hostApiVersion,
    compatible: row.hostApiVersion >= minimumHostApiVersion,
    fileCount: row.files.length,
    sizeBytes: row.sizeBytes,
    author: row.author,
    ...(row.runtimeVersions ? { runtimeVersions: row.runtimeVersions } : {}),
  };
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
