import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, utimes } from "node:fs/promises";
import { archivedTreeDeletions } from "../transfer/archived-tree-deletions.js";
import { join, posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AppHostedDeploymentIdSchema,
  AppIdSchema,
  AppPublishInputSchema,
  OpensteerError,
  appBundleMaxBytes,
  appBundleMaxFileBytes,
  appBundleMaxFiles,
  appFolderSegments,
  appMaxBytes,
  hostedAppMaxFailureMessageBytes,
  raisedBeforeEffect,
  type App,
  type AppAccessGrantor,
  type AppAccessView,
  type AppApiGrantAccess,
  type AppBundleManifest,
  type AppHostedKind,
  type AppHostedView,
  type AppId,
  type AppListItem,
  type AppPublishInput,
  type AppServerSpec,
  type AppUiSlot,
  type AppVersionSummary,
  type ComputerFolder,
  type RunnerId,
  type UiSurfaceBinding,
  type UserId,
} from "@opensteer/core";
import {
  admitCommand,
  OpensteerStore,
  TriggerStore,
  resolveResourceAccess,
  lineageAllowsPersonalContext,
  replayAdministrationCommand,
  type AppAccessGrant,
  type AppAccessRecord,
  type AppApiStatus,
  type AppAuthorization,
  type AppKvEntry,
  type AppHostedRecord,
  type AppRecord,
  type AppStore,
  type CommandIdentity,
  type PublishedApp,
} from "@opensteer/database";
import {
  appShareNext,
  type AppAccessGranted,
  type AppHostedLogsResult,
  type AppRuntimeSpec,
  type RunnerAppState,
  type RunnerConnectionId,
} from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import {
  createAppArchive,
  type AppArchiveEntry,
  type CreatedAppArchive,
} from "@opensteer/shared/appArchive";
import { createPrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { appFrameHeaders, prepareAppHtml, type AppTheme } from "@opensteer/shared/appFrame";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import type { RunToolScope, RunToolTokenService } from "../agents/run-tool-tokens.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import type { ConnectionCaller, ProgramCaller } from "../mcp/agent-caller.js";
import type { AppTabPort } from "../tabs/ports.js";
import type { AgentHomeFiles } from "../threads/agent-home-files.js";
import {
  appCorsHeaders,
  appOriginHeaders,
  appRequestPath,
  requestAppHttp,
  type AppHttpResponse,
  type AppOriginMode,
} from "./app-proxy.js";
import { AppTunnelError, type AppRunnerConnection, type AppTunnelHub } from "./app-tunnel-hub.js";
import { snapshotAppFolder } from "./app-snapshot.js";
import type { HostedAppsClientPort } from "./hosted-apps-client.js";
import type { HostedAppSummary } from "@opensteer/control-plane-protocol";

/** Who asks: the person from a client, an agent from its Run, or an automation script. */
export type AppActor =
  | { readonly kind: "person"; readonly ownerId: UserId }
  | { readonly kind: "run"; readonly claims: RunToolScope }
  | { readonly kind: "program"; readonly caller: ProgramCaller };

type AppReader = AppActor | { kind: "connection"; caller: ConnectionCaller };
/**
 * Who changes an app's access list: the person on their session, or an agent the door admitted,
 * whose authority the store admits again where it writes.
 */
export type AppAccessActor =
  | { readonly kind: "person"; readonly ownerId: UserId }
  | { readonly kind: "agent"; readonly authority: CommandAuthority };
type AccessCommand<
  K extends
    | "app.access.grant"
    | "app.access.revoke"
    | "app.host.deploy"
    | "app.host.cancel"
    | "app.host.remove",
> = Extract<Command, { readonly type: K }>;
type AppPublishActor =
  | { readonly kind: "run"; readonly claims: RunToolScope }
  | { readonly kind: "program"; readonly caller: ProgramCaller };

export interface AppCallLifetime {
  readonly signal?: AbortSignal;
  readonly checkLive?: () => Promise<void>;
}

/**
 * Which client surfaces are invalidated by an app change. Every change refreshes app records
 * (`apps.list` / `apps.get`), while view reloads, tab projections, and UI surface lists are
 * scoped to mutations that can actually change them.
 */
export interface AppChangeEffect {
  /** Served app content, version, runtime state, or API access changed: open views should reload. */
  readonly view?: boolean;
  /** Tab-visible app properties (`name`, `kind`, `state`, or deletion) changed. */
  readonly tab?: boolean;
  /** Bound UI surfaces (`apps.surfaces.list`) may have changed. */
  readonly surfaces?: boolean;
}

/**
 * Fans out an `AppService` change into the realtime `host.apps.changed` notice and (only when
 * tab-visible fields changed) the tab projection + resource announcement.
 */
export function dispatchAppChange(
  targets: {
    readonly notifyRealtime: (
      ownerId: UserId,
      message: {
        readonly type: "host.apps.changed";
        readonly appIds: AppId[];
        readonly viewAppIds: AppId[];
        readonly surfacesChanged: boolean;
      },
    ) => void;
    readonly notifyTabs?: ((appIds: AppId[]) => void) | undefined;
    readonly announceTabResource: () => void;
  },
  ownerId: UserId,
  appIds: AppId[],
  effect?: AppChangeEffect,
): void {
  const view = effect?.view ?? true;
  const tab = effect?.tab ?? true;
  const surfaces = effect?.surfaces ?? true;
  targets.notifyRealtime(ownerId, {
    type: "host.apps.changed",
    appIds,
    viewAppIds: view ? appIds : [],
    surfacesChanged: surfaces,
  });
  if (tab) {
    targets.notifyTabs?.(appIds);
    targets.announceTabResource();
  }
}

const appMetadataChange: AppChangeEffect = { view: false, tab: false, surfaces: false };
const appSurfaceChange: AppChangeEffect = { view: false, tab: false, surfaces: true };
const appRenameChange: AppChangeEffect = { view: false, tab: true, surfaces: true };
const appApiAccessChange: AppChangeEffect = { view: true, tab: false, surfaces: false };
const appRuntimeChange: AppChangeEffect = { view: true, tab: true, surfaces: true };

interface AppServiceOptions {
  readonly dataDirectory: string;
  readonly apps: AppStore;
  readonly files: Pick<AgentHomeFiles, "list" | "download">;
  /** The hosting computer's Agent home, which every server folder lives in. */
  readonly agentHome: () => Promise<ComputerFolder>;
  readonly tokens: Pick<RunToolTokenService, "reauthorize">;
  readonly tunnels: Pick<
    AppTunnelHub,
    "connection" | "start" | "stop" | "sync" | "close" | "connect" | "accept"
  >;
  readonly tabs: Pick<AppTabPort, "removeTabs">;
  /** Notifies the owner's clients and tab projection about changed apps and affected surfaces. */
  readonly changed: (ownerId: UserId, appIds: AppId[], effect?: AppChangeEffect) => void;
  /** Cloud publishing client backed by the linked Opensteer Account (static and server apps). */
  readonly hostedApps?: HostedAppsClientPort;
}

interface Actual {
  readonly connectionId: RunnerConnectionId;
  readonly generation: number;
  readonly state: "running" | "stopped" | "failed";
}
interface Computer {
  readonly connection: AppRunnerConnection;
  /** Settles once the complete-set sync answered; false means connects stay unavailable. */
  readonly synced: Promise<boolean>;
}

const unavailable = () =>
  new OpensteerError({ code: "not_found", message: "App content is unavailable" });
const missing = () => new OpensteerError({ code: "not_found", message: "App not found" });
const startTimeoutMs = 30_000;
const blobGcGraceMs = 10 * 60 * 1_000;
const bundleMaxDepth = 10;

const bundleMimeTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".wasm": "application/wasm",
};

function bundleContentType(relativePath: string): string | null {
  const dot = relativePath.lastIndexOf(".");
  if (dot < 0 || dot < relativePath.lastIndexOf("/")) return null;
  return bundleMimeTypes[relativePath.slice(dot).toLowerCase()] ?? null;
}

function joinComputerPath(root: string, segments: readonly string[]): string {
  if (segments.length === 0) return root;
  const isWindows = /^[A-Za-z]:[\\/]/u.test(root) || root.startsWith("\\\\");
  return isWindows ? win32.join(root, ...segments) : posix.join(root, ...segments);
}

export class AppService {
  readonly #views = new Map<string, { appId: AppId; userId: UserId }>();
  readonly #tokensByPair = new Map<string, string>();
  readonly #locks = new KeyedMutationQueue();
  /** Deploys this Host follows; closing the Host stops following, never the cloud's deploy. */
  readonly #hostedJobs = new Set<Promise<void>>();
  readonly #hostedControllers = new Map<AppId, AbortController>();
  readonly #hostedClosing = new AbortController();
  #hostedCleanupRetryTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #computers = new Map<RunnerId, Computer>();
  readonly #actual = new Map<AppId, Actual>();
  readonly #revocations = new Set<(appId: AppId, accessIds?: readonly string[]) => void>();
  readonly #bridgeRevocations = new Set<(appId: AppId) => void>();
  readonly #directory: string;
  readonly #blobsDirectory: string;
  readonly #options: AppServiceOptions;
  constructor(options: AppServiceOptions) {
    this.#options = options;
    this.#directory = join(options.dataDirectory, "apps");
    this.#blobsDirectory = join(this.#directory, "blobs");
  }

  /** Publishes HTML, a static bundle folder, or starts and verifies a server on its fixed port. */
  async publish(
    scopeOrActor: RunToolScope | { readonly kind: "program"; readonly caller: ProgramCaller },
    operationKey: string,
    input: AppPublishInput,
    lifetime: AppCallLifetime = {},
  ): Promise<{ appId: AppId; version: number }> {
    input = AppPublishInputSchema.parse(input);
    if (input.static && input.start !== undefined)
      throw new OpensteerError({
        code: "bad_request",
        message:
          "Use either static: true for a static bundle folder or start for a server, not both",
      });
    const actor: AppPublishActor =
      "kind" in scopeOrActor ? scopeOrActor : { kind: "run", claims: scopeOrActor };
    const scope = actor.kind === "run" ? runScope(actor.claims) : programScope(actor.caller);
    const publishKey = actor.kind === "run" ? operationKey : `${actor.caller.key}:${operationKey}`;
    const lockKey =
      input.appId ??
      `${actor.kind === "run" ? actor.claims.runId : actor.caller.key}:${operationKey}`;
    return this.#locks.run(lockKey, async () => {
      await this.#admit(actor, lifetime, input.start !== undefined);
      const replay = await this.#options.apps.publication(scope.runId, publishKey);
      if (replay) return { appId: AppIdSchema.parse(replay.appId), version: replay.version };
      const { agentHome } = await this.#options.apps.authorizeRun(scope, input.start !== undefined);
      const previous = input.appId
        ? await this.#options.apps.get(scope.userId, input.appId)
        : undefined;
      const result =
        input.start !== undefined
          ? await this.#publishServer(
              actor,
              scope,
              publishKey,
              input,
              input.start,
              agentHome,
              previous,
              lifetime,
            )
          : input.static
            ? await this.#publishBundle(actor, scope, publishKey, input, previous, lifetime)
            : await this.#publishHtml(actor, scope, publishKey, input, previous, lifetime);
      // A server version made the app private: its visitors' open responses end now.
      if (result.revokedAccess.length) this.#endVisits(result.appId, result.revokedAccess);
      // A new version drops active API access until approved: end existing bridge SSE streams.
      this.#endBridge(result.appId);
      this.#options.changed(scope.userId, [result.appId], appRuntimeChange);
      return { appId: result.appId, version: result.version };
    });
  }

  async #publishServer(
    actor: AppPublishActor,
    run: ReturnType<typeof runScope> | ReturnType<typeof programScope>,
    publishKey: string,
    input: AppPublishInput,
    start: string,
    agentHome: ComputerFolder,
    previous: PublishedApp | undefined,
    lifetime: AppCallLifetime,
  ) {
    let segments: string[];
    try {
      segments = appFolderSegments(input.path);
    } catch {
      throw new OpensteerError({
        code: "bad_request",
        message: "Use an app folder inside Agent home, without traversal",
      });
    }
    const server: AppServerSpec = {
      folder: {
        computerId: agentHome.computerId,
        path: joinComputerPath(agentHome.path, segments),
      },
      command: start,
      ...(input.persistentData !== undefined ? { persistentData: input.persistentData } : {}),
    };
    await this.#ready(agentHome.computerId, lifetime.signal);
    await this.#admit(actor, lifetime, true);
    const reservation = previous
      ? await this.#options.apps.prepareServer(
          {
            scope: run,
            appId: previous.id,
            computerId: agentHome.computerId,
          },
          this.#authorize(actor, lifetime),
        )
      : await this.#options.apps.reserve(
          {
            scope: run,
            creationKey: `${run.runId ?? run.callerKey ?? "program"}:${publishKey}`,
            name: input.name,
            computerId: agentHome.computerId,
          },
          this.#authorize(actor, lifetime),
        );
    if (previous) this.#options.changed(run.userId, [previous.id], appRuntimeChange);
    const spec: AppRuntimeSpec = {
      appId: reservation.appId,
      version: (previous?.latestVersion ?? 0) + 1,
      generation: reservation.generation,
      port: reservation.port,
      folder: server.folder,
      agentHome,
      command: server.command,
    };
    const abandon = async () => {
      if (reservation.published) {
        await this.#options.apps.cancelStart(spec.appId, spec.generation);
        await this.#halt(spec.folder.computerId, spec.appId, spec.generation).catch(
          () => undefined,
        );
        this.#options.changed(run.userId, [spec.appId], appRuntimeChange);
      } else {
        const record = await this.#options.apps.markDeleting(
          run.userId,
          spec.appId,
          this.#options.tabs.removeTabs,
        );
        try {
          await this.#halt(record.computerId, record.id, record.server!.generation);
          await this.#remove(record);
        } catch {
          this.#options.changed(run.userId, [spec.appId], appRuntimeChange);
        }
      }
    };
    try {
      await this.#launch(run.userId, spec, actor, lifetime);
    } catch (error) {
      await abandon();
      lifetime.signal?.throwIfAborted();
      throw startFailure(error);
    }
    try {
      await this.#admit(actor, lifetime, true);
      return await this.#options.apps.commit(
        {
          scope: run,
          appId: spec.appId,
          name: input.name,
          publishKey,
          expectedVersion: spec.version,
          server,
          serverGeneration: spec.generation,
        },
        this.#authorize(actor, lifetime),
      );
    } catch (error) {
      await abandon();
      throw error;
    }
  }

  async #publishHtml(
    actor: AppPublishActor,
    scope: ReturnType<typeof runScope> | ReturnType<typeof programScope>,
    publishKey: string,
    input: AppPublishInput,
    previous: PublishedApp | undefined,
    lifetime: AppCallLifetime,
  ) {
    if (!/\.html?$/iu.test(input.path))
      throw new OpensteerError({
        code: "bad_request",
        message: "Publish an HTML file (.html or .htm), or give start to publish a server folder",
      });
    // The file service resolves these opaque path segments inside Agent home.
    const segments = input.path.replace(/^\.\//u, "").split("/");
    if (
      segments.some(
        (part) =>
          !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"),
      )
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "Use an HTML file path inside Agent home",
      });
    const signal = AbortSignal.any([
      AbortSignal.timeout(30_000),
      ...(lifetime.signal ? [lifetime.signal] : []),
    ]);
    let key = "";
    let revision: string | undefined;
    let rootScope: string | undefined;
    for (const [index, name] of segments.entries()) {
      let cursor: string | undefined;
      let found = false;
      do {
        const page = await this.#options.files.list(
          {
            parentKey: key,
            limit: 500,
            ...(cursor ? { cursor } : {}),
            ...(rootScope ? { expectedRootScope: rootScope } : {}),
          },
          signal,
        );
        rootScope ??= page.rootScope;
        const entry = page.entries.find((candidate) => candidate.name === name);
        if (entry) {
          if (entry.kind !== (index === segments.length - 1 ? "file" : "directory"))
            throw unavailable();
          key = entry.key;
          revision = entry.revision;
          found = true;
          break;
        }
        cursor = page.cursor ?? undefined;
      } while (cursor);
      if (!found) throw unavailable();
    }
    if (!revision)
      throw new OpensteerError({
        code: "conflict",
        reason: "unsupported-runner",
        message: "Update the hosting computer to publish apps from Agent home.",
      });
    const response = await this.#options.files
      .download(key, signal, "app-html", revision)
      .catch((error) => {
        if (error instanceof OpensteerError && error.reason === "file-too-large")
          throw new OpensteerError({
            code: "bad_request",
            message: "App HTML exceeds the 5 MiB limit",
          });
        throw error;
      });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const bytes = await readBoundedResponse(response, {
      maximumBytes: appMaxBytes,
      signal,
      sizeError: () =>
        new OpensteerError({ code: "bad_request", message: "App HTML exceeds the 5 MiB limit" }),
    });
    if (!bytes.byteLength)
      throw new OpensteerError({ code: "bad_request", message: "App HTML is empty" });
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new OpensteerError({ code: "bad_request", message: "App HTML must be UTF-8" });
    }
    await this.#admit(actor, lifetime, false);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // A digest names complete immutable bytes; interrupted writes cannot replace another version.
    await createPrivateFileAtomically(
      join(this.#directory, sha256),
      Buffer.from(bytes).toString("utf8"),
    );
    await this.#admit(actor, lifetime, false);
    const result = await this.#options.apps.commit(
      {
        scope,
        ...(previous ? { appId: previous.id } : {}),
        name: input.name,
        publishKey,
        html: { sha256, sizeBytes: bytes.byteLength },
      },
      this.#authorize(actor, lifetime),
    );
    // Publishing HTML over a server stops it; its port stays reserved for the app.
    if (previous && result.retiredServer)
      await this.#halt(previous.computerId, previous.id, result.retiredServer.generation).catch(
        () => undefined,
      );
    return result;
  }

  async #publishBundle(
    actor: AppPublishActor,
    scope: ReturnType<typeof runScope> | ReturnType<typeof programScope>,
    publishKey: string,
    input: AppPublishInput,
    previous: PublishedApp | undefined,
    lifetime: AppCallLifetime,
  ) {
    let segments: string[];
    try {
      segments = appFolderSegments(input.path);
    } catch {
      throw new OpensteerError({
        code: "bad_request",
        message: "Use a static bundle folder inside Agent home, without traversal",
      });
    }
    const signal = AbortSignal.any([
      AbortSignal.timeout(60_000),
      ...(lifetime.signal ? [lifetime.signal] : []),
    ]);
    let rootKey = "";
    let rootScope: string | undefined;
    for (const name of segments) {
      let cursor: string | undefined;
      let found = false;
      do {
        const page = await this.#options.files.list(
          {
            parentKey: rootKey,
            limit: 500,
            ...(cursor ? { cursor } : {}),
            ...(rootScope ? { expectedRootScope: rootScope } : {}),
          },
          signal,
        );
        rootScope ??= page.rootScope;
        const entry = page.entries.find((candidate) => candidate.name === name);
        if (entry) {
          if (entry.kind !== "directory")
            throw new OpensteerError({
              code: "bad_request",
              message: "Static bundle path must be a folder containing index.html",
            });
          rootKey = entry.key;
          found = true;
          break;
        }
        cursor = page.cursor ?? undefined;
      } while (cursor);
      if (!found) throw unavailable();
    }

    const collected: Array<{
      readonly relPath: string;
      readonly key: string;
      readonly revision: string;
      readonly contentType: string;
    }> = [];
    const walk = async (dirKey: string, prefix: string, depth: number): Promise<void> => {
      if (depth > bundleMaxDepth)
        throw new OpensteerError({
          code: "bad_request",
          message: `Static bundle exceeds maximum folder depth (${bundleMaxDepth})`,
        });
      let cursor: string | undefined;
      do {
        const page = await this.#options.files.list(
          {
            parentKey: dirKey,
            limit: 500,
            ...(cursor ? { cursor } : {}),
            ...(rootScope ? { expectedRootScope: rootScope } : {}),
          },
          signal,
        );
        rootScope ??= page.rootScope;
        for (const entry of page.entries) {
          if (entry.name.startsWith(".")) continue;
          if (entry.name === "node_modules" || (depth === 0 && entry.name === "package.json"))
            throw new OpensteerError({
              code: "bad_request",
              message:
                "Publish the built static output folder (such as dist/), not a source project containing package.json or node_modules",
            });
          const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.kind === "directory") {
            await walk(entry.key, relPath, depth + 1);
          } else if (entry.kind === "file") {
            if (collected.length >= appBundleMaxFiles)
              throw new OpensteerError({
                code: "bad_request",
                message: `Static bundle exceeds the ${appBundleMaxFiles}-file limit`,
              });
            const contentType = bundleContentType(relPath);
            if (!contentType)
              throw new OpensteerError({
                code: "bad_request",
                message: `Unsupported file type in static bundle: ${relPath}`,
              });
            if (!entry.revision)
              throw new OpensteerError({
                code: "conflict",
                reason: "unsupported-runner",
                message: "Update the hosting computer to publish apps from Agent home.",
              });
            collected.push({ relPath, key: entry.key, revision: entry.revision, contentType });
          }
        }
        cursor = page.cursor ?? undefined;
      } while (cursor);
    };
    await walk(rootKey, "", 0);
    if (!collected.some((file) => file.relPath === "index.html"))
      throw new OpensteerError({
        code: "bad_request",
        message: "Static bundle folder must contain index.html at its root",
      });

    const manifest: Record<
      string,
      { readonly sha256: string; readonly sizeBytes: number; readonly contentType: string }
    > = {};
    let totalBytes = 0;
    for (const file of collected) {
      const response = await this.#options.files
        .download(file.key, signal, "app-html", file.revision)
        .catch((error) => {
          if (error instanceof OpensteerError && error.reason === "file-too-large")
            throw new OpensteerError({
              code: "bad_request",
              message: `File ${file.relPath} exceeds the 5 MiB per-file limit`,
            });
          throw error;
        });
      if (!response.ok) {
        await response.body?.cancel();
        throw unavailable();
      }
      const bytes = await readBoundedResponse(response, {
        maximumBytes: appBundleMaxFileBytes,
        signal,
        sizeError: () =>
          new OpensteerError({
            code: "bad_request",
            message: `File ${file.relPath} exceeds the 5 MiB per-file limit`,
          }),
      });
      totalBytes += bytes.byteLength;
      if (totalBytes > appBundleMaxBytes)
        throw new OpensteerError({
          code: "bad_request",
          message: "Static bundle exceeds the 20 MiB total limit",
        });
      if (file.relPath === "index.html") {
        if (bytes.byteLength === 0)
          throw new OpensteerError({ code: "bad_request", message: "Bundle index.html is empty" });
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new OpensteerError({
            code: "bad_request",
            message: "Bundle index.html must be UTF-8",
          });
        }
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const blobPath = join(this.#blobsDirectory, sha256);
      await createPrivateFileAtomically(blobPath, bytes);
      const touched = new Date();
      await utimes(blobPath, touched, touched).catch(() => undefined);
      manifest[file.relPath] = {
        sha256,
        sizeBytes: bytes.byteLength,
        contentType: file.contentType,
      };
    }

    await this.#admit(actor, lifetime, false);
    const result = await this.#options.apps.commit(
      {
        scope,
        ...(previous ? { appId: previous.id } : {}),
        name: input.name,
        publishKey,
        bundle: { manifest, totalBytes },
      },
      this.#authorize(actor, lifetime),
    );
    if (previous && result.retiredServer)
      await this.#halt(previous.computerId, previous.id, result.retiredServer.generation).catch(
        () => undefined,
      );
    return result;
  }

  /** Retires abandoned reservations, drains pending hosted cleanups, then deletes unreferenced HTML and bundle blobs. */
  async collectGarbage(
    options?: number | { readonly graceMs?: number; readonly drainHostedCleanups?: boolean },
  ): Promise<void> {
    const graceMs = typeof options === "number" ? options : (options?.graceMs ?? blobGcGraceMs);
    const drainHostedCleanups =
      typeof options === "number" ? true : options?.drainHostedCleanups !== false;
    if (drainHostedCleanups) {
      await this.drainPendingHostedCleanups().catch(() => undefined);
    }
    for (const reservation of await this.#options.apps.abandonedReservations()) {
      if (reservation.deleting) continue;
      await this.#options.apps.markDeleting(
        reservation.ownerId,
        reservation.id,
        this.#options.tabs.removeTabs,
      );
    }
    const cutoff = Date.now() - graceMs;
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const referencedHtml = new Set(await this.#options.apps.referencedDigests());
    for (const name of await readdir(this.#directory)) {
      if (!/^[0-9a-f]{64}$/u.test(name) || referencedHtml.has(name)) continue;
      const target = join(this.#directory, name);
      const info = await stat(target).catch(() => null);
      if (info && info.mtimeMs <= cutoff)
        await archivedTreeDeletions.delete(() => rm(target, { force: true }));
    }
    let blobNames: string[];
    try {
      blobNames = await readdir(this.#blobsDirectory);
    } catch {
      blobNames = [];
    }
    if (blobNames.length > 0) {
      const referencedBlobs = new Set(await this.#options.apps.referencedBundleDigests());
      for (const name of blobNames) {
        if (!/^[0-9a-f]{64}$/u.test(name) || referencedBlobs.has(name)) continue;
        const target = join(this.#blobsDirectory, name);
        const info = await stat(target).catch(() => null);
        if (info && info.mtimeMs <= cutoff)
          await archivedTreeDeletions.delete(() => rm(target, { force: true }));
      }
    }
  }

  async get(ownerId: UserId, appId: string, database?: AppStore["database"]): Promise<App> {
    return this.#view(await this.#options.apps.get(ownerId, appId, database));
  }

  /**
   * The person's own read of one app: whether it is shared, and its access list with each
   * entry's link. Only the person's session reads links.
   */
  async read(
    ownerId: UserId,
    appId: string,
    options?: { readonly refreshCloud?: boolean },
  ): Promise<App & { access: AppAccessView }> {
    const local = await this.get(ownerId, appId);
    const [app] = await this.#withAccess(ownerId, [local]);
    if (
      options?.refreshCloud &&
      app?.access.hostedAvailable &&
      app.hosted &&
      !app.hosted.operation &&
      Date.now() - Date.parse(app.hosted.updatedAt) > 10_000
    ) {
      const remote = await this.#options.hostedApps
        ?.get(app.appId, AbortSignal.timeout(2_000))
        .catch(() => null);
      if (remote?.hostedAppId === app.hosted.deploymentId) {
        const byId = new Map(remote.access.map((entry) => [entry.accessId, entry]));
        const entries = app.access.entries.flatMap((entry) => {
          const current = byId.get(entry.accessId);
          return current ? [{ ...entry, lastUsedAt: current.lastUsedAt }] : [];
        });
        return {
          ...app,
          hosted: hostedView(hostedRecord(remote)),
          shared: entries.length > 0,
          access: { ...app.access, entries },
        };
      }
    }
    return app!;
  }

  /**
   * Whether each app is shared, read in the same statement as the apps; for the person, also
   * each app's access list with its links. Nobody but the person is given a link: a link is a
   * capability, and the person copies it from the app's Share control.
   */
  async list(actor: AppReader, query?: string, lifetime: AppCallLifetime = {}): Promise<App[]> {
    await this.#admit(actor, lifetime, false, "read");
    const apps = (
      await this.#options.apps.list(ownerOf(actor), query, this.#authorize(actor, lifetime, "read"))
    ).map((app) => this.#view(app));
    return actor.kind === "person" ? this.#withAccess(ownerOf(actor), apps) : apps;
  }

  /**
   * Shares a cloud-published app (static or server) with anyone who has the link, recorded with
   * who granted it. Its result holds no link, for anyone: the link exists only in the person's
   * own reads of the app and on their screen.
   */
  async grantAccess(
    actor: AppAccessActor,
    command: AccessCommand<"app.access.grant">,
  ): Promise<AppAccessGranted> {
    const { ownerId, identity } = accessIdentity(actor, command);
    const appId = parseAppId(command.appId);
    const result = (grant: AppAccessGrant): AppAccessGranted => ({
      type: command.type,
      appId,
      shared: true,
      accessId: grant.accessId,
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt,
      next: appShareNext,
    });
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const replay = await this.#replayAccessCommand<AppAccessGrant>(identity);
      if (replay) return result(replay);
      const hostedApps = this.#options.hostedApps;
      if (!hostedApps) throw sharingUnavailable();
      const current = await this.#options.apps.get(ownerId, appId);
      if (!current.hosted) {
        if (!(await hostedApps.isAvailable())) throw sharingUnavailable();
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "conflict",
            reason: "app-share-not-published",
            message: "Publish this app to Opensteer's cloud before sharing it.",
          }),
        );
      }
      const expiresAt = command.expiresAt ? new Date(command.expiresAt) : null;
      if (expiresAt && expiresAt <= new Date()) {
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "bad_request",
            message: "Choose an end for this link that is still to come.",
          }),
        );
      }
      const proposedAccessId = randomUUID();
      const remote = await hostedApps.grantAccess(appId, {
        accessId: proposedAccessId,
        expiresAt: expiresAt?.toISOString() ?? null,
      });
      let grant: Awaited<ReturnType<AppStore["grantAccess"]>>;
      try {
        grant = await this.#options.apps.grantAccess({
          ownerId,
          appId,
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
      if (current.hosted.status === "unshared" && current.hosted.live) {
        await this.#options.apps
          .updateHostedDeployment(ownerId, appId, {
            ...current.hosted,
            status: "live",
            unsharedAt: null,
            cleanupAt: null,
            updatedAt: new Date(),
          })
          .catch(() => undefined);
      }
      this.#options.changed(ownerId, [appId], appMetadataChange);
      return result(grant);
    });
  }

  /** Ends one entry of an app's access list, or every one: the app is private again. */
  async revokeAccess(
    actor: AppAccessActor,
    command: AccessCommand<"app.access.revoke">,
  ): Promise<{ type: "app.access.revoke"; appId: AppId; revoked: number }> {
    const { ownerId, identity } = accessIdentity(actor, command);
    const appId = parseAppId(command.appId);
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const replay = await this.#replayAccessCommand<{ revoked: readonly string[] }>(identity);
      if (replay) return { type: command.type, appId, revoked: replay.revoked.length };
      const current = await this.#options.apps.get(ownerId, appId);
      const hostedApps = this.#options.hostedApps;
      let remote: HostedAppSummary | null | undefined;
      let removed = false;
      if (current.hosted) {
        if (!hostedApps) throw sharingUnavailable();
        try {
          ({ hostedApp: remote } = await hostedApps.revokeAccess(appId, command.accessId));
          if (!command.accessId && current.hosted.operation && !current.hosted.live) {
            this.#abortHostedJob(appId);
            const cancelled = await hostedApps.cancel(appId, { removeIfNeverLive: true });
            remote = cancelled.hostedApp;
            removed = cancelled.removed;
          }
        } catch {
          throw outcomeUnknown("Opensteer could not confirm that sharing stopped in the cloud.");
        }
      }
      const { revoked } = await this.#options.apps.revokeAccess({
        ownerId,
        appId,
        ...(command.accessId ? { accessId: command.accessId } : {}),
        identity,
      });
      if (removed) {
        await this.#options.apps.deleteHostedDeployment(ownerId, appId);
      } else if (remote && (!current.hosted?.operation || remote.operation?.cancelling)) {
        await this.#saveHosted(ownerId, appId, remote);
        if (remote.operation?.cancelling) {
          const cancelling = remote;
          this.#startHostedJob(appId, (signal) =>
            this.#followHosted(ownerId, appId, cancelling, signal),
          );
        }
      }
      if (revoked.length) this.#endVisits(appId, revoked);
      this.#options.changed(ownerId, [appId], appMetadataChange);
      return { type: command.type, appId, revoked: revoked.length };
    });
  }

  /**
   * Publishes an app to Opensteer's cloud (`apps/hosted-apps`):
   * - Static apps (HTML or static bundle): packaged from local disk and committed synchronously
   *   after their files reach R2.
   * - Server apps: registered immediately so a link can be minted, then packaged, uploaded,
   *   built, and started asynchronously while this Host follows progress into the app record.
   */
  async deployHosted(
    actor: AppAccessActor,
    command: AccessCommand<"app.host.deploy">,
  ): Promise<App> {
    const ownerId = actor.kind === "person" ? actor.ownerId : actor.authority.caller.userId;
    const appId = parseAppId(command.appId);
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const hostedApps = this.#options.hostedApps;
      if (!hostedApps) throw sharingUnavailable();
      const app = await this.#options.apps.get(ownerId, appId);
      const kind: AppHostedKind = app.version.server ? "server" : "static";

      // One deploy at a time: reject conflicting mutations while a server deploy runs, and avoid
      // re-packaging when an identical deploy is already active locally or in the cloud.
      const hasMutation = (sourceVersion: number) =>
        command.env !== undefined ||
        command.persistentData !== undefined ||
        app.version.version !== sourceVersion;
      if (app.hosted?.operation) {
        if (kind === "static" || hasMutation(app.hosted.operation.sourceVersion)) {
          throw raisedBeforeEffect(
            new OpensteerError({
              code: "conflict",
              message:
                "A cloud publish is already in progress. Cancel it or wait for it to finish before making another change.",
            }),
          );
        }
        return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
      }

      if (kind === "static") {
        const snapshot = await this.#snapshotStaticApp(app.version);
        const registered = await hostedApps.register(app.id, app.name, "static");
        const deployed = await hostedApps.deploy(
          {
            appId: app.id,
            kind: "static",
            expectedHostedAppId: registered.hostedAppId,
            name: app.name,
            sourceVersion: app.version.version,
            sourceSha256: snapshot.sha256,
          },
          snapshot.archive,
        );
        await this.#options.apps.upsertHostedDeployment(ownerId, app.id, hostedRecord(deployed));
        this.#options.changed(ownerId, [app.id], appMetadataChange);
        return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
      }

      const registered = await hostedApps.register(app.id, app.name, "server");
      if (registered.operation) {
        await this.#options.apps.upsertHostedDeployment(ownerId, app.id, hostedRecord(registered));
        this.#options.changed(ownerId, [app.id], appMetadataChange);
        this.#startHostedJob(app.id, (signal) =>
          this.#followHosted(ownerId, app.id, registered, signal),
        );
        if (hasMutation(registered.operation.sourceVersion)) {
          throw new OpensteerError({
            code: "conflict",
            message:
              "A cloud publish is already in progress. Cancel it or wait for it to finish before making another change.",
          });
        }
        return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
      }
      const operation = {
        stage: "packaging" as const,
        sourceVersion: app.version.version,
        startedAt: new Date(),
      };
      await this.#options.apps.upsertHostedDeployment(
        ownerId,
        app.id,
        hostedRecord(registered, { operation }),
      );
      this.#options.changed(ownerId, [app.id], appMetadataChange);
      this.#startHostedJob(app.id, (signal) =>
        this.#hostedDeploy(ownerId, app, command, registered, operation, signal),
      );
      return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
    });
  }

  /** Cancels an active cloud publish immediately (and optionally removes an unpublished draft). */
  async cancelHosted(
    actor: AppAccessActor,
    command: AccessCommand<"app.host.cancel">,
  ): Promise<App> {
    const ownerId = actor.kind === "person" ? actor.ownerId : actor.authority.caller.userId;
    const appId = parseAppId(command.appId);
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const app = await this.#options.apps.get(ownerId, appId);
      if (!app.hosted) {
        return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
      }
      if (!this.#options.hostedApps) {
        throw new OpensteerError({
          code: "conflict",
          reason: "hosted-apps-unavailable",
          message: "Sign in to your Opensteer account to manage shared apps.",
        });
      }
      this.#abortHostedJob(app.id);
      let cancelled: Awaited<ReturnType<HostedAppsClientPort["cancel"]>>;
      try {
        cancelled = await this.#options.hostedApps.cancel(app.id, {
          removeIfNeverLive:
            command.removeIfNeverLive ?? (!app.hosted.live && app.hosted.status === "draft"),
        });
      } catch (error) {
        if (error instanceof OpensteerError && error.code === "not_found") {
          await this.#options.apps.deleteHostedDeployment(ownerId, app.id);
          this.#options.changed(ownerId, [app.id], appMetadataChange);
          return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
        }
        if (app.hosted.operation) {
          this.#startHostedJob(app.id, (signal) =>
            this.#followHosted(ownerId, app.id, null, signal),
          );
        }
        throw outcomeUnknown(
          "Opensteer could not confirm the publish was cancelled in the cloud. Try again.",
        );
      }
      if (cancelled.removed) {
        await this.#options.apps.deleteHostedDeployment(ownerId, app.id);
      } else if (cancelled.hostedApp) {
        await this.#saveHosted(ownerId, app.id, cancelled.hostedApp);
        if (cancelled.hostedApp.operation) {
          this.#startHostedJob(app.id, (signal) =>
            this.#followHosted(ownerId, app.id, cancelled.hostedApp, signal),
          );
        }
      }
      this.#options.changed(ownerId, [app.id], appMetadataChange);
      return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
    });
  }

  /** Packages an HTML file or static bundle version from local disk into a deterministic archive. */
  async #snapshotStaticApp(version: PublishedApp["version"]): Promise<CreatedAppArchive> {
    const entries: AppArchiveEntry[] = [];
    if (version.bundle) {
      for (const [relPath, file] of Object.entries(version.bundle)) {
        const blobPath = join(this.#blobsDirectory, file.sha256);
        const info = await stat(blobPath).catch(() => null);
        if (!info || info.size !== file.sizeBytes) throw unavailable();
        const bytes = await readFile(blobPath).catch(() => null);
        if (!bytes) throw unavailable();
        if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw unavailable();
        const isHtml = file.contentType.startsWith("text/html");
        const content = isHtml
          ? Buffer.from(
              prepareAppHtml(
                new TextDecoder("utf-8", { fatal: true }).decode(bytes),
                "light",
                true,
                {
                  bridgeAvailable: false,
                },
              ),
              "utf8",
            )
          : bytes;
        entries.push({ path: relPath, content, mode: 0o644 });
      }
    } else {
      const html = await this.#content(version, "light", true, true);
      entries.push({ path: "index.html", content: Buffer.from(html, "utf8"), mode: 0o644 });
    }
    return createAppArchive(entries);
  }

  /** Picks up deploys a stopped Host left: follows the cloud's, and ends its own as interrupted. */
  async resumeHostedOperations(): Promise<void> {
    const hostedApps = this.#options.hostedApps;
    if (!hostedApps) return;
    // Drain any orphaned cloud cleanups shortly after boot without adding startup hot-path queries.
    this.#scheduleHostedCleanupRetry(15_000);
    for (const { ownerId, appId, stage } of await this.#options.apps.listHostedOperations()) {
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
            initial = await hostedApps.get(appId, signal);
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
  }

  /** Stops following deploys; the cloud carries them on and the next start picks them up. */
  async closeHostedOperations(): Promise<void> {
    if (this.#hostedCleanupRetryTimer) {
      clearTimeout(this.#hostedCleanupRetryTimer);
      this.#hostedCleanupRetryTimer = undefined;
    }
    this.#hostedClosing.abort();
    for (const controller of this.#hostedControllers.values()) controller.abort();
    this.#hostedControllers.clear();
    await Promise.allSettled(this.#hostedJobs);
  }

  #abortHostedJob(appId: AppId): void {
    const existing = this.#hostedControllers.get(appId);
    if (existing) {
      this.#hostedControllers.delete(appId);
      existing.abort();
    }
  }

  #startHostedJob(appId: AppId, run: (signal: AbortSignal) => Promise<void>): void {
    this.#abortHostedJob(appId);
    const controller = new AbortController();
    this.#hostedControllers.set(appId, controller);
    const signal = AbortSignal.any([this.#hostedClosing.signal, controller.signal]);
    const tracked = run(signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.#hostedControllers.get(appId) === controller) {
          this.#hostedControllers.delete(appId);
        }
        this.#hostedJobs.delete(tracked);
      });
    this.#hostedJobs.add(tracked);
  }

  #scheduleHostedCleanupRetry(delayMs = 15_000): void {
    if (this.#hostedClosing.signal.aborted || this.#hostedCleanupRetryTimer) return;
    this.#hostedCleanupRetryTimer = setTimeout(() => {
      this.#hostedCleanupRetryTimer = undefined;
      if (this.#hostedClosing.signal.aborted) return;
      void this.drainPendingHostedCleanups()
        .then(async () => {
          const remaining = await this.#options.apps.listPendingHostedCleanups().catch(() => []);
          if (remaining.length > 0) {
            this.#scheduleHostedCleanupRetry(Math.min(delayMs * 2, 60_000));
          }
        })
        .catch(() => undefined);
    }, delayMs);
    this.#hostedCleanupRetryTimer.unref();
  }

  async #hostedDeploy(
    ownerId: UserId,
    app: PublishedApp,
    command: AccessCommand<"app.host.deploy">,
    registered: HostedAppSummary,
    operation: NonNullable<AppHostedRecord["operation"]>,
    signal: AbortSignal,
  ): Promise<void> {
    const hostedApps = this.#options.hostedApps!;
    const server = app.version.server!;
    let stage: "packaging" | "uploading" = "packaging";
    let accepted: HostedAppSummary;
    try {
      const snapshot = await snapshotAppFolder({
        files: this.#options.files,
        agentHome: await this.#options.agentHome(),
        folder: server.folder,
        signal,
      });
      if (signal.aborted) return;
      stage = "uploading";
      // Re-check under the per-app lock before uploading so a concurrent delete/remove/republish
      // never races with an upload that could recreate resources in the cloud.
      const stillOwned = await this.#locks.run(app.id, async () => {
        if (signal.aborted) return false;
        const latest = await this.#options.apps.get(ownerId, app.id).catch(() => null);
        if (!latest?.hosted || latest.hosted.deploymentId !== registered.hostedAppId) return false;
        return this.#saveHosted(ownerId, app.id, registered, { ...operation, stage });
      });
      if (!stillOwned) return;
      const effectivePersistentData = command.persistentData ?? server.persistentData;
      accepted = await hostedApps.deploy(
        {
          appId: app.id,
          kind: "server",
          expectedHostedAppId: registered.hostedAppId,
          name: app.name,
          sourceVersion: operation.sourceVersion,
          sourceSha256: snapshot.sha256,
          startCommand: server.command,
          ...(effectivePersistentData !== undefined
            ? { persistentData: effectivePersistentData }
            : {}),
          ...(command.env !== undefined ? { env: command.env } : {}),
        },
        snapshot.archive,
        signal,
      );
    } catch (error) {
      if (signal.aborted) return;
      const deterministicRefusal =
        stage === "packaging" ||
        (error instanceof OpensteerError &&
          (error.code === "bad_request" ||
            error.code === "unauthorized" ||
            error.code === "not_found" ||
            error.code === "conflict"));
      // The upload may have landed though its answer did not: inspect the cloud before marking failed.
      let current: HostedAppSummary | null = null;
      let statusUnknown = false;
      try {
        current = await hostedApps.get(app.id, signal);
      } catch (getError) {
        if (signal.aborted) return;
        if (getError instanceof OpensteerError && getError.code === "not_found") {
          await this.#clearRemovedHosted(ownerId, app.id);
          return;
        }
        statusUnknown = true;
      }
      if (current?.operation) {
        accepted = current;
      } else if (current && this.#summarySettledOperation(current, operation.startedAt)) {
        // The cloud already finished or failed this deploy (e.g. fast env-only build reuse).
        await this.#saveHosted(ownerId, app.id, current).catch(() => undefined);
        return;
      } else if (!deterministicRefusal && statusUnknown) {
        // Both upload response and status check failed transiently: keep following until the cloud
        // can confirm whether the upload landed so a completed cloud deploy is never lost.
        await this.#followHosted(ownerId, app.id, null, signal, { settleIfIdle: true });
        return;
      } else {
        await this.#saveHosted(ownerId, app.id, current ?? registered, undefined, {
          stage,
          sourceVersion: operation.sourceVersion,
          message: failureWords(error),
          at: new Date(),
        }).catch(() => undefined);
        return;
      }
    }
    await this.#followHosted(ownerId, app.id, accepted, signal);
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
    const hostedApps = this.#options.hostedApps!;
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
    const app = await this.#options.apps.get(ownerId, appId).catch(() => null);
    const hosted = app?.hosted;
    if (!hosted?.operation) {
      await this.#saveHosted(ownerId, appId, summary);
      return;
    }
    if (this.#summarySettledOperation(summary, hosted.operation.startedAt)) {
      await this.#saveHosted(ownerId, appId, summary);
      return;
    }
    const outcome = await this.#options.apps.updateHostedDeployment(ownerId, appId, {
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
    if (outcome === "updated") this.#options.changed(ownerId, [appId], appMetadataChange);
  }

  async #clearRemovedHosted(ownerId: UserId, appId: AppId): Promise<void> {
    await this.#options.apps.deleteHostedDeployment(ownerId, appId).catch(() => undefined);
    this.#options.changed(ownerId, [appId], appMetadataChange);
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
      summary = (await this.#options.hostedApps?.get(appId, signal)) ?? null;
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
    const app = await this.#options.apps.get(ownerId, appId).catch(() => null);
    const hosted = app?.hosted;
    if (!hosted?.operation) return;
    if (summary && this.#summarySettledOperation(summary, hosted.operation.startedAt)) {
      await this.#saveHosted(ownerId, appId, summary);
      return;
    }
    const outcome = await this.#options.apps.updateHostedDeployment(ownerId, appId, {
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
    if (outcome === "updated") this.#options.changed(ownerId, [appId], appMetadataChange);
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
    operation?: AppHostedRecord["operation"],
    failure?: AppHostedRecord["failure"],
  ): Promise<boolean> {
    const outcome = await this.#options.apps.updateHostedDeployment(
      ownerId,
      appId,
      hostedRecord(summary, { operation, failure }),
    );
    if (outcome === "updated") this.#options.changed(ownerId, [appId], appMetadataChange);
    return outcome !== "missing";
  }

  /** Destroys the cloud deployment (static or server), cancels any active build, and revokes share links. */
  async removeHosted(
    actor: AppAccessActor,
    command: AccessCommand<"app.host.remove">,
  ): Promise<App> {
    const ownerId = actor.kind === "person" ? actor.ownerId : actor.authority.caller.userId;
    const appId = parseAppId(command.appId);
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const app = await this.#options.apps.get(ownerId, appId);
      if (app.hosted) {
        if (!this.#options.hostedApps) {
          throw new OpensteerError({
            code: "conflict",
            reason: "hosted-apps-unavailable",
            message: "Sign in to your Opensteer account to manage shared apps.",
          });
        }
        this.#abortHostedJob(app.id);
        try {
          await this.#options.hostedApps.remove(app.id);
        } catch {
          throw outcomeUnknown(
            "Opensteer could not confirm the hosted app was removed from the cloud. Try again.",
          );
        }
        await this.#options.apps.deleteHostedDeployment(ownerId, app.id);
        this.#options.changed(ownerId, [app.id], appMetadataChange);
      }
      return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
    });
  }

  /** Fetches recent runtime logs/events for a cloud-hosted server app (owner only). */
  async hostedLogs(ownerId: UserId, appIdInput: string): Promise<AppHostedLogsResult> {
    const appId = parseAppId(appIdInput);
    const app = await this.#options.apps.get(ownerId, appId);
    if (!app.hosted) {
      throw new OpensteerError({
        code: "not_found",
        message: "This app is not hosted in the cloud.",
      });
    }
    if (!this.#options.hostedApps) {
      throw new OpensteerError({
        code: "conflict",
        reason: "hosted-apps-unavailable",
        message: "Sign in to your Opensteer account to read hosted app logs.",
      });
    }
    const result = await this.#options.hostedApps.logs(app.id);
    return {
      appId: app.id,
      deploymentId: AppHostedDeploymentIdSchema.parse(result.hostedAppId),
      logs: result.logs,
      truncated: result.truncated,
    };
  }

  async #readmitCommandActor(
    actor: AppAccessActor,
    ownerId: UserId,
    command: Command,
  ): Promise<void> {
    if (actor.kind !== "agent") return;
    const admission = await admitCommand(this.#options.apps.database, {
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
  }

  async #replayAccessCommand<Result>(identity: CommandIdentity): Promise<Result | undefined> {
    try {
      const replay = await replayAdministrationCommand(this.#options.apps.database, identity);
      return replay?.result as Result | undefined;
    } catch (error) {
      throw error instanceof OpensteerError ? raisedBeforeEffect(error) : error;
    }
  }

  async #withAccess(
    ownerId: UserId,
    apps: readonly App[],
  ): Promise<Array<App & { access: AppAccessView }>> {
    const appIds = apps.map((app) => app.appId);
    const [records, boundSlots] = await Promise.all([
      this.#options.apps.access(ownerId, appIds),
      this.#options.apps.boundSlotsByApp
        ? this.#options.apps.boundSlotsByApp(ownerId, appIds)
        : Promise.resolve(new Map<AppId, AppUiSlot[]>()),
    ]);
    const hostedAvailable =
      this.#options.hostedApps && apps.length > 0
        ? await this.#options.hostedApps.isAvailable()
        : false;
    const byApp = new Map<AppId, AppAccessRecord[]>();
    for (const record of records)
      byApp.set(record.appId, [...(byApp.get(record.appId) ?? []), record]);
    return apps.map((app) => {
      const entries = byApp.get(app.appId) ?? [];
      const slots = boundSlots.get(app.appId);
      const hostedEntries = entries.flatMap((entry) =>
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
      return {
        ...app,
        ...(slots && slots.length > 0 ? { boundSlots: [...slots] } : {}),
        shared: hostedEntries.length > 0,
        access: {
          available: Boolean(app.hosted),
          hostedAvailable,
          entries: hostedEntries,
        },
      };
    });
  }

  /** Ended entries: their visitors' open responses end now. */
  #endVisits(appId: AppId, accessIds: readonly string[]): void {
    for (const listener of this.#revocations) listener(appId, accessIds);
  }

  #endBridge(appId: AppId): void {
    for (const listener of this.#bridgeRevocations) listener(appId);
  }

  /** Subscribes to targeted App Bridge revocations (grant revoke, rollback, republish, delete). */
  onBridgeRevoked(listener: (appId: AppId) => void): () => void {
    this.#bridgeRevocations.add(listener);
    return () => this.#bridgeRevocations.delete(listener);
  }

  async listVersions(ownerId: UserId, appId: string): Promise<AppVersionSummary[]> {
    return this.#options.apps.listVersions(ownerId, appId);
  }

  async grantApiAccess(
    ownerId: UserId,
    appId: string,
    version: number,
    access: AppApiGrantAccess,
  ): Promise<App & { access: AppAccessView }> {
    const id = parseAppId(appId);
    await this.#options.apps.grantApiAccess(ownerId, id, version, access);
    this.#endBridge(id);
    this.#options.changed(ownerId, [id], appApiAccessChange);
    return this.read(ownerId, id);
  }

  async revokeApiAccess(
    ownerId: UserId,
    appId: string,
    version?: number,
  ): Promise<App & { access: AppAccessView }> {
    const id = parseAppId(appId);
    await this.#options.apps.revokeApiAccess(ownerId, id, version);
    this.#endBridge(id);
    this.#options.changed(ownerId, [id], appApiAccessChange);
    return this.read(ownerId, id);
  }

  async checkApiAccess(ownerId: UserId, appId: string): Promise<AppApiStatus> {
    return this.#options.apps.checkApiAccess(ownerId, appId);
  }

  async rollback(
    ownerId: UserId,
    appId: string,
    version: number,
  ): Promise<App & { access: AppAccessView }> {
    const id = parseAppId(appId);
    const { app, retiredServer, retiredHosted, revokedAccess } = await this.#options.apps.rollback(
      ownerId,
      id,
      version,
    );
    if (retiredServer)
      await this.#halt(app.computerId, app.id, retiredServer.generation).catch(() => undefined);
    if (revokedAccess.length) this.#endVisits(app.id, revokedAccess);
    this.#endBridge(id);
    if (retiredHosted) await this.drainPendingHostedCleanups().catch(() => undefined);
    this.#options.changed(ownerId, [id], appRuntimeChange);
    return this.read(ownerId, id);
  }

  kvGet(ownerId: UserId, appId: string, key: string): Promise<AppKvEntry | null> {
    return this.#options.apps.kvGet(ownerId, appId, key);
  }

  kvList(ownerId: UserId, appId: string, prefix?: string): Promise<AppKvEntry[]> {
    return this.#options.apps.kvList(ownerId, appId, prefix);
  }

  kvSet(ownerId: UserId, appId: string, key: string, value: unknown): Promise<AppKvEntry> {
    return this.#options.apps.kvSet(ownerId, appId, key, value);
  }

  kvDelete(ownerId: UserId, appId: string, key: string): Promise<boolean> {
    return this.#options.apps.kvDelete(ownerId, appId, key);
  }

  listSurfaces(ownerId: UserId): Promise<UiSurfaceBinding[]> {
    return this.#options.apps.listSurfaces(ownerId);
  }

  async bindSurface(ownerId: UserId, slot: AppUiSlot, appId: string): Promise<UiSurfaceBinding[]> {
    const { surfaces, affectedAppIds } = await this.#options.apps.bindSurface(ownerId, slot, appId);
    if (affectedAppIds.length > 0)
      this.#options.changed(ownerId, [...affectedAppIds], appSurfaceChange);
    return surfaces;
  }

  async resetSurface(ownerId: UserId, slot: AppUiSlot): Promise<UiSurfaceBinding[]> {
    const { surfaces, affectedAppIds } = await this.#options.apps.resetSurface(ownerId, slot);
    if (affectedAppIds.length > 0)
      this.#options.changed(ownerId, [...affectedAppIds], appSurfaceChange);
    return surfaces;
  }

  async rename(ownerId: UserId, appId: string, name: string): Promise<App> {
    const id = parseAppId(appId);
    await this.#options.apps.rename(ownerId, id, name);
    this.#options.changed(ownerId, [id], appRenameChange);
    return this.get(ownerId, id);
  }

  /**
   * Persists running intent, then starts on the saved computer and fixed port. Offline,
   * the intent waits for reconnect. A failure stays failed until an explicit retry.
   */
  async start(actor: AppActor, appId: string, lifetime: AppCallLifetime = {}): Promise<App> {
    const id = parseAppId(appId);
    const ownerId = ownerOf(actor);
    const command = { type: "app.start", appId: id, idempotencyKey: "app.start" } as Command;
    return this.#locks.run(id, async () => {
      await this.#admit(actor, lifetime, true, "read-write", command);
      const app = await this.#options.apps.get(ownerId, id);
      if (this.#computers.has(app.computerId)) await this.#ready(app.computerId, lifetime.signal);
      else if (actor.kind !== "person") throw startFailure(new ComputerOfflineError());
      await this.#admit(actor, lifetime, true, "read-write", command);
      const record = await this.#options.apps.setDesiredState(
        ownerId,
        id,
        "running",
        this.#authorize(actor, lifetime, "read-write", true, command),
      );
      this.#options.changed(ownerId, [id], appRuntimeChange);
      if (actor.kind === "person" && !this.#computers.has(record.computerId))
        return this.get(ownerId, id);
      let dispatched = false;
      try {
        const spec = await this.#spec(record);
        await this.#launch(ownerId, spec, actor, lifetime, () => {
          dispatched = true;
        });
      } catch (error) {
        if (!dispatched || lifetime.signal?.aborted) {
          await this.#options.apps.cancelStart(id, record.server.generation);
          await this.#halt(record.computerId, id, record.server.generation).catch(() => undefined);
          this.#options.changed(ownerId, [id], appRuntimeChange);
          lifetime.signal?.throwIfAborted();
          throw startFailure(error);
        }
        const current = await this.#options.apps.get(ownerId, id);
        // A Stop or Delete that overtook this start owns the outcome.
        if (
          actor.kind !== "person" &&
          current.server?.generation === record.server.generation &&
          !(error instanceof ComputerOfflineError)
        )
          throw startFailure(error);
        return this.#view(current);
      }
      return this.get(ownerId, id);
    });
  }

  /** Persists stopped intent before any I/O, so it beats a pending start and survives reconnect. */
  async stop(actor: AppActor, appId: string, lifetime: AppCallLifetime = {}): Promise<App> {
    await this.#live(lifetime);
    const id = parseAppId(appId);
    const ownerId = ownerOf(actor);
    const record = await this.#options.apps.setDesiredState(
      ownerId,
      id,
      "stopped",
      this.#authorize(actor, lifetime),
    );
    this.#options.changed(ownerId, [id], appRuntimeChange);
    if (!this.#computers.has(record.computerId)) return this.get(ownerId, id);
    try {
      await this.#halt(record.computerId, id, record.server.generation);
    } catch {
      throw outcomeUnknown(
        "Opensteer could not confirm this app's server stopped. It stays stopped and its computer stops it on reconnect.",
      );
    }
    return this.get(ownerId, id);
  }

  /**
   * Withdraws viewing first, stops the exact process tree, then removes the records and
   * the app's tabs together. The folder stays on disk.
   */
  async delete(actor: AppActor, appId: string, lifetime: AppCallLifetime = {}): Promise<void> {
    await this.#live(lifetime);
    const id = parseAppId(appId);
    const ownerId = ownerOf(actor);
    const record = await this.#options.apps.markDeleting(
      ownerId,
      id,
      this.#options.tabs.removeTabs,
      this.#authorize(actor, lifetime),
    );
    this.#abortHostedJob(id);
    this.#revoke(id);
    this.#options.changed(ownerId, [id], appRuntimeChange);
    // Tear down any hosted cloud deployment immediately (independent of whether the local
    // computer is online); markDeleting already enqueued durable cleanup for retries.
    if (record.hosted && this.#options.hostedApps)
      try {
        await this.#options.hostedApps.remove(id);
        await this.#options.apps.completePendingHostedCleanup(id);
      } catch {
        this.#scheduleHostedCleanupRetry();
        this.#options.changed(ownerId, [id], appMetadataChange);
        throw outcomeUnknown(
          "Opensteer could not confirm this app's cloud deployment was removed. Delete it again once online.",
        );
      }
    if (record.server)
      try {
        await this.#halt(record.computerId, id, record.server.generation);
      } catch {
        this.#options.changed(ownerId, [id], appRuntimeChange);
        throw outcomeUnknown(
          "Opensteer could not confirm this app's server stopped. The app is hidden and its deletion finishes when its computer reconnects.",
        );
      }
    await this.#locks.run(id, () => this.#remove(record));
  }

  /** Retries any durably queued cloud hosted-app removals until Control Plane confirms them gone. */
  async drainPendingHostedCleanups(): Promise<void> {
    if (!this.#options.hostedApps) return;
    const pending = await this.#options.apps.listPendingHostedCleanups();
    for (const appId of pending) {
      try {
        await this.#options.hostedApps.remove(appId);
        await this.#options.apps.completePendingHostedCleanup(appId);
      } catch {
        // Leave queued for the next sweep/reconnect/delete retry.
      }
    }
  }

  /** Ending viewing: of the whole app (deletion), or of the visitors of these entries. */
  onRevoked(listener: (appId: AppId, accessIds?: readonly string[]) => void): () => void {
    this.#revocations.add(listener);
    return () => this.#revocations.delete(listener);
  }

  /**
   * Reconciles the computer's complete desired set before app connects are allowed.
   * A fresh Runner holds no trusted state, so running intent restarts here.
   */
  async onRunnerConnected(computerId: RunnerId): Promise<void> {
    const connection = this.#options.tunnels.connection(computerId);
    if (!connection) return;
    const computer: Computer = { connection, synced: this.#reconcile(computerId, connection) };
    this.#computers.set(computerId, computer);
    await computer.synced;
  }

  /** Servers on a lost connection are offline; the Runner's own cleanup stops them. */
  async onRunnerDisconnected(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
  ): Promise<void> {
    const computer = this.#computers.get(computerId);
    if (computer?.connection.connectionId !== connectionId) return;
    this.#computers.delete(computerId);
    for (const [appId, actual] of this.#actual)
      if (actual.connectionId === connectionId) this.#actual.delete(appId);
    await this.#announceComputer(computerId);
  }

  /** Actual state from the current connection, including exits nobody asked for. */
  async onAppState(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
    report: Pick<RunnerAppState, "appId" | "generation" | "state" | "error">,
  ): Promise<void> {
    const appId = parseAppId(report.appId);
    if (!this.#observe(computerId, connectionId, appId, report.generation, report.state)) return;
    await this.#options.apps.setLastError(
      appId,
      report.generation,
      report.state === "failed" ? (report.error ?? "App server failed") : null,
    );
    const record = await this.#options.apps.record(appId);
    if (record) this.#options.changed(record.ownerId, [appId], appRuntimeChange);
  }

  /** The person's view of an app: its frame's path, and the app as the person reads it. */
  async view(ownerId: UserId, appId: string, theme: AppTheme) {
    const app = await this.read(ownerId, appId);
    const pair = `${app.appId}:${ownerId}`;
    const token = this.#tokensByPair.get(pair) ?? randomBytes(32).toString("base64url");
    this.#tokensByPair.set(pair, token);
    this.#views.set(token, { appId: app.appId, userId: ownerId });
    return { app, path: `/v1/apps/${app.appId}/${theme}/${token}/` };
  }

  async authorizeView(appId: string, token: string): Promise<PublishedApp> {
    const view = this.#views.get(token);
    if (!view || view.appId !== appId) throw unavailable();
    return this.#options.apps.get(view.userId, appId);
  }

  async response(input: {
    appId: string;
    token?: string;
    userId?: UserId;
    originMode?: AppOriginMode;
    mintBridgeToken?: (version: number) => string;
    theme: AppTheme;
    path: string;
    prefix: string;
    method: string;
    headers: import("node:http").IncomingHttpHeaders;
    body?: Readable;
    signal: AbortSignal;
  }): Promise<AppHttpResponse> {
    const userId = input.originMode ? input.userId : this.#views.get(input.token ?? "")?.userId;
    if (!userId) throw unavailable();
    const app = input.originMode
      ? await this.#options.apps.get(userId, input.appId)
      : await this.authorizeView(input.appId, input.token ?? "");
    const bridgeToken =
      input.originMode && input.mintBridgeToken
        ? input.mintBridgeToken(app.version.version)
        : undefined;
    const wantsHtml = input.headers.accept?.includes("text/html") ?? input.path === "/";
    if (!app.version.server) {
      if (!["GET", "HEAD"].includes(input.method)) throw unavailable();
      if (app.version.bundle) {
        return this.#bundleResponse({
          bundle: app.version.bundle,
          path: input.path,
          method: input.method,
          accept: input.headers.accept,
          theme: input.theme,
          originMode: input.originMode,
          ...(bridgeToken ? { bridgeToken } : {}),
          visitor: false,
        });
      }
      if ((input.originMode ? input.path.split("?")[0] : input.path) !== "/") throw unavailable();
      const html = await this.#content(
        app.version,
        input.theme,
        !!input.originMode,
        false,
        bridgeToken,
      );
      return {
        status: 200,
        headers: {
          ...(input.originMode
            ? {
                ...appOriginHeaders(input.originMode),
                "content-type": "text/html; charset=utf-8",
                "cache-control": "private, no-store",
              }
            : { ...appFrameHeaders(), ...appCorsHeaders }),
          "content-length": String(Buffer.byteLength(html)),
        },
        body: Readable.from(input.method === "HEAD" ? [] : [html]),
      };
    }
    // Viewing never starts a server.
    const state = this.#view(app).state;
    if (state !== "running")
      return this.#errorResponse(
        503,
        stateMessage[state],
        input.theme,
        wantsHtml,
        input.originMode,
      );
    try {
      return await requestAppHttp({
        ...input,
        ...(bridgeToken ? { bridgeToken } : {}),
        connect: (signal) => this.connect(input.appId, userId, signal),
      });
    } catch (error) {
      if (input.signal.aborted) throw error;
      if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 413)
        return this.#errorResponse(
          413,
          "App request exceeds the 32 MiB limit",
          input.theme,
          false,
          input.originMode,
        );
      if (error instanceof OpensteerError && error.code === "not_found")
        return this.#errorResponse(
          404,
          "This app is no longer available.",
          input.theme,
          wantsHtml,
          input.originMode,
        );
      return this.#errorResponse(
        503,
        "This app's server did not answer. Try again, or restart it from Apps.",
        input.theme,
        wantsHtml,
        input.originMode,
      );
    }
  }

  /** A tunnel to the exact running generation, never a start. */
  async connect(appId: string, userId: UserId, signal: AbortSignal) {
    const app = await this.#options.apps.get(userId, appId);
    if (!app.version.server || !app.server)
      throw new AppTunnelError("This app no longer runs a server");
    if (app.server.desiredState !== "running") throw new AppTunnelError(stateMessage.stopped);
    const computer = this.#computers.get(app.computerId);
    if (!computer) throw new AppTunnelError(stateMessage.offline);
    if (!(await computer.synced))
      throw new AppTunnelError("This app's computer could not reconcile its app servers");
    return this.#options.tunnels.connect(await this.#spec(app), signal);
  }

  acceptTunnel(ticket: string, socket: import("ws").WebSocket): void {
    this.#options.tunnels.accept(ticket, socket);
  }

  async content(appId: string, token: string, theme: AppTheme): Promise<string> {
    const { version } = await this.authorizeView(appId, token);
    return this.#content(version, theme, false);
  }

  /** The App read model: actual state from the current connection, intent otherwise. */
  #view(app: PublishedApp): App {
    const server = app.version.server && app.server ? app.server : null;
    const state = !server
      ? "running"
      : !this.#computers.has(app.computerId)
        ? "offline"
        : this.#actualState(app.id, server.generation, server.desiredState, server.lastError);
    const kind = server ? "server" : "html";
    const approvedVersion = app.approvedVersion ?? null;
    const access = kind === "server" ? "none" : app.version.apiAccess;
    const stale =
      kind === "html" &&
      access === "none" &&
      approvedVersion !== null &&
      approvedVersion !== app.version.version;
    const bundleFileCount = app.version.bundle ? Object.keys(app.version.bundle).length : undefined;
    return {
      appId: app.id,
      name: app.name,
      kind,
      state,
      ...(server && app.version.server
        ? {
            localUrl: `http://127.0.0.1:${server.port}`,
            folder: app.version.server.folder.path,
            start: app.version.server.command,
          }
        : {}),
      computerId: app.computerId,
      taskId: app.threadId,
      version: app.version.version,
      ...(app.latestVersion !== app.version.version ? { latestVersion: app.latestVersion } : {}),
      ...(bundleFileCount !== undefined ? { bundleFileCount } : {}),
      apiGrant: {
        access,
        approvedVersion,
        stale,
      },
      server: server
        ? {
            desiredState: server.desiredState,
            state,
            port: server.port,
            generation: server.generation,
            lastError: server.lastError,
            ...(app.version.server?.persistentData !== undefined
              ? { persistentData: app.version.server.persistentData }
              : {}),
          }
        : null,
      ...(app.hosted
        ? {
            hosted: hostedView(app.hosted),
          }
        : {}),
      ...(app.shared === undefined ? {} : { shared: app.shared }),
      createdAt: app.createdAt.toISOString(),
      updatedAt: app.updatedAt.toISOString(),
    };
  }

  #actualState(
    appId: AppId,
    generation: number,
    desiredState: "running" | "stopped",
    lastError: string | null,
  ): App["state"] {
    const actual = this.#actual.get(appId);
    if (actual?.generation === generation) return actual.state;
    if (desiredState === "stopped") return "stopped";
    return lastError ? "failed" : "stopped";
  }

  async #spec(app: PublishedApp): Promise<AppRuntimeSpec> {
    if (!app.version.server || !app.server)
      throw new OpensteerError({
        code: "bad_request",
        message: "This app is HTML and has no server to start or stop.",
      });
    return {
      appId: app.id,
      version: app.version.version,
      generation: app.server.generation,
      port: app.server.port,
      folder: app.version.server.folder,
      agentHome: await this.#options.agentHome(),
      command: app.version.server.command,
    };
  }

  #authorize(
    actor: AppReader,
    lifetime: AppCallLifetime,
    required: "read" | "read-write" = "read-write",
    fullAccess = false,
    /** The door's command this is, where the door's own answer decides it (B8). */
    command?: Command,
  ): AppAuthorization {
    return async (database) => {
      lifetime.signal?.throwIfAborted();
      if (actor.kind === "run") await new OpensteerStore(database).assertActiveGrant(actor.claims);
      if (actor.kind === "program") {
        const triggers = new TriggerStore(database);
        if (actor.caller.program.kind === "trigger")
          await triggers.assertActiveExecutionBinding(actor.caller.program);
        else await triggers.assertActiveWatchBinding(actor.caller.program);
      }
      const { access, execution } = await resolveResourceAccess(database, {
        ownerUserId: ownerOf(actor),
        explicitAccess: "read-write",
        // Mini-apps have no selected resource kind; only unlimited lineage reaches them.
        grantTarget: { kind: "device" },
        ...(actor.kind === "run"
          ? { agentBindingId: `run:${actor.claims.runId}` }
          : actor.kind === "connection"
            ? { agentConnectionId: actor.caller.connectionId }
            : actor.kind === "program"
              ? { agentBindingId: actor.caller.key }
              : { kind: "person" }),
      });
      // Work from a bridge anyone may speak to has no apps of the person's: as if none existed.
      // Read from the connection row the admission just read; the person's own Run reads nothing.
      if (
        (actor.kind === "run" || actor.kind === "program") &&
        !lineageAllowsPersonalContext(execution.agentConnection)
      )
        throw missing();
      // A server started under a connection outlives that connection's Disconnect: the door's
      // own rule asks the person (app.start's lineage face), and so does this tool (B8).
      if (
        command &&
        execution.agentConnection &&
        (actor.kind === "run" || actor.kind === "program")
      ) {
        const admission = await admitCommand(database, {
          ownerUserId: ownerOf(actor),
          subject: {
            kind: "binding",
            bindingId: actor.kind === "run" ? `run:${actor.claims.runId}` : actor.caller.key,
          },
          command,
        });
        if (admission.answer !== "now")
          throw new OpensteerError({
            code: "conflict",
            reason: "asks-person",
            message: "This needs the person in Opensteer. Ask them with opensteer_command.",
          });
      }
      if (actor.kind === "run")
        await this.#options.apps.authorizeRun(runScope(actor.claims), fullAccess, database);
      if (actor.kind === "program")
        await this.#options.apps.authorizeRun(programScope(actor.caller), fullAccess, database);
      if (!access || (required === "read-write" && access !== "read-write"))
        throw new OpensteerError({
          code: "forbidden",
          message: "Changing apps requires read-write access.",
        });
      lifetime.signal?.throwIfAborted();
    };
  }

  async #live(lifetime: AppCallLifetime): Promise<void> {
    lifetime.signal?.throwIfAborted();
    await lifetime.checkLive?.();
  }

  async #admit(
    actor: AppReader,
    lifetime: AppCallLifetime,
    fullAccess: boolean,
    required: "read" | "read-write" = "read-write",
    command?: Command,
  ): Promise<void> {
    await this.#live(lifetime);
    if (actor.kind === "run") {
      await this.#options.tokens.reauthorize(actor.claims);
    }
    await this.#authorize(
      actor,
      lifetime,
      required,
      fullAccess,
      command,
    )(this.#options.apps.database);
    lifetime.signal?.throwIfAborted();
  }

  async #ready(computerId: RunnerId, signal?: AbortSignal): Promise<Computer> {
    const computer = this.#computers.get(computerId);
    if (!computer) throw startFailure(new ComputerOfflineError());
    const synced = await withTimeout(computer.synced, startTimeoutMs, {
      ...(signal ? { signal } : {}),
      timeoutError: () =>
        outcomeUnknown(
          "The app's computer did not finish reconciling its servers. Reconnect it before starting an app.",
        ),
    });
    if (computer.connection.signal.aborted || this.#computers.get(computerId) !== computer)
      throw startFailure(new ComputerOfflineError());
    if (!synced)
      throw outcomeUnknown(
        "Opensteer could not reconcile the computer's app servers. Confirm pending servers stopped and reconnect the computer before starting an app.",
      );
    return computer;
  }

  async #launch(
    ownerId: UserId,
    spec: AppRuntimeSpec,
    actor: AppActor,
    lifetime: AppCallLifetime,
    onDispatch?: () => void,
  ): Promise<void> {
    const computer = await this.#ready(spec.folder.computerId, lifetime.signal);
    const record = await this.#options.apps.record(spec.appId);
    if (!record || record.deleting || record.server?.generation !== spec.generation)
      throw new OpensteerError({
        code: "conflict",
        message: "The app changed before its server could start. Check app_list before retrying.",
      });
    await this.#admit(actor, lifetime, true);
    const { connection } = computer;
    try {
      onDispatch?.();
      await this.#options.tunnels.start(
        connection,
        spec,
        AbortSignal.any([
          AbortSignal.timeout(startTimeoutMs),
          ...(lifetime.signal ? [lifetime.signal] : []),
        ]),
      );
      lifetime.signal?.throwIfAborted();
      const observed = this.#observe(
        spec.folder.computerId,
        connection.connectionId,
        spec.appId,
        spec.generation,
        "running",
      );
      const clearedError = await this.#options.apps.setLastError(spec.appId, spec.generation, null);
      if (observed || clearedError) this.#options.changed(ownerId, [spec.appId], appRuntimeChange);
    } catch (error) {
      if (connection.signal.aborted) throw new ComputerOfflineError();
      this.#observe(
        spec.folder.computerId,
        connection.connectionId,
        spec.appId,
        spec.generation,
        "failed",
      );
      await this.#options.apps.setLastError(
        spec.appId,
        spec.generation,
        error instanceof Error ? error.message : "App server failed to start",
      );
      this.#options.changed(ownerId, [spec.appId], appRuntimeChange);
      throw error;
    }
  }

  /** Only an acknowledged Stop proves the exact generation's process tree is gone. */
  async #halt(computerId: RunnerId, appId: AppId, generation: number): Promise<void> {
    this.#options.tunnels.close(appId);
    const computer = this.#computers.get(computerId);
    if (!computer || computer.connection.signal.aborted) throw new ComputerOfflineError();
    await this.#options.tunnels.stop(computerId, computer.connection, appId, generation);
    this.#observe(computerId, computer.connection.connectionId, appId, generation, "stopped");
  }

  async #reconcile(computerId: RunnerId, connection: AppRunnerConnection): Promise<boolean> {
    try {
      const deleting = await this.#options.apps.deleting(computerId);
      const apps = await this.#options.apps.runtimeSet(computerId);
      const specs = await Promise.all(apps.map((app) => this.#spec(app)));
      const result = await this.#options.tunnels.sync(
        computerId,
        connection,
        apps.map((app, index) => ({ spec: specs[index]!, desiredState: app.server.desiredState })),
      );
      if (!result.ok) return false;
      // The complete set omitted them, so the Runner has stopped whatever they left.
      for (const app of deleting) await this.#locks.run(app.id, () => this.#remove(app));
      return true;
    } catch {
      return false;
    } finally {
      await this.#announceComputer(computerId).catch(() => undefined);
    }
  }

  async #announceComputer(computerId: RunnerId): Promise<void> {
    const apps = await this.#options.apps.runtimeSet(computerId);
    const byOwner = new Map<UserId, AppId[]>();
    for (const app of apps) byOwner.set(app.ownerId, [...(byOwner.get(app.ownerId) ?? []), app.id]);
    for (const [ownerId, appIds] of byOwner)
      this.#options.changed(ownerId, appIds, appRuntimeChange);
  }

  #observe(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
    appId: AppId,
    generation: number,
    state: Actual["state"],
  ): boolean {
    if (this.#computers.get(computerId)?.connection.connectionId !== connectionId) return false;
    const previous = this.#actual.get(appId);
    if (previous?.connectionId === connectionId && previous.generation > generation) return false;
    if (
      previous?.connectionId === connectionId &&
      previous.generation === generation &&
      previous.state === state &&
      state !== "failed"
    ) {
      return false;
    }
    this.#actual.set(appId, { connectionId, generation, state });
    return true;
  }

  async #remove(record: AppRecord): Promise<void> {
    await this.#options.apps.remove(record.id, this.#options.tabs.removeTabs);
    this.#actual.delete(record.id);
    this.#options.changed(record.ownerId, [record.id], appRuntimeChange);
    await this.drainPendingHostedCleanups().catch(() => undefined);
  }

  #revoke(appId: AppId): void {
    for (const [token, view] of this.#views)
      if (view.appId === appId) {
        this.#views.delete(token);
        this.#tokensByPair.delete(`${appId}:${view.userId}`);
      }
    this.#options.tunnels.close(appId);
    this.#endBridge(appId);
    for (const listener of this.#revocations) listener(appId);
  }

  #errorResponse(
    status: number,
    message: string,
    theme: AppTheme,
    html: boolean,
    originMode?: AppOriginMode,
  ): AppHttpResponse {
    const body = html
      ? prepareAppHtml(
          `<title>App unavailable</title><body><p>${message}</p></body>`,
          theme,
          !!originMode,
          { bridgeAvailable: false },
        )
      : message;
    return {
      status,
      headers: {
        ...(originMode
          ? { ...appOriginHeaders(originMode), "cache-control": "private, no-store" }
          : { ...appFrameHeaders(), ...appCorsHeaders }),
        "content-type": html ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(body)),
      },
      body: Readable.from([body]),
    };
  }

  async #bundleResponse(input: {
    readonly bundle: AppBundleManifest;
    readonly path: string;
    readonly method: string;
    readonly accept: string | undefined;
    readonly theme: AppTheme;
    readonly originMode?: AppOriginMode | undefined;
    readonly bridgeToken?: string | undefined;
    readonly visitor: boolean;
  }): Promise<AppHttpResponse> {
    const clean = appRequestPath(input.path.split("?")[0] || "/");
    let decoded: string;
    try {
      decoded = decodeURIComponent(clean);
    } catch {
      throw unavailable();
    }
    const normalized = decoded.replace(/^\/+/u, "");
    if (normalized.split("/").some((segment) => segment === "." || segment === ".."))
      throw unavailable();
    let key =
      normalized === "" || normalized.endsWith("/") ? `${normalized}index.html` : normalized;
    let entry = Object.hasOwn(input.bundle, key) ? input.bundle[key] : undefined;
    if (!entry) {
      const lastSegment = normalized.slice(normalized.lastIndexOf("/") + 1);
      const wantsHtml = input.accept?.includes("text/html") ?? false;
      if (wantsHtml && !lastSegment.includes(".") && Object.hasOwn(input.bundle, "index.html")) {
        key = "index.html";
        entry = input.bundle["index.html"];
      }
    }
    if (!entry) throw unavailable();
    const blobPath = join(this.#blobsDirectory, entry.sha256);
    const info = await stat(blobPath).catch(() => null);
    if (!info || info.size !== entry.sizeBytes) throw unavailable();
    const bytes = await readFile(blobPath).catch(() => null);
    if (!bytes) throw unavailable();
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw unavailable();
    const isHtml = entry.contentType.startsWith("text/html");
    const payload = isHtml
      ? Buffer.from(
          prepareAppHtml(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            input.theme,
            Boolean(input.originMode),
            {
              bridgeAvailable: Boolean(input.originMode) && !input.visitor,
              ...(!input.visitor && input.bridgeToken ? { bridgeToken: input.bridgeToken } : {}),
            },
          ),
          "utf8",
        )
      : bytes;
    const baseHeaders = input.originMode
      ? {
          ...appOriginHeaders(input.originMode),
          "cache-control": "private, no-store",
        }
      : { ...appFrameHeaders(), ...appCorsHeaders };
    return {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-type": entry.contentType,
        "x-content-type-options": "nosniff",
        "content-length": String(payload.byteLength),
      },
      body: Readable.from(input.method === "HEAD" ? [] : [payload]),
    };
  }

  async #content(
    version: { sha256: string | null; sizeBytes: number | null },
    theme: AppTheme,
    realOrigin: boolean,
    visitor = false,
    bridgeToken?: string,
  ): Promise<string> {
    if (!version.sha256 || !version.sizeBytes) throw unavailable();
    const file = join(this.#directory, version.sha256);
    if ((await stat(file)).size !== version.sizeBytes) throw unavailable();
    const bytes = await readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") !== version.sha256) throw unavailable();
    return prepareAppHtml(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      theme,
      realOrigin,
      {
        bridgeAvailable: realOrigin && !visitor,
        ...(!visitor && bridgeToken ? { bridgeToken } : {}),
      },
    );
  }
}

/** The agent-sized list entry: no server detail beyond what calling it needs, and never a link. */
export function appListItem(
  app: App & {
    readonly access?: unknown;
    readonly apiGrant?: unknown;
    readonly boundSlots?: unknown;
  },
): AppListItem {
  const {
    server: _server,
    createdAt: _createdAt,
    access: _access,
    apiGrant: _apiGrant,
    boundSlots: _boundSlots,
    ...item
  } = app;
  return item;
}

/**
 * Who changes an access list, as the command ledger records it: the person's session, or the
 * agent's identity the door made (rechecked where the store writes).
 */
function accessIdentity(
  actor: AppAccessActor,
  command: AccessCommand<"app.access.grant" | "app.access.revoke">,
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
 * Who granted an entry, in the person's words, from the ledger's record of its sender. A
 * connected agent's grant is always the person's approval of its ask, so it reads as the person.
 */
/**
 * The app's copy of its cloud record. While the Host itself packages and uploads, its own stage
 * stands in for the cloud's, and a new deploy hides the last one's failure.
 */
function hostedRecord(
  summary: HostedAppSummary,
  local: {
    readonly operation?: AppHostedRecord["operation"] | undefined;
    readonly failure?: AppHostedRecord["failure"] | undefined;
  } = {},
): AppHostedRecord {
  const operation =
    local.operation !== undefined
      ? local.operation
      : summary.operation && {
          stage: summary.operation.stage,
          sourceVersion: summary.operation.sourceVersion,
          startedAt: new Date(summary.operation.startedAt),
          cancelling: summary.operation.cancelling === true,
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
          };
  return {
    deploymentId: AppHostedDeploymentIdSchema.parse(summary.hostedAppId),
    url: summary.url,
    kind: summary.kind,
    status: summary.status,
    live: summary.live && {
      sourceVersion: summary.live.sourceVersion,
      deployedAt: new Date(summary.live.deployedAt),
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

function hostedView(hosted: AppHostedRecord): AppHostedView {
  return {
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

function failureWords(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    -hostedAppMaxFailureMessageBytes,
  );
}

const hostedFollowIntervalMs = 1_500;
const hostedFollowMaxIntervalMs = 15_000;

function grantor(source: Readonly<Record<string, unknown>>): AppAccessGrantor {
  if (source.kind !== "mcp") return { kind: "person" };
  return source.callerKind === "program" ? { kind: "automation" } : { kind: "your-own-agent" };
}

const stateMessage = {
  stopped: "This app's server is stopped. Start it from Apps.",
  failed: "This app's server failed. Start it again from Apps.",
  offline: "This app's computer is offline. The app comes back when that computer reconnects.",
} as const;

class ComputerOfflineError extends Error {
  constructor() {
    super("The app's computer is not connected");
  }
}

function startFailure(error: unknown): OpensteerError {
  if (error instanceof OpensteerError) return error;
  if (error instanceof ComputerOfflineError)
    return new OpensteerError({
      code: "runner_offline",
      message: "The app's computer is not connected, so its server cannot start now.",
      next: "Publish again once that computer is online.",
    });
  if (error instanceof AppTunnelError && error.portInUse)
    return new OpensteerError({
      code: "conflict",
      reason: "port_in_use",
      message: error.message,
      next: "Stop the program using that port, then call app_start. The app keeps its port.",
    });
  const message = (error instanceof Error ? error.message : "App server failed to start").slice(
    0,
    1_000,
  );
  const tail = error instanceof AppTunnelError ? error.logTail.trim() : "";
  // Keep the newest output: the end of a log explains the failure.
  const room = 1_970 - message.length;
  return new OpensteerError({
    code: "conflict",
    reason: "app_start_failed",
    message: tail
      ? `${message}\nServer output:\n${tail.length > room ? `…${tail.slice(-room)}` : tail}`
      : message,
    next: "Fix the server so it listens on 127.0.0.1 at PORT, then publish again or call app_start.",
  });
}

function outcomeUnknown(message: string): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    reason: "outcome_unknown",
    message,
    next: "Check app_list before acting again.",
  });
}

function sharingUnavailable(): OpensteerError {
  return raisedBeforeEffect(
    new OpensteerError({
      code: "conflict",
      reason: "hosted-apps-unavailable",
      message: "Sign in to your Opensteer account to share apps.",
    }),
  );
}

function parseAppId(appId: string): AppId {
  const parsed = AppIdSchema.safeParse(appId);
  if (!parsed.success) throw missing();
  return parsed.data;
}

function ownerOf(actor: AppReader): UserId {
  return actor.kind === "person"
    ? actor.ownerId
    : actor.kind === "run"
      ? actor.claims.requestedBy
      : actor.caller.userId;
}

function runScope(scope: RunToolScope) {
  return {
    threadId: scope.threadId,
    runId: scope.runId,
    userId: scope.requestedBy,
    environmentId: scope.environmentId,
  };
}
function programScope(caller: ProgramCaller) {
  return {
    threadId: caller.anchor.id,
    runId: null,
    userId: caller.userId,
    environmentId: caller.anchor.environmentId,
    accessMode: caller.accessMode,
    callerKey: caller.key,
  };
}
