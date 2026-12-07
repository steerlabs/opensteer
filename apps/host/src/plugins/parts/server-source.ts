import {
  LocalServerPackageRegistrationSchema,
  localServerRegistrationFile,
  maximumLocalServerFolderFiles,
  packageRegisteredServer,
  pluginPackageFormat,
  readPluginSnapshot,
  readVerifiedPluginSnapshot,
  storePluginSnapshot,
  type LocalServerPackageRegistration,
} from "@opensteer/agent-plugins";
import {
  agentGrantAccess,
  AppIdSchema,
  appFolderSegments,
  refused,
  RunnerIdSchema,
  type ComputerFolder,
  type RunnerId,
} from "@opensteer/core";
import type { OpensteerStore, PluginStore } from "@opensteer/database";
import type { LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import type { AppRuntimeSpec } from "@opensteer/protocol";
import {
  hostedAppMaxFileCount,
  hostedAppMaxUnpackedBytes,
  shouldExcludeHostedAppPath,
  type AppArchiveEntry,
} from "@opensteer/shared/appArchive";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { basename, join, posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import type { AgentHomeFiles } from "../../threads/agent-home-files.js";
import type { RunCapabilityTokenService } from "../../agents/run-capability.js";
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

export function serverFolderRelativeSegments(
  root: ComputerFolder,
  folder: ComputerFolder,
): string[] {
  if (root.computerId !== folder.computerId)
    throw refused("conflict", "This server folder lives on another computer.");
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
  let folderKey = "";
  for (const segment of serverFolderRelativeSegments(input.agentHome, input.folder)) {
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
      const executable = entry.executable || (entry.mode & 0o111) !== 0 || path.endsWith(".sh");
      collected.push({
        path,
        content,
        mode: input.launch ? entry.mode & 0o777 : executable ? 0o755 : 0o644,
      });
    }
  }
  if (!input.launch && collected.length === 0)
    throw refused("bad_request", "The server folder is empty.");
  return collected;
}

export type PluginPackagesTokenService = RunCapabilityTokenService<"opensteer-plugin-packages">;
type PackageScope = Awaited<ReturnType<PluginPackagesTokenService["authenticate"]>>;

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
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
  readonly runner: { readonly tokens: SignedTokenService; readonly publicUrl: URL };
  readonly canFetchSnapshot: (claims: SnapshotClaims) => Promise<boolean>;
  readonly runs?: {
    readonly tokens: PluginPackagesTokenService;
    readonly stillGranted: (scope: PackageScope, digest: string) => Promise<boolean>;
  };
  /** The packages whose versions name them without a digest format. */
  readonly packages?: Pick<PluginStore, "packagesWithoutFormat" | "renamePackage">;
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
   * the versions and server launches that named it name that one.
   */
  async upgradePackages(): Promise<void> {
    for (const from of (await this.options.packages?.packagesWithoutFormat()) ?? []) {
      let to: string;
      try {
        const files = await readPluginSnapshot(
          join(this.options.snapshotDirectory, digestSchema.parse(from)),
        );
        to = basename(await storePluginSnapshot(this.options.snapshotDirectory, files));
      } catch (error) {
        console.warn(`The plugin package ${from} could not be stored again`, error);
        continue;
      }
      await this.options.packages!.renamePackage({ from, to, format: pluginPackageFormat });
    }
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
    if (!launch.packageDigest) return;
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
      url: new URL(
        `/internal/v1/computer-plugin-packages/${claims.digest}`,
        this.options.runner.publicUrl,
      ).toString(),
      token: this.options.runner.tokens.issue(claims, 300),
    };
  }

  async computerSnapshot(token: string, digest: string) {
    const claims = this.options.runner.tokens.verify(token, snapshotClaims);
    if (claims.digest !== digest || !(await this.options.canFetchSnapshot(claims)))
      throw refused("forbidden", "Package is no longer assigned to this computer");
    return this.#files(digest);
  }

  async snapshotForRun(token: string, digest: string) {
    const runs = this.options.runs;
    if (!runs) throw refused("forbidden", "Package is not pinned to this Run");
    const scope = await runs.tokens.authenticate(token);
    if (
      !digestSchema.safeParse(digest).success ||
      !scope.pluginDigests?.includes(digest) ||
      !(await runs.stillGranted(scope, digest))
    )
      throw refused("forbidden", "Package is not pinned to this Run");
    return this.#files(digest);
  }

  async stream(token: string, digest: string, computer = false) {
    const files = await (computer
      ? this.computerSnapshot(token, digest)
      : this.snapshotForRun(token, digest));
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
      await readVerifiedPluginSnapshot(join(this.options.snapshotDirectory, digest), digest)
    ).map(({ path, mode, bytes }) => ({ path, mode, content: bytes.toString("base64") }));
  }
}

type TokenTimes = typeof SignedTokenClaimsSchema.shape;

export function packageStillGranted(options: {
  readonly store: Pick<OpensteerStore, "admitExecution">;
  readonly installed: (
    owner: PackageScope["requestedBy"],
  ) => Promise<readonly { readonly id: string; readonly digest: string }[]>;
}) {
  return async (scope: PackageScope, digest: string) => {
    const execution = await options.store
      .admitExecution({
        ownerUserId: scope.requestedBy,
        subject: { kind: "binding", bindingId: `run:${scope.runId}` },
      })
      .catch(() => null);
    if (!execution) return false;
    const grant = execution.agentConnection?.grant;
    if (grant?.scope !== "selected") return true;
    return (await options.installed(scope.requestedBy)).some(
      (plugin) =>
        plugin.digest === digest &&
        agentGrantAccess(grant, {
          kind: "plugin",
          target: { kind: "installed", pluginId: plugin.id },
        }) !== null,
    );
  };
}
