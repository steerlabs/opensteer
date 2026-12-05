import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import {
  replayAdministrationCommand,
  requirePersonalOwner,
  withAdministrationTransaction,
  type CommandIdentity,
  type DatabaseSchema,
} from "@opensteer/database";
import { hostApiVersion, minimumHostApiVersion } from "@opensteer/deployment-authority";
import {
  UiBuildFileSchema,
  UiBuildIdSchema,
  uiBuildMaximumBytes,
  uiBuildMaximumFiles,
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
import { z } from "zod";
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
const ExpoMetadataSchema = z.object({
  fileMetadata: z.object({
    ios: z.object({ bundle: z.string() }).optional(),
    android: z.object({ bundle: z.string() }).optional(),
  }),
});
const invalid = (message: string) => new OpensteerError({ code: "bad_request", message });
const notFound = () =>
  new OpensteerError({ code: "not_found", message: "That item is unavailable." });

export class UiBuildService {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #directory: string;
  readonly #files: Pick<AgentHomeFiles, "list" | "download">;
  readonly #mutations = new MutationQueue();
  readonly #sourceRevision = hostSourceRevision();
  #manifests = new Map<string, StoredManifest>();
  #web: Promise<{ active: WebBuild | null; kept: WebBuild[] }> | undefined;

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
    return this.#mutations.run(async () => {
      if (command.type === "ui.activate") {
        const result = await withAdministrationTransaction(this.#database, identity, async (tx) => {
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
          await this.#setActive(tx, platform, buildId);
          await this.#prune(tx, platform);
          return { type: command.type, platform, active: row ? buildView(row) : null };
        });
        this.#invalidate();
        await this.#cleanBlobs();
        return result;
      }

      try {
        const prior = await replayAdministrationCommand(this.#database, identity);
        if (prior) return prior.result as { type: "ui.publish"; build: UiBuild };
        const readSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
          : AbortSignal.timeout(60_000);
        const row = await this.#stage(command, author(actor), readSignal).catch(
          (error: unknown) => {
            throw raisedBeforeEffect(error instanceof Error ? error : new Error(String(error)));
          },
        );
        const result = await withAdministrationTransaction(this.#database, identity, async (tx) => {
          await requirePersonalOwner(tx, actor.userId);
          readSignal.throwIfAborted();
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
  }

  cleanup() {
    return this.#mutations.run(() => this.#cleanBlobs());
  }

  #invalidate() {
    this.#web = undefined;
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
    signal: AbortSignal,
  ): Promise<BuildRow> {
    const { platform } = command;
    const runtimeVersions = platform === "mobile" ? command.runtimeVersions : undefined;
    if (platform === "mobile" && !runtimeVersions)
      throw invalid("Name at least one mobile runtime version");

    const files = await staticBundleFiles(this.#files, command.path, {
      signal,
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
    const required = platform === "web" ? "index.html" : "metadata.json";
    if (!paths.has(required)) throw invalid(`Interface build must contain ${required} at its root`);
    const sizeBytes = files.reduce((total, file) => total + file.sizeBytes, 0);
    if (sizeBytes > uiBuildMaximumBytes)
      throw invalid("Interface build exceeds the 256 MiB total limit");

    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const manifest: UiBuildFile[] = [];
    // Pipeline a few transfers through the Runner, waiting for them before pruning any blobs.
    for (let offset = 0; offset < files.length; offset += 8) {
      const batch = await Promise.allSettled(
        files.slice(offset, offset + 8).map((file) => this.#stageFile(file, signal)),
      );
      for (const result of batch) {
        if (result.status === "rejected") throw result.reason;
        manifest.push(result.value);
      }
    }

    await syncDirectory(this.#directory);
    if (runtimeVersions) {
      const metadataFile = manifest.find((file) => file.path === "metadata.json")!;
      const metadata = await this.#expoMetadata(metadataFile);
      for (const os of ["ios", "android"] as const) {
        if (!runtimeVersions[os]) continue;
        const bundle = metadata.fileMetadata[os]?.bundle;
        if (!bundle || !paths.has(bundle))
          throw invalid(`metadata.json must name an existing ${os} bundle`);
      }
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
    signal: AbortSignal,
  ): Promise<UiBuildFile> {
    const temporary = join(this.#directory, `.partial-${randomUUID()}`);
    const handle = await open(temporary, "wx", 0o600);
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
    const sha256 = hash.digest("hex");
    await rename(temporary, this.blobPath(sha256));
    if (length !== file.sizeBytes) throw invalid(`File changed while publishing: ${file.relPath}`);
    return {
      path: file.relPath,
      sha256,
      sizeBytes: length,
      contentType: staticContentType(file.relPath),
    };
  }

  async #expoMetadata(file: UiBuildFile) {
    // Expo's metadata is JSON, separate from the bundle and assets it names.
    try {
      return ExpoMetadataSchema.parse(
        JSON.parse(await readFile(this.blobPath(file.sha256), "utf8")),
      );
    } catch {
      throw invalid("metadata.json must be valid Expo export metadata");
    }
  }

  async #lockPlatform(tx: Kysely<DatabaseSchema>, platform: UiPlatform) {
    // Activation and pruning can touch the same builds in different orders.
    await tx
      .selectFrom("uiBuilds")
      .select("buildId")
      .where("platform", "=", platform)
      .orderBy("buildId")
      .forUpdate()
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
        if (!referenced.has(name) && /^(?:[a-f0-9]{64}|\.partial-[a-f0-9-]{36})$/u.test(name))
          await rm(join(this.#directory, name), { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("Could not clean up unused interface assets", error);
    }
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
  switch (actor.kind) {
    case "person": {
      const proposer = actor.proposal?.proposedBy;
      const kind = proposer?.kind === "program" ? "automation" : proposer?.kind;
      if (kind === "run" || kind === "connection" || kind === "automation") {
        return { kind, ...(typeof proposer?.name === "string" ? { label: proposer.name } : {}) };
      }
      return { kind: "person" };
    }
    case "run":
      return { kind: "run", ...(actor.thread.title ? { label: actor.thread.title } : {}) };
    case "connection":
      return { kind: "connection", ...(actor.label ? { label: actor.label } : {}) };
    case "program":
      return { kind: "automation" };
  }
}
