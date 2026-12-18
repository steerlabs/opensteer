import { randomUUID } from "node:crypto";
import {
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
  admitServerPlacement,
  commandNotFoundMessage,
  directDriverSlot,
  PluginServerStore,
  PluginStore,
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
import { ServerMcp, type ServerAttempt, type ServerToolCall } from "./server-mcp.js";
import { ServerSecrets } from "./server-secrets.js";
import { serverSourceFolder, type ServerSources, type SnapshotClaims } from "./server-source.js";

export type ServerPublishInput = NonNullable<
  Extract<PluginCommand, { type: "plugins.publish" }>["parts"]["server"]
>;
export type ServerDescriptor = PluginServerDescriptor;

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
}

type ServerCleanup = "prepared" | "data";

const stoppedMessage = "The computer did not confirm the plugin server stopped.";
/** Ports one start tries before the computer's last refusal of a port in use stands. */
const startPorts = 4;
const notFound = () => refused("not_found", commandNotFoundMessage);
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
  readonly #actual = new Map<string, Observation>();
  readonly #httpIds = new Map<string, { owner: UserId; installationId: string }>();
  readonly #staging = new Set<string>();
  readonly #unconfirmedMcpStops = new Map<string, string>();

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
      confirmStop: (attempt) => this.#confirmAttempt(attempt),
      authorize: (tx, server) => this.#authorizeTool(tx, server),
      ended: (server, attempt, evidence, error) =>
        this.#sessionEnded(server, attempt, evidence, error),
    });
  }

  async stage(
    input: ServerCommand & {
      readonly version: number;
      readonly server: ServerPublishInput;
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

        const onTarget = await store.forComputer(input.owner, input.pluginId, runnerId);
        const sandbox = input.command.type === "plugins.publish" && !!input.command.parts.sandbox;
        const single = input.server.kind === "start" || sandbox;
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
          input.server.kind === "start" ||
          !before ||
          before.retired ||
          before.computerId !== runnerId ||
          this.online(runnerId)
        )
          await this.#fence(runnerId, input.server.kind, input.signal);
        const history =
          before?.descriptor ??
          (await this.#plugins.versions(input.owner, input.pluginId)).find(
            (version) => version.server,
          )?.server;
        const descriptor = await this.#describe(input, runnerId);
        if (descriptor.kind !== "start")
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
      const offline =
        prepared.descriptor.kind !== "start" &&
        !!prepared.before &&
        !prepared.before.retired &&
        prepared.before.computerId === prepared.runnerId &&
        !this.online(prepared.runnerId);
      return this.#stage(
        { ...input, installationId: prepared.installationId },
        prepared.before,
        prepared.runnerId,
        prepared.descriptor,
        input.version,
        !offline,
      );
    });
  }

  async selectInstallation(owner: UserId, pluginId: string, deviceId?: DeviceId) {
    const rows = await this.#options.store.installations(owner, pluginId);
    if (!deviceId && rows.length > 1)
      throw raisedBeforeEffect(refused("bad_request", "Choose a device for this plugin server."));
    const row = deviceId ? rows.find((row) => row.deviceId === deviceId) : rows[0];
    if (!row) throw raisedBeforeEffect(notFound());
    return row.installationId;
  }

  async install(input: ServerCommand & { deviceId: DeviceId }): Promise<{ version: number }> {
    const runnerId = await this.#options.runnerForDevice(input.deviceId);
    const plugin = await this.#plugins.get(input.owner, input.pluginId);
    if (!plugin?.version?.server) throw raisedBeforeEffect(notFound());
    if (
      plugin.version.sandbox &&
      plugin.placement &&
      plugin.placement.computerId !== runnerId &&
      input.command.type === "plugins.server.install"
    )
      throw raisedBeforeEffect(
        refused(
          "conflict",
          "This plugin has a sandbox. Its server runs on one computer at a time.",
        ),
      );
    if ((plugin.version.server.kind === "start" || plugin.version.sandbox) && plugin.placement)
      return this.place({
        ...input,
        installationId: plugin.placement.installationId,
        version: plugin.version.version,
        runnerId,
      });
    return this.#mutations.run(input.pluginId, async () => {
      const { store } = this.#options;
      const descriptor = plugin.version!.server!;
      const version = plugin.version!.version;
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
        descriptor.spec.folder.computerId !== runnerId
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
      this.#changed(server);
    });
    await this.deliverDataRemovals(runnerId);
  }

  async place(
    input: ServerCommand & {
      readonly version: number;
      readonly runnerId: RunnerId;
    },
  ): Promise<{ version: number }> {
    // Kept for 0.1.998: older clients replace the set of installations with one.
    if (input.command.type === "plugins.server.place" && !input.installationId) {
      const rows = await this.#options.store.installations(input.owner, input.pluginId);
      if (rows.length !== 1 || rows[0]!.installationId !== input.pluginId) {
        const plugin = await this.#plugins.get(input.owner, input.pluginId);
        if (plugin?.version?.version !== input.version) throw raisedBeforeEffect(notFound());
        const result = await this.install({ ...input, deviceId: input.command.targetDeviceId });
        for (const row of rows)
          if (row.computerId !== input.runnerId && row.deviceId)
            await this.uninstall({ ...input, deviceId: row.deviceId });
        return result;
      }
    }
    return this.#mutations.run(input.pluginId, () => this.#move(input, false));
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
    try {
      await this.#admit(store.database, input, input.runnerId);
      // Kept for 0.1.808: refuse before reserving a version or snapshotting Agent home.
      await this.assertServerSupported(
        input.runnerId,
        plugin.version.server.kind,
        plugin.version.server.platforms,
      );
    } catch (error) {
      throw raisedBeforeEffect(asFailure(error));
    }
    if (!reinstall && before?.computerId === input.runnerId) return { version: input.version };
    const callerKey = input.authority?.caller.key ?? `person:${input.owner}`;
    const publishKey = JSON.stringify([
      reinstall ? "server.install" : "server.place",
      "idempotencyKey" in input.command ? input.command.idempotencyKey : "",
    ]);
    const sameVersion = Boolean(plugin.version.sandbox);
    const reservation = sameVersion
      ? undefined
      : await this.#plugins.reserve({
          ownerId: input.owner,
          pluginId: input.pluginId,
          name: plugin.name,
          callerKey,
          publishKey,
          source: plugin.source,
          admit: async (tx) => {
            await this.#admit(tx, input, input.runnerId);
          },
        });
    if (reservation?.kind === "replay") return { version: reservation.receipt.version };
    await this.#admit(store.database, input, input.runnerId);
    let descriptor = plugin.version.server;
    if (descriptor.kind === "start" && !descriptor.spec.snapshotDigest) {
      if (descriptor.spec.sourceOnTarget || sameVersion)
        throw raisedBeforeEffect(
          refused("conflict", "Publish a snapshot from Agent home to move this server."),
        );
      const root = await agentHome();
      await this.#admit(store.database, input, root.computerId, undefined, "files");
      const digest = await sources.snapshot({
        files: await files(),
        agentHome: root,
        folder: descriptor.spec.folder,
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
      this.#staging.delete(input.installationId ?? input.pluginId);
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
      await this.#start(
        active?.server ? { ...row, descriptor: active.server, version: active.version } : row,
        input,
      );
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
      for (const row of (await this.#options.store.list()).filter(
        (r) => r.ownerId === input.owner && r.pluginId === input.pluginId,
      )) {
        if (row.staged) await this.#haltStaged(stagedGeneration(row));
        const server = currentGeneration(row);
        const pending = await this.#attempts({ pluginId: row.installationId });
        if (
          server &&
          (server.descriptor.kind === "start" ||
            (!row.retired && row.desiredState === "running") ||
            pending.length)
        ) {
          await this.#stop(
            { owner: input.owner, pluginId: input.pluginId, command: input.command },
            server,
            "data",
          );
        }
        const removals = new Map<RunnerId, Set<string>>();
        const remember = (runnerId: RunnerId, dataKey: string) => {
          const keys = removals.get(runnerId) ?? new Set<string>();
          keys.add(dataKey);
          removals.set(runnerId, keys);
        };
        if (server?.descriptor.kind === "launch")
          remember(server.runnerId, server.descriptor.dataKey ?? server.pluginId);
        // Every version's data, read once the plugin is hidden: a removal runs on a deleting one.
        for (const version of await this.#plugins.versions(input.owner, input.pluginId, true))
          if (version.server?.kind === "launch")
            remember(row.computerId, version.server.dataKey ?? input.pluginId);
        await withPersonalTransaction(this.#options.store.database, async (tx) => {
          for (const [runnerId, keys] of removals)
            for (const key of keys) await this.#options.store.queueDataRemoval(tx, runnerId, key);
        });
        this.#actual.delete(row.installationId);
      }
    });
  }

  async deliverDataRemovals(runnerId?: RunnerId): Promise<void> {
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

  online(runnerId: RunnerId): boolean {
    return Boolean(
      this.#computers.get(runnerId) || this.#options.computer.mcpServerFence(runnerId),
    );
  }

  availability(runnerId: RunnerId, tx = this.#options.store.database): Promise<void> {
    return requireRunnerDeviceAccess(
      tx,
      runnerId,
      "agents",
      this.online(runnerId),
      this.#options.runnerActivity?.(runnerId),
    );
  }

  observed(installationId: string, generation: number): ServerObservation | undefined {
    const matched = this.#actual.get(installationId);
    return matched?.generation === generation ? matched.state : undefined;
  }

  async converge(owner: UserId, pluginId: string, version: number) {
    const rows = await this.#options.store.installations(owner, pluginId);
    await Promise.all(
      rows
        .filter((row) => row.version !== version && this.online(row.computerId))
        .map((row) => this.reconcile(row.computerId)),
    );
  }

  async reconcile(runnerId: RunnerId): Promise<boolean> {
    const connection = this.#options.tunnels.connection(runnerId);
    let computer = this.#computers.get(runnerId);
    if (connection && computer?.connection.connectionId !== connection.connectionId) {
      const ready = this.#sync(runnerId, connection);
      computer = { connection, ready };
      this.#computers.set(runnerId, computer);
    }
    const httpReady = computer ? await computer.ready : false;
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
      await this.#mutations.run(named.pluginId, async () => {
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
        if (row.staged?.computerId === runnerId && !this.#staging.has(row.installationId)) {
          try {
            await this.#haltStaged(stagedGeneration(row), false);
          } catch {
            return;
          }
        }
        if (
          !row.retired &&
          !row.staged &&
          row.computerId === runnerId &&
          row.descriptor?.kind !== "start" &&
          row.version !== row.activeVersion &&
          mcpFence
        ) {
          const active = (await this.#plugins.get(row.ownerId, row.pluginId))?.version;
          if (active?.server && active.server.kind !== "start" && active.version !== row.version) {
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
        if (
          row.computerId !== runnerId ||
          row.retired ||
          row.desiredState !== "running" ||
          lastError ||
          !row.descriptor ||
          (row.descriptor.kind === "start"
            ? !httpReady
            : !this.#options.computer.mcpServerFence(runnerId))
        )
          return;
        const observed = this.#actual.get(row.installationId);
        const connectionId =
          row.descriptor.kind === "start"
            ? computer?.connection.connectionId
            : mcpFence?.runnerConnectionId;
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
    await this.deliverDataRemovals(runnerId);
    return httpReady || Boolean(this.#options.computer.mcpServerFence(runnerId));
  }

  async onRunnerDisconnected(
    runnerId: RunnerId,
    connectionId: RunnerConnectionId | string,
  ): Promise<void> {
    if (this.#computers.get(runnerId)?.connection.connectionId === connectionId)
      this.#computers.delete(runnerId);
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
          desc?.kind === "start" ||
          !desc ||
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
    await this.mcp.close();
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
    const backend = descriptor.kind === "start" ? "http" : "mcp";
    try {
      // Kept for 0.1.808.
      await this.assertServerSupported(runnerId, descriptor.kind, descriptor.platforms);
      const fence = running
        ? await this.#fence(runnerId, descriptor.kind, input.signal)
        : undefined;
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
    if (!(await store.finishStage(server.installationId, server.generation, { confirmed: true })))
      throw unknown(stoppedMessage);
    const previous = await store.get(server.owner, server.installationId);
    if (!restore) {
      if (previous?.version === null && server.installationId === server.pluginId)
        await this.#plugins.remove(server.owner, server.pluginId, { draft: true });
      return;
    }
    if (
      previous &&
      previous.desiredState === "running" &&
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
          await this.availability(before.runnerId, tx);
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
                deviceId: await this.#options.deviceId(before.runnerId),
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
        await store.fenceAttempt(attempt, submitted ? "preserve" : "stop");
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
    try {
      const { store, tunnels } = this.#options;
      if (!connection.bootId) return false;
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
            !rows.some(
              (row) =>
                row.staged?.descriptor.kind === "start" &&
                row.staged.computerId === runnerId &&
                row.pluginId === spec.appId,
            ),
        ),
      );
      if (!result.ok || connection.signal.aborted) return false;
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
    } catch {
      return false;
    }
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
    input: ServerCommandContext,
    runnerId: RunnerId,
    server?: ServerPublishInput,
    purpose?: "files" | "stop",
  ): Promise<Execution | undefined> {
    input.signal?.throwIfAborted();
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
            : command.type === "plugins.server.place"
              ? command.targetDeviceId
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
      readonly server: ServerPublishInput;
      readonly sourceRoot?: ComputerFolder;
    },
    runnerId: RunnerId,
  ): Promise<ServerDescriptor> {
    const { server } = input;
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
        // Kept for 0.1.998: the released Runner strictly parses this file. Home
        // enforces platforms from the descriptor until those Runners retire.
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
        folder: folder!,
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
    const appId = httpId(server.descriptor.transportId ?? server.pluginId, server.pluginId);
    this.#httpIds.set(appId, { owner: server.owner, installationId: server.installationId });
    return {
      appId,
      version: server.version,
      generation: server.generation,
      port: server.port,
      folder: spec.folder,
      command: spec.command,
      agentHome: spec.sourceOnTarget ? spec.folder : await this.#options.agentHome(),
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

  async #fence(
    runnerId: RunnerId,
    kind: ServerDescriptor["kind"],
    signal?: AbortSignal,
    ready = true,
  ): Promise<PluginServerFence> {
    signal?.throwIfAborted();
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

  async #authorizeTool(tx: Kysely<DatabaseSchema>, server: ServerGeneration) {
    const current = await new PluginServerStore(tx).get(server.owner, server.installationId);
    if (
      current?.generation !== server.generation ||
      current.version !== server.version ||
      current.computerId !== server.runnerId ||
      current.desiredState !== "running" ||
      current.lastError ||
      current.launchPending ||
      current.retired
    )
      throw notFound();
    await this.availability(server.runnerId, tx);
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
    else if (error)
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
  return refused(
    "conflict",
    error instanceof Error ? error.message.slice(0, 2_000) : "The server failed.",
  );
}
