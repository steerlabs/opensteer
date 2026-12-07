import { confirmedCommandFailure, isConfirmedCommandFailure } from "../commands/command-effect.js";
import { readdir, realpath } from "node:fs/promises";
import { basename } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { randomUUID } from "node:crypto";
import type { AesGcmSecretVault } from "@opensteer/access/host";
import { createCredentialResponseRedactor } from "@opensteer/access/host";
import {
  pluginPackageFormat,
  readPluginSnapshot,
  storePluginSnapshot,
  type LocalServerPackageServer,
} from "@opensteer/agent-plugins";
import {
  OpensteerError,
  raisedBeforeEffect,
  UserIdSchema,
  refused,
  type Blocked,
  type DeviceId,
  type RunId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  admitExecution,
  admitPluginServerCommand,
  admitServerPlacement,
  commandNotFoundMessage,
  recordPluginServerHandoff,
  type AuthoritySubject,
  type PluginServerHandoff,
  type PluginServerFence,
  type ServerComputerActivity,
} from "@opensteer/database";
import type {
  CallableIntegrationTool,
  DatabaseSchema,
  DiscoveredIntegrationServer,
  IntegrationGrantStore,
  InstallIntegrationInput,
  IntegrationPlatformStore,
} from "@opensteer/database";
import type { Kysely } from "kysely";
import { integrationToolEffect } from "@opensteer/integration-core/effect";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { createIntegrationId, type IntegrationServerId } from "@opensteer/integration-core/ids";
import { localMcpLaunchSecrets, type LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";
import {
  IntegrationServerTransportSchema,
  type IntegrationServer,
} from "@opensteer/integration-core/models";
import { isNodeError } from "@opensteer/shared/nodeError";
import { assertPluginDataId, removePluginData } from "@opensteer/shared/privateFiles";
import { safeMessage } from "@opensteer/shared/safeMessage";
import type { ToolCaller } from "../agents/tool-caller.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import type { Command } from "@opensteer/protocol/command-table";
import { ComputerMcpSessionError, type ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import { computerAppTransportUnavailableDetail } from "../computer-apps/computer-app-availability.js";
import { ComputerMcpTransport } from "./computer-mcp-transport.js";
import { LocalMcpSecrets } from "./local-mcp-secrets.js";
import {
  McpClientPool,
  answeredMcpError,
  ToolMcpClient,
  McpToolCatalogError,
  connectMcpClient,
  listTools,
  localToolBlocked,
  type LocalToolResponse,
  safeMessageOptions,
  sanitizeToolResult,
  type UpstreamClient,
} from "./mcp-clients.js";
import { deviceAccessBlocked } from "../devices/target-blocked.js";
import { ServerInput, serverInputTimeoutMs } from "./server-input.js";

/** A server a plugin declares, as the Host stores it before anything has started it. */
export interface PendingLocalServer extends DiscoveredIntegrationServer {
  readonly authorizationRequired: boolean;
}

type LocalServerRow = Awaited<ReturnType<IntegrationPlatformStore["localMcp"]["list"]>>[number];

export function localServerStatus(server: LocalServerRow) {
  const state: "approved" | "declined" | "unavailable" = server.declined
    ? "declined"
    : server.status === "disabled" || server.deviceId === null
      ? "unavailable"
      : server.runtimeRequested
        ? "approved"
        : "unavailable";
  const detail = server.declined
    ? "A previous launch review was declined. This server is stopped."
    : (server.statusDetail ?? undefined);
  const blocked: Blocked | undefined =
    state === "approved"
      ? undefined
      : {
          code: "unavailable",
          message: detail ?? `${server.installationTitle} is unavailable.`,
          next: "Continue without it and tell the person what the message says.",
        };
  return { state, detail, blocked };
}

/**
 * The MCP servers computers run for their owners: a program a computer
 * starts, or a server on its own loopback. The Host is their MCP client
 * through the computer's `integrations` stream using the secrets its owner entered.
 */
export class LocalServerService {
  /**
   * The servers a computer runs whose tools are being listed, one listing per
   * server at a time, each listed once more when asked again meanwhile.
   */
  readonly #discoveries = new Map<
    IntegrationServerId,
    { again: boolean; attemptId: string | null | undefined; done: Promise<void> }
  >();
  readonly #computerApps: Pick<
    ComputerAppHub,
    | "attached"
    | "openMcpSession"
    | "mcpServerFence"
    | "removePluginData"
    | "stopMcpServer"
    | "requireAgentAccess"
    | "withDeviceAdmission"
    | "withRunnerAdmission"
  >;
  readonly #dataDirectory: string;
  readonly #isRunnerConnected: (runnerId: RunnerId) => boolean;
  readonly #runnerActivity: (runnerId: RunnerId) => ServerComputerActivity | undefined;
  readonly #onConnectionsChanged: () => void;
  readonly #onSettingsChanged: (input: {
    installationId?: string;
    ownerUserId?: UserId;
  }) => Promise<void>;
  readonly #store: IntegrationPlatformStore;
  /** The MCP clients the Host holds for the servers computers run. */
  readonly clients: McpClientPool;
  readonly inputRequests: ServerInput;
  /** Seals what computer owners enter for their MCP servers' secrets. */
  readonly secrets: LocalMcpSecrets;

  constructor(options: {
    readonly computerApps: Pick<
      ComputerAppHub,
      | "attached"
      | "openMcpSession"
      | "mcpServerFence"
      | "removePluginData"
      | "stopMcpServer"
      | "requireAgentAccess"
      | "withDeviceAdmission"
      | "withRunnerAdmission"
    >;
    readonly dataDirectory: string;
    readonly isRunnerConnected: (runnerId: RunnerId) => boolean;
    readonly runnerActivity?: (runnerId: RunnerId) => ServerComputerActivity;
    readonly onConnectionsChanged: () => void;
    readonly onSettingsChanged?: (input: {
      installationId?: string;
      ownerUserId?: UserId;
    }) => Promise<void>;
    readonly secretVault: Pick<AesGcmSecretVault, "open" | "seal">;
    readonly store: IntegrationPlatformStore;
  }) {
    this.#computerApps = options.computerApps;
    this.#runnerActivity = options.runnerActivity ?? (() => undefined);
    this.#dataDirectory = options.dataDirectory;
    this.#isRunnerConnected = options.isRunnerConnected;
    this.#onConnectionsChanged = options.onConnectionsChanged;
    this.#onSettingsChanged = options.onSettingsChanged ?? (async () => undefined);
    this.#store = options.store;
    this.secrets = new LocalMcpSecrets(options.secretVault);
    this.inputRequests = new ServerInput();
    this.clients = new McpClientPool({
      onClientClosed: (client) => this.inputRequests.forget(client),
    });
  }

  /**
   * The owner of the computer that runs an approved server gave some of its
   * secrets new values. Its sessions end, so the next one starts with them,
   * and it lists its tools again.
   */
  async setServerSecrets(input: {
    readonly actorUserId: UserId;
    readonly secrets: Readonly<Record<string, string>>;
    readonly serverId: IntegrationServerId;
  }): Promise<void> {
    const server = await this.#store.localMcp.get(input.serverId);
    if (!server)
      throw new OpensteerError({ code: "not_found", message: "That server isn't installed." });
    await this.#store.localMcp.setSecrets({
      actorUserId: input.actorUserId,
      launchDigest: server.launchDigest,
      secrets: this.secrets.update(server.id, server.launch, input.secrets),
      serverId: server.id,
    });
    this.clients.dropServer(server.id);
    void this.discoverServer(server.id).catch((error: unknown) =>
      console.warn("An MCP server could not be started with its new secrets", error),
    );
  }

  /**
   * One server with what its launch declares as secrets and whether each has a value stored, never
   * a value: what its plugin's screen shows.
   */
  async serverSecrets(serverId: IntegrationServerId) {
    const server = await this.#store.localMcp.get(serverId);
    if (!server)
      throw new OpensteerError({ code: "not_found", message: "That server isn't installed." });
    const sealed = server.runnerId
      ? await this.#store.localMcp.secrets(server.id, server.runnerId)
      : null;
    const saved = new Set(await this.secrets.saved(server.id, server.launch, sealed));
    return {
      server,
      secrets: localMcpLaunchSecrets(server.launch).map((secret) => ({
        ...secret,
        stored: saved.has(secret.name),
      })),
    };
  }

  admitComputer(
    tx: Kysely<DatabaseSchema>,
    execution: Parameters<typeof admitServerPlacement>[1],
    runnerId: RunnerId,
    deviceId?: DeviceId,
  ) {
    return admitServerPlacement(tx, execution, runnerId, {
      ...(deviceId ? { deviceId } : {}),
      activity: this.#runnerActivity(runnerId),
    });
  }

  admitPluginSource(
    owner: UserId,
    subject: Parameters<IntegrationPlatformStore["admitPluginSource"]>[1],
  ) {
    return this.#store.admitPluginSource(owner, subject, this.#runnerActivity);
  }

  prepareServerStart(
    owner: UserId,
    runnerId: RunnerId,
    command:
      | { readonly authority: CommandAuthority; readonly command: Command }
      | {
          readonly subject: AuthoritySubject;
          readonly readmit: (tx: Kysely<DatabaseSchema>) => Promise<void>;
          readonly command: Command;
        },
  ) {
    let execution: Awaited<ReturnType<typeof admitPluginServerCommand>>;
    let attemptId: string | null = null;
    const fence = this.#computerApps.mcpServerFence(runnerId);
    return {
      attemptId: () => attemptId,
      readmit: async (tx: Kysely<DatabaseSchema>) => {
        if ("readmit" in command) {
          await command.readmit(tx);
          execution = await admitExecution(tx, { ownerUserId: owner, subject: command.subject });
        } else {
          execution = await admitPluginServerCommand(
            tx,
            owner,
            command.authority.subject,
            command.command,
          );
        }
        const deviceId =
          command.command.type === "plugins.publish"
            ? command.command.parts.server?.targetDeviceId
            : undefined;
        const placement = await this.admitComputer(tx, execution, runnerId, deviceId);
        if (
          placement.answer === "not_found" ||
          (placement.answer === "ask" && !("readmit" in command))
        )
          throw refused("not_found", commandNotFoundMessage);
        if (
          !fence ||
          this.#computerApps.mcpServerFence(runnerId)?.runnerConnectionId !==
            fence.runnerConnectionId
        )
          throw raisedBeforeEffect(
            refused(
              "runner_offline",
              "That computer is offline. Retry when it is online. This start was not queued.",
            ),
          );
        if (execution.agentConnection) attemptId = randomUUID();
        return execution;
      },
      record: async (
        tx: Kysely<DatabaseSchema>,
        serverId: IntegrationServerId,
        generation: number,
      ) => {
        if (fence && attemptId)
          await recordPluginServerHandoff(
            tx,
            execution,
            { ...fence, backend: "mcp", resourceId: serverId, generation },
            attemptId,
          );
        return attemptId;
      },
    };
  }

  async requestState(
    owner: UserId,
    serverId: IntegrationServerId,
    running: boolean,
    command?: { readonly authority: CommandAuthority; readonly command: Command },
  ) {
    return this.#requestState(owner, serverId, running, command);
  }

  async #requestState(
    owner: UserId,
    serverId: IntegrationServerId,
    running: boolean,
    command?: { readonly authority: CommandAuthority; readonly command: Command },
    options: {
      readonly removing?: boolean;
      readonly place?: (before: LocalServerRow, stop: () => Promise<void>) => Promise<void>;
    } = {},
  ) {
    const { removing, place } = options;
    const named = await this.#store.localMcp.get(serverId);
    if (!named || (!named.runnerId && (!removing || running)))
      throw raisedBeforeEffect(refused("not_found", "That item is unavailable."));
    const runnerId = named.runnerId;
    const change = async () => {
      const server = await this.#store.localMcp.get(serverId);
      if (!server || server.runnerId !== runnerId)
        throw raisedBeforeEffect(refused("not_found", "That item is unavailable."));
      const start =
        running && command && runnerId
          ? this.prepareServerStart(owner, runnerId, command)
          : undefined;
      const changeState = async () => {
        await this.#store.localMcp
          .requestState(
            owner,
            serverId,
            running,
            command && {
              attemptId: () => start?.attemptId() ?? null,
              readmit: async (tx) => {
                if (start) await start.readmit(tx);
                else
                  await admitPluginServerCommand(
                    tx,
                    owner,
                    command.authority.subject,
                    command.command,
                  );
              },
              record: async (tx, generation) => {
                await start?.record(tx, serverId, generation);
              },
            },
            removing,
          )
          .catch((error: unknown) => {
            throw error instanceof Error ? raisedBeforeEffect(error) : error;
          });
        try {
          await this.#stopServerSessions(server, removing && !server.deviceId);
        } catch (error) {
          const current =
            running || removing ? await this.#store.localMcp.get(serverId) : undefined;
          if (removing && current && current.runnerId === runnerId && !current.deviceId) {
            await this.#stopServerSessions(server, true);
            return;
          }
          const next = running ? current : undefined;
          if (next?.toolGeneration === server.toolGeneration + 1 && next.runtimeRequested)
            await this.fenceUnsentStart(next);
          throw error;
        }
      };
      if (place) await place(server, changeState);
      else await changeState();
      return start?.attemptId();
    };
    const attemptId = runnerId
      ? await this.#computerApps.withRunnerAdmission(runnerId, change)
      : await change();
    this.#onConnectionsChanged();
    await this.#onSettingsChanged({ installationId: named.installationId });
    if (running) await this.discoverServer(serverId, command ? (attemptId ?? null) : undefined);
  }

  stopForRemoval(owner: UserId, serverId: IntegrationServerId) {
    return this.#requestState(owner, serverId, false, undefined, { removing: true });
  }

  async retireServerSessions(server: Pick<LocalServerRow, "runnerId" | "id" | "toolGeneration">) {
    if (server.runnerId)
      await this.#computerApps.withRunnerAdmission(server.runnerId, () =>
        this.#stopServerSessions(server),
      );
  }

  async fenceUnsentStart(server: LocalServerRow) {
    await this.#store.localMcp.recordFailure({
      serverId: server.id,
      launchDigest: server.launchDigest,
      detail: "The previous server did not confirm it stopped.",
      stop: true,
      ...(server.runtimeOwnerAttemptId ? { failedAttemptId: server.runtimeOwnerAttemptId } : {}),
    });
  }

  async #stopServerSessions(
    server: Pick<LocalServerRow, "runnerId" | "id" | "toolGeneration">,
    computerRemoved = false,
  ) {
    this.clients.dropServer(server.id);
    const attempts = await this.#store.localMcp.unsettledServerAttempts(
      server.id,
      server.toolGeneration,
    );
    const fence = server.runnerId && this.#computerApps.mcpServerFence(server.runnerId);
    const matches = (attempt: PluginServerFence) =>
      !!fence &&
      fence.runnerId === attempt.runnerId &&
      fence.runnerBootId === attempt.runnerBootId &&
      fence.runnerConnectionId === attempt.runnerConnectionId;
    const ended =
      server.runnerId &&
      fence &&
      (await this.#computerApps.stopMcpServer(server.runnerId, server.id, fence).then(
        () => true,
        () => false,
      ));
    for (const attempt of attempts) {
      if (ended && matches(attempt))
        await this.#store.localMcp.confirmConnectionServerStop(attempt.id);
      else if (computerRemoved)
        await this.#store.localMcp.recordConnectionServerContactLost(attempt.id);
    }
    if (
      !computerRemoved &&
      ((fence && !ended) || attempts.some((attempt) => !ended || !matches(attempt)))
    )
      throw new OpensteerError({
        code: "conflict",
        reason: "outcome_unknown",
        message: "The computer did not confirm the previous server stopped.",
      });
  }

  async stopConnectionServer(
    attempt: PluginServerHandoff & { readonly id: string },
  ): Promise<"ended" | "contact-lost"> {
    const serverId = (attempt.transportResourceId ?? attempt.resourceId) as IntegrationServerId;
    return this.#computerApps.withRunnerAdmission(attempt.runnerId, async () => {
      const fenced = await this.#store.localMcp.fenceConnectionServer(serverId, attempt.id, false);
      if (fenced) this.clients.dropServer(serverId);
      try {
        await this.#computerApps.stopMcpServer(attempt.runnerId, serverId, attempt);
      } catch {
        return "contact-lost";
      }
      return "ended";
    });
  }

  computerRunnerDetached(fence: PluginServerFence): void {
    void this.#store.localMcp
      .abandonServerStreams(fence, true)
      .catch((error: unknown) =>
        console.warn("Could not settle server attempts on the lost computer stream", error),
      );
  }

  async place(
    owner: UserId,
    serverId: IntegrationServerId,
    version: number,
    runnerId: RunnerId,
    command?: { readonly authority: CommandAuthority; readonly command: Command },
  ) {
    const admit =
      command &&
      (async (tx: Kysely<DatabaseSchema>) => {
        const execution = await admitPluginServerCommand(
          tx,
          owner,
          command.authority.subject,
          command.command,
        );
        if ((await this.admitComputer(tx, execution, runnerId)).answer !== "now")
          throw refused("not_found", commandNotFoundMessage);
      });
    try {
      await this.pluginComputer(runnerId);
      await this.#store.localMcp.retainedVersion(owner, serverId, version);
      if (admit) await this.#store.withToolDispatch(admit);
    } catch (error) {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    }
    let discovery: { attemptId: string | null } | undefined;
    await this.#requestState(owner, serverId, false, command, {
      place: async (before, stop) => {
        if (before.runnerId === runnerId) return;
        const running = before.runtimeRequested;
        const start =
          running && command ? this.prepareServerStart(owner, runnerId, command) : undefined;
        if (start)
          await this.#store.withToolDispatch(start.readmit).catch((error: unknown) => {
            throw error instanceof Error ? raisedBeforeEffect(error) : error;
          });
        await stop();
        await this.#store.localMcp.place(owner, serverId, version, runnerId, {
          running,
          ...(start
            ? {
                readmit: start.readmit,
                start: {
                  attemptId: start.attemptId,
                  record: (tx, generation) => start.record(tx, serverId, generation),
                },
              }
            : admit
              ? { readmit: admit }
              : {}),
        });
        if (running) discovery = { attemptId: start?.attemptId() ?? null };
      },
    });
    if (discovery) {
      try {
        await this.discoverServer(serverId, command ? discovery.attemptId : undefined);
      } catch (error) {
        if (!isConfirmedCommandFailure(error))
          throw new OpensteerError({
            code: "conflict",
            reason: "outcome_unknown",
            message: "The server moved, but the destination did not confirm it started.",
          });
      }
    }
  }

  async prepareVersionActivation(owner: UserId, serverId: IntegrationServerId, version: number) {
    const retained = await this.#store.localMcp.retainedVersion(owner, serverId, version);
    await this.pluginComputer(retained.runnerId);
    await this.requestState(owner, serverId, false);
    return retained.runnerId;
  }

  async activateVersion(
    owner: UserId,
    serverId: IntegrationServerId,
    active: number,
    version: number,
  ) {
    const runnerId = await this.prepareVersionActivation(owner, serverId, version);
    await this.#store.localMcp.place(owner, serverId, active, runnerId, { activate: version });
  }

  /**
   * A package stored before its plugin version recorded the format of its digest is named by a
   * digest no reader accepts now. Each is stored again, once, under the digest its files make
   * today, as a new version of its plugin that its servers' launches and skills name.
   */
  async upgradePackages(): Promise<void> {
    const packages = `${await realpath(this.#dataDirectory)}/plugins/data/packages`;
    for (const plugin of await this.#store.plugins.list()) {
      const current = plugin.versions.find(({ id }) => id === plugin.currentVersionId);
      if (!current || current.packageFormat !== null) continue;
      let digest: string;
      try {
        const files = await readPluginSnapshot(`${packages}/${current.digest}`);
        digest = basename(await storePluginSnapshot(packages, files));
      } catch (error) {
        console.warn(`The package of plugin ${plugin.name} could not be stored again`, error);
        continue;
      }
      await this.#store.plugins.upgradePackage({
        pluginId: plugin.id,
        fromVersionId: current.id,
        digest,
        packageFormat: pluginPackageFormat,
      });
    }
  }

  async deliverPluginDataRemovals(runnerId?: RunnerId): Promise<void> {
    for (const pending of await this.#store.plugins.pendingDataRemovals(runnerId))
      await this.#computerApps.removePluginData(pending.runnerId, pending.pluginId);
  }

  async recoverPluginData(): Promise<void> {
    await this.#store.localMcp.abandonServerStreams();
    await this.#store.localMcp.fenceUnconfirmedStarts();
    const directory = `${await realpath(this.#dataDirectory)}/plugins/data`;
    const plugins = await this.#store.plugins.list();
    const retained = new Set(plugins.map((plugin) => plugin.id));
    // Package snapshots and pre-migration name-based data are not orphan plugin state.
    retained.add("packages");
    for (const installation of await this.#store.listInstallations())
      if (installation.id === installation.pluginId) retained.add(installation.name);
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return;
      throw error;
    }
    for (const id of entries) {
      if (retained.has(id)) continue;
      try {
        assertPluginDataId(id);
      } catch {
        continue;
      }
      await removePluginData(directory, id);
    }
  }

  async removePluginData(pluginId: string): Promise<void> {
    await removePluginData(`${await realpath(this.#dataDirectory)}/plugins/data`, pluginId);
    await this.deliverPluginDataRemovals();
  }

  /** Reconcile starts the person requested before this stream attached. */
  computerRunnerAttached(runnerId: RunnerId): void {
    void this.deliverPluginDataRemovals(runnerId).catch((error: unknown) =>
      console.warn("Plugin data removal could not be delivered", error),
    );
    const fence = this.#computerApps.mcpServerFence(runnerId);
    void (fence ? this.#store.localMcp.abandonServerStreams(fence) : Promise.resolve())
      .then(() => this.#store.localMcp.fenceUnconfirmedStarts(runnerId))
      .then(() => this.startRequestedServers((server) => server.runnerId === runnerId))
      .catch((error: unknown) => console.warn("Could not reconcile server starts", error));
  }

  /** Reconciles requested starts on a newly attached computer. */
  startRequestedServers(which: (server: LocalServerRow) => boolean): void {
    void (async () => {
      for (const server of await this.#store.localMcp.list()) {
        if (
          server.runnerId &&
          this.#computerApps.mcpServerFence(server.runnerId) &&
          !server.runtimeOwnerAttemptId &&
          which(server) &&
          server.status === "needs-attention" &&
          server.running &&
          !(await this.#store.localMcp.isStaged(server.id))
        ) {
          await this.discoverServer(server.id).catch((error: unknown) =>
            console.warn("An MCP server could not start on its computer", error),
          );
        }
      }
    })().catch((error: unknown) =>
      console.warn("MCP servers could not start on a computer", error),
    );
  }

  /**
   * Opens a requested server to record its tools. A computer that is offline opens it on
   * reconnect. A concurrent request schedules another pass over the latest stored state.
   */
  async discoverServer(serverId: IntegrationServerId, attemptId?: string | null): Promise<void> {
    if (this.clients.closed) return;
    const running = this.#discoveries.get(serverId);
    if (running) {
      if (attemptId !== undefined && running.attemptId !== attemptId) {
        await running.done.catch(() => undefined);
        return this.discoverServer(serverId, attemptId);
      }
      if (running.attemptId === undefined) running.again = true;
      return running.done;
    }
    const discovery = { again: false, attemptId, done: Promise.resolve() };
    this.#discoveries.set(serverId, discovery);
    discovery.done = this.#discoverRequested(serverId, discovery);
    return discovery.done;
  }

  async #discoverRequested(
    serverId: IntegrationServerId,
    discovery: { again: boolean; attemptId: string | null | undefined },
  ) {
    try {
      do {
        discovery.again = false;
        await this.#discoverOnce(serverId, discovery.attemptId);
      } while (discovery.again && !this.clients.closed);
    } finally {
      this.#discoveries.delete(serverId);
      this.#onConnectionsChanged();
      const server = await this.#store.localMcp.get(serverId);
      if (server) await this.#onSettingsChanged({ installationId: server.installationId });
    }
  }

  async #discoverOnce(
    serverId: IntegrationServerId,
    attemptId: string | null | undefined,
  ): Promise<void> {
    const server = await this.#store.localMcp.get(serverId);
    if (this.clients.closed) return;
    const strict = attemptId !== undefined;
    if (strict && (!server?.running || server.runtimeOwnerAttemptId !== attemptId))
      throw refused("conflict", "The server changed before the start could be confirmed.");
    if (
      !server?.runnerId ||
      server.status === "disabled" ||
      !server.running ||
      server.runtimeStartKey
    ) {
      return;
    }
    const { launchDigest, runnerId } = server;
    // Held with the calls' clients, so whatever lets the server go ends its
    // listing too.
    const key = `${serverId}:listing`;
    const startKey = randomUUID();
    let handedOff = false;
    let fence: ReturnType<ComputerAppHub["mcpServerFence"]>;
    let transport: ComputerMcpTransport | undefined;
    const listing = this.clients.open(key, server.installationId, async (signal) => ({
      client: await this.#connect(
        { id: serverId, transport: { launch: server.launch, runnerId, type: "runner" } },
        signal,
        async () => {
          fence = this.#computerApps.mcpServerFence(runnerId);
          await this.#store.localMcp.beginDiscovery(server, startKey);
          handedOff = true;
        },
        (opened) => {
          transport = opened;
        },
      ),
      computer: null,
      fingerprint: launchDigest,
    }));
    const { signal } = listing.cancel;
    try {
      const tools = await listTools((await listing.client).client);
      if (signal.aborted) return;
      await this.#store.localMcp.recordTools({ launchDigest, serverId, tools, startKey });
    } catch (error) {
      if (signal.aborted && !strict) return;

      const detail =
        error instanceof ComputerMcpSessionError && error.code === "offline" && !strict
          ? `${server.runnerName ?? "Its computer"} is offline; the server starts when it is back.`
          : safeMessage(error, safeMessageOptions);
      let unknown =
        handedOff &&
        (!(error instanceof ComputerMcpSessionError) || error.code === "outcome-unknown");
      if (
        handedOff &&
        fence &&
        transport &&
        (answeredMcpError(error) || error instanceof McpToolCatalogError)
      ) {
        unknown =
          !(await transport.confirmClosed()) ||
          this.#computerApps.mcpServerFence(runnerId)?.runnerConnectionId !==
            fence.runnerConnectionId;
      }
      await this.#store.localMcp.recordFailure({
        detail: unknown ? "The previous server start is unconfirmed." : detail,
        launchDigest,
        serverId,
        stop: strict || handedOff,
        failedLaunch: handedOff && !unknown,
        ...(handedOff ? { startKey, unknown } : {}),
        ...(server.runtimeOwnerAttemptId && !unknown
          ? { failedAttemptId: server.runtimeOwnerAttemptId }
          : {}),
      });
      if (unknown)
        throw new OpensteerError({
          code: "conflict",
          reason: "outcome_unknown",
          message: "The computer did not confirm the plugin server started.",
        });
      if (strict) {
        const failure = error instanceof OpensteerError ? error : refused("conflict", detail);
        throw handedOff ? confirmedCommandFailure(failure) : raisedBeforeEffect(failure);
      }
    } finally {
      this.clients.letGo(key, listing);
    }
  }

  /**
   * A tool of an MCP server one computer runs. What went wrong is said the
   * way a computer app says it — which computer, and whether a change may
   * already have happened — because a lost answer to a write is not a
   * failure a caller may simply retry.
   */
  async callTool(
    callable: CallableIntegrationTool,
    args: Readonly<Record<string, unknown>>,
    caller:
      | ToolCaller
      | (Pick<ToolCaller, "authorize" | "authorizeAtHandoff" | "elicit"> & {
          readonly kind: "person";
          readonly run: null;
          readonly agentBindingId?: never;
          readonly threadId?: never;
          readonly recordOwnerHandoff?: NonNullable<ToolCaller["authorizeAtHandoff"]>;
        }),
    signal?: AbortSignal,
  ): Promise<LocalToolResponse> {
    const server = await this.#store.localMcp.get(callable.server.id);
    let responseRedactor = createCredentialResponseRedactor([]);
    const refusal = (
      text: string,
      code: Blocked["code"] = "unavailable",
      next = "Continue without this tool and tell the person what the message says.",
    ): LocalToolResponse => {
      const message = responseRedactor.redactText(text).slice(0, 2_000);
      return {
        ...sanitizeToolResult(
          { content: [{ text: message, type: "text" as const }], isError: true },
          responseRedactor,
        ),
        [localToolBlocked]: { code, message, next },
      };
    };
    let upstream: UpstreamClient;
    try {
      upstream = await this.#client(callable);
    } catch (error) {
      const blocked =
        deviceAccessBlocked(error) ?? (server ? localServerStatus(server).blocked : undefined);
      return blocked
        ? refusal(blocked.message, blocked.code, blocked.next)
        : refusal(await this.#refusal(callable, server, error));
    }
    let release: () => void;
    try {
      release = await this.inputRequests.turn(upstream.client, signal);
    } catch {
      return refusal("The call was cancelled before it started.");
    }
    const call = this.inputRequests.start(
      upstream.client,
      callable,
      caller,
      signal,
      server?.runnerName ?? "its computer",
    );
    let admissionError: Error | undefined;
    const assertCallable = async (store: Pick<IntegrationGrantStore, "listCallableTools">) => {
      const current = (
        await store.listCallableTools({
          ownerUserId: UserIdSchema.parse(callable.grant.ownerUserId),
          ...(caller.agentBindingId
            ? { agentBindingId: caller.agentBindingId }
            : { kind: "person" }),
        })
      ).find(
        (candidate) =>
          candidate.grant.id === callable.grant.id &&
          candidate.tool.id === callable.tool.id &&
          candidate.tool.schemaDigest === callable.tool.schemaDigest &&
          JSON.stringify(candidate.server.transport) === JSON.stringify(callable.server.transport),
      );
      if (!current)
        throw refused(
          "forbidden",
          "Local tool authority changed while the call was queued; the call was not sent.",
        );
    };
    const denyAdmission = (error: unknown): never => {
      admissionError =
        error instanceof Error
          ? error
          : new Error("Local tool authority changed; the call was not sent.");
      throw admissionError;
    };
    const recordOwnerHandoff =
      "recordOwnerHandoff" in caller ? caller.recordOwnerHandoff : undefined;
    const handoff = async (send: () => Promise<void>) => {
      let sending: Promise<void> | undefined;
      let ownerHandedOff = false;
      try {
        call.signal.throwIfAborted();
        await caller.authorize?.();
        await this.#store.withToolDispatch(async (transaction, grants) => {
          await assertCallable(grants);
          await caller.authorizeAtHandoff?.(transaction);
          call.signal.throwIfAborted();
          if (recordOwnerHandoff) return recordOwnerHandoff(transaction);
          // Start the wire submission under the authority fence. Its transport
          // acknowledgement and the server's work are outside that fence.
          sending = send();
          void sending.catch(() => undefined);
        });
        if (recordOwnerHandoff) {
          ownerHandedOff = true;
          sending = send();
        }
      } catch (error) {
        if (!sending && !ownerHandedOff) denyAdmission(error);
        throw error;
      }
      await sending;
    };
    if (upstream.computer) upstream.computer.handoffToolCall = handoff;
    try {
      if (!upstream.computer) {
        try {
          call.signal.throwIfAborted();
          await assertCallable(this.#store);
          await caller.authorize?.();
          call.signal.throwIfAborted();
          if (recordOwnerHandoff)
            await this.#store.withToolDispatch(async (transaction, grants) => {
              await assertCallable(grants);
              await recordOwnerHandoff(transaction);
            });
        } catch (error) {
          denyAdmission(error);
        }
      }
      const result = await upstream.client.callTool(
        { arguments: { ...args }, name: callable.tool.name },
        undefined,
        {
          maxTotalTimeout: serverInputTimeoutMs,
          signal: call.signal,
          timeout: serverInputTimeoutMs,
        },
      );
      return sanitizeToolResult(result, call.redactor());
    } catch (error) {
      responseRedactor = call.redactor();
      const blocked = deviceAccessBlocked(error);
      if (blocked) return refusal(blocked.message, blocked.code, blocked.next);
      if (admissionError)
        return refusal(
          "Local tool authority changed or the call was cancelled while queued; the call was not sent.",
          "access_denied",
          "Do not retry until access is restored.",
        );
      if (answeredMcpError(error)) {
        // The server answered, with an error: nothing about it is uncertain.
        return refusal(
          responseRedactor
            .redactText(
              `${callable.installation.title} could not complete ${callable.tool.title}: ${error.message}`,
            )
            .slice(0, 2_000),
        );
      }
      if (call.timedOut || !call.signal.aborted) upstream.letGo();
      const computer = server?.runnerName ?? "Its computer";
      const closed = upstream.computer?.closeError ?? null;
      if (recordOwnerHandoff || integrationToolEffect(callable.tool.annotations) === "write") {
        return refusal(
          `${computer} did not confirm this${
            closed?.code === "too-large" ? ": its answer was too large to carry" : ""
          }. Check whether it happened before trying again.`,
          "outcome_unknown",
          "Check current state before repeating the write.",
        );
      }
      return refusal(
        closed?.code === "too-large"
          ? `${callable.installation.title}'s answer was too large to carry from ${computer}; ask for less.`
          : `${computer} did not answer. Try again.`,
      );
    } finally {
      if (upstream.computer?.handoffToolCall === handoff)
        upstream.computer.handoffToolCall = undefined;
      await this.inputRequests.finish(upstream.client, call);
      release();
    }
  }

  /** Why a computer did not start a server's session, as a caller reads it. */
  async #refusal(
    callable: CallableIntegrationTool,
    server: Awaited<ReturnType<IntegrationPlatformStore["localMcp"]["get"]>>,
    error: unknown,
  ): Promise<string> {
    const title = callable.installation.title;
    if (!server) return `${title} was removed or changed; find its tools again.`;
    if (!server.runnerId || !server.runnerName) {
      return `${title} has no computer to run on. Publish it again with opensteer_plugin_publish, choosing one.`;
    }
    if (!(error instanceof ComputerMcpSessionError)) {
      return `${title} did not start on ${server.runnerName}: ${safeMessage(error, safeMessageOptions)}`;
    }
    switch (error.code) {
      case "offline":
        return computerAppTransportUnavailableDetail(
          title,
          server.runnerName,
          this.#isRunnerConnected(server.runnerId),
        );
      case "unapproved":
      case "outcome-unknown":
      case "failed":
      case "too-large":
        return `${title} did not start on ${server.runnerName}: ${error.message}`;
    }
  }

  /**
   * What an inventory says about a server a computer runs: nothing while that
   * computer is there, otherwise why its tools are unavailable.
   */
  async availability(
    runnerId: RunnerId,
    title: string,
    computerName: () => Promise<string>,
  ): Promise<string | null> {
    // A server a computer runs is there exactly while that computer is.
    if (this.#computerApps.attached(runnerId)) return null;
    return computerAppTransportUnavailableDetail(
      title,
      await computerName(),
      this.#isRunnerConnected(runnerId),
    );
  }

  #client(callable: CallableIntegrationTool): Promise<UpstreamClient> {
    return this.clients.client(callable, (signal) => this.#connect(callable.server, signal));
  }

  /**
   * Refuses to open a server on a computer unless it is still installed there,
   * still requested with the same launch.
   */
  async #assertServerCurrent(
    serverId: IntegrationServerId,
    transport: { readonly launch: LocalMcpLaunch; readonly runnerId: RunnerId },
    deviceId?: DeviceId,
  ): Promise<LocalServerRow & { readonly deviceId: DeviceId }> {
    const current = await this.#store.localMcp.get(serverId);
    if (
      !current ||
      current.status === "disabled" ||
      current.runnerId !== transport.runnerId ||
      current.deviceId === null ||
      (deviceId !== undefined && current.deviceId !== deviceId) ||
      current.launchDigest !== localMcpLaunchDigest(transport.launch) ||
      !current.running
    ) {
      throw refused("conflict", "It was removed or changed as this started; find its tools again.");
    }
    return { ...current, deviceId: current.deviceId };
  }

  /**
   * An MCP client for a server one computer runs: the session is carried to
   * that computer, which starts the program or reaches its own loopback.
   */
  async #connect(
    server: Pick<IntegrationServer, "id" | "transport">,
    signal?: AbortSignal,
    beforeOpen?: () => Promise<void>,
    onTransport?: (transport: ComputerMcpTransport) => void,
  ): Promise<Client> {
    const { transport } = server;
    const client = new ToolMcpClient(
      { name: "opensteer-integration-host", version: "1.0.0" },
      transport.type === "runner" ? { capabilities: { elicitation: { form: {} } } } : {},
    );
    if (transport.type !== "runner") {
      throw new Error("Only a server a computer runs opens through that computer");
    }
    this.inputRequests.register(client);
    if (!transport.runnerId) {
      throw refused(
        "conflict",
        "No computer runs this MCP server; publish it again with opensteer_plugin_publish, choosing one.",
      );
    }
    // Every open is held in the pool before it gets here, so a removal or
    // change either finds it and ends it or is read here first: nothing
    // starts on the computer for a server as it no longer is.
    const current = await this.#assertServerCurrent(server.id, {
      launch: transport.launch,
      runnerId: transport.runnerId,
    });
    const { deviceId, runtimeOwnerAttemptId: attemptId } = current;
    const owner = attemptId ? await this.#store.localMcp.connectionServerOwner(attemptId) : null;
    if (attemptId && (!owner || owner.terminalEvidenceAt))
      throw refused("conflict", "This server start is no longer active.");
    // Read after that check: changing them ends every session this opens.
    const secrets = await this.secrets.values(
      server.id,
      transport.launch,
      await this.#store.localMcp.secrets(server.id, transport.runnerId),
    );
    signal?.throwIfAborted();
    const computer = new ComputerMcpTransport(this.#computerApps, {
      authorize: async () => {
        const latest = await this.#assertServerCurrent(
          server.id,
          {
            launch: transport.launch,
            runnerId: transport.runnerId!,
          },
          deviceId,
        );
        if (latest.runtimeOwnerAttemptId !== attemptId)
          throw refused("conflict", "The server changed before opening.");
      },
      beforeHandoff: owner
        ? async () => {
            await this.#store.localMcp.admitConnectionServerOpen(server.id, owner.id);
            await beforeOpen?.();
          }
        : beforeOpen,
      owner: owner ?? undefined,
      deviceId,
      launch: transport.launch,
      runnerId: transport.runnerId,
      secrets,
      serverId: server.id,
    });
    onTransport?.(computer);
    return connectMcpClient(client, computer, signal, (error) => {
      this.inputRequests.forget(client);
      // The computer's own reason says more than the SDK's "Connection closed".
      return computer.closeError ?? error;
    });
  }

  /**
   * The computer an install asks for. An agent's update stays on the plugin's
   * computer while it is enrolled, not the computer of the Run that updated it;
   * a person's names one or keeps it.
   */
  async updateComputer(
    input: { readonly runnerId?: RunnerId | undefined; readonly threadId?: unknown },
    previousServers: readonly { readonly runnerId: RunnerId | null; readonly status: string }[],
  ): Promise<RunnerId | undefined> {
    // A removed server keeps the computer it last ran on; a current one says where the plugin is.
    const previous =
      (
        previousServers.find((s) => s.runnerId && s.status !== "disabled") ??
        previousServers.find((s) => s.runnerId)
      )?.runnerId ?? null;
    const kept =
      previous !== null && (await this.#store.localMcp.computerName(previous)) !== null
        ? previous
        : undefined;
    return input.threadId ? (kept ?? input.runnerId) : (input.runnerId ?? kept);
  }

  /** The computer a plugin's own servers run on: the one named, or the Main one. */
  async pluginComputer(runnerId: RunnerId | undefined): Promise<RunnerId> {
    const chosen = runnerId ?? (await this.#store.localMcp.mainComputer());
    if (!chosen) {
      throw new OpensteerError({
        code: "bad_request",
        message:
          "This plugin runs its servers on a computer. Choose the computer that runs them: this Deployment has no Main computer.",
      });
    }
    if ((await this.#store.localMcp.computerName(chosen)) === null) {
      throw new OpensteerError({
        code: "not_found",
        message: "That computer is not part of this Deployment.",
      });
    }
    await this.#store.requireSelfDeviceId(chosen);
    if ((await this.#store.computerAppRunner(chosen))?.deviceProfile === "iphone")
      throw new OpensteerError({
        code: "forbidden",
        message: "Local servers can't run on an iPhone.",
      });
    return chosen;
  }

  /**
   * What an update keeps of a server a computer runs: the secrets the new launch still declares.
   * The previous launch ends before discovery opens the new server.
   */
  retainedServer(
    ...[existing, discovered]: Parameters<NonNullable<InstallIntegrationInput["retainedServer"]>>
  ): ReturnType<NonNullable<InstallIntegrationInput["retainedServer"]>> {
    return existing.transport.type === "runner" && discovered.transport.type === "runner"
      ? { secrets: this.secrets.prune(existing.id, discovered.transport.launch) }
      : null;
  }

  endRun(runId: RunId, generation?: number): void {
    this.inputRequests.endRun(runId, generation);
  }

  async close(): Promise<void> {
    await this.inputRequests.close();
    await this.clients.close();
  }
}

function computerLaunch(server: LocalServerPackageServer): LocalMcpLaunch {
  return server.type === "stdio"
    ? {
        args: [...server.args],
        command: server.command,
        cwd: server.cwd,
        env: { ...server.env },
        ...(server.secrets ? { secrets: server.secrets.map((secret) => ({ ...secret })) } : {}),
        type: "stdio",
      }
    : { headers: { ...server.headers }, type: "streamable-http", url: server.url };
}

function portableComputerLaunch(server: LocalServerPackageServer): LocalMcpLaunch {
  const launch = computerLaunch(server);
  if (launch.type !== "stdio") return launch;
  const root = launch.env.PLUGIN_ROOT!;
  const data = launch.env.PLUGIN_DATA!;
  const portable = (value: string) =>
    value.replaceAll(root, "${PLUGIN_ROOT}").replaceAll(data, "${PLUGIN_DATA}");
  return {
    ...launch,
    command: portable(launch.command),
    cwd: portable(launch.cwd),
    args: launch.args.map(portable),
    env: Object.fromEntries(Object.entries(launch.env).map(([k, v]) => [k, portable(v)])),
  };
}

/** A plugin server pinned to its computer, waiting for that computer's approval. */
export function pendingLocalServer(
  server: LocalServerPackageServer,
  runnerId: RunnerId,
  packageDigest: string,
  pluginId: string,
): PendingLocalServer {
  return {
    authorizationRequired: false,
    catalog: null,
    connectionRequirement: { kind: "none" },
    id: createIntegrationId("server"),
    name: server.name,
    status: "needs-attention",
    statusDetail: "Waiting to start on the computer that runs it.",
    transport: IntegrationServerTransportSchema.parse({
      launch: { ...portableComputerLaunch(server), packageDigest, pluginId },
      runnerId,
      type: "runner",
    }),
  };
}
