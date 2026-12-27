import {
  LocalServerPackageRegistrationSchema,
  localServerRegistrationFile,
  maximumLocalServerFolderFiles,
  packageRegisteredServer,
  pluginPackageFormat,
  readPluginSnapshotWithoutFormat,
  readVerifiedPluginSnapshot,
  storePluginSnapshot,
  type LocalServerPackageRegistration,
} from "@opensteer/agent-plugins";
import {
  hiddenTarget,
  AppIdSchema,
  appFolderSegments,
  refused,
  RunnerIdSchema,
  type ComputerFolder,
  type RunnerId,
} from "@opensteer/core";
import type { PluginLaunchPackage, PluginStore } from "@opensteer/database";
import type { LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { RunnerConnectionIdSchema, type AppRuntimeSpec } from "@opensteer/protocol";
import {
  hostedAppMaxFileCount,
  hostedAppMaxUnpackedBytes,
  shouldExcludeHostedAppPath,
  type AppArchiveEntry,
} from "@opensteer/shared/appArchive";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { existsSync } from "node:fs";
import { basename, join, posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import type { AgentHomeFiles } from "../../threads/agent-home-files.js";
import { SignedTokenClaimsSchema, type SignedTokenService } from "../../identity/host-keys.js";

export interface ServerSnapshotInput {
  readonly files: Pick<AgentHomeFiles, "list" | "download">;
  readonly agentHome: ComputerFolder;
  readonly folder: ComputerFolder;
  readonly signal?: AbortSignal;
}

const timeoutMs = 120_000;
const pageSize = 500;

function pathFor(path: string) {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\\\") ? win32 : posix;
}

/** It holds the person's notes and every other project. */
const agentHomeRefused = () =>
  refused(
    "bad_request",
    "Agent home itself can't be published. Name the plugin's own folder in it, or for a page one HTML file.",
  );

/**
 * A path as Agent home counts it. Agents know folders by their full path too, and one inside
 * Agent home names the same folder. Never Agent home itself, however it is written.
 */
export function fromAgentHome(root: ComputerFolder, path: string): string {
  const paths = pathFor(root.path);
  if (!paths.relative(root.path, paths.resolve(root.path, path))) throw agentHomeRefused();
  if (!paths.isAbsolute(path)) return path;
  // Through a link, `link/../pages` is not `pages`: never resolved here.
  if (path.split(/[\\/]/u).includes(".."))
    throw refused("bad_request", `${path} must name its folder without "..".`);
  const relative = paths.relative(root.path, path);
  if (paths.isAbsolute(relative) || relative.split(paths.sep)[0] === "..")
    throw refused("bad_request", `${path} is outside Agent home (${root.path}).`);
  return relative.split(paths.sep).join("/");
}

export function serverSourceFolder(root: ComputerFolder, path: string, target?: RunnerId) {
  if (target) {
    if (!pathFor(path).isAbsolute(path) || path.includes("\0"))
      throw refused("bad_request", "Use an absolute folder path on the target computer.");
    return { computerId: target, path };
  }
  try {
    return { ...root, path: pathFor(root.path).join(root.path, ...appFolderSegments(path)) };
  } catch {
    throw refused("bad_request", "Use a server folder inside Agent home, without traversal.");
  }
}

/** Resolve a saved source only when the Home needs it, using this computer's path rules. */
export function serverFolder(
  root: ComputerFolder,
  source: ComputerFolder | string,
): ComputerFolder {
  return typeof source === "string" ? serverSourceFolder(root, source) : source;
}

export function serverFolderRelativeSegments(
  root: ComputerFolder,
  folder: ComputerFolder,
): string[] {
  if (root.computerId !== folder.computerId)
    throw refused("conflict", "Publish this server again from its folder in Agent home.");
  const paths = pathFor(root.path);
  const relative = paths.relative(root.path, folder.path);
  if (paths.isAbsolute(relative) || relative.includes("\0"))
    throw refused("bad_request", "The server folder must live inside Agent home.");
  const parts = relative.split(paths.sep).filter(Boolean);
  if (parts.some((part) => part === "." || part === ".."))
    throw refused("bad_request", "The server folder must live inside Agent home.");
  return parts;
}

/** The same revision-checked walk supplies both server transports and hosted uploads. */
export async function collectAppSources(
  input: ServerSnapshotInput & {
    readonly portable?: boolean;
    readonly launch?: boolean;
  },
): Promise<AppArchiveEntry[]> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    ...(input.signal ? [input.signal] : []),
  ]);
  let rootScope: string | undefined;
  async function* entries(parentKey: string) {
    let cursor: string | undefined;
    do {
      const page = await input.files.list(
        {
          parentKey,
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
          ...(rootScope ? { expectedRootScope: rootScope } : {}),
        },
        signal,
      );
      rootScope ??= page.rootScope;
      yield* page.entries;
      cursor = page.cursor ?? undefined;
    } while (cursor);
  }
  const segments = serverFolderRelativeSegments(input.agentHome, input.folder);
  // A server published before that was refused is packed anew when it is moved or shared.
  if (!segments.length) throw agentHomeRefused();
  let folderKey = "";
  for (const segment of segments) {
    let found = false;
    for await (const entry of entries(folderKey)) {
      if (entry.name !== segment) continue;
      if (entry.kind === "directory") {
        found = true;
        folderKey = entry.key;
      }
      break;
    }
    if (!found) throw refused("not_found", "The server folder was not found on this computer.");
  }
  const collected: AppArchiveEntry[] = [];
  let directories = 0;
  let total = 0;
  const maxBytes = input.launch ? 24 * 1024 * 1024 : hostedAppMaxUnpackedBytes;
  const maxFiles = input.launch ? maximumLocalServerFolderFiles : hostedAppMaxFileCount;
  const windowsSource = pathFor(input.folder.path) === win32;
  const queue = [{ key: folderKey, prefix: "" }];
  for (const { key, prefix } of queue) {
    for await (const entry of entries(key)) {
      const path = prefix + entry.name;
      if (!input.launch && shouldExcludeHostedAppPath(path)) continue;
      if (input.portable && !input.launch && (path === "data" || path.startsWith("data/")))
        continue;
      if (entry.kind === "directory") {
        if (input.launch && ++directories > maxFiles)
          throw refused("bad_request", "The server folder has too many directories.");
        queue.push({ key: entry.key, prefix: path + "/" });
        continue;
      }
      if (entry.kind !== "file") {
        if (input.portable)
          throw refused("bad_request", `Cannot transfer ${path}: use a regular file or folder.`);
        continue;
      }
      if (collected.length >= maxFiles || total + entry.sizeBytes > maxBytes)
        throw refused("bad_request", "The server folder exceeds the snapshot size or file limit.");
      if (input.launch && !entry.revision)
        throw refused("conflict", "Update the hosting Device to publish server folders.");
      const response = await input.files.download(entry.key, signal, undefined, entry.revision);
      if (!response.ok) {
        await response.body?.cancel();
        throw refused("folder_unavailable", `Could not read ${path} from the server folder.`);
      }
      const content = await readBoundedResponse(response, {
        maximumBytes: Math.min(entry.sizeBytes, maxBytes - total),
        signal,
        sizeError: () => refused("conflict", "The server folder changed during publication."),
      });
      if (content.byteLength !== entry.sizeBytes)
        throw refused("conflict", "The server folder changed during publication.");
      total += content.byteLength;
      // POSIX launch packages pin the original mode. Only Windows synthesizes
      // a mode that can be missing the Device's separately reported intent.
      const mode = entry.mode & 0o777;
      const launcherMode =
        windowsSource && entry.executable && (mode & 0o111) === 0 ? mode | 0o100 : mode;
      const executable = entry.executable || (mode & 0o111) !== 0 || path.endsWith(".sh");
      collected.push({
        path,
        content,
        mode: input.launch ? launcherMode : executable ? 0o755 : 0o644,
      });
    }
  }
  if (!input.launch && collected.length === 0)
    throw refused("bad_request", "The server folder is empty.");
  return collected;
}

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const syncIdentity = z.object({
  runnerId: RunnerIdSchema,
  bootId: z.string().min(1).max(255),
  connectionId: RunnerConnectionIdSchema,
});
const syncClaims = SignedTokenClaimsSchema.extend({
  aud: z.literal("opensteer-plugin-sync"),
  ...syncIdentity.shape,
});
type SyncIdentity = z.infer<typeof syncIdentity>;
const snapshotClaims = z.discriminatedUnion("aud", [
  SignedTokenClaimsSchema.extend({
    aud: z.literal("computer-plugin-package"),
    digest: digestSchema,
    serverId: z.string(),
    runnerId: RunnerIdSchema,
    launchDigest: z.string(),
  }),
  SignedTokenClaimsSchema.extend({
    aud: z.literal("app-server-package"),
    appId: AppIdSchema,
    digest: digestSchema,
    runnerId: RunnerIdSchema,
    generation: z.number().int().positive(),
  }),
]);
export type SnapshotClaims = z.infer<typeof snapshotClaims>;

export interface ServerSourceOptions {
  readonly snapshotDirectory: string;
  /** Where a package of the company's is, which no plugin's directory holds. */
  readonly companyPackage?: (digest: string) => string | undefined;
  readonly runner: { readonly tokens: SignedTokenService };
  readonly canFetchSnapshot: (claims: SnapshotClaims) => Promise<boolean>;
  readonly sync?: {
    readonly isCurrent: (identity: SyncIdentity) => boolean;
    readonly versions: () => Promise<readonly { readonly digest: string }[]>;
  };
  /** The packages an update left without a digest format, or without their registration. */
  readonly packages?: Pick<
    PluginStore,
    "packagesWithoutFormat" | "renamePackage" | "launchPackages" | "replaceLaunchPackage"
  >;
}

export class ServerSources {
  readonly options: ServerSourceOptions;

  constructor(options: ServerSourceOptions) {
    this.options = options;
  }

  async snapshot(
    input?: ServerSnapshotInput,
    registration?: LocalServerPackageRegistration,
  ): Promise<string> {
    const launch = registration && LocalServerPackageRegistrationSchema.parse(registration);
    const files = input
      ? (await collectAppSources({ ...input, portable: true, launch: !!launch })).map(
          ({ path, content, mode }) => ({ path, mode: mode ?? 0o644, bytes: Buffer.from(content) }),
        )
      : [];
    return this.#store(files, launch);
  }

  /** Stores a package's files and, for a server the computer starts, its registration. */
  async #store(
    files: Awaited<ReturnType<typeof readVerifiedPluginSnapshot>>,
    launch?: LocalServerPackageRegistration,
  ) {
    if (launch) {
      if (files.some(({ path }) => path === localServerRegistrationFile))
        throw refused(
          "bad_request",
          `${localServerRegistrationFile} is reserved for the server registration.`,
        );
      files.push({
        path: localServerRegistrationFile,
        mode: 0o600,
        bytes: Buffer.from(canonicalJson(launch)),
      });
    }
    const root = await storePluginSnapshot(this.options.snapshotDirectory, files);
    if (launch)
      await packageRegisteredServer(root, join(this.options.snapshotDirectory, "plugin-data"));
    return basename(root);
  }

  /**
   * A package stored before its version recorded the format of its digest is named by a digest
   * no reader accepts now. Each is stored again, once, under the digest its files make today, and
   * the versions and server launches that named it name that one. One from before #668 (2026-11-18)
   * also lacks the registration its computer checks a launch against: it gets the one its version
   * records, once. One that cannot be read or registered, or whose files are not the ones its digest
   * names, stays as it is, is said in the log, and is tried again at the next start.
   */
  async upgradePackages(): Promise<void> {
    const { packages, snapshotDirectory } = this.options;
    if (!packages) return;
    const left = new Set<string>();
    for (const from of await packages.packagesWithoutFormat())
      await Promise.resolve()
        .then(() =>
          readPluginSnapshotWithoutFormat(join(snapshotDirectory, digestSchema.parse(from)), from),
        )
        .then((files) => storePluginSnapshot(snapshotDirectory, files))
        .then(
          (to) => packages.renamePackage({ from, to: basename(to), format: pluginPackageFormat }),
          (error) => {
            left.add(from);
            console.warn(`The plugin package ${from} could not be stored again`, error);
          },
        );
    for (const { pluginId, version, digest: from, launch } of await packages.launchPackages()) {
      if (left.has(from)) continue;
      await this.#registered(from, launch)
        .then(async (to) => {
          if (to !== from)
            await packages.replaceLaunchPackage({
              pluginId,
              version,
              from,
              to,
              format: pluginPackageFormat,
            });
        })
        .catch((error: unknown) =>
          console.warn(`The server package ${from} could not be registered`, error),
        );
    }
  }

  /** The package itself, or, where it holds no registration, the same files with one. */
  async #registered(digest: string, launch: PluginLaunchPackage["launch"]): Promise<string> {
    const { snapshotDirectory } = this.options;
    const root = join(snapshotDirectory, digestSchema.parse(digest));
    if (existsSync(join(root, localServerRegistrationFile))) return digest;
    return this.#store(await readVerifiedPluginSnapshot(root, digest), launchRegistration(launch));
  }

  packageSource(spec: AppRuntimeSpec): AppRuntimeSpec["packageSource"] {
    if (!spec.targetRunnerId || !spec.snapshotDigest) return;
    return this.#signedSource({
      aud: "app-server-package",
      appId: spec.appId,
      digest: spec.snapshotDigest,
      runnerId: spec.targetRunnerId,
      generation: spec.generation,
    });
  }

  computerSource(serverId: string, runnerId: RunnerId, launch: LocalMcpLaunch) {
    // Only a program or an address has a package here to fetch.
    if (!("packageDigest" in launch) || !launch.packageDigest) return;
    return this.#signedSource({
      aud: "computer-plugin-package",
      serverId,
      runnerId,
      digest: launch.packageDigest,
      launchDigest: localMcpLaunchDigest(launch),
    });
  }

  #signedSource(
    claims:
      | Omit<Extract<SnapshotClaims, { aud: "app-server-package" }>, keyof TokenTimes>
      | Omit<Extract<SnapshotClaims, { aud: "computer-plugin-package" }>, keyof TokenTimes>,
  ) {
    return {
      token: this.options.runner.tokens.issue(claims, 300),
    };
  }

  async computerSnapshot(token: string, digest: string) {
    const claims = this.options.runner.tokens.verify(token, snapshotClaims);
    if (claims.digest !== digest || !(await this.options.canFetchSnapshot(claims)))
      throw refused("forbidden", "Package is no longer assigned to this computer");
    return this.#files(digest);
  }

  issueRunnerSyncToken(identity: SyncIdentity) {
    const { tokens } = this.options.runner;
    const token = tokens.issue(
      { aud: "opensteer-plugin-sync", ...syncIdentity.parse(identity) },
      900,
    );
    const { exp } = tokens.verify(token, syncClaims);
    return { token, tokenExpiresAt: new Date(exp * 1_000).toISOString() };
  }

  async syncSnapshot(token: string, digest: string) {
    const {
      sync,
      runner: { tokens },
    } = this.options;
    try {
      const identity = tokens.verify(token, syncClaims);
      if (
        sync?.isCurrent(identity) &&
        digestSchema.safeParse(digest).success &&
        (await sync.versions()).some((version) => version.digest === digest)
      ) {
        const files = await this.#files(digest);
        if (sync.isCurrent(identity)) return files;
      }
    } catch {
      // Unavailable packages and invalid sync credentials have the same response.
    }
    throw hiddenTarget("That item is unavailable.", "not_found");
  }

  async stream(token: string, digest: string, computer = false) {
    const files = await (computer
      ? this.computerSnapshot(token, digest)
      : this.syncSnapshot(token, digest));
    return Readable.from(
      (function* () {
        yield "[";
        for (const [index, file] of files.entries()) {
          if (index) yield ",";
          yield JSON.stringify(file);
        }
        yield "]";
      })(),
    );
  }

  async #files(digest: string) {
    return (
      await readVerifiedPluginSnapshot(
        this.options.companyPackage?.(digest) ?? join(this.options.snapshotDirectory, digest),
        digest,
      )
    ).map(({ path, mode, bytes }) => ({ path, mode, content: bytes.toString("base64") }));
  }
}

type TokenTimes = typeof SignedTokenClaimsSchema.shape;

/**
 * The registration a recorded launch came from. A launch names its own program by its place in the
 * package and carries the package's folders in its environment; a registration does neither.
 */
function launchRegistration(launch: PluginLaunchPackage["launch"]) {
  if (launch.type === "streamable-http")
    return LocalServerPackageRegistrationSchema.parse({ name: "server", url: launch.url });
  const { type: _type, packageDigest: _digest, pluginId: _plugin, command, env, ...rest } = launch;
  const { PLUGIN_ROOT: _root, PLUGIN_DATA: _data, ...declared } = env;
  return LocalServerPackageRegistrationSchema.parse({
    name: "server",
    launch: { ...rest, command: command.replace(/^\$\{PLUGIN_ROOT\}\//u, "./"), env: declared },
  });
}
