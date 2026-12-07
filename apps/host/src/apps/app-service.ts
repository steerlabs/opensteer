import { staticBundleFiles } from "./static-bundle-files.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, utimes } from "node:fs/promises";
import { basename, join, posix, win32 } from "node:path";
import { readVerifiedPluginSnapshot, storePluginSnapshot } from "@opensteer/agent-plugins";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AppHostedDeploymentIdSchema,
  AppIdSchema,
  AppPublishInputSchema,
  OpensteerError,
  raisedBeforeEffect,
  appBundleMaxBytes,
  appBundleMaxFileBytes,
  appBundleMaxFiles,
  appFolderSegments,
  appMaxBytes,
  hostedAppMaxFailureMessageBytes,
  type App,
  type AppAccessGrantor,
  type AppAccessView,
  type AppBundleManifest,
  type AppHostedKind,
  type AppHostedStage,
  type AppHostedView,
  type AppId,
  type AppListItem,
  type AppPublishInput,
  type AppServerSpec,
  type AppVersionSummary,
  type ComputerFolder,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  admitCommand,
  admitExecution,
  admitPluginHomeSource,
  admitPluginServerCommand,
  admitServerPlacement,
  commandNotFoundMessage,
  confirmPluginServerStop,
  hostedAttempt,
  hostedSource,
  openHostedAttempt,
  openHostedAttempts,
  pluginServerAttempt,
  recordHostedAttempt,
  type HostedAttempt,
  type HostedSource,
  recordPluginServerHandoff,
  type PluginServerHandoff,
  PluginRegistryStore,
  OpensteerStore,
  TriggerStore,
  withPersonalTransaction,
  resolveResourceAccess,
  lineageAllowsPersonalContext,
  replayAdministrationCommand,
  type AppAccessGrant,
  type AppAccessRecord,
  type AppAuthorization,
  type AppKvEntry,
  type AppMcpTool,
  type AppHostedRecord,
  type AppRecord,
  type AppRunScope,
  AppStore,
  type AuthoritySubject,
  type CommandIdentity,
  type DatabaseSchema,
  type PublishedApp,
} from "@opensteer/database";
import type { Kysely, Transaction } from "kysely";
import {
  appServerPreparedStartTimeoutMs,
  type AppHostedLogsResult,
  type AppRuntimeSpec,
  type RunnerAppState,
  type RunnerConnectionId,
} from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import {
  AppArchiveError,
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
import { collectAppSources } from "./app-snapshot.js";
import type { HostedAppsClientPort } from "./hosted-apps-client.js";
import type { HostedAppOperationStatus, HostedAppSummary } from "@opensteer/control-plane-protocol";
import { AppMcpSession } from "./app-mcp.js";
import { DeviceAccessRefusal, requireRunnerDeviceAccess } from "../administration/device-access.js";
import { answeredMcpError } from "../local-servers/mcp-clients.js";
import { confirmedCommandFailure, isConfirmedCommandFailure } from "../commands/command-effect.js";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { isRecord } from "@opensteer/shared/isRecord";

/** Who asks: the person from a client, an agent from its Run, or an automation script. */
export type AppActor =
  | {
      readonly kind: "person";
      readonly ownerId: UserId;
      readonly originConnectionId?: string | undefined;
      readonly proposalSubject?: AuthoritySubject | undefined;
      readonly readmit?: ((database: Kysely<DatabaseSchema>) => Promise<void>) | undefined;
    }
  | { readonly kind: "run"; readonly claims: RunToolScope }
  | { readonly kind: "program"; readonly caller: ProgramCaller }
  | { readonly kind: "command"; readonly authority: CommandAuthority; readonly command: Command };

type AppReader = AppActor | { kind: "connection"; caller: ConnectionCaller };
/**
 * Who changes an app's access list: the person on their session, or an agent the door admitted,
 * whose authority the store admits again where it writes.
 */
/** One entry an access grant made: never its link. */
export interface AppAccessGrantedEntry {
  readonly appId: AppId;
  readonly accessId: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}
export type AppAccessActor =
  | { readonly kind: "person"; readonly ownerId: UserId }
  | { readonly kind: "agent"; readonly authority: CommandAuthority };
type AccessCommand<
  K extends
    | "app.access.grant"
    | "app.access.revoke"
    | "plugins.share.grant"
    | "plugins.share.revoke"
    | "app.host.deploy"
    | "app.host.cancel"
    | "app.host.remove",
> = Extract<Command, { readonly type: K }>;
type AppPublishActor = AppActor;
type HostedDeployCommand = Extract<
  Command,
  { readonly type: "app.host.deploy" | "plugins.hosted.deploy" }
>;
type HostedCancelCommand = Extract<
  Command,
  { readonly type: "app.host.cancel" | "plugins.hosted.cancel" }
>;
type HostedRemoveCommand = Extract<
  Command,
  { readonly type: "app.host.remove" | "plugins.hosted.remove" }
>;
/** A version's pinned hosted source, with the exact archive that ships it. */
interface PinnedHostedSource {
  readonly source: HostedSource;
  readonly archive: Uint8Array;
  readonly server: AppServerSpec | null;
}

export interface AppCallLifetime {
  readonly pluginBinding?: import("@opensteer/database").PluginBindingRequest;
  readonly componentId?: AppId;
  readonly stageServer?: boolean;
  readonly requireStop?: boolean;
  readonly targetRunnerId?: RunnerId;
  readonly sourceOnTarget?: true;
  readonly prepare?: string;
  readonly mcpPath?: string;
  readonly pages?: { readonly path: string };
  readonly staticPageSelected?: true;
  readonly serverPage?: false;
  readonly signal?: AbortSignal;
  readonly checkLive?: () => Promise<void>;
}

/**
 * Which client surfaces are invalidated by an app change. Every change refreshes app records
 * (`apps.list` / `apps.get`), while view reloads, tab projections are
 * scoped to mutations that can actually change them.
 */
export interface AppChangeEffect {
  /** Served app content, version, or runtime state changed: open views should reload. */
  readonly view?: boolean;
  /** Tab-visible app properties (`name`, `kind`, `state`, or deletion) changed. */
  readonly tab?: boolean;
}

/**
 * Fans out an `AppService` change into the realtime `host.apps.changed` and `host.plugins-changed`
 * notices and (only when tab-visible fields changed) the tab projection + resource announcement.
 */
export function dispatchAppChange(
  targets: {
    readonly notifyRealtime: (
      ownerId: UserId,
      message:
        | {
            readonly type: "host.apps.changed";
            readonly appIds: AppId[];
            readonly viewAppIds: AppId[];
          }
        | {
            readonly type: "host.plugins-changed";
            readonly pluginIds: AppId[];
            readonly viewPluginIds: AppId[];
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
  targets.notifyRealtime(ownerId, {
    type: "host.apps.changed",
    appIds,
    viewAppIds: view ? appIds : [],
  });
  // An app's plugin ID is its app ID: the same change, as the plugin list reads it.
  targets.notifyRealtime(ownerId, {
    type: "host.plugins-changed",
    pluginIds: appIds,
    viewPluginIds: view ? appIds : [],
  });
  if (tab) {
    targets.notifyTabs?.(appIds);
    targets.announceTabResource();
  }
}

const appMetadataChange: AppChangeEffect = { view: false, tab: false };
const appRenameChange: AppChangeEffect = { view: false, tab: true };
const appRuntimeChange: AppChangeEffect = { view: true, tab: true };

interface AppServiceOptions {
  readonly runnerActivity?: (runnerId: RunnerId) => { asleep: boolean; stopped: boolean };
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
const htmlPath = /\.html?$/iu;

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
  readonly #hostedJobs = new Set<Promise<unknown>>();
  readonly #hostedControllers = new Map<AppId, AbortController>();
  readonly #hostedClosing = new AbortController();
  #hostedCleanupRetryTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #computers = new Map<RunnerId, Computer>();
  readonly #actual = new Map<AppId, Actual>();
  readonly #mcpSessions = new Map<
    string,
    { handoff: PluginServerHandoff; session: AppMcpSession }
  >();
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
    scopeOrActor: RunToolScope | Exclude<AppPublishActor, { kind: "run" }>,
    operationKey: string,
    input: AppPublishInput,
    lifetime: AppCallLifetime = {},
  ): Promise<{ appId: AppId; version: number }> {
    const validated = AppPublishInputSchema.safeParse(input);
    if (!validated.success) throw raisedBeforeEffect(validated.error);
    input = validated.data;
    if (input.static && input.start !== undefined)
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "bad_request",
          message:
            "Use either static: true for a static bundle folder or start for a server, not both",
        }),
      );
    const actor: AppPublishActor =
      "kind" in scopeOrActor ? scopeOrActor : { kind: "run", claims: scopeOrActor };
    const execution =
      actor.kind === "command"
        ? await admitPluginServerCommand(
            this.#options.apps.database,
            ownerOf(actor),
            actor.authority.subject,
            actor.command,
          ).catch((error: unknown) => {
            throw raisedBeforeEffect(startFailure(error));
          })
        : undefined;
    const scope: AppRunScope =
      actor.kind === "run"
        ? runScope(actor.claims)
        : actor.kind === "program"
          ? programScope(actor.caller)
          : actor.kind === "command"
            ? {
                threadId: execution!.threadId,
                runId: execution!.runId,
                userId: ownerOf(actor),
                callerKey: actor.authority.caller.key,
                originConnectionId: execution!.agentConnection?.agentConnectionId,
              }
            : {
                threadId: null,
                runId: null,
                userId: actor.ownerId,
                callerKey: `person:${actor.ownerId}`,
                originConnectionId: actor.originConnectionId,
              };
    const publisher = scope.runId ?? scope.callerKey;
    const publishKey = actor.kind === "run" ? operationKey : `${publisher}:${operationKey}`;
    const lockKey = input.appId ?? `${publisher}:${operationKey}`;
    return this.#locks.run(lockKey, async () => {
      const { replay, agentHome, previous } = await (async () => {
        const placement =
          input.start === undefined
            ? undefined
            : { runnerId: lifetime.targetRunnerId ?? (await this.#options.agentHome()).computerId };
        await this.#admit(actor, lifetime, placement);
        const replay = await this.#options.apps.publication(scope.runId, publishKey);
        if (replay) {
          if (lifetime.stageServer) {
            const active = await this.#options.apps.get(scope.userId, replay.appId);
            if (active.version.version !== replay.version)
              throw new OpensteerError({
                code: "conflict",
                message: "This server publication was rolled back. Use a new key to publish again.",
              });
          }
          return { replay };
        }
        const { agentHome } = await this.#options.apps.authorizeRun(scope);
        if (
          input.appId &&
          !(await new PluginRegistryStore(this.#options.apps.database).get(
            scope.userId,
            input.appId,
          ))
        )
          throw missing();
        const previous = input.appId
          ? await this.#options.apps.get(scope.userId, input.appId)
          : undefined;
        return { agentHome, previous };
      })().catch((error: unknown) => {
        throw raisedBeforeEffect(startFailure(error));
      });
      if (replay) return { appId: AppIdSchema.parse(replay.appId), version: replay.version };
      if (!agentHome) throw raisedBeforeEffect(missing());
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
          : await this.#publishPages(actor, scope, publishKey, input, previous, lifetime);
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
    run: AppRunScope,
    publishKey: string,
    input: AppPublishInput,
    start: string,
    agentHome: ComputerFolder,
    previous: PublishedApp | undefined,
    lifetime: AppCallLifetime,
  ) {
    const { connection, runnerId, placement, pages, server, reservation, spec } =
      await (async () => {
        const runnerId = lifetime.targetRunnerId ?? agentHome.computerId;
        let folder: ComputerFolder;
        if (lifetime.sourceOnTarget) {
          if (
            (!posix.isAbsolute(input.path) && !win32.isAbsolute(input.path)) ||
            input.path.includes("\0")
          )
            throw new OpensteerError({
              code: "bad_request",
              message: "Use an absolute folder path on the target computer.",
            });
          folder = { computerId: runnerId, path: input.path };
        } else {
          let segments: string[];
          try {
            segments = appFolderSegments(input.path);
          } catch {
            throw new OpensteerError({
              code: "bad_request",
              message: "Use an app folder inside Agent home, without traversal",
            });
          }
          folder = {
            computerId: agentHome.computerId,
            path: joinComputerPath(agentHome.path, segments),
          };
        }
        let server: AppServerSpec = {
          folder,
          command: start,
          ...(input.persistentData !== undefined ? { persistentData: input.persistentData } : {}),
          ...(lifetime.prepare ? { prepare: lifetime.prepare } : {}),
          ...(lifetime.mcpPath ? { mcpPath: lifetime.mcpPath } : {}),
          ...(lifetime.serverPage === false ? { page: false } : {}),
          ...(lifetime.staticPageSelected ? { pageSource: "pages" } : {}),
          ...(lifetime.sourceOnTarget ? { sourceOnTarget: true } : {}),
        };
        const placement = { runnerId, readsFiles: Boolean(lifetime.sourceOnTarget) };
        if (lifetime.prepare && (lifetime.sourceOnTarget || runnerId === agentHome.computerId))
          throw new OpensteerError({
            code: "bad_request",
            message: "Use prepare with an Agent home snapshot placed on another computer.",
          });
        await this.#admit(actor, lifetime, placement);
        const { connection } = await this.#ready(runnerId, lifetime.signal);
        if (lifetime.pages || !lifetime.sourceOnTarget)
          await this.#admit(actor, lifetime, {
            runnerId: agentHome.computerId,
            purpose: "files" as const,
          });
        const pages = lifetime.pages ? await this.preparePages(lifetime.pages, lifetime) : {};
        if (!lifetime.sourceOnTarget && runnerId !== agentHome.computerId) {
          server = {
            ...server,
            snapshotDigest: await this.#serverSnapshot(agentHome, folder, lifetime.signal),
          };
        }
        const admission = this.#startAdmission(actor, lifetime, connection, placement);
        const prepared = await commitPersonalMutation(this.#options.apps.database, async (tx) => {
          const apps = new AppStore(tx);
          const reservation = previous
            ? await apps.prepareServer(
                { scope: run, appId: previous.id, computerId: runnerId },
                admission.authorize,
              )
            : await apps.reserve(
                {
                  scope: run,
                  creationKey: `${run.runId ?? run.callerKey ?? "program"}:${publishKey}`,
                  name: input.name,
                  computerId: runnerId,
                  ...(lifetime.componentId ? { componentId: lifetime.componentId } : {}),
                },
                admission.authorize,
              );
          const spec: AppRuntimeSpec = {
            appId: reservation.appId,
            version: (previous?.latestVersion ?? 0) + 1,
            generation: reservation.generation,
            port: reservation.port,
            folder: server.folder,
            ...(server.snapshotDigest
              ? { snapshotDigest: server.snapshotDigest, targetRunnerId: runnerId }
              : server.sourceOnTarget
                ? { targetRunnerId: runnerId }
                : {}),
            agentHome: server.sourceOnTarget ? server.folder : agentHome,
            command: server.command,
            ...(server.snapshotDigest && server.prepare ? { prepare: server.prepare } : {}),
          };
          if (!(await apps.beginServerLaunch(spec.appId, spec.generation, spec.snapshotDigest)))
            throw new OpensteerError({
              code: "conflict",
              message: "The app changed before its server could start.",
            });
          await admission.record(tx, spec);
          return { reservation, spec };
        });
        return { connection, runnerId, placement, pages, server, ...prepared };
      })().catch((error: unknown) => {
        throw raisedBeforeEffect(startFailure(error));
      });
    if (previous) this.#options.changed(run.userId, [previous.id], appRuntimeChange);
    const abandon = async () => {
      try {
        if (reservation.published) {
          await this.#halt(runnerId, spec.appId, spec.generation, connection);
          await this.#options.apps.cancelStart(spec.appId, spec.generation);
        } else {
          const record = await this.#options.apps.markDeleting(
            run.userId,
            spec.appId,
            this.#options.tabs.removeTabs,
          );
          await this.#halt(
            record.computerId,
            record.id,
            record.server!.generation,
            connection,
            true,
          );
          await this.#remove(record);
        }
        return true;
      } catch {
        return false;
      } finally {
        this.#options.changed(run.userId, [spec.appId], appRuntimeChange);
      }
    };
    try {
      await this.#launch(run.userId, spec, connection, lifetime, Boolean(previous?.server));
    } catch (error) {
      if (!reservation.published) await abandon();
      throw error;
    }
    try {
      await this.#admit(actor, lifetime, placement);
      const serverTools = server.mcpPath
        ? await this.#readMcpTools(spec, server.mcpPath, connection, lifetime.signal)
        : undefined;
      if (lifetime.stageServer) {
        await this.#halt(runnerId, spec.appId, spec.generation, connection);
        await this.#options.apps.confirmServerLaunch(spec.appId, spec.generation, null);
      }
      return await this.#options.apps.commit(
        {
          scope: run,
          appId: spec.appId,
          name: input.name,
          publishKey,
          expectedVersion: spec.version,
          ...pages,
          server,
          serverGeneration: spec.generation,
          ...(lifetime.stageServer ? { stopAfterPublish: true } : {}),
          ...(serverTools ? { serverTools } : {}),
          ...(lifetime.pluginBinding ? { pluginBinding: lifetime.pluginBinding } : {}),
        },
        this.#authorize(actor, lifetime, "read-write", placement),
      );
    } catch (error) {
      if (await abandon()) throw confirmedCommandFailure(startFailure(error));
      throw outcomeUnknown("The computer did not confirm the unpublished server stopped.");
    }
  }

  async #serverSnapshot(agentHome: ComputerFolder, folder: ComputerFolder, signal?: AbortSignal) {
    const files = await collectAppSources({
      files: this.#options.files,
      agentHome,
      folder,
      portable: true,
      ...(signal ? { signal } : {}),
    });
    return basename(
      await storePluginSnapshot(
        join(this.#options.dataDirectory, "plugins", "data", "packages"),
        files.map(({ path, content, mode }) => ({
          path,
          mode: mode ?? 0o644,
          bytes: Buffer.from(content),
        })),
      ),
    );
  }

  /** Moves a server snapshot after confirming the old generation stopped. Local data stays put. */
  async place(
    actor: AppActor,
    appId: string,
    expectedVersion: number,
    target: RunnerId,
    operationKey: string,
    keepActiveVersion = false,
  ): Promise<number> {
    const owner = ownerOf(actor);
    const id = parseAppId(appId);
    return this.#locks.run(id, async () => {
      const placement = { runnerId: target };
      const scope = { threadId: null, runId: null, userId: owner };
      const callerKey = actor.kind === "command" ? actor.authority.caller.key : `person:${owner}`;
      const publishKey = JSON.stringify(["place", callerKey, id, operationKey]);
      const placementReceipt = keepActiveVersion
        ? {
            requestedBy: owner,
            type: "plugins.server.place",
            idempotencyKey: publishKey,
            authoritySource:
              actor.kind === "command"
                ? actor.authority.identity.authoritySource
                : { kind: "person" },
            request: { pluginId: id, version: expectedVersion, computerId: target },
          }
        : undefined;
      const prepared = await (async () => {
        await this.#admit(actor, {}, placement);
        if (placementReceipt) {
          const receipt = await replayAdministrationCommand(
            this.#options.apps.database,
            placementReceipt,
          );
          const recorded = receipt?.result;
          if (isRecord(recorded) && typeof recorded.version === "number")
            return { version: recorded.version };
        }
        const replay = await this.#options.apps.publication(null, publishKey);
        if (replay) return { version: replay.version };
        const app = await this.#options.apps.get(owner, id);
        const server = app.version.server;
        if (!app.server || !server || app.version.version !== expectedVersion)
          throw new OpensteerError({ code: "conflict", message: "The server's version changed." });
        if (target === app.computerId) return { version: expectedVersion };
        if (server.sourceOnTarget)
          throw new OpensteerError({
            code: "conflict",
            reason: "source-required",
            message: "Publish a snapshot from Agent home to move this server to another computer.",
          });
        const home = await this.#options.agentHome();
        let descriptor = server;
        if (!server.snapshotDigest) {
          if (keepActiveVersion)
            throw new OpensteerError({
              code: "conflict",
              reason: "source-required",
              message:
                "Publish a snapshot from Agent home to move this server to another computer.",
            });
          await this.#admit(actor, {}, { runnerId: home.computerId, purpose: "files" as const });
          descriptor = {
            ...server,
            snapshotDigest: await this.#serverSnapshot(home, server.folder),
          };
        }
        const resume = app.server.desiredState === "running" && !app.server.lastError;
        const destination =
          resume && (actor.kind !== "person" || this.#computers.has(target))
            ? await this.#ready(target)
            : undefined;
        const spec = destination ? await this.#spec(app) : undefined;
        return {
          app,
          descriptor,
          old: await this.#ready(app.computerId),
          destination,
          spec,
          resume,
        };
      })().catch((error: unknown) => {
        throw raisedBeforeEffect(startFailure(error));
      });
      if (prepared.version !== undefined) return prepared.version;
      const { app, descriptor, old, destination, spec, resume } = prepared;
      const authorize = this.#authorize(actor, {}, "read-write", placement);
      const launch =
        destination && this.#startAdmission(actor, {}, destination.connection, placement);
      const stopped = await this.#options.apps
        .setDesiredState(owner, id, "stopped", authorize)
        .catch((error: unknown) => {
          throw raisedBeforeEffect(startFailure(error));
        });
      await this.#halt(app.computerId, id, stopped.server.generation, old.connection, true).catch(
        () => {
          throw outcomeUnknown("The original computer did not confirm the server stopped.");
        },
      );
      // This generation follows an acknowledged stop on the source. The destination
      // has never run it, and reconnect must not replay an unconfirmed handoff.
      const generation = stopped.server.generation;
      const resumeAfterMove = launch
        ? {
            record: (tx: Kysely<DatabaseSchema>) =>
              launch.record(tx, {
                appId: id,
                folder: descriptor.folder,
                generation,
                targetRunnerId: target,
              }),
          }
        : {};
      const result = await this.#options.apps.commit(
        {
          scope,
          appId: id,
          name: app.name,
          publishKey,
          expectedVersion: keepActiveVersion ? expectedVersion : app.latestVersion + 1,
          ...(placementReceipt ? { placementReceipt } : {}),
          ...(app.version.bundle && app.version.sizeBytes !== null
            ? { bundle: { manifest: app.version.bundle, totalBytes: app.version.sizeBytes } }
            : app.version.sha256 && app.version.sizeBytes !== null
              ? { html: { sha256: app.version.sha256, sizeBytes: app.version.sizeBytes } }
              : {}),
          server: descriptor,
          serverGeneration: generation,
          moveToComputer: target,
          ...(resume ? { resumeAfterMove } : {}),
        },
        launch?.authorize ?? authorize,
      );
      if (result.revokedAccess.length) this.#endVisits(id, result.revokedAccess);
      this.#endBridge(id);
      this.#options.changed(owner, [id], appRuntimeChange);
      if (destination && spec && result.destinationPort !== undefined) {
        try {
          await this.#launch(
            owner,
            {
              ...spec,
              version: result.version,
              generation,
              targetRunnerId: target,
              snapshotDigest: descriptor.snapshotDigest!,
              port: result.destinationPort,
            },
            destination.connection,
            {},
            false,
          );
        } catch (error) {
          if (!isConfirmedCommandFailure(error))
            throw outcomeUnknown(
              "The server moved, but the destination did not confirm it started.",
            );
          // A confirmed failure is recorded on the new placement. The move itself committed.
        }
      }
      return result.version;
    });
  }

  async #publishPages(
    actor: AppPublishActor,
    scope: AppRunScope,
    publishKey: string,
    input: AppPublishInput,
    previous: PublishedApp | undefined,
    lifetime: AppCallLifetime,
  ) {
    const { source, pages } = await (async () => {
      const source = {
        runnerId: (await this.#options.agentHome()).computerId,
        purpose: "files" as const,
      };
      await this.#admit(actor, lifetime, source);
      return { source, pages: await this.preparePages(input, lifetime) };
    })().catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
    const result = await this.#options.apps
      .commit(
        {
          scope,
          ...(previous ? { appId: previous.id } : {}),
          name: input.name,
          publishKey,
          ...pages,
          ...(lifetime.pluginBinding ? { pluginBinding: lifetime.pluginBinding } : {}),
        },
        this.#authorize(actor, lifetime, "read-write", source),
      )
      .catch((error: unknown) => {
        throw raisedBeforeEffect(startFailure(error));
      });
    if (previous && result.retiredServer)
      await this.#halt(previous.computerId, previous.id, result.retiredServer.generation).catch(
        () => {
          throw outcomeUnknown("The computer did not confirm the previous server stopped.");
        },
      );
    return result;
  }

  /** An `.html` or `.htm` path is one page; any other path is a static folder. */
  preparePages(
    input: { readonly path: string; readonly static?: boolean | undefined },
    lifetime: AppCallLifetime,
  ) {
    return (
      input.static || !htmlPath.test(input.path)
        ? this.#readBundle(input.path, lifetime).then((bundle) => ({ bundle }))
        : this.#readHtml(input.path, lifetime).then((html) => ({ html }))
    ).catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
  }

  async #readHtml(path: string, lifetime: AppCallLifetime) {
    if (!htmlPath.test(path))
      throw new OpensteerError({
        code: "bad_request",
        message: "Publish an HTML file (.html or .htm) or a folder holding index.html",
      });
    // The file service resolves these opaque path segments inside Agent home.
    const segments = path.replace(/^\.\//u, "").split("/");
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
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // A digest names complete immutable bytes; interrupted writes cannot replace another version.
    await createPrivateFileAtomically(
      join(this.#directory, sha256),
      Buffer.from(bytes).toString("utf8"),
    );
    return { sha256, sizeBytes: bytes.byteLength };
  }

  async #readBundle(path: string, lifetime: AppCallLifetime) {
    const signal = AbortSignal.any([
      AbortSignal.timeout(60_000),
      ...(lifetime.signal ? [lifetime.signal] : []),
    ]);
    const collected = (
      await staticBundleFiles(this.#options.files, path, {
        signal,
        maximumDepth: bundleMaxDepth,
        maximumFiles: appBundleMaxFiles,
        include(entry, relPath, depth) {
          if (entry.name.startsWith(".")) return false;
          if (entry.name === "node_modules" || (depth === 0 && entry.name === "package.json"))
            throw new OpensteerError({
              code: "bad_request",
              message:
                "Publish the built static output folder (such as dist/), not a source project containing package.json or node_modules",
            });
          if (entry.kind === "file" && !bundleContentType(relPath))
            throw new OpensteerError({
              code: "bad_request",
              message: `Unsupported file type in static bundle: ${relPath}`,
            });
          return true;
        },
      })
    ).map((file) => ({ ...file, contentType: bundleContentType(file.relPath)! }));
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

    return { manifest, totalBytes };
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
      if (info && info.mtimeMs <= cutoff) await rm(target, { force: true });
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
        if (info && info.mtimeMs <= cutoff) await rm(target, { force: true });
      }
    }
  }

  async get(ownerId: UserId, appId: string): Promise<App> {
    return this.#view(await this.#options.apps.get(ownerId, appId));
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
    if (actor.kind === "connection" && actor.caller.agentConnection?.principalKind === "plugin")
      return (
        await this.#options.apps.list(
          actor.caller.userId,
          query,
          undefined,
          actor.caller.connectionId,
        )
      ).map((app) => this.#view(app));
    await this.#admit(actor, lifetime, undefined, "read");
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
    command: AccessCommand<"app.access.grant" | "plugins.share.grant">,
  ): Promise<AppAccessGrantedEntry> {
    const { ownerId, identity } = accessIdentity(actor, command);
    const appId = parseAppId(accessTarget(command));
    const result = (grant: AppAccessGrant): AppAccessGrantedEntry => ({
      appId,
      accessId: grant.accessId,
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt,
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
    command: AccessCommand<"app.access.revoke" | "plugins.share.revoke">,
  ): Promise<{ appId: AppId; revoked: number }> {
    const { ownerId, identity } = accessIdentity(actor, command);
    const appId = parseAppId(accessTarget(command));
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const replay = await this.#replayAccessCommand<{ revoked: readonly string[] }>(identity);
      if (replay) return { appId, revoked: replay.revoked.length };
      const current = await this.#options.apps.get(ownerId, appId);
      const hostedApps = this.#options.hostedApps;
      let remote: HostedAppSummary | null | undefined;
      let removed = false;
      const attempt = await openHostedAttempt(this.#options.apps.database, appId);
      if (current.hosted) {
        if (!hostedApps) throw sharingUnavailable();
        try {
          ({ hostedApp: remote } = await hostedApps.revokeAccess(appId, command.accessId));
          if (!command.accessId && current.hosted.operation && !current.hosted.live) {
            this.#abortHostedJob(appId);
            const cancelled = await hostedApps.cancel(appId, {
              removeIfNeverLive: true,
              ...(attempt ? { operationId: attempt.id } : {}),
            });
            remote = cancelled.hostedApp;
            removed = cancelled.removed;
            if (attempt)
              await this.#settleOrFollow(
                ownerId,
                appId,
                attempt.id,
                cancelled.operation,
                removed ? null : (cancelled.hostedApp ?? undefined),
              );
          }
        } catch {
          if (attempt && !this.#hostedControllers.has(appId))
            this.#startHostedJob(appId, (signal) =>
              this.#resolveHostedAttempt(ownerId, appId, attempt.id, signal),
            );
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
      return { appId, revoked: revoked.length };
    });
  }

  /**
   * Publishes one exact version to Opensteer's cloud (`apps/hosted-apps`). The version's source is
   * pinned once, and its attempt is recorded, under the agent connection's lock when an agent
   * asks, before `register()` or any upload leaves the Home. A static version is live before this
   * answers; a server version is built and started in the cloud while this Host follows the
   * attempt by its operation ID to the service's terminal answer.
   */
  async deployHosted(
    actor: AppAccessActor,
    command: HostedDeployCommand,
  ): Promise<{ readonly app: App; readonly version: number; readonly operationId: string }> {
    const ownerId = accessOwner(actor);
    const appId = parseAppId(hostedTarget(command));
    return this.#locks.run(appId, async () => {
      const view = () =>
        actor.kind === "person" ? this.read(ownerId, appId) : this.get(ownerId, appId);
      const hostedApps = this.#options.hostedApps;
      if (!hostedApps) throw sharingUnavailable();
      const database = this.#options.apps.database;
      const operationId = hostedOperationId(ownerId, appId, actor, command);
      const prepared = await (async () => {
        const app = await this.#options.apps.get(ownerId, appId);
        const version =
          command.type === "plugins.hosted.deploy"
            ? (command.version ?? app.version.version)
            : app.version.version;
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
      if ("prior" in prepared) return this.#hostedAnswer(ownerId, appId, prepared.prior, view);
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
      if (recorded.replayed) return this.#hostedAnswer(ownerId, appId, recorded.attempt, view);

      const version = pinned.source.version;
      let registered: HostedAppSummary;
      try {
        registered = await hostedApps.register(app.id, app.name, pinned.source.kind);
      } catch (error) {
        // Nothing under this operation ID left the Home: it ends here, never sent.
        await this.#options.apps.settleHostedAttempt({
          appId: app.id,
          attemptId: operationId,
          outcome: "cancelled",
        });
        throw error instanceof OpensteerError
          ? raisedBeforeEffect(error)
          : raisedBeforeEffect(
              new OpensteerError({
                code: "internal",
                message: "Opensteer's cloud is unavailable.",
              }),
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
      const open = await this.#options.apps
        .upsertHostedDeployment(ownerId, app.id, hostedRecord(registered, { operation }))
        .catch(async (error: unknown) => {
          if (!(error instanceof OpensteerError && error.code === "not_found")) throw error;
          // The app was deleted while `register()` was out: its cloud record, which may have
          // just been made, is owed a removal, and this publish never ships.
          await this.#options.apps.queueHostedCleanup(app.id);
          await this.#options.apps.settleHostedAttempt({
            appId: app.id,
            attemptId: operationId,
            outcome: "cancelled",
          });
          this.#scheduleHostedCleanupRetry();
          throw confirmedCommandFailure(error);
        });
      this.#options.changed(ownerId, [app.id], appMetadataChange);
      if (open) {
        const ship = (signal: AbortSignal) =>
          this.#shipHosted(ownerId, app, registered, pinned, command, operation, signal);
        if (pinned.source.kind === "server") this.#startHostedJob(app.id, ship);
        else await this.#runHostedJob(app.id, ship);
      }
      const attempt = await hostedAttempt(database, operationId);
      if (!attempt) throw outcomeUnknown("Opensteer could not confirm the cloud publish finished.");
      return this.#hostedAnswer(ownerId, app.id, attempt, view, { shipped: true });
    });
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
    view: () => Promise<App>,
    options?: { readonly shipped?: boolean },
  ): Promise<{ readonly app: App; readonly version: number; readonly operationId: string }> {
    const database = this.#options.apps.database;
    let attempt = recorded;
    const kind = (await hostedSource(database, attempt.pluginId, attempt.version))?.kind;
    if (!attempt.terminalEvidenceAt && kind === "static" && !options?.shipped) {
      await this.#resolveHostedAttempt(ownerId, appId, attempt.id, this.#hostedClosing.signal, {
        once: true,
      });
      attempt = (await hostedAttempt(database, attempt.id)) ?? attempt;
    }
    const answered = { version: attempt.version, operationId: attempt.id };
    if (attempt.outcome === "live") return { app: await view(), ...answered };
    if (attempt.outcome === "failed" || attempt.outcome === "cancelled") {
      const failure = (await this.#options.apps.get(ownerId, appId).catch(() => null))?.hosted
        ?.failure;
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
    return { app: await view(), ...answered };
  }

  /**
   * Cancels the publish in flight by its operation ID: the service stops that attempt, or fences it
   * when it has not arrived, and its answer ends the attempt here. Links keep the live copy.
   */
  async cancelHosted(actor: AppAccessActor, command: HostedCancelCommand): Promise<App> {
    const ownerId = accessOwner(actor);
    const appId = parseAppId(hostedTarget(command));
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const view = () =>
        actor.kind === "person" ? this.read(ownerId, appId) : this.get(ownerId, appId);
      const app = await this.#options.apps.get(ownerId, appId);
      const attempt = await openHostedAttempt(this.#options.apps.database, appId);
      if (!app.hosted && !attempt) return view();
      const hostedApps = this.#options.hostedApps;
      if (!hostedApps) throw signedOut("Sign in to your Opensteer account to manage shared apps.");
      this.#abortHostedJob(app.id);
      if (attempt) {
        await this.#options.apps.markHostedCancelling(ownerId, app.id, attempt.id);
        this.#options.changed(ownerId, [app.id], appMetadataChange);
      }
      const removeIfNeverLive =
        command.removeIfNeverLive ?? (!app.hosted?.live && app.hosted?.status === "draft");
      let cancelled: Awaited<ReturnType<HostedAppsClientPort["cancel"]>>;
      try {
        cancelled = await hostedApps.cancel(app.id, {
          removeIfNeverLive,
          ...(attempt ? { operationId: attempt.id } : {}),
        });
      } catch (error) {
        if (!attempt && error instanceof OpensteerError && error.code === "not_found") {
          await this.#options.apps.deleteHostedDeployment(ownerId, app.id);
          this.#options.changed(ownerId, [app.id], appMetadataChange);
          return view();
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
        await this.#options.apps.deleteHostedDeployment(ownerId, app.id).catch(() => undefined);
      } else if (cancelled.hostedApp && !attempt) {
        await this.#saveHosted(ownerId, app.id, cancelled.hostedApp);
        if (cancelled.hostedApp.operation) {
          this.#startHostedJob(app.id, (signal) =>
            this.#followHosted(ownerId, app.id, cancelled.hostedApp, signal),
          );
        }
      }
      this.#options.changed(ownerId, [app.id], appMetadataChange);
      return view();
    });
  }

  /**
   * The exact files and archive a version ships, pinned the first time it ships. A version with a
   * package snapshot ships that snapshot; a static version its stored files; a server version that
   * runs in place is snapshotted from its folder. Every later deploy or rollback of the version
   * ships these same bytes, whatever its folder holds by then.
   */
  async #pinHostedSource(
    actor: AppAccessActor,
    command: HostedDeployCommand,
    ownerId: UserId,
    app: PublishedApp,
    version: number,
  ): Promise<PinnedHostedSource> {
    const root = join(this.#options.dataDirectory, "plugins", "data", "packages");
    const record =
      version === app.version.version
        ? app.version
        : await this.#options.apps.versionRecord(ownerId, app.id, version);
    const kind: AppHostedKind = record.server ? "server" : "static";
    const pinned = await hostedSource(this.#options.apps.database, app.id, version);
    let digest = pinned?.snapshotDigest ?? record.server?.snapshotDigest;
    let files: Array<{ readonly path: string; readonly mode: number; readonly bytes: Buffer }>;
    if (digest) {
      const stored = digest;
      files = await readVerifiedPluginSnapshot(join(root, stored), stored).catch(() => {
        throw unavailable();
      });
    } else {
      let entries: AppArchiveEntry[];
      if (record.server) {
        if (record.server.sourceOnTarget || version !== app.version.version)
          throw new OpensteerError({
            code: "conflict",
            reason: "source-required",
            message:
              "This version runs in place on its computer. Publish it again from Agent home to share it.",
          });
        // Its folder in Agent home is read now: admitted again, as a publish is, just before.
        await this.#admitHomeSource(actor, ownerId, command);
        entries = await collectAppSources({
          files: this.#options.files,
          agentHome: await this.#options.agentHome(),
          folder: record.server.folder,
        });
      } else entries = await this.#staticEntries(record);
      try {
        const stored = await storePluginSnapshot(
          root,
          entries.map(({ path, content, mode }) => ({
            path,
            mode: mode ?? 0o644,
            bytes: Buffer.from(content),
          })),
        );
        digest = basename(stored);
        // The store clears what it was given; ship exactly what it kept.
        files = await readVerifiedPluginSnapshot(stored, digest);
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
        files.map(({ path, mode, bytes }) => ({ path, mode, content: bytes })),
      );
    } catch (error) {
      if (error instanceof AppArchiveError)
        throw new OpensteerError({ code: "bad_request", message: error.message });
      throw error;
    }
    if (pinned && pinned.archiveSha256 !== archive.sha256) throw unavailable();
    return {
      source: {
        pluginId: app.id,
        version,
        kind,
        snapshotDigest: digest,
        archiveSha256: archive.sha256,
      },
      archive: archive.archive,
      server: record.server,
    };
  }

  /**
   * A read of Agent home for a pin, as a publish admits it: the Files switch for anyone, and an
   * agent's standing and grant.
   */
  async #admitHomeSource(
    actor: AppAccessActor,
    ownerId: UserId,
    command: HostedDeployCommand,
  ): Promise<void> {
    const database = this.#options.apps.database;
    const execution =
      actor.kind === "agent"
        ? await admitPluginServerCommand(database, ownerId, actor.authority.subject, command)
        : await admitExecution(database, { ownerUserId: ownerId, subject: { kind: "person" } });
    const admission = await admitPluginHomeSource(database, execution, (runnerId) =>
      this.#options.runnerActivity?.(runnerId),
    );
    if (admission.answer !== "now")
      throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
  }

  /** An HTML file or static bundle version's files, from local disk, as visitors receive them. */
  async #staticEntries(version: PublishedApp["version"]): Promise<AppArchiveEntry[]> {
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
    return entries;
  }

  /**
   * Picks up what a stopped Host left: each recorded attempt is resolved by its operation ID, and
   * a deploy begun before attempts were recorded is followed or closed as before.
   */
  async resumeHostedOperations(): Promise<void> {
    const hostedApps = this.#options.hostedApps;
    if (!hostedApps) return;
    // Drain any orphaned cloud cleanups shortly after boot without adding startup hot-path queries.
    this.#scheduleHostedCleanupRetry(15_000);
    for (const attempt of await openHostedAttempts(this.#options.apps.database)) {
      const appId = parseAppId(attempt.pluginId);
      const record = await this.#options.apps.record(appId);
      const ownerId = record && !record.deleting ? record.ownerId : null;
      this.#startHostedJob(appId, (signal) =>
        this.#resolveHostedAttempt(ownerId, appId, attempt.id, signal),
      );
    }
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

  /**
   * Sends a recorded attempt: the upload and the deploy, both naming its operation ID. Whatever
   * answers, the attempt then ends only on the service's own word about that operation; a request
   * whose answer was lost is never sent again.
   */
  async #shipHosted(
    ownerId: UserId,
    app: PublishedApp,
    registered: HostedAppSummary,
    pinned: PinnedHostedSource,
    command: HostedDeployCommand,
    operation: NonNullable<AppHostedRecord["operation"]>,
    signal: AbortSignal,
  ): Promise<void> {
    const hostedApps = this.#options.hostedApps!;
    const server = pinned.server;
    const persistentData = command.persistentData ?? server?.persistentData;
    const base = {
      appId: app.id,
      expectedHostedAppId: registered.hostedAppId,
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
    if (!hostedApps) return false;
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
      status.state === "succeeded" ? "live" : status.state === "failed" ? "failed" : "cancelled";
    let current = summary;
    // The record goes with the attempt into one commit, so it must be read: a service that does
    // not answer now leaves the attempt open for the next try, and only its confirmed "none"
    // removes the app's copy.
    if (current === undefined && ownerId)
      current = await this.#options.hostedApps!.get(appId).catch((error: unknown) => {
        if (error instanceof OpensteerError && error.code === "not_found") return null;
        throw error;
      });
    const attempt =
      outcome === "cancelled" && interrupted
        ? await hostedAttempt(this.#options.apps.database, attemptId)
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
    const settled = await this.#options.apps.settleHostedAttempt({
      appId,
      attemptId,
      outcome,
      // `null` is the service's confirmed "no record": the copy and its links go with the attempt.
      ...(current === undefined ? {} : { hosted: current && hostedRecord(current) }),
      ...(failure ? { failure } : {}),
    });
    const owner = ownerId ?? (await this.#options.apps.record(appId))?.ownerId;
    if (settled && owner) this.#options.changed(owner, [appId], appMetadataChange);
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
  async stopHostedAttempt(attemptId: string): Promise<"ended" | "contact-lost" | undefined> {
    const attempt = await hostedAttempt(this.#options.apps.database, attemptId);
    if (!attempt || attempt.terminalEvidenceAt) return "ended";
    const appId = parseAppId(attempt.pluginId);
    this.#abortHostedJob(appId);
    const contactLost = async () => {
      await this.#options.apps.settleHostedAttempt({
        appId,
        attemptId,
        outcome: "contact-lost",
      });
      const owner = (await this.#options.apps.record(appId))?.ownerId;
      if (owner) this.#options.changed(owner, [appId], appMetadataChange);
      return "contact-lost" as const;
    };
    const hostedApps = this.#options.hostedApps;
    if (!hostedApps) return contactLost();
    try {
      const cancelled = await hostedApps.cancel(appId, { operationId: attempt.id });
      if (!cancelled.operation?.terminal) return;
      const owner = (await this.#options.apps.record(appId))?.ownerId ?? null;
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
    return outcome !== "missing" && outcome !== "stale";
  }

  /**
   * Destroys the cloud copy (static or server) and revokes its share links. A publish in flight is
   * cancelled by its operation ID first, and the service's answer about it ends it here.
   */
  async removeHosted(actor: AppAccessActor, command: HostedRemoveCommand): Promise<App> {
    const ownerId = accessOwner(actor);
    const appId = parseAppId(hostedTarget(command));
    return this.#locks.run(appId, async () => {
      await this.#readmitCommandActor(actor, ownerId, command);
      const app = await this.#options.apps.get(ownerId, appId);
      const attempt = await openHostedAttempt(this.#options.apps.database, appId);
      if (app.hosted || attempt) {
        const hostedApps = this.#options.hostedApps;
        if (!hostedApps)
          throw signedOut("Sign in to your Opensteer account to manage shared apps.");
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
        await this.#options.apps.deleteHostedDeployment(ownerId, app.id);
        this.#options.changed(ownerId, [app.id], appMetadataChange);
      }
      return actor.kind === "person" ? this.read(ownerId, app.id) : this.get(ownerId, app.id);
    });
  }

  /**
   * Removes an app's cloud copy and ends its attempt in flight: cancelled by ID before the removal,
   * so it cannot go live after it, and fenced after, which is terminal even with no cloud record.
   */
  async #endHosted(ownerId: UserId | null, appId: AppId, attempt?: HostedAttempt): Promise<void> {
    const hostedApps = this.#options.hostedApps!;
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
    if (
      !attempt ||
      (await hostedAttempt(this.#options.apps.database, attempt.id))?.terminalEvidenceAt
    )
      return;
    const fenced = await hostedApps.cancel(appId, { operationId: attempt.id });
    if (!fenced.operation?.terminal)
      throw new OpensteerError({ code: "internal", message: "The publish is still in flight." });
    await this.#settleHosted(ownerId, appId, attempt.id, fenced.operation, null);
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
    const records = await this.#options.apps.access(ownerId, appIds);
    const hostedAvailable =
      this.#options.hostedApps && apps.length > 0
        ? await this.#options.hostedApps.isAvailable()
        : false;
    const byApp = new Map<AppId, AppAccessRecord[]>();
    for (const record of records)
      byApp.set(record.appId, [...(byApp.get(record.appId) ?? []), record]);
    return apps.map((app) => {
      const entries = byApp.get(app.appId) ?? [];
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

  /** Subscribes to targeted App Bridge revocations (rollback, republish, delete). */
  onBridgeRevoked(listener: (appId: AppId) => void): () => void {
    this.#bridgeRevocations.add(listener);
    return () => this.#bridgeRevocations.delete(listener);
  }

  async listVersions(ownerId: UserId, appId: string): Promise<AppVersionSummary[]> {
    return this.#options.apps.listVersions(ownerId, appId);
  }

  async prepareRollback(ownerId: UserId, appId: string, version: number, component = true) {
    const id = parseAppId(appId);
    const app = await this.#options.apps.validateRollback(ownerId, id, version, component);
    if (app.server && (component || app.server.desiredState === "running")) {
      await this.stop({ kind: "person", ownerId }, id, { requireStop: true });
    }
  }

  async rollback(
    ownerId: UserId,
    appId: string,
    version: number,
    options: { readonly component?: boolean } = {},
  ): Promise<App & { access: AppAccessView }> {
    const id = parseAppId(appId);
    return this.#locks.run(id, async () => {
      await this.prepareRollback(ownerId, id, version, options.component ?? false);
      const { revokedAccess } = await this.#options.apps.rollback(
        ownerId,
        id,
        version,
        options.component,
      );
      if (revokedAccess.length) this.#endVisits(id, revokedAccess);
      this.#endBridge(id);
      this.#options.changed(ownerId, [id], appRuntimeChange);
      return this.read(ownerId, id);
    });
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
    const owner = ownerOf(actor);
    const command: Command = { type: "app.start", appId: id, idempotencyKey: "app.start" };
    return this.#locks.run(id, async () => {
      let prepared:
        | { spec: AppRuntimeSpec; connection: AppRunnerConnection; retirePrevious: boolean }
        | undefined;
      try {
        const app = await this.#options.apps.get(owner, id);
        if (!app.server || !app.version.server)
          throw new OpensteerError({ code: "bad_request", message: "This app has no server." });
        const placement = { runnerId: app.computerId, command };
        await this.#admit(actor, lifetime, placement);
        const computer =
          actor.kind === "person" && !this.#computers.has(app.computerId)
            ? undefined
            : await this.#ready(app.computerId, lifetime.signal);
        const spec = { ...(await this.#spec(app)), generation: app.server.generation + 1 };
        const launch =
          computer && this.#startAdmission(actor, lifetime, computer.connection, placement);
        await this.#options.apps.setDesiredState(
          owner,
          id,
          "running",
          launch?.authorize ?? this.#authorize(actor, lifetime, "read-write", placement),
          launch && {
            previousGeneration: app.server.generation,
            snapshotDigest: spec.snapshotDigest,
            record: (tx) => launch.record(tx, spec),
          },
        );
        if (computer)
          prepared = {
            spec,
            connection: computer.connection,
            retirePrevious: app.server.desiredState === "running",
          };
      } catch (error) {
        throw raisedBeforeEffect(startFailure(error));
      }
      this.#options.changed(owner, [id], appRuntimeChange);
      if (prepared) {
        try {
          await this.#launch(
            owner,
            prepared.spec,
            prepared.connection,
            lifetime,
            prepared.retirePrevious,
          );
        } catch (error) {
          if (actor.kind !== "person" || isUnknownStart(error)) throw error;
        }
      }
      return this.get(owner, id);
    });
  }

  async stopConnectionServer(
    attempt: PluginServerHandoff & { readonly id?: string },
  ): Promise<"ended" | "contact-lost"> {
    if (attempt.backend === "http-mcp") {
      const active = attempt.id ? this.#mcpSessions.get(attempt.id) : undefined;
      if (active) return (await active.session.close()) ? "ended" : "contact-lost";
      const recorded = attempt.id
        ? await pluginServerAttempt(this.#options.apps.database, attempt.id)
        : undefined;
      return recorded?.terminalEvidenceAt && !recorded.contactLostAt ? "ended" : "contact-lost";
    }
    const appId = parseAppId(attempt.resourceId);
    await this.#options.apps.fenceServerGeneration(appId, attempt.generation, null);
    const computer = this.#computers.get(attempt.runnerId);
    if (
      computer?.connection.connectionId !== attempt.runnerConnectionId ||
      computer.connection.bootId !== attempt.runnerBootId ||
      computer.connection.signal.aborted
    )
      return "contact-lost";
    try {
      await this.#halt(
        attempt.runnerId,
        parseAppId(attempt.transportResourceId ?? appId),
        attempt.generation,
        computer.connection,
      );
      const record = await this.#options.apps.record(appId);
      if (record) this.#options.changed(record.ownerId, [appId], appRuntimeChange);
      return "ended";
    } catch {
      return "contact-lost";
    }
  }

  /** Persists stopped intent before any I/O, so it beats a pending start and survives reconnect. */
  async stop(actor: AppActor, appId: string, lifetime: AppCallLifetime = {}): Promise<App> {
    const ownerId = ownerOf(actor);
    const { id, record } = await (async () => {
      const id = parseAppId(appId);
      const record = await this.#options.apps.setDesiredState(
        ownerId,
        id,
        "stopped",
        this.#authorize(actor, lifetime),
      );
      return { id, record };
    })().catch((error: unknown) => {
      throw raisedBeforeEffect(startFailure(error));
    });
    this.#endBridge(id);
    this.#options.changed(ownerId, [id], appRuntimeChange);
    if (!lifetime.requireStop && !this.#computers.has(record.computerId))
      return this.get(ownerId, id);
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
    const attempt = await openHostedAttempt(this.#options.apps.database, id);
    if ((record.hosted || attempt) && this.#options.hostedApps)
      try {
        const mark = await this.#options.apps.pendingHostedCleanup(id);
        await this.#endHosted(null, id, attempt);
        await this.#options.apps.completePendingHostedCleanup(id, mark);
      } catch {
        this.#scheduleHostedCleanupRetry();
        this.#options.changed(ownerId, [id], appMetadataChange);
        throw outcomeUnknown(
          "Opensteer could not confirm this app's cloud deployment was removed. Delete it again once online.",
        );
      }
    if (record.server)
      try {
        const placement = await admitServerPlacement(
          this.#options.apps.database,
          { actor: "person", ownerUserId: ownerId, agentConnection: null, mode: "full-access" },
          record.computerId,
          { purpose: "stop" },
        );
        if (placement.answer === "now")
          await this.#halt(record.computerId, id, record.server.generation, undefined, true);
        else
          await Promise.all(
            [...this.#mcpSessions.values()]
              .filter(({ handoff }) => handoff.resourceId === id)
              .map(({ session }) => session.close()),
          );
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
        const mark = await this.#options.apps.pendingHostedCleanup(appId);
        const attempt = await openHostedAttempt(this.#options.apps.database, appId);
        await this.#endHosted(null, appId, attempt);
        await this.#options.apps.completePendingHostedCleanup(appId, mark);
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
   * Reports whether the reconciled connection can still be used for publication cleanup.
   */
  async onRunnerConnected(computerId: RunnerId): Promise<boolean> {
    const connection = this.#options.tunnels.connection(computerId);
    if (!connection) return false;
    const computer: Computer = { connection, synced: this.#reconcile(computerId, connection) };
    this.#computers.set(computerId, computer);
    await computer.synced;
    return !connection.signal.aborted && this.#computers.get(computerId) === computer;
  }

  /** Servers on a lost connection are offline; the Runner's own cleanup stops them. */
  async onRunnerDisconnected(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
  ): Promise<void> {
    await this.#options.apps.abandonServerStream(computerId, connectionId, false);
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
    if (report.state !== "stopped")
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
    return this.#servePage(input, app);
  }

  /** An owner's page of an app-backed plugin, admitted by its owner rather than a view token. */
  async ownerPageResponse(
    input: Parameters<AppService["response"]>[0],
    userId: UserId,
  ): Promise<AppHttpResponse> {
    return this.#servePage(input, await this.#options.apps.get(userId, input.appId));
  }

  async componentPageResponse(
    input: Parameters<AppService["response"]>[0],
    userId: UserId,
    appId: string,
    version: number,
  ) {
    const app = await this.#options.apps.get(userId, appId);
    if (app.version.version !== version) throw unavailable();
    return this.#servePage({ ...input, appId }, app);
  }

  async #servePage(
    input: Parameters<AppService["response"]>[0],
    app: PublishedApp,
  ): Promise<AppHttpResponse> {
    const bridgeToken =
      input.originMode && input.mintBridgeToken
        ? input.mintBridgeToken(app.version.version)
        : undefined;
    const wantsHtml = input.headers.accept?.includes("text/html") ?? input.path === "/";
    if (app.version.server?.page === false && !app.version.server.pageSource) throw unavailable();
    if (!app.version.server || app.version.server.pageSource === "pages")
      return this.staticPageResponse(input, app.version, bridgeToken);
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
        connect: async (signal) => {
          const current = await this.#options.apps.get(app.ownerId, app.id);
          if (current.version.version !== app.version.version) throw unavailable();
          return this.#connectPublished(current, signal);
        },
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
    return this.#connectPublished(await this.#options.apps.get(userId, appId), signal);
  }

  async #connectPublished(app: PublishedApp, signal: AbortSignal) {
    if (
      !app.version.server ||
      !app.server ||
      app.version.server.pageSource === "pages" ||
      app.version.server.page === false
    )
      throw new AppTunnelError("This app no longer runs a server");
    if (app.server.desiredState !== "running") throw new AppTunnelError(stateMessage.stopped);
    const computer = this.#computers.get(app.computerId);
    if (!computer) throw new AppTunnelError(stateMessage.offline);
    if (!(await computer.synced))
      throw new AppTunnelError("This app's computer could not reconcile its app servers");
    return this.#options.tunnels.connect(await this.#spec(app), signal);
  }

  async staticPageResponse(
    input: Pick<
      Parameters<AppService["response"]>[0],
      "method" | "path" | "headers" | "theme" | "originMode"
    >,
    source: {
      readonly bundle?: AppBundleManifest | null;
      readonly sha256?: string | null;
      readonly sizeBytes: number | null;
    },
    bridgeToken?: string,
  ): Promise<AppHttpResponse> {
    if (!["GET", "HEAD"].includes(input.method)) throw unavailable();
    if (source.bundle) {
      return this.#bundleResponse({
        bundle: source.bundle,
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
    const html = await this.#content(source, input.theme, !!input.originMode, false, bridgeToken);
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

  async managedMcpTools(owner: UserId, appId?: string) {
    const rows = await this.#options.apps.managedMcpTools(owner, appId);
    const standing = new Map<RunnerId, Promise<DeviceAccessRefusal | null | undefined>>();
    return (
      await Promise.all(
        rows.map(async (row) => {
          let access = standing.get(row.computerId);
          if (!access) {
            access = this.#requireMcpDevice(this.#options.apps.database, row.computerId)
              .then(() => undefined)
              .catch((error: unknown) => {
                if (error instanceof DeviceAccessRefusal) return error;
                if (error instanceof OpensteerError && error.code === "not_found") return null;
                throw error;
              });
            standing.set(row.computerId, access);
          }
          const refusal = await access;
          return refusal === null ? [] : [{ ...row, refusal }];
        }),
      )
    ).flat();
  }

  #requireMcpDevice(database: Kysely<DatabaseSchema>, runnerId: RunnerId) {
    return requireRunnerDeviceAccess(database, runnerId, "apps", this.#computers.has(runnerId), {
      ...this.#options.runnerActivity?.(runnerId),
      agents: true,
    });
  }

  async callManagedMcp(input: {
    readonly appId: AppId;
    readonly owner: UserId;
    readonly version: number;
    readonly subject: AuthoritySubject;
    readonly connectionId?: string;
    readonly authorize: (tx: Transaction<DatabaseSchema>) => Promise<void>;
    readonly recordOwnerHandoff?: (tx: Transaction<DatabaseSchema>) => Promise<void>;
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }) {
    const { apps, tunnels } = this.#options;
    const app = await apps.get(input.owner, input.appId);
    const path = app.version.server?.mcpPath;
    if (!path || app.version.version !== input.version) throw missing();
    if (app.server?.desiredState !== "running" || app.server.lastError)
      throw new OpensteerError({ code: "conflict", message: stateMessage.stopped });
    const spec = await this.#spec(app);
    const connection = (await this.#ready(app.computerId, input.signal)).connection;
    if (!connection.bootId) throw startFailure(new ComputerOfflineError());
    const handoff: PluginServerHandoff = {
      backend: "http-mcp",
      resourceId: app.id,
      generation: spec.generation,
      runnerId: app.computerId,
      runnerBootId: connection.bootId,
      runnerConnectionId: connection.connectionId,
    };
    const signal = AbortSignal.any([input.signal, connection.signal, AbortSignal.timeout(30_000)]);
    const session = new AppMcpSession(
      tunnels,
      { path, spec, connectionId: connection.connectionId },
      signal,
    );
    const id = randomUUID();
    this.#mcpSessions.set(id, { handoff, session });
    let recorded = false;
    const checkHandoff = async (tx: Transaction<DatabaseSchema>) => {
      if (input.connectionId)
        await tx
          .selectFrom("agentConnections")
          .select("id")
          .where("id", "=", input.connectionId)
          .forShare()
          .executeTakeFirst();
      await input.authorize(tx);
      const current = await new AppStore(tx).get(input.owner, input.appId);
      if (
        current.server?.generation !== spec.generation ||
        current.server.desiredState !== "running" ||
        current.server.lastError ||
        current.version.version !== spec.version
      )
        throw missing();
      await this.#requireMcpDevice(tx, current.computerId);
      signal.throwIfAborted();
    };
    try {
      await withPersonalTransaction(apps.database, async (tx) => {
        await checkHandoff(tx);
        if (input.connectionId) {
          const execution = await admitExecution(tx, {
            ownerUserId: input.owner,
            subject: input.subject,
          });
          if (execution.agentConnection?.agentConnectionId !== input.connectionId) throw missing();
          await recordPluginServerHandoff(tx, execution, handoff, id);
          recorded = true;
        }
      });
      await session.connect();
      let submitted = false;
      try {
        const send = () => {
          submitted = true;
          const sent = session.request((client) =>
            client.callTool({ name: input.tool, arguments: input.args }, undefined, { signal }),
          );
          void sent.catch(() => undefined);
          return { sent };
        };
        if (input.recordOwnerHandoff) {
          const recordOwnerHandoff = input.recordOwnerHandoff;
          await withPersonalTransaction(apps.database, async (tx) => {
            await checkHandoff(tx);
            await recordOwnerHandoff(tx);
          });
          return await send().sent;
        }
        return await (
          await withPersonalTransaction(apps.database, async (tx) => {
            await checkHandoff(tx);
            return send();
          })
        ).sent;
      } catch (error) {
        if (!submitted || answeredMcpError(error)) throw error;
        throw outcomeUnknown(
          "The server did not confirm the MCP tool call. Check its outcome before repeating it.",
        );
      }
    } finally {
      const ended = await session.close();
      try {
        if (recorded && ended) {
          await apps.database
            .updateTable("pluginServerAttempts")
            .set({ terminalEvidenceAt: new Date() })
            .where("id", "=", id)
            .where("terminalEvidenceAt", "is", null)
            .execute();
        }
      } finally {
        this.#mcpSessions.delete(id);
      }
    }
  }

  async #readMcpTools(
    spec: AppRuntimeSpec,
    path: string,
    connection: AppRunnerConnection,
    signal?: AbortSignal,
  ) {
    const deadline = AbortSignal.any([
      connection.signal,
      AbortSignal.timeout(15_000),
      ...(signal ? [signal] : []),
    ]);
    const session = new AppMcpSession(
      this.#options.tunnels,
      { spec, path, connectionId: connection.connectionId },
      deadline,
    );
    try {
      await session.connect();
      const tools = new Map<string, AppMcpTool>();
      let cursor: string | undefined;
      do {
        const result = await session.request((client) =>
          client.listTools({ cursor }, { signal: deadline }),
        );
        for (const tool of result.tools) {
          if (tools.has(tool.name) || tools.size >= 500 || !tool.name || tool.name.length > 200)
            throw new OpensteerError({
              code: "bad_request",
              message: "The MCP endpoint must declare at most 500 distinct tool names.",
            });
          tools.set(tool.name, {
            name: tool.name,
            title: tool.title ?? tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema ?? null,
            annotations: tool.annotations ?? {},
          });
        }
        if (result.nextCursor && result.nextCursor === cursor)
          throw new Error("The MCP endpoint repeated its tool cursor");
        cursor = result.nextCursor;
      } while (cursor);
      return [...tools.values()];
    } finally {
      await session.close();
    }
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
      ...(app.version.server.snapshotDigest
        ? { snapshotDigest: app.version.server.snapshotDigest, targetRunnerId: app.computerId }
        : app.version.server.sourceOnTarget
          ? { targetRunnerId: app.computerId }
          : {}),
      agentHome: app.version.server.sourceOnTarget
        ? app.version.server.folder
        : await this.#options.agentHome(),
      command: app.version.server.command,
      ...(app.version.server.snapshotDigest && app.version.server.prepare
        ? { prepare: app.version.server.prepare }
        : {}),
    };
  }

  #authorize(
    actor: AppReader,
    lifetime: AppCallLifetime,
    required: "read" | "read-write" = "read-write",
    placement?:
      | { readonly command: Command }
      | {
          readonly runnerId: RunnerId;
          readonly readsFiles?: boolean;
          readonly purpose?: "files";
          readonly command?: Command;
        },
  ): AppAuthorization {
    return async (database) => {
      if (actor.kind === "person") await actor.readmit?.(database);
      lifetime.signal?.throwIfAborted();
      await lifetime.checkLive?.();
      if (actor.kind === "command") {
        const execution = await admitPluginServerCommand(
          database,
          ownerOf(actor),
          actor.authority.subject,
          actor.command,
        );
        if (
          placement &&
          "runnerId" in placement &&
          (
            await admitServerPlacement(database, execution, placement.runnerId, {
              ...placement,
              activity: this.#options.runnerActivity?.(placement.runnerId),
            })
          ).answer !== "now"
        )
          throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
        return;
      }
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
      if (placement && (actor.kind !== "person" || "runnerId" in placement)) {
        const admission = placement.command
          ? await admitCommand(database, {
              ownerUserId: ownerOf(actor),
              subject: execution.subject,
              command: placement.command,
              execution,
            })
          : { answer: "now" };
        const computer =
          "runnerId" in placement
            ? await admitServerPlacement(database, execution, placement.runnerId, {
                ...placement,
                activity: this.#options.runnerActivity?.(placement.runnerId),
              })
            : { answer: "now" };
        if (admission.answer === "not_found" || computer.answer === "not_found")
          throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
        if (admission.answer === "ask" || computer.answer === "ask" || execution.agentConnection)
          throw new OpensteerError({
            code: "conflict",
            reason: "asks-person",
            message: "This needs the person in Opensteer. Ask them with opensteer_command.",
          });
      }
      if (actor.kind === "run")
        await this.#options.apps.authorizeRun(runScope(actor.claims), database);
      if (actor.kind === "program")
        await this.#options.apps.authorizeRun(programScope(actor.caller), database);
      if (!access || (required === "read-write" && access !== "read-write"))
        throw new OpensteerError({
          code: "forbidden",
          message: "Changing apps requires read-write access.",
        });
      lifetime.signal?.throwIfAborted();
    };
  }

  async #admit(
    actor: AppReader,
    lifetime: AppCallLifetime,
    placement?:
      | { readonly command: Command }
      | { readonly runnerId: RunnerId; readonly readsFiles?: boolean; readonly purpose?: "files" },
    required: "read" | "read-write" = "read-write",
  ): Promise<void> {
    lifetime.signal?.throwIfAborted();
    await lifetime.checkLive?.();
    if (actor.kind === "run") {
      await this.#options.tokens.reauthorize(actor.claims);
    }
    await this.#authorize(actor, lifetime, required, placement)(this.#options.apps.database);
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

  #startAdmission(
    actor: AppActor,
    lifetime: AppCallLifetime,
    connection: AppRunnerConnection,
    placement:
      { command: Command } | { runnerId: RunnerId; readsFiles?: boolean; purpose?: "files" },
  ) {
    let execution: Awaited<ReturnType<typeof admitPluginServerCommand>> | undefined;
    return {
      authorize: async (tx: Kysely<DatabaseSchema>) => {
        lifetime.signal?.throwIfAborted();
        connection.signal.throwIfAborted();
        if (actor.kind === "command") {
          execution = await admitPluginServerCommand(
            tx,
            ownerOf(actor),
            actor.authority.subject,
            actor.command,
          );
          if ("runnerId" in placement) {
            const deviceId =
              actor.command.type === "plugins.publish"
                ? actor.command.parts.server?.targetDeviceId
                : undefined;
            const admission = await admitServerPlacement(tx, execution, placement.runnerId, {
              ...placement,
              activity: this.#options.runnerActivity?.(placement.runnerId),
              ...(deviceId ? { deviceId } : {}),
            });
            if (admission.answer !== "now")
              throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
          }
          if (execution.agentConnection && !connection.bootId) throw new ComputerOfflineError();
        } else {
          await this.#authorize(actor, lifetime, "read-write", placement)(tx);
          if (actor.kind === "person" && actor.proposalSubject) {
            execution = await admitExecution(tx, {
              ownerUserId: actor.ownerId,
              subject: actor.proposalSubject,
            });
            if (execution.agentConnection && !connection.bootId) throw new ComputerOfflineError();
          }
        }
      },
      record: async (
        tx: Kysely<DatabaseSchema>,
        spec: Pick<AppRuntimeSpec, "appId" | "folder" | "generation" | "targetRunnerId">,
      ) => {
        if (execution && connection.bootId)
          await recordPluginServerHandoff(tx, execution, {
            backend: "http",
            resourceId: spec.appId,
            generation: spec.generation,
            runnerId: spec.targetRunnerId ?? spec.folder.computerId,
            runnerConnectionId: connection.connectionId,
            runnerBootId: connection.bootId,
          });
      },
    };
  }

  async #launch(
    ownerId: UserId,
    spec: AppRuntimeSpec,
    connection: AppRunnerConnection,
    lifetime: AppCallLifetime,
    retirePrevious: boolean,
  ): Promise<void> {
    const runnerId = spec.targetRunnerId ?? spec.folder.computerId;
    const handoff = connection.bootId && {
      backend: "http" as const,
      resourceId: spec.appId,
      generation: spec.generation,
      runnerId,
      runnerConnectionId: connection.connectionId,
      runnerBootId: connection.bootId,
    };
    if (retirePrevious && spec.generation > 1) {
      try {
        await this.#halt(runnerId, spec.appId, spec.generation - 1, connection);
      } catch {
        const detail = "The computer did not confirm the previous server stopped.";
        await commitPersonalMutation(this.#options.apps.database, async (tx) => {
          await new AppStore(tx).cancelStart(spec.appId, spec.generation, detail);
          if (handoff) await confirmPluginServerStop(tx, handoff, true);
        });
        throw outcomeUnknown(detail);
      }
    }
    try {
      await this.#options.tunnels.start(
        connection,
        spec,
        AbortSignal.any([
          AbortSignal.timeout(
            spec.prepare ? appServerPreparedStartTimeoutMs + 5_000 : startTimeoutMs,
          ),
          ...(lifetime.signal ? [lifetime.signal] : []),
        ]),
      );
    } catch (error) {
      if (!(error instanceof AppTunnelError))
        throw outcomeUnknown(
          "The computer did not confirm the server start. Check the app before starting it again.",
        );
      const failure = startFailure(error);
      await commitPersonalMutation(this.#options.apps.database, async (tx) => {
        await new AppStore(tx).confirmServerLaunch(spec.appId, spec.generation, failure.message);
        if (handoff) await confirmPluginServerStop(tx, handoff, true);
      });
      this.#observe(runnerId, connection.connectionId, spec.appId, spec.generation, "failed");
      this.#options.changed(ownerId, [spec.appId], appRuntimeChange);
      throw confirmedCommandFailure(failure);
    }
    if (connection.signal.aborted)
      throw outcomeUnknown(
        "The computer did not confirm the server start. Check the app before starting it again.",
      );
    const confirmed =
      lifetime.stageServer ||
      (await this.#options.apps.confirmServerLaunch(spec.appId, spec.generation, null));
    if (!confirmed) return;
    this.#observe(runnerId, connection.connectionId, spec.appId, spec.generation, "running");
    this.#options.changed(ownerId, [spec.appId], appRuntimeChange);
  }

  /** Only an acknowledged Stop proves the exact generation's process tree is gone. */
  async #halt(
    computerId: RunnerId,
    appId: AppId,
    generation: number,
    connection = this.#computers.get(computerId)?.connection,
    remove = false,
  ): Promise<void> {
    const actual = this.#actual.get(appId);
    if (!actual || actual.generation <= generation) this.#options.tunnels.close(appId);
    if (!connection || connection.signal.aborted) throw new ComputerOfflineError();
    const sessions = [...this.#mcpSessions.values()].filter(
      ({ handoff }) =>
        handoff.resourceId === appId &&
        handoff.generation <= generation &&
        handoff.runnerConnectionId === connection.connectionId,
    );
    const closed = Promise.all(sessions.map(({ session }) => session.close()));
    await this.#options.tunnels.stop(
      computerId,
      connection,
      appId,
      generation,
      ...(remove ? ([true] as const) : []),
    );
    if (connection.bootId)
      await confirmPluginServerStop(this.#options.apps.database, {
        backend: "http",
        resourceId: appId,
        generation,
        runnerId: computerId,
        runnerBootId: connection.bootId,
        runnerConnectionId: connection.connectionId,
      });
    await closed;
    this.#observe(computerId, connection.connectionId, appId, generation, "stopped");
  }

  async #reconcile(computerId: RunnerId, connection: AppRunnerConnection): Promise<boolean> {
    try {
      await this.#options.apps.abandonServerStream(computerId, connection.connectionId, true);
      await this.#options.apps.fenceUnconfirmedServerLaunches(computerId);
      const deleting = await this.#options.apps.deleting(computerId);
      const candidates = await this.#options.apps.runtimeSet(computerId);
      const admitted = new Set<UserId>();
      for (const ownerUserId of new Set(candidates.map((app) => app.ownerId))) {
        const placement = await admitServerPlacement(
          this.#options.apps.database,
          { actor: "person", ownerUserId, agentConnection: null, mode: "full-access" },
          computerId,
        );
        if (placement.answer === "now") admitted.add(ownerUserId);
      }
      const apps = candidates.filter((app) => admitted.has(app.ownerId));
      const specs = await Promise.all(apps.map((app) => this.#spec(app)));
      const result = await this.#options.tunnels.sync(
        computerId,
        connection,
        apps.map((app, index) => ({
          spec: specs[index]!,
          desiredState: app.server.lastError ? "stopped" : app.server.desiredState,
        })),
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
    version: { sha256?: string | null; sizeBytes: number | null },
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
  },
): AppListItem {
  const { server: _server, createdAt: _createdAt, access: _access, ...item } = app;
  return item;
}

/**
 * Who changes an access list, as the command ledger records it: the person's session, or the
 * agent's identity the door made (rechecked where the store writes).
 */
function accessIdentity(
  actor: AppAccessActor,
  command: AccessCommand<
    "app.access.grant" | "app.access.revoke" | "plugins.share.grant" | "plugins.share.revoke"
  >,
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
      next: "Retry when that computer is online. This start was not queued.",
    });
  if (error instanceof AppTunnelError && error.portInUse)
    return new OpensteerError({
      code: "conflict",
      reason: "port_in_use",
      message: error.message,
      next: "Stop the program using that port, then call opensteer_plugin_start. The plugin keeps its port.",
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
    next: "Fix the server so it listens on 127.0.0.1 at PORT, then publish again or call opensteer_plugin_start.",
  });
}

function outcomeUnknown(message: string): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    reason: "outcome_unknown",
    message,
    next: "Check opensteer_plugin_list before acting again.",
  });
}

function isUnknownStart(error: unknown): boolean {
  return error instanceof OpensteerError && error.reason === "outcome_unknown";
}

/** Why an attempt that never reached the service ended, in the person's words. */
interface HostedInterruption {
  readonly stage: AppHostedStage;
  readonly message: string;
}
const interruptedBeforeArrival: HostedInterruption = {
  stage: "uploading",
  message: "Interrupted before it finished. Try again.",
};

function failureWords(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    -hostedAppMaxFailureMessageBytes,
  );
}

function accessTarget(
  command: AccessCommand<
    "app.access.grant" | "app.access.revoke" | "plugins.share.grant" | "plugins.share.revoke"
  >,
): string {
  return "appId" in command ? command.appId : command.pluginId;
}

function hostedTarget(
  command: HostedDeployCommand | HostedCancelCommand | HostedRemoveCommand,
): string {
  return "appId" in command ? command.appId : command.pluginId;
}

function accessOwner(actor: AppAccessActor): UserId {
  return actor.kind === "person" ? actor.ownerId : actor.authority.caller.userId;
}

/**
 * The operation ID a hosted publish goes by, from exactly who asked and their command's key: the
 * same command asked again is the same attempt, and another command is never mistaken for it.
 */
function hostedOperationId(
  ownerId: UserId,
  appId: AppId,
  actor: AppAccessActor,
  command: HostedDeployCommand,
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

function signedOut(message: string): OpensteerError {
  return raisedBeforeEffect(
    new OpensteerError({ code: "conflict", reason: "hosted-apps-unavailable", message }),
  );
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
      : actor.kind === "command"
        ? actor.authority.caller.userId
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
