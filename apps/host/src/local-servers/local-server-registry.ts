import { localNamespace, slugify } from "../plugins/provider-names.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pluginPackageFormat, snapshotLocalServerPackage } from "@opensteer/agent-plugins";
import { z } from "zod";
import {
  DeviceIdSchema,
  OpensteerError,
  isRaisedBeforeEffect,
  raisedBeforeEffect,
  refused,
  type DeviceId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { fingerprint } from "../mcp/operations.js";
import {
  AgentConnectionStore,
  PluginRegistryStore,
  admitExecution,
  commandNotFoundMessage,
  type AdministrationCommandIdentity,
  type AuthoritySubject,
  type DatabaseSchema,
  type IntegrationPlatformStore,
  type PluginBindingRequest,
  type PluginStaticPages,
} from "@opensteer/database";
import type { CommandAuthority } from "../commands/dispatch.js";
import { confirmedCommandFailure, isConfirmedCommandFailure } from "../commands/command-effect.js";
import type { Command } from "@opensteer/protocol/command-table";
import { type Kysely } from "kysely";
import {
  createIntegrationId,
  pluginDeviceFromManifest,
  type IntegrationInstallation,
  type IntegrationInstallationId,
  type IntegrationServerId,
} from "@opensteer/integration-core";
import type { DeviceService } from "../devices/device-service.js";
import type { AgentHomeFiles } from "../threads/agent-home-files.js";
import { withFolderPluginPackage } from "./folder-plugin-package.js";
import {
  localServerStatus,
  pendingLocalServer,
  type LocalServerService,
} from "./local-server-service.js";

/** A registration's receipt: the server as it was registered, and what to fix about it. */
const registrationResult = z.object({
  server: z.object({
    name: z.string(),
    pluginId: z.string(),
    path: z.string(),
    computer: z.string().nullable(),
    computerId: DeviceIdSchema.nullable(),
    kind: z.enum(["program", "loopback"]),
    state: z.enum(["approved", "waiting", "declined", "unavailable"]),
    detail: z.string().optional(),
    device: z.object({ name: z.string(), kind: z.string() }).optional(),
  }),
  issues: z.array(z.string()),
  next: z.string(),
});

interface ServerPublication {
  readonly command: Command;
  readonly authority?: CommandAuthority | undefined;
  readonly approval?:
    | {
        readonly subject: AuthoritySubject;
        readonly readmit: (transaction: Kysely<DatabaseSchema>) => Promise<void>;
      }
    | undefined;
  readonly pages?: PluginStaticPages | undefined;
  readonly binding?: PluginBindingRequest | undefined;
  readonly expectedPackageId?: string | undefined;
  readonly componentPackageId?: string | undefined;
  /**
   * The plugin's display name, as the publisher gave it. Its package takes a slug of it, unique
   * among the owner's packages, or keeps the one it was first published under.
   */
  readonly title?: string | undefined;
}

export interface LocalServerRegistration {
  readonly name: string;
  readonly description?: string | undefined;
  readonly computerId?: DeviceId | undefined;
  readonly launch?:
    | {
        readonly command: string;
        readonly args?: readonly string[] | undefined;
        readonly env?: Readonly<Record<string, string>> | undefined;
        readonly cwd?: string | undefined;
        readonly secrets?:
          readonly { name: string; title: string; description?: string | undefined }[] | undefined;
      }
    | undefined;
  readonly url?: string | undefined;
  readonly folder?: string | undefined;
  readonly device?: { readonly name: string; readonly kind: string } | undefined;
}

/**
 * Local servers registered directly by a name, a computer and a launch or loopback URL. A
 * registration is stored as the plugin record local servers already use (one server, an optional
 * package snapshot by digest). Secrets and data stay with the installation.
 */
export class LocalServerRegistry {
  readonly #options: {
    readonly store: IntegrationPlatformStore;
    readonly dataDirectory: string;
    readonly devices: Pick<DeviceService, "endSessionsForRemovedApps" | "withDeviceAdmissions">;
    readonly localServers: Pick<
      LocalServerService,
      | "clients"
      | "admitComputer"
      | "admitPluginSource"
      | "fenceUnsentStart"
      | "pluginComputer"
      | "removePluginData"
      | "requestState"
      | "stopForRemoval"
      | "prepareServerStart"
      | "retireServerSessions"
      | "discoverServer"
      | "retainedServer"
      | "startRequestedServers"
      | "updateComputer"
    >;
    readonly files: () => Promise<Pick<AgentHomeFiles, "list" | "download">>;
    readonly onConnectionsChanged: () => void;
    readonly onProviderRemoved?: (owner: UserId, provider: string) => Promise<void>;
    readonly onSettingsChanged: (input: { installationId?: string }) => Promise<void>;
  };
  constructor(options: LocalServerRegistry["options"]) {
    this.#options = options;
  }
  get options() {
    return this.#options;
  }

  async add(
    actor: {
      readonly userId: UserId;
      readonly threadId?: ThreadId;
      readonly subject?: AuthoritySubject;
    },
    input: LocalServerRegistration,
    requestId: string,
    authorize?: () => Promise<void>,
    publication?: ServerPublication,
  ) {
    const store = this.#options.store;
    const administration = {
      ...serverAdministration(actor.userId, requestId, "local-server.add", input),
      output: (result: unknown) => (result as { registration: unknown }).registration,
    };
    const replay = await store.replayAdministration(administration);
    if (replay) return registrationResult.parse(replay.output);
    const runnerId = input.computerId
      ? await this.#options.store.getDeviceSelfRunnerId(input.computerId)
      : undefined;
    if (runnerId === null)
      throw raisedBeforeEffect(
        refused(
          "bad_request",
          "Local servers need a computer with its own Runner. A screen-only Device cannot run a server.",
        ),
      );
    const install = (directory: string) =>
      this.installPackage({
        actorUserId: actor.userId,
        administration,
        authorize,
        directory,
        registration: input,
        threadId: actor.threadId,
        subject: actor.subject,
        publication,
        requestId,
        runnerId,
      });
    let result: Awaited<ReturnType<typeof install>>;
    if (input.folder) {
      const source = await this.#options.localServers.admitPluginSource(
        actor.userId,
        publication?.authority?.subject ??
          publication?.approval?.subject ??
          actor.subject ?? { kind: "person" },
      );
      if (source.answer === "not_found")
        throw raisedBeforeEffect(refused("not_found", commandNotFoundMessage));
      if (source.answer === "ask" && !publication?.approval)
        throw raisedBeforeEffect(refused("forbidden", "This needs the person in Opensteer."));
      let installing = false;
      result = await withFolderPluginPackage({
        directory: input.folder,
        files: await this.#options.files(),
        install: (directory) => {
          installing = true;
          return install(directory);
        },
      }).catch((error: unknown) => {
        if (!installing && error instanceof Error) throw raisedBeforeEffect(error);
        throw error;
      });
    } else {
      const directory = await mkdtemp(join(tmpdir(), "opensteer-local-server-"));
      try {
        result = await install(directory);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    if (!result.registration) throw new Error("Local server registration receipt is missing");
    return result.registration;
  }

  /** `visible` scopes the servers before anything about them is projected. */
  async list(
    owner: UserId,
    store = this.#options.store,
    visible: (serverId: string) => boolean = () => true,
  ) {
    const [plugins, servers, installations] = await Promise.all([
      store.plugins.list(),
      store.localMcp.list(),
      store.listInstallations(),
    ]);
    return plugins
      .filter((plugin) => plugin.installedBy === owner)
      .flatMap((plugin) => {
        const installation = installations.find(({ pluginId }) => pluginId === plugin.id);
        const device = pluginDeviceFromManifest(installation?.manifest);
        return servers
          .filter(({ id, installationId }) => installationId === installation?.id && visible(id))
          .map((server) => {
            const { state, detail } = localServerStatus(server);
            return {
              name: plugin.name,
              pluginId: plugin.id,
              path: toolsPath(localNamespace(slugify(plugin.name), `app_server_${server.id}`)),
              computer: server.runnerName,
              computerId: server.deviceId,
              kind: server.launch.type === "stdio" ? ("program" as const) : ("loopback" as const),
              state,
              ...(detail ? { detail } : {}),
              ...(device ? { device } : {}),
            };
          });
      });
  }

  async remove(
    actor: { readonly userId: UserId },
    name: string,
    requestId: string,
    authorize?: () => Promise<void>,
  ) {
    const store = this.#options.store;
    const administration = serverAdministration(actor.userId, requestId, "local-server.remove", {
      name,
    });
    const replay = await store.replayAdministration(administration);
    if (replay) return { ok: true as const };
    const plugin = (await store.plugins.list()).find(
      (candidate) => candidate.name === name && candidate.installedBy === actor.userId,
    );
    if (!plugin && (await store.replayAdministration(administration))) return { ok: true as const };
    if (!plugin)
      throw new OpensteerError({
        code: "not_found",
        message: `No local server is named ${name}.`,
        next: "Use opensteer_plugin_list for the installed plugins.",
      });
    await this.removePlugin(actor, plugin.id, requestId, administration, authorize);
    return { ok: true as const };
  }

  /** Removes a registered server's plugin record with its installation, grants and data. */
  async removePlugin(
    actor: { readonly userId: UserId },
    pluginId: string,
    requestId: string,
    administration?: AdministrationCommandIdentity,
    authorize?: () => Promise<void>,
  ) {
    const store = this.#options.store;
    if (administration && (await store.replayAdministration(administration))) return;
    const installations = await store.installationsForPlugin(pluginId);
    const devices = (
      await Promise.all(installations.map(({ id }) => this.#installationDevices(id)))
    ).flat();
    const removed = await this.#options.devices.withDeviceAdmissions(devices, async () => {
      await store.plugins.assertCanRemove(pluginId, actor);
      await authorize?.();
      for (const { id } of installations) {
        for (const server of await store.localMcp.list(id)) {
          if (server.runnerId)
            await this.#options.localServers.stopForRemoval(actor.userId, server.id);
        }
      }
      const { result, applied } = await store.administer(administration, async (scoped) => {
        await scoped.plugins.assertCanRemove(pluginId, actor);
        await authorize?.();
        const changes = [];
        for (const installation of installations)
          changes.push(
            await scoped.uninstall({
              installationId: installation.id,
              actorUserId: actor.userId,
              requestId,
            }),
          );
        await scoped.plugins.remove(pluginId);
        return { pluginId, changes };
      });
      if (!applied) return;
      for (const change of result.changes)
        await this.#options.devices.endSessionsForRemovedApps(change.removedApps);
      return result.changes;
    });
    if (!removed) return;
    for (const change of removed) await this.#notifyUninstalled(actor.userId, change);
    await this.#options.localServers.removePluginData(pluginId);
  }

  async removePublishedServer(
    actor: { readonly userId: UserId },
    backend: {
      readonly packageId: string | null;
      readonly serverId: IntegrationServerId;
    },
    requestId: string,
  ) {
    const { store, localServers } = this.#options;
    const server = await store.localMcp.get(backend.serverId);
    if (!server) throw refused("not_found", commandNotFoundMessage);
    if (
      backend.packageId &&
      (await store.localMcp.list(server.installationId)).every(({ id }) => id === server.id)
    ) {
      await this.removePlugin(actor, backend.packageId, requestId);
      return;
    }
    await localServers.stopForRemoval(actor.userId, server.id);
    await store.localMcp.removeStoppedServer(actor.userId, server.id);
    await this.#options.onProviderRemoved?.(actor.userId, `app_server_${server.id}`);
    this.#options.onConnectionsChanged();
    await this.#options.onSettingsChanged({ installationId: server.installationId });
  }

  /**
   * Installs or updates a package and records its admitted server start before opening it.
   */
  async installPackage(input: {
    readonly actorUserId: UserId;
    readonly administration?: AdministrationCommandIdentity;
    readonly authorize?: (() => Promise<void>) | undefined;
    readonly directory: string;
    readonly registration: LocalServerRegistration;
    readonly threadId?: ThreadId | undefined;
    readonly subject?: AuthoritySubject | undefined;
    readonly publication?: ServerPublication | undefined;
    readonly requestId: string;
    readonly runnerId: RunnerId | undefined;
  }): Promise<{
    readonly installation: IntegrationInstallation;
    readonly issues: readonly unknown[];
    readonly registration?: ReturnType<typeof registrationResult.parse> | undefined;
  }> {
    const { store, localServers } = this.#options;
    const owned = (await store.plugins.list()).filter(
      ({ installedBy }) => installedBy === input.actorUserId,
    );
    const expectedPackageId = input.publication?.expectedPackageId;
    const title = input.publication?.title;
    const name =
      title === undefined
        ? input.registration.name
        : expectedPackageId === undefined
          ? availablePackageName(
              slugify(title),
              owned.map((plugin) => plugin.name),
            )
          : (owned.find(({ id }) => id === expectedPackageId)?.name ?? "");
    const currentPlugin = owned.find((p) => p.name === name);
    if (expectedPackageId !== undefined && currentPlugin?.id !== expectedPackageId)
      throw raisedBeforeEffect(refused("not_found", commandNotFoundMessage));
    const componentPackageId = input.publication?.componentPackageId;
    if (componentPackageId && currentPlugin && currentPlugin.id !== componentPackageId)
      throw raisedBeforeEffect(refused("not_found", commandNotFoundMessage));
    const setupThreadId = input.threadId
      ? await store.plugins.setupThread(input.threadId)
      : undefined;
    const updating = currentPlugin !== undefined;
    // A first registration's id is chosen here; if another of the same name commits first, the
    // database keeps that one and this registration is refused inside its transaction.
    const pluginId = currentPlugin?.id ?? componentPackageId ?? createIntegrationId("installation");
    const previous = updating ? (await store.installationsForPlugin(pluginId))[0] : undefined;
    const {
      computerId: _computer,
      folder: _folder,
      ...registration
    } = {
      ...input.registration,
      name,
    };
    const plugin = await snapshotLocalServerPackage({
      registration,
      pluginId,
      dataDirectory: `${this.#options.dataDirectory}/plugins/data`,
      directory: input.directory,
    }).catch((error: unknown) => {
      if (error instanceof Error) throw raisedBeforeEffect(refused("bad_request", error.message));
      throw error;
    });
    if (plugin.manifest.name === "opensteer")
      throw raisedBeforeEffect(refused("bad_request", "The plugin name opensteer is reserved"));
    const previousServers = previous
      ? (await store.localMcp.list()).filter((s) => s.installationId === previous.id)
      : [];
    if (expectedPackageId && previousServers.length !== 1)
      throw raisedBeforeEffect(refused("not_found", commandNotFoundMessage));
    const runnerId =
      plugin.servers.length > 0
        ? await localServers
            .pluginComputer(await localServers.updateComputer(input, previousServers))
            .catch((error: unknown) => {
              throw error instanceof Error ? raisedBeforeEffect(error) : error;
            })
        : null;
    const publication = input.publication;
    const startAuthority = publication?.authority
      ? { authority: publication.authority, command: publication.command }
      : publication?.approval
        ? { ...publication.approval, command: publication.command }
        : undefined;
    const runnerStart =
      startAuthority && runnerId
        ? localServers.prepareServerStart(input.actorUserId, runnerId, startAuthority)
        : undefined;
    let originConnectionId: string | undefined;
    const admitPlacement = async (transaction: Kysely<DatabaseSchema>) => {
      if (runnerId === null) return;
      if (runnerStart) {
        const execution = await runnerStart?.readmit(transaction);
        originConnectionId = execution?.agentConnection?.agentConnectionId;
        return;
      }
      const execution = await admitExecution(transaction, {
        ownerUserId: input.actorUserId,
        subject: input.subject ?? { kind: "person" },
      });
      const admission = await localServers.admitComputer(transaction, execution, runnerId);
      if (admission.answer === "not_found") throw refused("not_found", commandNotFoundMessage);
      if (admission.answer === "ask" || execution.agentConnection)
        throw new OpensteerError({
          code: "conflict",
          reason: "asks-person",
          message: "This needs the person in Opensteer.",
        });
    };
    const unchanged =
      !input.publication &&
      previous &&
      currentPlugin?.versions.find((v) => v.id === currentPlugin.currentVersionId)?.digest ===
        basename(plugin.root) &&
      previousServers
        .filter((s) => plugin.servers.some((next) => next.name === s.name))
        .every((s) => s.runnerId === runnerId && s.running)
        ? previous
        : undefined;
    const servers =
      runnerId === null
        ? []
        : plugin.servers.map((server) =>
            pendingLocalServer(server, runnerId, basename(plugin.root), pluginId),
          );
    const version = {
      ...(setupThreadId !== undefined ? { setupThreadId } : {}),
      digest: basename(plugin.root),
      packageFormat: pluginPackageFormat,
      ...(input.publication?.pages ? { pages: input.publication.pages } : {}),
      manifest: {
        ...plugin.manifest,
        skills: plugin.skills.map(({ name, description, digest }) => ({
          name,
          description,
          digest,
        })),
      },
    };
    const persist = async (scoped: IntegrationPlatformStore) => {
      let applyBinding: (() => Promise<void>) | undefined;
      const mutation = unchanged
        ? await (async () => {
            if (setupThreadId !== undefined) {
              await input.authorize?.();
              await scoped.plugins.recordSetupThread(pluginId, setupThreadId);
            }
            return { installation: unchanged, retiredSessions: [] };
          })()
        : await scoped.install({
            beforeInstall: async (transaction) => {
              const registry = new PluginRegistryStore(transaction);
              const existing =
                !publication && updating
                  ? await registry.packageServer(input.actorUserId, pluginId)
                  : undefined;
              const binding =
                publication?.binding ??
                (existing
                  ? {
                      userId: input.actorUserId,
                      subject: { kind: "person" } as const,
                      originConnectionId: null,
                      pluginId: existing.id,
                    }
                  : undefined);
              if (binding) {
                const bind = await new AgentConnectionStore(transaction).preparePluginBindingCommit(
                  transaction,
                  binding,
                );
                if (bind)
                  applyBinding = async () => {
                    const plugin = await registry.packageServer(input.actorUserId, pluginId);
                    if (!plugin?.activeVersion) throw refused("not_found", commandNotFoundMessage);
                    await bind(plugin.id, plugin.activeVersion);
                  };
              }
              await input.authorize?.();
              await admitPlacement(transaction);
              if (updating)
                await scoped.plugins.update(
                  { pluginId, source: { directory: input.directory }, ...version },
                  transaction,
                );
              else
                await scoped.plugins.install(
                  {
                    id: pluginId,
                    name: plugin.manifest.name,
                    actorUserId: input.actorUserId,
                    originConnectionId,
                    source: { directory: input.directory },
                    ...version,
                  },
                  transaction,
                );
            },
            startRunnerServers: true,
            ...(runnerStart ? { runnerStart } : {}),
            retainedServer: (existing, discovered) =>
              localServers.retainedServer(existing, discovered),
            actorUserId: input.actorUserId,
            installation: {
              pluginId,
              description: plugin.manifest.description ?? "",
              id: previous?.id ?? createIntegrationId("installation"),
              manifest: plugin.manifest,
              name: `plugin-${pluginId.replaceAll("_", "-")}`,
              provenance: {
                snapshotDigest: basename(plugin.root),
                standard: "agent-plugins/1.0.0",
              },
              sourceKind: "plugin",
              // A server waiting for its computer's approval is not broken.
              status: servers.length > 0 || plugin.skills.length > 0 ? "active" : "needs-attention",
              title:
                pluginDeviceFromManifest(plugin.manifest)?.name ??
                title ??
                previous?.title ??
                plugin.manifest.name,
              trust: "administrator-approved",
              version: null,
            },
            requestId: input.requestId,
            servers,
          });
      await applyBinding?.();
      const registration = input.administration
        ? await this.#registrationResult(
            scoped,
            input.actorUserId,
            pluginId,
            name,
            plugin.issues,
            !unchanged && runnerId !== null,
          )
        : undefined;
      return { ...mutation, registration };
    };
    const { result: mutation, applied } = await (
      input.administration
        ? store.administer(input.administration, persist)
        : persist(store).then((result) => ({ result, applied: true }))
    ).catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
    if (applied && (!unchanged || setupThreadId !== undefined)) {
      if (!unchanged) {
        try {
          for (const server of mutation.retiredSessions)
            await localServers.retireServerSessions(server);
          await this.#options.onSettingsChanged({ installationId: mutation.installation.id });
          localServers.clients.invalidateInstallation(mutation.installation.id);
        } catch {
          for (const active of await store.localMcp.list(mutation.installation.id)) {
            if (active.runtimeRequested) await localServers.fenceUnsentStart(active);
          }
          throw new OpensteerError({
            code: "conflict",
            message: "The previous server did not confirm it stopped.",
            reason: "outcome_unknown",
          });
        }
      }
      if (runnerId !== null) {
        if (runnerStart || input.publication) {
          const attemptId = runnerStart?.attemptId() ?? null;
          const active = (await store.localMcp.list(mutation.installation.id)).find(
            (server) => server.runtimeRequested && server.runtimeOwnerAttemptId === attemptId,
          );
          if (!active)
            throw refused("conflict", "The server changed before the start could be confirmed.");
          try {
            await localServers.discoverServer(active.id, active.runtimeOwnerAttemptId);
          } catch (error) {
            if (
              updating ||
              !(error instanceof OpensteerError) ||
              error.reason === "server-secret-required" ||
              !(isRaisedBeforeEffect(error) || isConfirmedCommandFailure(error))
            )
              throw error;
            try {
              await this.removePublishedServer(
                { userId: input.actorUserId },
                { packageId: pluginId, serverId: active.id },
                `${input.requestId}:failed`,
              );
            } catch {
              throw new OpensteerError({
                code: "conflict",
                message: "The computer did not confirm cleanup of the unpublished server.",
                reason: "outcome_unknown",
              });
            }
            throw confirmedCommandFailure(error);
          }
        } else if (!unchanged)
          localServers.startRequestedServers(
            (server) => server.installationId === mutation.installation.id,
          );
        if (componentPackageId) {
          const [server] = await store.localMcp.list(mutation.installation.id);
          if (server?.runtimeRequested)
            await localServers.requestState(input.actorUserId, server.id, false);
        }
      }
      if (unchanged)
        await this.#options.onSettingsChanged({ installationId: mutation.installation.id });
    }
    return {
      installation: mutation.installation,
      issues: plugin.issues,
      registration: mutation.registration,
    };
  }

  async #registrationResult(
    store: IntegrationPlatformStore,
    owner: UserId,
    pluginId: string,
    name: string,
    rawIssues: readonly unknown[],
    launchRequested: boolean,
  ) {
    const issues = rawIssues.map((issue) =>
      typeof issue === "object" && issue !== null && "message" in issue
        ? String(issue.message)
        : String(issue),
    );
    const installed = (await this.list(owner, store)).find((entry) => entry.pluginId === pluginId);
    if (!installed)
      throw new OpensteerError({
        code: "bad_request",
        message: `${name} was not registered: ${issues.join(" ") || "its launch is invalid"}`,
        next: "Correct the launch or URL and publish the plugin again.",
      });
    // The receipt is written before the deferred registry projection. A new registration already
    // wrote its start intent in this transaction, while an unchanged one keeps its current state.
    const server =
      launchRequested && installed.computerId
        ? { ...installed, state: "approved" as const }
        : installed;
    return {
      server,
      issues,
      next:
        server.state === "approved"
          ? `Use plugin_search for ${server.path}.`
          : "Its tools appear in plugin_search when the server starts.",
    };
  }

  /** Uninstalls one installation, ending its computers' sessions and dropping its MCP clients. */
  async uninstall(input: {
    readonly actorUserId: UserId;
    readonly authorize?: (() => Promise<void>) | undefined;
    readonly installationId: IntegrationInstallationId;
    readonly requestId: string;
  }) {
    const { store, devices } = this.#options;
    const mutation = await devices.withDeviceAdmissions(
      await this.#installationDevices(input.installationId),
      async () => {
        await input.authorize?.();
        for (const server of await store.localMcp.list(input.installationId))
          if (server.runnerId)
            await this.#options.localServers.stopForRemoval(input.actorUserId, server.id);
        const removed = await store.uninstall(input);
        await devices.endSessionsForRemovedApps(removed.removedApps);
        return removed;
      },
    );
    await this.#notifyUninstalled(input.actorUserId, mutation);
  }

  async #installationDevices(installationId: IntegrationInstallationId) {
    const store = this.#options.store;
    const [apps, servers] = await Promise.all([
      store.listComputerDeviceIdsForInstallation(installationId),
      store.localMcp.list(installationId),
    ]);
    return [...apps, ...servers.flatMap(({ deviceId }) => (deviceId === null ? [] : [deviceId]))];
  }

  async #notifyUninstalled(
    owner: UserId,
    mutation: Awaited<ReturnType<IntegrationPlatformStore["uninstall"]>>,
  ) {
    for (const server of mutation.retiredSessions)
      await this.#options.localServers.retireServerSessions(server);
    for (const serverId of mutation.removedServerIds) {
      await this.#options.onProviderRemoved?.(owner, `app_server_${serverId}`);
      this.#options.localServers.clients.dropServer(serverId);
    }
    this.#options.onConnectionsChanged();
  }
}

/** How the engine addresses a namespace in programs: a hyphenated name needs brackets. */
/** A package name for a new plugin: its slug, numbered past the owner's taken and reserved ones. */
function availablePackageName(slug: string, taken: readonly string[]): string {
  const names = new Set([...taken, "opensteer"]);
  if (!names.has(slug)) return slug;
  for (let index = 2; ; index++) {
    const suffix = `-${index}`;
    const candidate = `${slug.slice(0, 64 - suffix.length).replace(/-+$/u, "")}${suffix}`;
    if (!names.has(candidate)) return candidate;
  }
}

function toolsPath(name: string): string {
  return /^[a-z_$][a-z0-9_$]*$/u.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`;
}

function serverAdministration(
  owner: UserId,
  idempotencyKey: string,
  type: "local-server.add" | "local-server.remove",
  request: LocalServerRegistration | { readonly name: string },
): AdministrationCommandIdentity {
  return {
    type,
    idempotencyKey,
    requestedBy: owner,
    request: { fingerprint: fingerprint(request) },
    authoritySource: { kind: "agent" },
  };
}
