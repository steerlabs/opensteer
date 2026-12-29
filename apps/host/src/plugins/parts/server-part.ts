import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  hiddenTarget,
  AppIdSchema,
  OpensteerError,
  raisedBeforeEffect,
  refused,
  threadAccessModeAtMost,
  type ComputerFolder,
  type DeviceId,
  type RunId,
  type RunnerId,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { AesGcmSecretVault } from "@opensteer/access/host";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import {
  admitCommand,
  admitExecution,
  admitPluginServerCommand,
  assertPluginAllowed,
  companyRefusal,
  admitServerPlacement,
  commandNotFoundMessage,
  directDriverSlot,
  PluginServerStore,
  PluginStore,
  serverDataKey,
  serverSnapshotDigest,
  withPersonalTransaction,
  type AuthoritySubject,
  type DatabaseSchema,
  type PluginAdmission,
  type PluginPlacedServer,
  type PluginPlacement,
  type PluginServerAttempt,
  type PluginServerDescriptor,
  type PluginServerFence,
  type PluginStagedServer,
  type ServerComputerActivity,
} from "@opensteer/database";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { standaloneToolSchema } from "@opensteer/integration-core/tool-schemas";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { localToolMaterial } from "@opensteer/integration-core/tool-schemas";
import { LocalMcpLaunchSchema } from "@opensteer/integration-core/local-mcp";
import {
  appServerPreparedStartTimeoutMs,
  pluginServersPhoneReason,
  pluginServersUpdateReason,
  type AppRuntimeSpec,
  type PluginCommand,
  type RunnerAppState,
  type RunnerConnectionId,
} from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";
import { safeMessage } from "@opensteer/shared/safeMessage";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { Kysely, Transaction } from "kysely";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import {
  DeviceAccessRefusal,
  requireRunnerDeviceAccess,
} from "../../administration/device-access.js";
import {
  confirmedCommandFailure,
  isConfirmedCommandFailure,
} from "../../commands/command-effect.js";
import type { CommandAuthority } from "../../commands/dispatch.js";
import {
  ComputerMcpSessionError,
  type ComputerAppHub,
} from "../../computer-apps/computer-app-hub.js";
import type { PluginChangeNotices } from "../../runtime/plugin-change-notices.js";
import type { AgentHomeFiles } from "../../threads/agent-home-files.js";
import {
  PluginTunnelError,
  type PluginRunnerConnection,
  type PluginTunnel,
} from "../plugin-tunnel.js";
import {
  AppMismatch,
  AppOutdated,
  AppUpdating,
  ServerMcp,
  type AppOpening,
  type ServerAttempt,
  type ServerToolCall,
} from "./server-mcp.js";
import { serverInstallation } from "../server-provider.js";
import { ServerSecrets } from "./server-secrets.js";
import {
  serverFolder,
  serverSourceFolder,
  type ServerSources,
  type SnapshotClaims,
} from "./server-source.js";

export type ServerPublishInput = NonNullable<
  Extract<PluginCommand, { type: "plugins.publish" }>["parts"]["server"]
>;
export type ServerDescriptor = PluginServerDescriptor;
type AppDescriptor = Extract<ServerDescriptor, { kind: "app" }>;
/** A signed Mac app from the catalog, as its document has it. No command carries one. */
export type AppServerInput = Pick<
  AppDescriptor,
  "kind" | "platforms" | "launch" | "tools" | "permissions"
> & {
  readonly targetDeviceId: DeviceId;
};

export interface ServerGeneration {
  readonly installationId: string;
  readonly owner: UserId;
  readonly pluginId: string;
  readonly runnerId: RunnerId;
  readonly version: number;
  readonly generation: number;
  readonly port: number | null;
  readonly descriptor: ServerDescriptor;
}

export type StagedServer = ServerGeneration & PluginStagedServer;

export interface ServerCommandContext {
  readonly installationId?: string;
  readonly owner: UserId;
  readonly command: Command;
  readonly authority?: CommandAuthority;
  readonly signal?: AbortSignal;
  readonly subject?: AuthoritySubject;
  readonly readmit?: PluginAdmission;
}

type ServerCommand = ServerCommandContext & { readonly pluginId: string };
export type ServerObservation = "starting" | "running" | "stopped" | "failed";
type Execution = Awaited<ReturnType<typeof admitPluginServerCommand>>;
type ServerComputer = ConstructorParameters<typeof ServerMcp>[0]["computer"] &
  Pick<ComputerAppHub, "removePluginData">;

export interface ServerPartOptions {
  readonly store: PluginServerStore;
  readonly sources: ServerSources;
  readonly tunnels: PluginTunnel;
  readonly computer: ServerComputer;
  readonly vault: Pick<AesGcmSecretVault, "open" | "seal">;
  readonly notices: Pick<PluginChangeNotices, "pluginChanged" | "dataChanged">;
  readonly agentHome: () => Promise<ComputerFolder>;
  readonly files: () => Promise<Pick<AgentHomeFiles, "list" | "download">>;
  readonly runnerForDevice: (deviceId: DeviceId) => Promise<RunnerId>;
  readonly deviceId: (runnerId: RunnerId) => Promise<DeviceId>;
  readonly runnerActivity?: (runnerId: RunnerId) => ServerComputerActivity | undefined;
  readonly appIdleMs?: number;
  /** A restored Home waits for its owner: nothing here starts, is asked or is removed until then. */
  readonly restorePending?: () => boolean;
  /** Has a Mac read again what macOS allows its apps, and say it whether or not it changed. */
  readonly look?: (runnerId: RunnerId) => void;
  /** A Mac is on another version of an app now: whatever else goes to that app is told which. */
  readonly tookOver?: (runnerId: RunnerId) => void;
  /** A Mac has a newer version of an app than this Home, and needs this Home to have it too. */
  readonly outdated?: () => void;
  /** A computer is back and what it runs is known: a removal that waited for it can go on. */
  readonly reconciled?: () => void;
}

type ServerCleanup = "prepared" | "data";

const stoppedMessage = "The computer did not confirm the plugin server stopped.";
/** How often a version that does not work once it is in place may end what the one before does. */
const maximumSwitches = 3;
/** How long a call an update cut off waits for the new version. */
const updateWaitMs = 10_000;
/** Ports one start tries before the computer's last refusal of a port in use stands. */
const startPorts = 4;
const notFound = () => hiddenTarget(commandNotFoundMessage, "not_found");
const offline = () =>
  refused(
    "runner_offline",
    "That computer is offline. Retry when it is online. This start was not queued.",
  );
const unknown = (message: string) => new OperationOutcomeUnknown(message);
const person = (ownerUserId: UserId) =>
  ({ actor: "person", ownerUserId, agentConnection: null, mode: "full-access" }) as const;

interface Computer {
  readonly connection: PluginRunnerConnection;
  readonly ready: Promise<boolean>;
  /** It was not brought in line, and is asked again. */
  behind?: true;
}

interface Observation {
  readonly runnerId: RunnerId;
  readonly connectionId: string;
  readonly generation: number;
  readonly state: ServerObservation;
}

export class ServerPart {
  readonly #options: ServerPartOptions;
  readonly #plugins: PluginStore;
  readonly mcp: ServerMcp;
  readonly secrets: ServerSecrets;
  readonly #mutations = new KeyedMutationQueue();
  readonly #computers = new Map<RunnerId, Computer>();
  readonly #keepers = new Map<RunnerId, DeadlineDrain>();
  readonly #actual = new Map<string, Observation>();
  /** The live connections of a computer whose servers were brought up to what they should be. */
  readonly #reconciled = new Map<RunnerId, ReadonlySet<string>>();
  /**
   * The generation of each server the company keeps from running. It takes no call until it was
   * started again: one taken as soon as the company allows it, before the start, would be open for
   * good, and the start would wait for it.
   */
  readonly #withheld = new Map<string, number>();
  readonly #httpIds = new Map<string, { owner: UserId; installationId: string }>();
  readonly #staging = new Set<string>();
  readonly #unconfirmedMcpStops = new Map<string, string>();
  /** The copies of apps being seen to, and whether to look at one again after. */
  readonly #attending = new Map<string, { again: boolean; done: Promise<void> }>();
  /** The version of an app its Mac refused, by installation; the one before still answers there. */
  readonly #refusals = new Map<
    string,
    {
      readonly version: number;
      readonly reason: string;
      /** How often it was in place before it was refused. */
      readonly switched: number;
    }
  >();
  #closed = false;

  constructor(options: ServerPartOptions) {
    this.#options = options;
    this.#plugins = new PluginStore(options.store.database);
    this.secrets = new ServerSecrets(options.store, options.vault, (input) =>
      this.#refreshSecrets(input),
    );
    this.mcp = new ServerMcp({
      database: options.store.database,
      tunnels: options.tunnels,
      computer: options.computer,
      notices: options.notices,
      deviceId: options.deviceId,
      secrets: (server) => this.secrets.values(server),
      runtimeSpec: (server) => this.#spec(server),
      beginHttpCall: (input) => this.#beginHttpCall(input),
      validateHandoff: (attempt, database) => this.#validateHandoff(attempt, database),
      beginAppSession: (input) => this.#beginAppSession(input),
      appSessionFailed: (server, attempt, error) => this.#appSessionFailed(server, attempt, error),
      settled: (server, signal) => this.#updated(server, signal),
      ...(options.appIdleMs === undefined ? {} : { appIdleMs: options.appIdleMs }),
      confirmStop: (attempt) => this.#confirmAttempt(attempt),
      authorize: async (tx, server) => void (await this.#authorizeTool(tx, server)),
      ended: (server, attempt, evidence, error) =>
        this.#sessionEnded(server, attempt, evidence, error),
    });
  }

  async stage(
    input: ServerCommand & {
      readonly version: number;
      readonly server: ServerPublishInput | AppServerInput;
      readonly sourceRoot?: ComputerFolder;
    },
  ): Promise<StagedServer> {
    return this.#mutations.run(input.pluginId, async () => {
      let prepared: {
        runnerId: RunnerId;
        descriptor: ServerDescriptor;
        before: PluginPlacedServer | null;
        installationId: string;
      };
      try {
        const { store } = this.#options;
        const runnerId = await this.#options.runnerForDevice(input.server.targetDeviceId);
        await this.#admit(store.database, input, runnerId, input.server);
        // Kept for 0.1.808: refuse before fencing or snapshotting Agent home.
        await this.assertServerSupported(runnerId, input.server.kind);
        const app = input.server.kind === "app";

        const onTarget = await store.forComputer(input.owner, input.pluginId, runnerId);
        const sandbox = input.command.type === "plugins.publish" && !!input.command.parts.sandbox;
        const single = input.server.kind === "start" || (sandbox && !app);
        const live = single ? await store.installations(input.owner, input.pluginId) : [];
        if (live.length > 1)
          throw refused(
            "conflict",
            sandbox
              ? "Choose one installation before publishing a sandbox."
              : "Choose one installation before publishing a page or start server.",
          );
        const primary =
          live[0] ??
          onTarget ??
          (await store.get(input.owner, input.installationId ?? input.pluginId));
        const before = single || primary?.descriptor?.kind === "start" ? primary : onTarget;
        const installationId =
          before?.installationId ?? (primary ? createIntegrationId("server") : input.pluginId);
        if (
          !app &&
          (input.server.kind === "start" ||
            !before ||
            before.retired ||
            before.computerId !== runnerId ||
            this.online(runnerId))
        )
          await this.#fence(runnerId, input.server.kind, input.signal);
        const history =
          before?.descriptor ??
          (await this.#plugins.versions(input.owner, input.pluginId)).find(
            (version) => version.server,
          )?.server;
        const descriptor = await this.#describe(input, runnerId);
        if (descriptor.kind === "launch" || descriptor.kind === "attach")
          descriptor.launch.pluginId = history?.dataKey ?? input.pluginId;
        prepared = {
          runnerId,
          installationId,
          before,
          descriptor: {
            ...descriptor,
            ...(history?.transportId ? { transportId: history.transportId } : {}),
            ...(history?.dataKey ? { dataKey: history.dataKey } : {}),
          },
        };
      } catch (error) {
        throw raisedBeforeEffect(asFailure(error));
      }
      // A Mac whose app works keeps it until it has this one, and so does an offline computer.
      const keeps =
        prepared.descriptor.kind !== "start" &&
        !!prepared.before &&
        !prepared.before.retired &&
        prepared.before.computerId === prepared.runnerId &&
        (prepared.descriptor.kind === "app" || !this.online(prepared.runnerId));
      return this.#stage(
        { ...input, installationId: prepared.installationId },
        prepared.before,
        prepared.runnerId,
        prepared.descriptor,
        input.version,
        !keeps,
      );
    });
  }

  async selectInstallation(owner: UserId, pluginId: string, deviceId?: DeviceId) {
    const rows = await this.#options.store.installations(owner, pluginId);
    try {
      return serverInstallation(rows, deviceId).installationId;
    } catch (error) {
      throw raisedBeforeEffect(asFailure(error));
    }
  }

  async install(input: ServerCommand & { deviceId: DeviceId }): Promise<{ version: number }> {
    const runnerId = await this.#options.runnerForDevice(input.deviceId);
    return this.#mutations.run(input.pluginId, async () => {
      const plugin = await this.#plugins.get(input.owner, input.pluginId);
      if (!plugin?.version?.server) throw raisedBeforeEffect(notFound());
      const { kind } = plugin.version.server;
      if ((kind === "start" || (plugin.version.sandbox && kind !== "app")) && plugin.placement)
        return this.#move(
          {
            ...input,
            installationId: plugin.placement.installationId,
            version: plugin.version.version,
            runnerId,
          },
          false,
        );
      const { store } = this.#options;
      const descriptor = plugin.version.server;
      const version = plugin.version.version;
      await this.#admit(store.database, input, runnerId);
      await this.assertServerSupported(runnerId, descriptor.kind, descriptor.platforms);
      const before = await store.forComputer(input.owner, input.pluginId, runnerId);
      if (before && !before.retired) return { version: before.version! };
      const installationId =
        before?.installationId ??
        ((await store.get(input.owner, input.pluginId))
          ? createIntegrationId("server")
          : input.pluginId);
      if (
        descriptor.kind === "start" &&
        !descriptor.spec.snapshotDigest &&
        (typeof descriptor.spec.folder === "string"
          ? (await this.#options.agentHome()).computerId
          : descriptor.spec.folder.computerId) !== runnerId
      )
        return this.#move({ ...input, installationId, version, runnerId }, true);
      const staged = await this.#stage(
        { ...input, installationId },
        before,
        runnerId,
        descriptor,
        version,
        true,
      );
      try {
        await commitPersonalMutation(store.database, async (tx) => {
          await store.commitPlacement(tx, {
            ownerId: input.owner,
            pluginId: input.pluginId,
            installationId,
            version,
            stagedServer: staged,
            admit: async (tx) => {
              await this.#admit(tx, input, runnerId);
            },
          });
        });
      } catch (error) {
        await this.#haltStaged(staged);
        throw this.#stageFailure(error);
      } finally {
        this.#staging.delete(installationId);
      }
      this.#changed(staged);
      if (descriptor.kind === "app") this.#attend(input.owner, installationId);
      return { version };
    });
  }

  async uninstall(input: ServerCommand & { deviceId: DeviceId }) {
    const runnerId = await this.#options.runnerForDevice(input.deviceId);
    await this.#mutations.run(input.pluginId, async () => {
      const { store } = this.#options;
      const row = await store.forComputer(input.owner, input.pluginId, runnerId);
      const server = currentGeneration(row);
      if (!row || row.retired || !server || row.staged) throw raisedBeforeEffect(notFound());
      await this.#admit(store.database, input, runnerId, undefined, "stop");
      if (this.online(runnerId)) await this.#haltGeneration(server, "data");
      await store.uninstall(row, async (tx) => {
        await this.#admit(tx, input, runnerId, undefined, "stop");
      });
      this.#actual.delete(server.installationId);
      this.#refusals.delete(server.installationId);
      this.#changed(server);
    });
    await this.deliverDataRemovals(runnerId);
  }

  async #move(input: ServerCommand & { version: number; runnerId: RunnerId }, reinstall: boolean) {
    const { store, sources, files, agentHome } = this.#options;
    const before = await store.get(input.owner, input.installationId ?? input.pluginId);
    const plugin = await this.#plugins.get(input.owner, input.pluginId);
    if (
      !plugin?.version?.server ||
      plugin.version.version !== input.version ||
      (reinstall ? plugin.installations.length > 0 : before?.version !== input.version)
    )
      throw raisedBeforeEffect(notFound());
    const sameVersion = Boolean(plugin.version.sandbox);
    let descriptor = plugin.version.server;
    let root: ComputerFolder | undefined;
    try {
      await this.#admit(store.database, input, input.runnerId);
      // Kept for 0.1.808: refuse before reserving a version or snapshotting Agent home.
      await this.assertServerSupported(input.runnerId, descriptor.kind, descriptor.platforms);
      if (!reinstall && before?.computerId === input.runnerId) return { version: input.version };
      if (descriptor.kind === "start" && !descriptor.spec.snapshotDigest) {
        if (descriptor.spec.sourceOnTarget || sameVersion)
          throw refused(
            "conflict",
            descriptor.spec.sourceOnTarget
              ? "This server uses a program on its original computer, so publish a snapshot from Agent home to move it."
              : "Publish a snapshot from Agent home to move this server.",
          );
        root = await agentHome();
        await this.#admit(store.database, input, root.computerId, undefined, "files");
      }
    } catch (error) {
      throw raisedBeforeEffect(asFailure(error));
    }
    const callerKey = input.authority?.caller.key ?? `person:${input.owner}`;
    const publishKey = JSON.stringify([
      "server.install",
      "idempotencyKey" in input.command ? input.command.idempotencyKey : "",
    ]);
    const reservation = sameVersion
      ? undefined
      : await this.#plugins.reserve({
          ownerId: input.owner,
          pluginId: input.pluginId,
          name: plugin.name,
          callerKey,
          publishKey,
          admit: async (tx) => {
            await this.#admit(tx, input, input.runnerId);
          },
        });
    if (reservation?.kind === "replay") return { version: reservation.receipt.version };
    await this.#admit(store.database, input, input.runnerId);
    if (root && descriptor.kind === "start") {
      await this.#admit(store.database, input, root.computerId, undefined, "files");
      const digest = await sources.snapshot({
        files: await files(),
        agentHome: root,
        folder: serverFolder(root, descriptor.spec.folder),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      descriptor = { ...descriptor, spec: { ...descriptor.spec, snapshotDigest: digest } };
    }
    const version = reservation?.nextVersion ?? input.version;
    const staged = await this.#stage(
      input,
      before,
      input.runnerId,
      descriptor,
      version,
      reinstall || (before?.desiredState === "running" && !before.lastError),
      true,
    );
    try {
      // A personal mutation, as every version commit is: what it changes in the Home (a
      // replaced plugin connection, an interface it reverts) is published once it commits.
      await commitPersonalMutation(store.database, async (tx) => {
        const admit: PluginAdmission = async (tx) => {
          await this.#admit(tx, input, input.runnerId);
        };
        if (sameVersion) {
          await store.commitPlacement(tx, {
            ownerId: input.owner,
            pluginId: input.pluginId,
            installationId: staged.installationId,
            version,
            stagedServer: staged,
            admit,
          });
        } else {
          await this.#plugins.commitVersion(tx, {
            ownerId: input.owner,
            pluginId: input.pluginId,
            nextVersion: version,
            name: plugin.name,
            callerKey,
            publishKey,
            pageSource: plugin.version!.pageSource,
            pages: plugin.version!.pages,
            server: staged.descriptor,
            stagedServer: staged,
            moved: true,
            binding: {
              originConnectionId: null,
              subject: { kind: "person" },
              widening: "none",
            },
            admit,
            ...(input.authority ? { identity: input.authority.identity } : {}),
          });
        }
      });
    } catch (error) {
      await this.#haltStaged(staged);
      throw this.#stageFailure(error);
    } finally {
      this.#staging.delete(staged.installationId);
    }
    this.#changed(staged);
    return { version };
  }

  async start(input: ServerCommand): Promise<void> {
    await this.#mutations.run(input.pluginId, async () => {
      const row = await this.#options.store.get(
        input.owner,
        input.installationId ?? input.pluginId,
      );
      if (
        !row?.descriptor ||
        row.pluginId !== input.pluginId ||
        row.version === null ||
        row.retired
      )
        throw raisedBeforeEffect(notFound());
      const active =
        row.version !== row.activeVersion
          ? (await this.#plugins.get(row.ownerId, row.pluginId))?.version
          : undefined;
      const placed = active?.server
        ? { ...row, descriptor: active.server, version: active.version }
        : row;
      if (placed.descriptor?.kind === "app") return noAppSwitch(input);
      await this.#start(placed, input);
    });
  }

  async stop(input: ServerCommand): Promise<void> {
    await this.#mutations.run(input.pluginId, async () => {
      const before = await this.#options.store.get(
        input.owner,
        input.installationId ?? input.pluginId,
      );
      const server = currentGeneration(before);
      if (!server || before?.retired || server.pluginId !== input.pluginId)
        throw raisedBeforeEffect(notFound());
      if (before!.staged)
        throw raisedBeforeEffect(refused("conflict", "A server publication is in flight."));
      if (server.descriptor.kind === "app") {
        noAppSwitch(input);
        // The plugin's next version has no app: its session ends.
        return this.#haltGeneration(server);
      }
      await this.#stop(input, server);
    });
  }

  async halt(server: ServerGeneration): Promise<void> {
    await this.#mutations.run(server.pluginId, async () => {
      const current = await this.#options.store.get(server.owner, server.installationId);
      if (current?.staged?.generation === server.generation) {
        await this.#haltStaged(server);
      } else if (current?.generation !== server.generation || current.retired) {
        // The active generation is no caller's to halt: the publish that staged it committed.
        await this.#haltGeneration(server);
      }
      this.#staging.delete(server.installationId);
    });
  }

  async remove(input: ServerCommand): Promise<void> {
    await this.#mutations.run(input.pluginId, async () => {
      let firstError: unknown;
      for (const row of (await this.#options.store.list()).filter(
        (r) => r.ownerId === input.owner && r.pluginId === input.pluginId,
      )) {
        try {
          if (row.staged) await this.#haltStaged(stagedGeneration(row));
          const server = currentGeneration(row);
          const pending = await this.#attempts({ pluginId: row.installationId });
          if (
            server &&
            (server.descriptor.kind === "start" ||
              (server.descriptor.kind !== "app" &&
                !row.retired &&
                row.desiredState === "running") ||
              pending.length)
          ) {
            await this.#stop(
              { owner: input.owner, pluginId: input.pluginId, command: input.command },
              server,
              "data",
            );
          }
          const removals = new Map<RunnerId, Set<string>>();
          const remember = (runnerId: RunnerId, descriptor: ServerDescriptor | null) => {
            const dataKey = serverDataKey(descriptor, input.pluginId);
            if (!dataKey) return;
            const keys = removals.get(runnerId) ?? new Set<string>();
            keys.add(dataKey);
            removals.set(runnerId, keys);
          };
          if (server) remember(server.runnerId, server.descriptor);
          // Every version's data, read once the plugin is hidden: a removal runs on a deleting one.
          for (const version of await this.#plugins.versions(input.owner, input.pluginId, true))
            remember(row.computerId, version.server);
          await withPersonalTransaction(this.#options.store.database, async (tx) => {
            if (!(await this.#options.store.releaseRemoved(tx, row.installationId))) return;
            for (const [runnerId, keys] of removals)
              for (const key of keys) await this.#options.store.queueDataRemoval(tx, runnerId, key);
          });
          this.#actual.delete(row.installationId);
          this.#refusals.delete(row.installationId);
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    });
  }

  async deliverDataRemovals(runnerId?: RunnerId): Promise<void> {
    if (this.#options.restorePending?.()) return;
    for (const row of await this.#options.store.pendingDataRemovals(runnerId))
      await this.#options.computer.removePluginData(row.runnerId, row.pluginId);
  }

  /** The computer hub has validated the ACK against its current integrations stream. */
  async onDataRemoved(runnerId: RunnerId, dataKey: string): Promise<void> {
    await this.#options.store.confirmDataRemoval(runnerId, dataKey);
  }

  async recover(): Promise<void> {
    const { store } = this.#options;
    for (const row of await store.list()) {
      if (
        row.staged &&
        !this.#staging.has(row.installationId) &&
        !(await this.#attempts({ pluginId: row.installationId, generation: row.staged.generation }))
          .length
      ) {
        await this.#clearStage(stagedGeneration(row), false);
      }
    }
    await this.deliverDataRemovals();
  }

  async connect(owner: UserId, installationId: string, version: number, signal: AbortSignal) {
    const row = await this.#options.store.get(owner, installationId);
    const server = currentGeneration(row);
    if (!server || server.version !== version || server.descriptor.kind !== "start")
      throw notFound();
    if (
      row!.desiredState !== "running" ||
      row!.lastError ||
      this.#withheld.get(installationId) === server.generation ||
      this.observed(installationId, server.generation) !== "running"
    )
      throw refused("conflict", "This plugin's server is stopped or offline.");
    const fence = await this.#fence(server.runnerId, "start", signal);
    const attempt = (
      await this.#attempts({ pluginId: installationId, generation: server.generation })
    ).find((attempt) => attempt.backend === "http" && sameFence(attempt, fence));
    if (!attempt) throw notFound();
    await this.#validateHandoff(attempt);
    const result = await this.#options.tunnels.connect(
      await this.#spec(server),
      signal,
      fence.runnerConnectionId as RunnerConnectionId,
    );
    try {
      await this.#validateHandoff(attempt);
      return result;
    } catch (error) {
      result.stream.destroy();
      throw error;
    }
  }

  async generation(
    owner: UserId,
    installationId: string,
    version?: number,
  ): Promise<ServerGeneration | null> {
    const row = await this.#options.store.get(owner, installationId);
    const server = currentGeneration(row);
    return server && !row!.retired && (version === undefined || server.version === version)
      ? server
      : null;
  }

  async #updated(server: ServerGeneration, signal?: AbortSignal) {
    const until = Date.now() + updateWaitMs;
    for (;;) {
      signal?.throwIfAborted();
      const row = await this.#options.store.get(server.owner, server.installationId);
      if (!takingOver(row) || Date.now() >= until)
        return row && !row.retired ? currentGeneration(row) : null;
      await delay(100, undefined, signal ? { signal } : {});
    }
  }

  online(runnerId: RunnerId): boolean {
    return Boolean(
      this.#computers.get(runnerId) || this.#options.computer.mcpServerFence(runnerId),
    );
  }

  /** Our own signed app needs the device on for agents; any other program there, Run tasks too. */
  availability(
    runnerId: RunnerId,
    kind: ServerDescriptor["kind"],
    tx = this.#options.store.database,
    /** As it would answer were the computer connected: what else keeps agents off it. */
    awake = false,
  ): Promise<void> {
    const activity = this.#options.runnerActivity?.(runnerId);
    // A restored Home that waits for its person wakes nothing.
    const there = awake && !this.#options.restorePending?.();
    return requireRunnerDeviceAccess(
      tx,
      runnerId,
      kind === "app" ? "plugins" : "agents",
      there || this.online(runnerId),
      there ? { stopped: activity?.stopped === true } : activity,
    );
  }

  /** The computer is connected, and each server that should run there runs or has failed. */
  settled({ runnerId, descriptor }: Pick<ServerGeneration, "runnerId" | "descriptor">): boolean {
    const connection =
      descriptor.kind === "start"
        ? this.#options.tunnels.connection(runnerId)?.connectionId
        : this.#options.computer.mcpServerFence(runnerId)?.runnerConnectionId;
    return connection !== undefined && this.#reconciled.get(runnerId)?.has(connection) === true;
  }

  observed(installationId: string, generation: number): ServerObservation | undefined {
    const matched = this.#actual.get(installationId);
    return matched?.generation === generation ? matched.state : undefined;
  }

  /** Has each connected computer a plugin is on look at that plugin, and at nothing else there. */
  async converge(owner: UserId, pluginId: string, version: number) {
    const rows = await this.#options.store.installations(owner, pluginId);
    await Promise.all(
      rows
        .filter(
          (row) =>
            (row.version !== version || row.descriptor?.kind === "app") &&
            this.online(row.computerId),
        )
        .map((row) => this.reconcile(row.computerId, pluginId)),
    );
  }

  /** Every connected computer stops the servers it may not run now, and starts those it may again. */
  async reconcileAll(): Promise<void> {
    const computers = new Set(
      (await this.#options.store.list()).map(({ computerId }) => computerId),
    );
    await Promise.all(
      [...computers].flatMap((runnerId) =>
        this.online(runnerId) ? [this.reconcile(runnerId)] : [],
      ),
    );
  }

  /** The person chose this version: what a computer said of it before is over, and it tries again. */
  async choose(owner: UserId, pluginId: string, version: number) {
    for (const { installationId } of await this.#options.store.installations(owner, pluginId))
      this.#refusals.delete(installationId);
    this.#notice(owner, pluginId);
    await this.converge(owner, pluginId, version);
  }

  /** The version of its app this computer could not take, and why. It kept the one it had. */
  refusal(installationId: string) {
    const refusal = this.#refusals.get(installationId);
    return refusal && { version: refusal.version, reason: refusal.reason };
  }

  /** A Mac said what macOS allows its apps now: whoever shows one reads it again. */
  async permissionsChanged(runnerId: RunnerId): Promise<void> {
    for (const row of await this.#options.store.list(runnerId))
      if (row.descriptor?.kind === "app" && !row.retired) this.#notice(row.ownerId, row.pluginId);
  }

  /**
   * Has a Mac take over the plugin's version of an app and say what macOS allows it, in its own
   * time: what asks for it, a commit or a connection, waits for no download. One at a time for each
   * copy, and looked at again when something changed meanwhile.
   */
  #attend(owner: UserId, installationId: string): void {
    const already = this.#attending.get(installationId);
    if (already) {
      already.again = true;
      return;
    }
    const attending = { again: true, done: Promise.resolve() };
    this.#attending.set(installationId, attending);
    attending.done = (async () => {
      while (attending.again && !this.#closed) {
        attending.again = false;
        await this.#seeTo(owner, installationId).catch((error: unknown) =>
          console.warn("Could not see to a plugin's app", error),
        );
      }
      this.#attending.delete(installationId);
    })();
  }

  async #seeTo(owner: UserId, installationId: string): Promise<void> {
    if (this.#options.restorePending?.()) return;
    const { store } = this.#options;
    const row = await store.get(owner, installationId);
    const server = currentGeneration(row);
    if (!row || !server || row.retired || row.staged) return;
    const refusal = this.#refusals.get(installationId);
    const given = refusal?.version === row.activeVersion && refusal.switched >= maximumSwitches;
    if (row.version !== row.activeVersion && !given) {
      const active = (await this.#plugins.get(owner, row.pluginId))?.version;
      if (active?.server?.kind === "app")
        await this.#takeOver(server, {
          ...server,
          version: active.version,
          descriptor: active.server,
        });
    }
    await this.#askPermissions(owner, installationId);
  }

  /**
   * Opens an app once on a Mac where it never said what macOS allows it, so that this is known
   * before an agent calls it: just installed, or here from before it was an app. Asking shows the
   * person nothing. One that does not open says why, as it would to a call.
   */
  async #askPermissions(owner: UserId, installationId: string): Promise<void> {
    const { store, computer, look } = this.#options;
    const row = await store.get(owner, installationId);
    const server = currentGeneration(row);
    if (
      this.#closed ||
      server?.descriptor.kind !== "app" ||
      row!.retired ||
      row!.staged ||
      !computer.mcpServerFence(server.runnerId) ||
      (await store.permissionsSaid(server.runnerId, server.descriptor.launch.bundleId))
    )
      return;
    const opened = await this.mcp.open(server).then(
      () => true,
      () => false,
    );
    if (opened) look?.(server.runnerId);
  }

  /**
   * One Mac's step to another version of an app. The Mac downloads and checks it beside the one that
   * answers. Only then does that one stop, once, and the new one opens and shows the tools its
   * document says: never do both answer. Refused at any point, the one before goes on, and this
   * version is tried again when the Mac connects, at the next look at the catalog, and when the
   * person chooses it again. One that was in place and did not work ended somebody's session, so
   * it gets three tries each time it is chosen. A Mac that went away refused nothing.
   */
  async #takeOver(from: ServerGeneration, to: ServerGeneration): Promise<void> {
    const { store, computer } = this.#options;
    const { installationId, owner, pluginId, runnerId } = from;
    const connected = computer.mcpServerFence(runnerId);
    if (!connected) return;
    let switching = false;
    try {
      // Off for agents, nothing there uses it.
      await this.availability(runnerId, "app");
      await this.mcp.prepare(to);
      const deviceId = await this.#options.deviceId(runnerId);
      await this.#mutations.run(pluginId, async () => {
        const before = await store.get(owner, installationId);
        // Whoever moved it meanwhile asked for another look.
        if (
          before?.generation !== from.generation ||
          before.retired ||
          before.staged ||
          before.activeVersion !== to.version
        )
          return;
        switching = true;
        const staged = await this.#stage(
          {
            owner,
            pluginId,
            installationId,
            command: {
              type: "plugins.server.install",
              pluginId,
              deviceId,
              idempotencyKey: `take-over:${to.version}`,
            },
          },
          before,
          runnerId,
          to.descriptor,
          to.version,
          true,
        );
        try {
          await commitPersonalMutation(store.database, async (tx) => {
            await store.commitPlacement(tx, {
              ownerId: owner,
              pluginId,
              installationId,
              version: to.version,
              stagedServer: staged,
            });
          });
        } catch (error) {
          await this.#haltStaged(staged);
          throw error;
        } finally {
          this.#staging.delete(installationId);
        }
        this.#refusals.delete(installationId);
        this.#options.tookOver?.(runnerId);
        // It may ask macOS for more than the one before.
        this.#options.look?.(runnerId);
      });
    } catch (error) {
      const now = computer.mcpServerFence(runnerId);
      if (
        this.#closed ||
        error instanceof DeviceAccessRefusal ||
        error instanceof OperationOutcomeUnknown ||
        !now ||
        !sameFence(now, connected)
      )
        return;
      const current = await store.get(owner, installationId);
      if (!current || current.retired || current.activeVersion !== to.version) return;
      const earlier = this.#refusals.get(installationId);
      this.#refusals.set(installationId, {
        version: to.version,
        switched: (earlier?.version === to.version ? earlier.switched : 0) + (switching ? 1 : 0),
        reason: refusalReason(error, to.descriptor.kind === "app" ? to.descriptor.launch.name : ""),
      });
      console.warn("A Mac kept the version of a plugin's app it has", error);
      // The app on the Mac may be the refused one now: the one that works is put back.
      if (switching && from.descriptor.kind === "app")
        await this.mcp.open(from).catch(() => undefined);
    } finally {
      this.#changed(from);
    }
  }

  /** What waited while a restored Home did, on the computers that connected meanwhile. */
  async resume(): Promise<void> {
    const computers = new Set((await this.#options.store.list()).map((row) => row.computerId));
    await Promise.all(
      [...computers].filter((id) => this.online(id)).map((id) => this.connected(id)),
    );
    await this.deliverDataRemovals();
  }

  /**
   * A computer connected: its plugins are brought to what the Home wants, as often as it takes.
   * Resolves once the passes under way have ended.
   */
  async connected(runnerId: RunnerId): Promise<void> {
    if (this.#closed) return;
    let keeper = this.#keepers.get(runnerId);
    if (!keeper) {
      keeper = new DeadlineDrain({
        drain: async () => {
          await this.reconcile(runnerId);
          return this.#computers.get(runnerId)?.behind ? retryWithBackoff : null;
        },
        onError: (error) => console.warn("Plugin server reconcile failed", error),
      });
      this.#keepers.set(runnerId, keeper);
    }
    keeper.wake();
    await keeper.settled();
  }

  /** Brings a computer's plugins to what the Home wants of them, or the one that is named. */
  async reconcile(runnerId: RunnerId, pluginId?: string): Promise<boolean> {
    const connection = this.#options.tunnels.connection(runnerId);
    let computer = this.#computers.get(runnerId);
    if (
      connection &&
      (computer?.connection.connectionId !== connection.connectionId || computer.behind)
    ) {
      const next: Computer = {
        connection,
        ready: this.#sync(runnerId, connection).catch((error: unknown) => {
          next.behind = true;
          console.warn(
            "A computer was not told which plugin servers it runs",
            safeMessage(error, { fallback: "It did not answer" }),
          );
          return false;
        }),
      };
      computer = next;
      this.#computers.set(runnerId, computer);
    }
    const httpReady = computer ? await computer.ready : false;
    if (this.#options.restorePending?.()) return httpReady;
    const mcpFence = this.#options.computer.mcpServerFence(runnerId);
    const staleMcp = mcpFence
      ? Map.groupBy(
          (await this.#attempts({ computerId: runnerId })).filter(
            (attempt) => attempt.backend === "mcp" && !sameFence(attempt, mcpFence),
          ),
          (attempt) => attempt.resourceId,
        )
      : undefined;
    for (const named of await this.#options.store.list(runnerId)) {
      if (pluginId !== undefined && named.pluginId !== pluginId) continue;
      await this.#mutations.run(named.pluginId, async () => {
        if (this.#closed) return;
        let blocked = false;
        for (const attempt of staleMcp?.get(named.installationId) ?? []) {
          if (this.#unconfirmedMcpStops.get(attempt.id) === mcpFence!.runnerConnectionId) {
            blocked = true;
            continue;
          }
          await this.#options.store.fenceAttempt(attempt, "preserve");
          if (!(await this.mcp.stopAttempt(attempt, mcpFence))) {
            // Kept for 0.1.808: a stream without `plugin-servers-v1` settled this attempt
            // unconfirmed without sending a close; record it so later reconcile passes on the same
            // stream do not repeat it, and tell the person why the server is held.
            const unsupported = mcpFence?.phone
              ? pluginServersPhoneReason
              : mcpFence?.withoutPluginServers;
            if (mcpFence && unsupported) {
              this.#unconfirmedMcpStops.set(attempt.id, mcpFence.runnerConnectionId);
              const current = await this.#options.store.get(named.ownerId, named.installationId);
              if (
                current &&
                current.computerId === runnerId &&
                current.lastError !== unsupported &&
                (await this.#options.store.setLastError(
                  current.installationId,
                  current.generation,
                  unsupported,
                ))
              )
                this.#notice(current.ownerId, current.pluginId);
            }
            blocked = true;
            continue;
          }
          this.#unconfirmedMcpStops.delete(attempt.id);
          await this.#confirmAttempt(attempt);
        }
        if (blocked) return;
        const row = await this.#options.store.get(named.ownerId, named.installationId);
        if (!row) return;
        if (!row.staged) this.#staging.delete(row.installationId);
        // What the company does not allow stops here. That the person had it running stays saved.
        if ((await companyRefusal(this.#options.store.database, row.pluginId)) !== null) {
          this.#withheld.set(row.installationId, row.generation);
          const server = currentGeneration(row);
          if (
            server?.runnerId === runnerId &&
            this.online(runnerId) &&
            (await this.#attempts({ pluginId: row.installationId, computerId: runnerId })).length
          )
            await this.#haltGeneration(server).catch(() => undefined);
          return;
        }
        if (row.staged?.computerId === runnerId && !this.#staging.has(row.installationId)) {
          try {
            await this.#haltStaged(stagedGeneration(row), false);
          } catch {
            return;
          }
        }
        if (
          !row.retired &&
          row.computerId === runnerId &&
          mcpFence &&
          (row.descriptor?.kind === "app" || row.version !== row.activeVersion)
        )
          this.#attend(row.ownerId, row.installationId);
        if (
          !row.retired &&
          !row.staged &&
          row.computerId === runnerId &&
          (row.descriptor?.kind === "launch" || row.descriptor?.kind === "attach") &&
          row.version !== row.activeVersion &&
          mcpFence
        ) {
          const active = (await this.#plugins.get(row.ownerId, row.pluginId))?.version;
          if (
            (active?.server?.kind === "launch" || active?.server?.kind === "attach") &&
            active.version !== row.version
          ) {
            if (row.desiredState === "running")
              await this.#start({
                ...row,
                version: active.version,
                descriptor: active.server,
              }).catch(() => undefined);
            else
              await this.#options.store.setDesiredState({
                ownerId: row.ownerId,
                pluginId: row.pluginId,
                installationId: row.installationId,
                expectedGeneration: row.generation,
                desiredState: "stopped",
                activeVersion: active.version,
              });
            return;
          }
        }
        // Kept for 0.1.808: a server that waited for its computer's update runs once it has it.
        let lastError = row.lastError;
        const capable =
          row.descriptor?.kind === "start" || !row.descriptor
            ? Boolean(connection && !connection.phone && !connection.withoutPluginServers)
            : Boolean(mcpFence && !mcpFence.phone && !mcpFence.withoutPluginServers);
        if (
          lastError === pluginServersUpdateReason &&
          row.computerId === runnerId &&
          capable &&
          (await this.#options.store.setLastError(row.installationId, row.generation, null))
        ) {
          lastError = null;
          this.#notice(row.ownerId, row.pluginId);
        }
        if (!row.descriptor) return;
        const connectionId =
          row.descriptor.kind === "start"
            ? computer?.connection.connectionId
            : mcpFence?.runnerConnectionId;
        // What failed is not tried over and over. But a computer that comes back may have again
        // what was missing, such as room on its disk: one more try for each connection.
        const cameBack =
          pluginId === undefined &&
          connectionId !== undefined &&
          !this.#reconciled.get(runnerId)?.has(connectionId);
        if (
          row.computerId !== runnerId ||
          row.retired ||
          row.desiredState !== "running" ||
          (lastError && !cameBack) ||
          // An app opens at its first call.
          row.descriptor.kind === "app" ||
          (row.descriptor.kind === "start" ? !httpReady : !this.#stillConnected(runnerId, mcpFence))
        )
          return;
        if (this.#withheld.get(row.installationId) === row.generation) {
          // It ends what is left of the one before, and then starts.
          await this.#start(row).catch(() => undefined);
          this.#withheld.delete(row.installationId);
          return;
        }
        const observed = this.#actual.get(row.installationId);
        if (
          observed?.state === "running" &&
          observed.generation === row.generation &&
          observed.connectionId === connectionId
        )
          return;
        if (
          row.launchPending ||
          (await this.#attempts({ pluginId: row.installationId, generation: row.generation }))
            .length
        )
          return;
        await this.#start(row).catch(() => undefined);
      });
    }
    if (pluginId === undefined) {
      this.#reconciled.set(
        runnerId,
        new Set(
          [httpReady ? connection?.connectionId : undefined, mcpFence?.runnerConnectionId].filter(
            (id) => id !== undefined,
          ),
        ),
      );
      await this.deliverDataRemovals(runnerId);
      this.#options.reconciled?.();
    }
    return httpReady || Boolean(this.#options.computer.mcpServerFence(runnerId));
  }

  /**
   * Whether a computer's plugin connection is still the one a pass began with. One that came since
   * has a pass of its own, which first ends what the connection before it left running.
   */
  #stillConnected(runnerId: RunnerId, began: PluginServerFence | undefined): boolean {
    const now = this.#options.computer.mcpServerFence(runnerId);
    return now !== undefined && began !== undefined && sameFence(now, began);
  }

  async onRunnerDisconnected(
    runnerId: RunnerId,
    connectionId: RunnerConnectionId | string,
  ): Promise<void> {
    if (this.#computers.get(runnerId)?.connection.connectionId === connectionId)
      this.#computers.delete(runnerId);
    if (this.#reconciled.get(runnerId)?.has(connectionId)) this.#reconciled.delete(runnerId);
    for (const [id, state] of this.#actual)
      if (state.runnerId === runnerId && state.connectionId === connectionId)
        this.#actual.delete(id);
    for (const [attemptId, streamId] of this.#unconfirmedMcpStops)
      if (streamId === connectionId) this.#unconfirmedMcpStops.delete(attemptId);
    for (const attempt of await this.#attempts({ computerId: runnerId })) {
      if (attempt.runnerConnectionId !== connectionId) continue;
      if (attempt.backend !== "http-mcp")
        await this.#options.store.fenceAttempt(attempt, "preserve");
      else await this.#options.store.recordContactLost(attempt.id);
    }
    for (const row of await this.#options.store.list(runnerId))
      this.#notice(row.ownerId, row.pluginId);
  }

  async onAppState(
    runnerId: RunnerId,
    connectionId: RunnerConnectionId,
    report: Pick<RunnerAppState, "appId" | "generation" | "state" | "error">,
  ): Promise<void> {
    if (this.#computers.get(runnerId)?.connection.connectionId !== connectionId) return;
    const target = this.#httpIds.get(report.appId);
    if (!target) return;
    const { installationId } = target;
    const stored = await this.#options.store.get(target.owner, installationId);
    if (
      !stored ||
      stored.retired ||
      stored.computerId !== runnerId ||
      stored.generation !== report.generation ||
      stored.descriptor?.kind !== "start" ||
      (stored.launchPending && report.state !== "running")
    )
      return;
    this.#actual.set(installationId, {
      runnerId,
      generation: report.generation,
      connectionId,
      state: report.state,
    });
    if (report.state === "failed")
      await this.#options.store.setLastError(
        installationId,
        report.generation,
        report.error ?? "The plugin server failed.",
      );
    this.#notice(stored.ownerId, stored.pluginId);
  }

  async stopTaskServers(taskId: ThreadId, mode: ThreadAccessMode): Promise<void> {
    for (const row of await this.#options.store.taskStartsAboveMode(taskId, mode)) {
      const [attempt] = asAttempt(row);
      if (attempt) await this.stopConnectionServer(attempt);
    }
  }

  async stopConnectionServer(attempt: ServerAttempt): Promise<"ended" | undefined> {
    const { store } = this.#options;
    if (attempt.backend !== "http-mcp") await store.fenceAttempt(attempt, "stop");
    let ended = false;
    try {
      if (attempt.backend === "http") await this.#stopHttp(attempt, undefined, true);
      else if (!(await this.mcp.stopAttempt(attempt))) throw unknown(stoppedMessage);
      await this.#confirmAttempt(attempt);
      ended = true;
    } catch {
      await store.recordContactLost(attempt.id);
    }
    const row = (await store.list(attempt.runnerId)).find(
      ({ installationId }) => installationId === attempt.resourceId,
    );
    if (ended && row?.staged?.generation === attempt.generation) {
      await store.finishStage(row.installationId, attempt.generation, { confirmed: true });
      this.#staging.delete(row.installationId);
    }
    if (row) this.#notice(row.ownerId, row.pluginId);
    return ended ? "ended" : undefined;
  }

  async canFetchSnapshot(claims: SnapshotClaims): Promise<boolean> {
    const attempts = await this.#attempts({
      computerId: claims.runnerId,
      ...(claims.aud === "app-server-package" ? { generation: claims.generation } : {}),
    });
    for (const attempt of attempts) {
      const transport = attempt.transportResourceId ?? attempt.resourceId;
      if (claims.aud === "app-server-package") {
        if (attempt.backend !== "http" || httpId(transport, attempt.resourceId) !== claims.appId)
          continue;
      } else {
        if (attempt.backend !== "mcp" || transport !== claims.serverId) continue;
        const placement = (await this.#options.store.list(claims.runnerId)).find(
          (row) => row.installationId === attempt.resourceId,
        );
        const staged = placement?.staged;
        const desc =
          staged?.generation === attempt.generation ? staged.descriptor : placement?.descriptor;
        if (
          !desc ||
          desc.kind === "start" ||
          localMcpLaunchDigest(desc.launch) !== claims.launchDigest
        )
          continue;
      }
      if (await this.#options.store.canFetchSnapshot(attempt, claims.digest)) return true;
    }
    return false;
  }

  endRun(runId: RunId, generation?: number): void {
    this.mcp.endRun(runId, generation);
  }

  async close(): Promise<void> {
    this.#closed = true;
    // A pass under way ends with its computer's connection, which this Home closes next.
    for (const keeper of this.#keepers.values()) void keeper.close();
    await this.mcp.close();
    await Promise.all([...this.#attending.values()].map(({ done }) => done));
  }

  async #checkSource(descriptor: ServerDescriptor, runnerId: RunnerId) {
    if (
      descriptor.kind !== "start" ||
      descriptor.spec.snapshotDigest ||
      descriptor.spec.sourceOnTarget
    )
      return;
    const root = await this.#options.agentHome();
    const { folder } = descriptor.spec;
    if (typeof folder !== "string" && folder.computerId !== root.computerId)
      throw refused("conflict", "Publish this server again from its folder in Agent home.");
    if (runnerId !== root.computerId)
      throw refused(
        "conflict",
        "Install this server on the new main computer to use its files in Agent home.",
      );
  }

  async #stage(
    input: ServerCommand,
    before: PluginPlacedServer | null,
    runnerId: RunnerId,
    descriptor: ServerDescriptor,
    version: number,
    running: boolean,
    moving = false,
  ): Promise<StagedServer> {
    const { store } = this.#options;
    let attempt: ServerAttempt | undefined;
    let placement: PluginPlacement;
    const app = descriptor.kind === "app";
    // An app put on a Mac starts at its first call. One that takes over opens before it does.
    const opens = running && (!app || (!!before && !before.retired));
    const backend = descriptor.kind === "start" ? "http" : "mcp";
    try {
      await this.#checkSource(descriptor, runnerId);
      // Kept for 0.1.808.
      await this.assertServerSupported(runnerId, descriptor.kind, descriptor.platforms);
      const fence = opens ? await this.#fence(runnerId, descriptor.kind, input.signal) : undefined;
      let execution: Execution | undefined;
      placement = await store.stage({
        ownerId: input.owner,
        pluginId: input.pluginId,
        installationId: input.installationId ?? input.pluginId,
        computerId: runnerId,
        descriptor,
        version,
        expectedGeneration: before?.generation ?? null,
        ...(!running && !moving ? { deferred: true as const } : {}),
        admit: async (tx) => {
          execution = await this.#admit(
            tx,
            input,
            runnerId,
            input.command.type === "plugins.publish" ? input.command.parts.server : undefined,
          );
        },
        ...(fence
          ? {
              handoff: async (tx, row) => {
                attempt = await this.#record(
                  tx,
                  generation(input.owner, row, descriptor),
                  fence,
                  backend,
                  execution,
                );
              },
            }
          : {}),
      });
    } catch (error) {
      throw raisedBeforeEffect(asFailure(error));
    }
    const server = generation(input.owner, placement, descriptor);
    const previous = currentGeneration(before);
    this.#staging.add(server.installationId);
    let opening = false;
    let restore = false;
    try {
      // Nothing starts: its document says its tools.
      if (descriptor.kind === "app" && !opens)
        return { ...server, computerId: runnerId, tools: localToolMaterial(descriptor.tools) };
      if (previous && !before!.retired && (running || moving)) {
        await this.#haltGeneration(previous, moving ? "prepared" : undefined);
        restore = true;
      }
      const stopped = {
        ...server,
        computerId: runnerId,
        desiredState: "stopped" as const,
        tools: [],
      };
      if (!running && !moving) return stopped;
      if (!attempt && previous) {
        const rows = await store.tools(previous.owner, previous.installationId);
        const definitions =
          (await store.toolDefinitions(
            previous.owner,
            previous.installationId,
            previous.version,
            previous.generation,
          )) ?? {};
        return {
          ...stopped,
          tools: rows.map((row) => ({
            id: createIntegrationId("tool"),
            connectionId: null,
            title: row.title,
            name: row.name,
            description: row.description,
            inputSchema: standaloneToolSchema(row.inputSchema, definitions),
            outputSchema: row.outputSchema
              ? standaloneToolSchema(row.outputSchema, definitions)
              : null,
            annotations: row.annotations,
            status: "active" as const,
          })),
        };
      }
      if (!attempt) return stopped;
      try {
        await this.secrets.values(server);
      } catch (error) {
        if (!(error instanceof OpensteerError) || error.reason !== "server-secret-required")
          throw error;
        await this.#confirmAttempt(attempt);
        return { ...stopped, desiredState: "running" };
      }
      opening = true;
      const launched = await this.#launch(server, attempt, input.signal);
      return { ...launched.server, computerId: runnerId, tools: launched.tools };
    } catch (error) {
      try {
        if (opening || !attempt) await this.#haltStaged(server, restore);
        else {
          await this.#confirmAttempt(attempt);
          await this.#clearStage(server, restore);
        }
      } finally {
        this.#staging.delete(server.installationId);
      }
      throw this.#stageFailure(error);
    }
  }

  #stageFailure(error: unknown) {
    return error instanceof OperationOutcomeUnknown
      ? error
      : confirmedCommandFailure(asFailure(error));
  }

  async #clearStage(server: ServerGeneration, restore: boolean) {
    const { store } = this.#options;
    const source = restore
      ? (await store.get(server.owner, server.installationId))?.staged?.replaces
      : undefined;
    if (!(await store.finishStage(server.installationId, server.generation, { confirmed: true })))
      throw unknown(stoppedMessage);
    const previous = await store.get(server.owner, source?.installationId ?? server.installationId);
    if (!restore) {
      if (previous?.version === null && server.installationId === server.pluginId)
        await this.#plugins.remove(server.owner, server.pluginId, { draft: true });
      return;
    }
    if (
      previous &&
      (!source || previous.generation === source.generation) &&
      previous.desiredState === "running" &&
      previous.descriptor?.kind !== "app" &&
      !previous.lastError &&
      !previous.retired
    ) {
      await this.#start(previous).catch(() => undefined);
    }
  }

  async #haltStaged(server: ServerGeneration, restore = true) {
    // Closed to its commit before anything stops: a stage the commit promoted meanwhile is the
    // active generation, and stays as it runs.
    if (!(await this.#options.store.fenceStage(server.installationId, server.generation))) return;
    const attempts = await this.#attempts({
      pluginId: server.installationId,
      generation: server.generation,
    });
    if (attempts.length) await this.#haltGeneration(server);
    await this.#clearStage(server, restore);
  }

  async #start(row: PluginPlacedServer, input?: ServerCommand) {
    const { store } = this.#options;
    const before = currentGeneration(row);
    if (!before) throw raisedBeforeEffect(notFound());
    // Kept for 0.1.808: refused before anything is written. A restart of its own (no command)
    // records why, which reconcile clears once the computer can run it.
    try {
      await this.#checkSource(before.descriptor, before.runnerId);
      await this.assertServerSupported(
        before.runnerId,
        before.descriptor.kind,
        before.descriptor.platforms,
      );
    } catch (error) {
      if (
        !input &&
        (await store.setLastError(
          before.installationId,
          before.generation,
          asFailure(error).message,
        ))
      )
        this.#changed(before);
      throw raisedBeforeEffect(asFailure(error));
    }
    const connected =
      before.descriptor.kind === "start"
        ? this.#computers.has(before.runnerId)
        : Boolean(this.#options.computer.mcpServerFence(before.runnerId));
    let attempt: ServerAttempt | undefined;
    let next: PluginPlacement;
    let execution: Execution | undefined;
    let starterUnavailable = false;
    try {
      if (input) execution = await this.#admit(store.database, input, before.runnerId);
      // Read before the mutation: its transaction holds this call's connection.
      const deviceId = input ? undefined : await this.#options.deviceId(before.runnerId);
      const fence =
        !input || connected || (execution && execution.actor !== "person")
          ? await this.#fence(before.runnerId, before.descriptor.kind, input?.signal)
          : undefined;
      next = await store.setDesiredState({
        ownerId: before.owner,
        pluginId: before.pluginId,
        installationId: before.installationId,
        expectedGeneration: before.generation,
        desiredState: "running",
        sourceDigest: serverSnapshotDigest(before.descriptor),
        activeVersion: before.version,
        admit: async (tx) => {
          await assertPluginAllowed(tx, before.pluginId);
          if (input) {
            execution = await this.#admit(tx, input, before.runnerId);
            return;
          }
          const previous = await new PluginServerStore(tx).startAuthority(
            before.installationId,
            before.generation,
          );
          if (!previous?.admittedAccessMode) {
            if (
              (await admitServerPlacement(tx, person(before.owner), before.runnerId)).answer !==
              "now"
            )
              throw notFound();
            return;
          }
          // Device settings share this mutation fence. Temporary device refusals leave the
          // existing generation eligible for the next reconcile.
          await this.availability(before.runnerId, before.descriptor.kind, tx);
          if (this.#options.runnerActivity?.(before.runnerId)?.asleep) throw offline();
          try {
            const subject: AuthoritySubject = previous.connectionId
              ? {
                  kind: "connection",
                  agentConnectionId: previous.connectionId,
                  ...(previous.threadId ? { threadId: previous.threadId } : {}),
                }
              : { kind: "binding", bindingId: `thread:${previous.threadId}` };
            const admission = await admitCommand(tx, {
              ownerUserId: before.owner,
              subject,
              command: {
                type: "plugins.server.start",
                pluginId: before.pluginId,
                idempotencyKey: "reconcile",
                deviceId: deviceId!,
              },
            });
            if (
              !admission.execution ||
              (!previous.connectionId && admission.execution.actor !== "native")
            )
              throw notFound();
            if (
              (await admitServerPlacement(tx, admission.execution, before.runnerId)).answer ===
                "not_found" ||
              admission.answer === "not_found"
            )
              throw notFound();
            // Both a mode that originally admitted the start and an approval last while
            // the starter keeps that mode. No transport attempt is needed to withdraw intent.
            if (!threadAccessModeAtMost(previous.admittedAccessMode, admission.execution.mode))
              return "stopped";
            execution = admission.execution;
            return;
          } catch (error) {
            starterUnavailable =
              error instanceof OpensteerError &&
              error.reason !== "plugin-off" &&
              (error.code === "not_found" || error.code === "forbidden");
            throw error;
          }
        },
        ...(fence
          ? {
              handoff: async (tx, row) => {
                attempt = await this.#record(
                  tx,
                  generation(before.owner, row, before.descriptor),
                  fence,
                  before.descriptor.kind === "start" ? "http" : "mcp",
                  execution,
                );
              },
            }
          : {}),
      });
    } catch (error) {
      if (
        starterUnavailable &&
        (await store.setLastError(
          before.installationId,
          before.generation,
          "The agent that started this server no longer has access to start it. Start it again.",
        ))
      )
        this.#changed(before);
      throw raisedBeforeEffect(asFailure(error));
    }
    if (!attempt) {
      this.#changed(before);
      return;
    }
    const server = generation(before.owner, next, before.descriptor);
    let submitted = false;
    try {
      const pending = await this.#attempts({ pluginId: before.installationId });
      if (pending.some((entry) => entry.generation <= before.generation))
        await this.#haltGeneration(before);
      await this.secrets.values(server);
      submitted = true;
      const { tools } = await this.#launch(server, attempt, input?.signal);
      if (
        !(await store.finishStart(server.installationId, server.generation, {
          tools,
          attemptId: attempt.id,
        }))
      )
        throw unknown("The computer did not confirm the plugin server started.");
    } catch (error) {
      if (error instanceof OperationOutcomeUnknown) {
        // Only a person's or an agent's own Start ends as stopped: they read why. The Home's own never
        // takes back what they chose, and the next pass tries again.
        await store.fenceAttempt(attempt, submitted || !input ? "preserve" : "stop");
        if (!submitted) await this.#confirmAttempt(attempt);
        throw error;
      }
      if (submitted) await this.#haltGeneration(server);
      else await this.#confirmAttempt(attempt);
      if (
        !input &&
        execution &&
        execution.actor !== "person" &&
        error instanceof DeviceAccessRefusal
      ) {
        await store.finishStart(server.installationId, server.generation, {});
        return;
      }
      const failure = asFailure(error);
      await store.finishStart(server.installationId, server.generation, { error: failure.message });
      throw confirmedCommandFailure(failure);
    } finally {
      this.#changed(server);
    }
  }

  async #stop(input: ServerCommand, server: ServerGeneration, cleanup?: ServerCleanup) {
    const { store } = this.#options;
    try {
      await store.setDesiredState({
        ownerId: server.owner,
        pluginId: server.pluginId,
        installationId: server.installationId,
        expectedGeneration: server.generation,
        desiredState: "stopped",
        admit: async (tx) => {
          await this.#admit(tx, input, server.runnerId, undefined, "stop");
        },
      });
    } catch (error) {
      throw raisedBeforeEffect(asFailure(error));
    }
    try {
      await this.#haltGeneration(server, cleanup);
    } finally {
      this.#changed(server);
    }
  }

  async #haltGeneration(server: ServerGeneration, cleanup?: ServerCleanup): Promise<void> {
    const { store } = this.#options;
    const attempts = (
      await this.#attempts({ pluginId: server.installationId, computerId: server.runnerId })
    ).filter(({ generation }) => generation <= server.generation);
    try {
      const root = server.descriptor.kind === "start" ? "http" : "mcp";
      const current = await this.#fence(server.runnerId, server.descriptor.kind, undefined, false);
      const closing = this.mcp.stop(server);
      const transportId = server.descriptor.transportId ?? server.pluginId;
      if (root === "http") {
        const handoff = {
          ...current,
          backend: root,
          resourceId: server.installationId,
          transportResourceId: transportId,
          generation: server.generation,
        } as const;
        await this.#stopHttp(handoff, cleanup);
        await closing;
        for (const attempt of attempts) {
          if (
            (attempt.backend === "http" || attempt.backend === "http-mcp") &&
            sameFence(attempt, current)
          )
            await this.#confirmAttempt(attempt);
        }
      } else {
        const results = await Promise.all(
          attempts
            .filter((attempt) => attempt.backend === "mcp")
            .map(async (attempt) => {
              if (!sameFence(attempt, current) || !(await this.mcp.stopAttempt(attempt)))
                return false;
              await this.#confirmAttempt(attempt);
              return true;
            }),
        );
        if (!(await closing) || results.includes(false)) throw unknown(stoppedMessage);
        await store.confirmStop({
          ...current,
          backend: root,
          resourceId: server.installationId,
          transportResourceId: transportId,
          generation: server.generation,
        });
      }
      if (
        (
          await this.#attempts({ pluginId: server.installationId, computerId: server.runnerId })
        ).some(({ generation }) => generation <= server.generation)
      )
        throw unknown(stoppedMessage);
      this.#mark(server, current, "stopped");
    } catch (error) {
      if (isConfirmedCommandFailure(error)) throw error;
      throw unknown(stoppedMessage);
    }
  }

  async #stopHttp(
    attempt: Omit<ServerAttempt, "id">,
    cleanup?: ServerCleanup,
    exactConnection = false,
  ) {
    const { tunnels } = this.#options;
    const conn = tunnels.connection(attempt.runnerId);
    if (
      !conn ||
      conn.signal.aborted ||
      (exactConnection &&
        (conn.connectionId !== attempt.runnerConnectionId || conn.bootId !== attempt.runnerBootId))
    )
      throw unknown(stoppedMessage);
    const appId = httpId(attempt.transportResourceId ?? attempt.resourceId, attempt.resourceId);
    const observed = this.#actual.get(attempt.resourceId);
    if (!observed || observed.generation <= attempt.generation) tunnels.close(appId);
    try {
      await tunnels.stop(
        attempt.runnerId,
        conn,
        appId,
        attempt.generation,
        cleanup === "data"
          ? { removeData: true }
          : cleanup === "prepared"
            ? { removePrepared: true }
            : undefined,
      );
    } catch (error) {
      if (!(error instanceof PluginTunnelError) || error.reason !== "data_removal_failed")
        throw error;
      await this.#options.store.confirmStop(attempt);
      throw confirmedCommandFailure(
        new OpensteerError({
          code: "conflict",
          reason: error.reason,
          message: error.message,
        }),
      );
    }
    await this.#options.store.confirmStop(attempt);
  }

  async #launch(server: ServerGeneration, attempt: ServerAttempt, signal?: AbortSignal) {
    await this.#validateHandoff(attempt);
    this.#mark(server, attempt, "starting");
    if (server.descriptor.kind === "start") server = await this.#startHttp(server, attempt, signal);
    const { tools } = await this.mcp.catalogue(server, attempt, signal).catch((error: unknown) => {
      if (error instanceof ComputerMcpSessionError && error.code === "outcome-unknown")
        throw unknown("The computer did not confirm the plugin server started.");
      throw error;
    });
    await this.#validateHandoff(attempt);
    this.#mark(server, attempt, "running");
    return { server, tools };
  }

  /**
   * Starts the HTTP server on its placement's port. The computer refuses a port another socket
   * holds before it launches anything, so the generation moves to another port and starts again
   * under the same attempt, up to `startPorts` ports. The attempt is checked before each move, so
   * an attempt that is already over writes nothing; the last refused port is moved too, so the
   * next start does not try it again.
   */
  async #startHttp(server: ServerGeneration, attempt: ServerAttempt, signal?: AbortSignal) {
    const { tunnels, store } = this.#options;
    const prepared = server.descriptor.kind === "start" && server.descriptor.spec.prepare;
    const started = AbortSignal.any([
      AbortSignal.timeout(prepared ? appServerPreparedStartTimeoutMs + 5_000 : 30_000),
      ...(signal ? [signal] : []),
    ]);
    let wire = await this.#spec(server);
    const conn = tunnels.connection(server.runnerId);
    if (!conn || conn.connectionId !== attempt.runnerConnectionId)
      throw unknown("The computer did not confirm the plugin server started.");
    for (let tried = 1; ; tried++) {
      try {
        await tunnels.start(conn, wire, started);
        return server;
      } catch (error) {
        if (!(error instanceof PluginTunnelError))
          throw unknown("The computer did not confirm the plugin server started.");
        if (!error.portInUse) throw error;
        await this.#validateHandoff(attempt);
        const port = await store.movePort(server.installationId, server.generation);
        if (port === null || tried === startPorts) throw error;
        server = { ...server, port };
      }
      wire = await this.#spec(server);
    }
  }

  async #sync(runnerId: RunnerId, connection: PluginRunnerConnection): Promise<boolean> {
    const { store, tunnels } = this.#options;
    if (!connection.bootId || connection.withoutApps) return false;
    const rows = await store.list(runnerId);
    const starts = rows.filter(
      (row) => row.computerId === runnerId && row.descriptor?.kind === "start" && !row.retired,
    );
    const specs = await Promise.all(
      starts.flatMap((row) => {
        const server = currentGeneration(row);
        return server
          ? [this.#spec(server).then((spec) => ({ spec, desiredState: "stopped" as const }))]
          : [];
      }),
    );
    const open = await this.#attempts({ computerId: runnerId });
    const result = await tunnels.sync(
      runnerId,
      connection,
      specs.filter(
        ({ spec }) =>
          // A live source moved with Agent home. The old Runner must drop it on sync.
          (spec.targetRunnerId ?? spec.agentHome.computerId) === runnerId &&
          !rows.some(
            (row) =>
              row.staged?.descriptor.kind === "start" &&
              row.staged.computerId === runnerId &&
              row.pluginId === spec.appId,
          ),
      ),
    );
    if (connection.signal.aborted) return false;
    if (!result.ok) throw new Error(result.error);
    for (const attempt of open) {
      if (attempt.backend === "mcp") continue;
      if (attempt.backend === "http") await store.fenceAttempt(attempt, "preserve");
      else if (
        !sameFence(attempt, {
          runnerId,
          runnerBootId: connection.bootId,
          runnerConnectionId: connection.connectionId,
        })
      )
        await store.recordContactLost(attempt.id);
      await this.#confirmAttempt(attempt);
    }
    return true;
  }

  async #refreshSecrets(input: ServerCommand) {
    await this.#mutations.run(input.pluginId, async () => {
      const row = await this.#options.store.get(
        input.owner,
        input.installationId ?? input.pluginId,
      );
      if (row?.descriptor?.kind !== "launch") return;
      if (row.desiredState === "running") await this.#start(row, input);
      else this.#notice(row.ownerId, row.pluginId);
    });
  }

  async #admit(
    database: Kysely<DatabaseSchema>,
    input: ServerCommand,
    runnerId: RunnerId,
    server?: ServerPublishInput | AppServerInput,
    purpose?: "files" | "stop",
  ): Promise<Execution | undefined> {
    input.signal?.throwIfAborted();
    if (purpose !== "stop") await assertPluginAllowed(database, input.pluginId);
    if (database.isTransaction && input.readmit)
      await input.readmit(database as Transaction<DatabaseSchema>);
    const subject = input.authority?.subject ?? input.subject;
    const approved = Boolean(input.readmit && !input.authority);
    const execution = subject
      ? approved
        ? await admitExecution(database, { ownerUserId: input.owner, subject })
        : await admitPluginServerCommand(database, input.owner, subject, input.command)
      : undefined;
    const command = input.command;
    const deviceId =
      purpose === "files"
        ? undefined
        : command.type === "plugins.server.stop" ||
            command.type === "plugins.server.uninstall" ||
            command.type === "plugins.server.start" ||
            command.type === "plugins.server.install"
          ? command.deviceId
          : purpose === "stop"
            ? undefined
            : server?.targetDeviceId;
    const placement = await admitServerPlacement(
      database,
      execution ?? person(input.owner),
      runnerId,
      {
        ...(deviceId ? { deviceId } : {}),
        ...(purpose ? { purpose } : {}),
        readsFiles: server?.kind === "start" && !!server.sourceOnTarget,
        activity: this.#options.runnerActivity?.(runnerId),
      },
    );
    if (placement.answer === "not_found" || (placement.answer === "ask" && !approved))
      throw notFound();
    input.signal?.throwIfAborted();
    return execution;
  }

  async #describe(
    input: ServerCommand & {
      readonly server: ServerPublishInput | AppServerInput;
      readonly sourceRoot?: ComputerFolder;
    },
    runnerId: RunnerId,
  ): Promise<ServerDescriptor> {
    const { server } = input;
    if (server.kind === "app") {
      const { targetDeviceId: _device, ...descriptor } = server;
      return descriptor;
    }
    if (server.kind === "attach") {
      const url = new URL(server.url);
      if (url.username || url.password || url.hash)
        throw refused("bad_request", "Use an HTTP or HTTPS URL on the computer's loopback.");
      const launch = LocalMcpLaunchSchema.options[1].parse({
        type: "streamable-http",
        url: url.href,
        headers: {},
      });
      return {
        kind: "attach",
        launch,
        ...(server.platforms ? { platforms: server.platforms } : {}),
      };
    }
    const { agentHome, files, sources, store } = this.#options;
    const root = input.sourceRoot ?? (await agentHome());
    const folder =
      server.source !== undefined
        ? serverSourceFolder(
            root,
            server.source,
            server.kind === "start" && server.sourceOnTarget ? runnerId : undefined,
          )
        : undefined;
    const source = async () => {
      if (!folder) return;
      await this.#admit(store.database, input, root.computerId, undefined, "files");
      return {
        files: await files(),
        agentHome: root,
        folder,
        ...(input.signal ? { signal: input.signal } : {}),
      };
    };
    if (server.kind === "launch") {
      const launch = LocalMcpLaunchSchema.options[0].parse({
        type: "stdio",
        args: [],
        cwd: "${PLUGIN_ROOT}",
        env: {},
        ...server.launch,
      });
      const { type: _type, ...registration } = launch;
      const digest = await sources.snapshot(await source(), {
        name: "server",
        launch: registration,
      });
      return {
        kind: "launch",
        launch: { ...launch, packageDigest: digest },
        ...(server.platforms ? { platforms: server.platforms } : {}),
        snapshotDigest: digest,
      };
    }
    const snapshot = !server.sourceOnTarget && runnerId !== root.computerId;
    if (server.prepare && !snapshot)
      throw refused("bad_request", "Use prepare with an Agent home snapshot on another computer.");
    const admittedSource = server.sourceOnTarget ? undefined : await source();
    return {
      kind: "start",
      spec: {
        folder: server.sourceOnTarget ? folder! : server.source,
        command: server.start,
        ...(server.page ? {} : { page: false }),
        ...(server.mcpPath ? { mcpPath: server.mcpPath } : {}),
        ...(server.prepare ? { prepare: server.prepare } : {}),
        ...(server.sourceOnTarget ? { sourceOnTarget: true } : {}),
        ...(snapshot ? { snapshotDigest: await sources.snapshot(admittedSource) } : {}),
      },
    };
  }

  async #spec(server: ServerGeneration): Promise<AppRuntimeSpec> {
    if (server.descriptor.kind !== "start" || server.port === null) throw notFound();
    const { spec } = server.descriptor;
    const agentHome =
      spec.sourceOnTarget && typeof spec.folder !== "string"
        ? spec.folder
        : await this.#options.agentHome();
    const appId = httpId(server.descriptor.transportId ?? server.pluginId, server.pluginId);
    this.#httpIds.set(appId, { owner: server.owner, installationId: server.installationId });
    return {
      appId,
      version: server.version,
      generation: server.generation,
      port: server.port,
      folder: serverFolder(agentHome, spec.folder),
      command: spec.command,
      agentHome,
      ...(spec.snapshotDigest || spec.sourceOnTarget ? { targetRunnerId: server.runnerId } : {}),
      ...(spec.snapshotDigest ? { snapshotDigest: spec.snapshotDigest } : {}),
      ...(spec.prepare && spec.snapshotDigest ? { prepare: spec.prepare } : {}),
    };
  }

  /**
   * Refuses a phone target permanently, and (Kept for 0.1.808) refuses a Runner that does not
   * advertise `plugin-servers-v1` on the stream this server kind actually opens on (primary
   * connection for `start`, integrations stream for `launch`/`attach`). An offline non-phone
   * computer is left to the fence.
   */
  async assertServerSupported(
    runnerId: RunnerId,
    kind: ServerDescriptor["kind"],
    platforms?: ServerDescriptor["platforms"],
  ): Promise<void> {
    const primary = this.#options.tunnels.connection(runnerId);
    const mcp = this.#options.computer.mcpServerFence(runnerId);
    if (primary?.phone || mcp?.phone) throw refused("conflict", pluginServersPhoneReason);
    // The device the Runner speaks for: its own, or the Android phone whose screen helper it is.
    const device = await this.#options.store.database
      .selectFrom("deviceDrivers")
      .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
      .select(["devices.kind", "devices.platform"])
      .where("deviceDrivers.runnerId", "=", runnerId)
      .where(directDriverSlot())
      .where("deviceDrivers.detachedAt", "is", null)
      .where("devices.removedAt", "is", null)
      .executeTakeFirst();
    if (device?.kind === "phone" || device?.kind === "agent-phone")
      throw refused("conflict", pluginServersPhoneReason);
    // Kept for 0.1.808.
    const reason =
      kind === "start"
        ? primary
          ? primary.withoutPluginServers
          : mcp?.withoutPluginServers
        : mcp
          ? mcp.withoutPluginServers
          : primary?.withoutPluginServers;
    if (reason) throw refused("conflict", reason);
    if (platforms && !platforms.some((p) => p === device?.platform))
      throw refused(
        "conflict",
        "This plugin runs on " + platforms.join(", ") + ". Choose a compatible computer.",
      );
  }

  /** Every start, session and call asks here first; only a stop does not wait to be `ready`. */
  async #fence(
    runnerId: RunnerId,
    kind: ServerDescriptor["kind"],
    signal?: AbortSignal,
    ready = true,
  ): Promise<PluginServerFence> {
    signal?.throwIfAborted();
    if (ready && this.#options.restorePending?.())
      throw refused("conflict", "Resume this restored Home to start plugins.");
    if (kind !== "start") {
      const fence = this.#options.computer.mcpServerFence(runnerId);
      if (!fence) throw offline();
      return fence;
    }
    const computer = this.#computers.get(runnerId);
    const conn = ready ? computer?.connection : this.#options.tunnels.connection(runnerId);
    if (!conn?.bootId || conn.signal.aborted) throw offline();
    if (
      ready &&
      computer &&
      !(await withTimeout(computer.ready, 30_000, {
        ...(signal ? { signal } : {}),
        timeoutError: () => unknown("The computer did not finish reconciling its plugin servers."),
      }))
    )
      throw unknown("The computer did not finish reconciling its plugin servers.");
    if (
      conn.signal.aborted ||
      this.#options.tunnels.connection(runnerId)?.connectionId !== conn.connectionId
    )
      throw offline();
    return { runnerId, runnerBootId: conn.bootId, runnerConnectionId: conn.connectionId };
  }

  async #record(
    tx: Transaction<DatabaseSchema>,
    server: ServerGeneration,
    fence: PluginServerFence,
    backend: ServerAttempt["backend"],
    execution?: Execution,
  ): Promise<ServerAttempt> {
    const attempt = {
      ...fence,
      backend,
      resourceId: server.installationId,
      generation: server.generation,
      transportResourceId:
        server.descriptor.transportId ??
        (server.installationId === server.pluginId ? null : server.pluginId),
      id: randomUUID(),
      connectionId: execution?.agentConnection?.agentConnectionId ?? null,
    };
    const { id, connectionId: _connectionId, ...handoff } = attempt;
    await this.#options.store.recordHandoff(tx, handoff, execution, id);
    return { ...attempt, ...(execution ? { execution } : {}) };
  }

  async #beginHttpCall(input: ServerToolCall) {
    const { server } = input;
    const fence = await this.#fence(server.runnerId, "start", input.signal);
    return withPersonalTransaction(this.#options.store.database, async (tx) => {
      const execution = await admitExecution(tx, {
        ownerUserId: server.owner,
        subject: input.subject,
      });
      await input.authorize(tx);
      await this.#authorizeTool(tx, server);
      input.signal?.throwIfAborted();
      return this.#record(tx, server, fence, "http-mcp", execution);
    });
  }

  /**
   * The call that opens an app's session, admitted as every call is. The session is the Home's and
   * outlives that call, so its attempt names no agent: one agent's end never stops another's work.
   */
  async #beginAppSession(input: AppOpening): Promise<ServerAttempt> {
    const { server } = input;
    const { store } = this.#options;
    const fence = await this.#fence(server.runnerId, "app", input.signal);
    // One session at a time on a Mac. An earlier one it has not confirmed ended may still write. A
    // later one is a version taking over, which the transaction below refuses this session for.
    for (const earlier of await this.#attempts({ pluginId: server.installationId })) {
      if (earlier.generation > server.generation) continue;
      if (!(await this.mcp.stopAttempt(earlier, fence)))
        throw refused("conflict", "The Mac is still finishing an earlier call. Try again shortly.");
      await this.#confirmAttempt(earlier);
    }
    let failed = false;
    const attempt = await withPersonalTransaction(store.database, async (tx) => {
      await input.authorize(tx);
      await store.holdPlacement(tx, server.installationId);
      ({ lastError: failed } = await this.#authorizeTool(tx, server));
      input.signal?.throwIfAborted();
      if (failed)
        await new PluginServerStore(tx).setLastError(
          server.installationId,
          server.generation,
          null,
        );
      return this.#record(tx, server, fence, "mcp");
    });
    if (failed) this.#changed(server);
    return attempt;
  }

  async #appSessionFailed(server: ServerGeneration, attempt: ServerAttempt, error: unknown) {
    if (error instanceof AppOutdated) this.#options.outdated?.();
    const evidence = await this.mcp.stopAttempt(attempt);
    await this.#sessionEnded(
      server,
      attempt,
      evidence,
      error instanceof ComputerMcpSessionError &&
        error.code !== "offline" &&
        error.code !== "outcome-unknown"
        ? error
        : null,
    );
  }

  async #authorizeTool(tx: Kysely<DatabaseSchema>, server: ServerGeneration) {
    await assertPluginAllowed(tx, server.pluginId);
    const current = await new PluginServerStore(tx).get(server.owner, server.installationId);
    const app = server.descriptor.kind === "app";
    // Another version took over there since this call was taken: the call is looked at again.
    if (
      app &&
      current &&
      current.generation > server.generation &&
      current.computerId === server.runnerId &&
      current.desiredState === "running" &&
      !current.retired
    )
      throw new AppUpdating();
    if (
      current?.generation !== server.generation ||
      current.version !== server.version ||
      current.computerId !== server.runnerId ||
      current.desiredState !== "running" ||
      // An app's last failure is said, never held against the next call.
      (!app && (current.lastError || current.launchPending)) ||
      current.retired
    )
      throw notFound();
    if (app && takingOver(current)) throw new AppUpdating();
    if (!app && this.#withheld.get(server.installationId) === server.generation)
      throw refused("conflict", "This plugin's server is stopped or offline.");
    await this.availability(server.runnerId, server.descriptor.kind, tx);
    return { lastError: current.lastError !== null };
  }

  async #validateHandoff(attempt: ServerAttempt, database = this.#options.store.database) {
    const execution = attempt.execution;
    if (execution?.agentConnection) {
      const live = await admitExecution(database, {
        ownerUserId: execution.ownerUserId,
        subject: execution.subject,
      }).catch(() => null);
      if (
        live?.agentConnection?.grantRevision !== execution.agentConnection.grantRevision ||
        live.mode !== execution.mode
      )
        throw notFound();
    }
    if (!(await this.#options.store.validateHandoff(attempt, attempt.id, database)))
      throw notFound();
  }

  #confirmAttempt(attempt: ServerAttempt) {
    return this.#options.store.confirmAttempt(attempt.id);
  }

  async #attempts(filter: Parameters<PluginServerStore["attempts"]>[0]) {
    return (await this.#options.store.attempts(filter)).flatMap(asAttempt);
  }

  async #sessionEnded(
    server: ServerGeneration,
    attempt: ServerAttempt,
    evidence: boolean,
    error?: ComputerMcpSessionError | null,
  ) {
    const { store } = this.#options;
    if (evidence) await this.#confirmAttempt(attempt);
    if (!evidence) await store.fenceAttempt(attempt, "preserve");
    if (error && (evidence || server.descriptor.kind === "app"))
      await store.setLastError(server.installationId, server.generation, error.message);
    if (this.#actual.get(server.installationId)?.generation === server.generation)
      this.#mark(server, attempt, evidence && error ? "failed" : "stopped");
    this.#changed(server);
  }

  #mark(server: ServerGeneration, fence: PluginServerFence, state: ServerObservation) {
    this.#actual.set(server.installationId, {
      runnerId: fence.runnerId,
      connectionId: fence.runnerConnectionId,
      generation: server.generation,
      state,
    });
  }

  #changed(server: ServerGeneration) {
    this.#notice(server.owner, server.pluginId);
  }

  #notice(owner: UserId, pluginId: string) {
    this.#options.notices.pluginChanged(owner, {
      pluginIds: [pluginId],
      viewPluginIds: [pluginId],
    });
  }
}

function generation(
  owner: UserId,
  row: PluginPlacement,
  descriptor: ServerDescriptor,
): ServerGeneration {
  return {
    owner,
    descriptor,
    pluginId: row.pluginId,
    installationId: row.installationId,
    runnerId: row.computerId,
    version: row.version!,
    generation: row.generation,
    port: row.port,
  };
}

function currentGeneration(row: PluginPlacedServer | null): ServerGeneration | null {
  return row?.descriptor && row.version !== null
    ? generation(row.ownerId, row, row.descriptor)
    : null;
}

function stagedGeneration(row: PluginPlacedServer): ServerGeneration {
  const { staged } = row;
  if (!staged) throw notFound();
  return {
    owner: row.ownerId,
    pluginId: row.pluginId,
    installationId: row.installationId,
    runnerId: staged.computerId,
    generation: staged.generation,
    version: staged.version,
    descriptor: staged.descriptor,
    port: staged.port,
  };
}

/** Another version is about to answer there. One that is only being published leaves this one alone. */
function takingOver(row: PluginPlacedServer | null) {
  return !!row?.staged && !row.staged.deferred;
}

/** An app runs only while it is used: its switch is the person's rule for agents. */
function noAppSwitch({ command }: ServerCommand) {
  if (command.type === "plugins.server.start" || command.type === "plugins.server.stop")
    throw raisedBeforeEffect(
      refused(
        "bad_request",
        "This plugin runs only while it is used. Change what agents may do with it instead.",
      ),
    );
}

function sameFence(left: PluginServerFence, right: PluginServerFence) {
  return (
    left.runnerId === right.runnerId &&
    left.runnerBootId === right.runnerBootId &&
    left.runnerConnectionId === right.runnerConnectionId
  );
}

function asAttempt(
  row: PluginServerAttempt,
): readonly (ServerAttempt & { readonly connectionId: string | null })[] {
  if (row.backend === "hosted" || !row.runnerId || !row.runnerBootId || !row.runnerConnectionId)
    return [];
  return [
    {
      ...row,
      backend: row.backend,
      runnerId: row.runnerId,
      runnerBootId: row.runnerBootId,
      runnerConnectionId: row.runnerConnectionId,
      generation: Number(row.generation),
    },
  ];
}

function httpId(transportId: string, pluginId: string) {
  // A migrated stdio alias remains valid for tools and secrets if the new version uses HTTP.
  return AppIdSchema.safeParse(transportId).data ?? AppIdSchema.parse(pluginId);
}

function asFailure(error: unknown) {
  if (error instanceof OpensteerError) return error;
  if (error instanceof PluginTunnelError) {
    const message = error.logTail
      ? `${error.message}\nServer output:\n${error.logTail.slice(-1_500)}`
      : error.message;
    return new OpensteerError({
      code: "conflict",
      message: message.slice(0, 2_000),
      reason: error.portInUse ? "port_in_use" : "app_start_failed",
    });
  }
  return new OpensteerError({
    code: "conflict",
    message: error instanceof Error ? error.message.slice(0, 2_000) : "The server failed.",
    cause: error,
  });
}

/** Why a Mac did not take a version of an app, for a person: in its own words, where it said why. */
function refusalReason(error: unknown, name: string): string {
  const cause = error instanceof OpensteerError ? error.cause : error;
  if (cause instanceof AppMismatch) return `${name} can do other things than the catalog says.`;
  return cause instanceof ComputerMcpSessionError && cause.code === "failed"
    ? cause.message.slice(0, 2_000)
    : `${name} did not open on this Mac.`;
}
