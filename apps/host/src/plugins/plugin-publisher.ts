import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  OpensteerError,
  raisedBeforeEffect,
  type ComputerFolder,
  type DeviceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  admitPluginPublisher,
  commandNotFoundMessage,
  type AgentConnectionStore,
  type AuthoritySubject,
  type DatabaseSchema,
  type PluginAdmission,
  type PluginBindingWidening,
  type PluginCommitReceipt,
  type PluginPageSource,
  type PluginPlacedServer,
  type PluginPublisherStanding,
  type PluginStore,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import type { PluginChange, PluginCommand } from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { Kysely, Transaction } from "kysely";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { confirmedCommandFailure } from "../commands/command-effect.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import { presenceRequired, type PresenceWidensCheck } from "../commands/presence.js";
import type { DefaultPlugin } from "./default-plugins.js";
import type { SandboxCommit, SandboxFiles } from "./engine-protocol.js";
import { accountDeclarationSource } from "./host/account-declaration.js";
import type { HostBuilt, HostPart } from "./host/host-part.js";
import { isHostSource } from "./host/host-source.js";
import { freeHostNamespace } from "./plugin-namespaces.js";
import type { PagesPart } from "./parts/pages-part.js";
import {
  buildErrorMessage,
  invalidPublication,
  sandboxSourceFiles,
  type SandboxInstall,
  type SandboxPart,
  type SandboxSource,
} from "./parts/sandbox-part.js";
import type { ServerGeneration, ServerPart, StagedServer } from "./parts/server-part.js";
import type { PluginHosting } from "./plugin-hosting.js";

type Publish = Extract<PluginCommand, { type: "plugins.publish" }>;
type Install = Extract<PluginCommand, { type: "plugins.install" }>;
type Activate = Extract<PluginCommand, { type: "plugins.version.activate" }>;
type Remove = Extract<PluginCommand, { type: "plugins.remove" }>;
type Place = Extract<PluginCommand, { type: "plugins.server.place" }>;

/** Who asked for a change to a plugin, as the door or the person's session admitted it. */
export interface PublisherContext {
  readonly owner: UserId;
  /** An agent's command the door admitted; absent on the person's own session. */
  readonly authority?: CommandAuthority;
  /** The agent whose ask the person approved, and its admission where the change is written. */
  readonly subject?: AuthoritySubject;
  /**
   * The asker read again in each transaction that writes: an approved ask's admission, or an
   * admitted agent's own standing (a Run's tool grant, a program's binding).
   */
  readonly readmit?: PluginAdmission;
  /** The person's presence check when creating or widening a plugin's connection. */
  readonly widens?: PresenceWidensCheck | undefined;
  readonly signal?: AbortSignal;
}

/** A sandbox the Home holds itself rather than reads out of Agent home: a default's source. */
export interface HomeSandbox {
  readonly files: SandboxFiles["files"];
  /** The default plugin it installs or updates, which its commit records. */
  readonly defaultPlugin?: NonNullable<SandboxCommit["defaultPlugin"]>;
}

export interface PluginPublisherOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly plugins: PluginStore;
  readonly pages: Pick<PagesPart, "prepare" | "collectGarbage">;
  readonly sandbox: Pick<SandboxPart, "source" | "install" | "activate" | "remove">;
  readonly server: Pick<
    ServerPart,
    "stage" | "halt" | "start" | "stop" | "place" | "remove" | "deliverDataRemovals"
  > &
    Partial<Pick<ServerPart, "assertServerSupported">>;
  readonly hosting: Pick<PluginHosting, "endVisits" | "removed">;
  /** Plugins whose code runs on the plugin host; a Home without it publishes none. */
  readonly host?: Pick<HostPart, "build" | "prepare" | "activate" | "remove" | "resume">;
  readonly connections?: Pick<AgentConnectionStore, "preparePluginBinding">;
  /** The plugins this Home ships, which install by their catalog ID once removed. */
  readonly defaultPlugins?: readonly DefaultPlugin[];
  /** The hosting computer's Agent home, which a part's source folder is read from. */
  readonly agentHome: () => Promise<ComputerFolder>;
  readonly deviceRunner: (deviceId: DeviceId) => Promise<RunnerId | undefined>;
  readonly runnerActivity?: (runnerId: RunnerId) => { asleep: boolean; stopped: boolean };
  /** A plugin's version changed or it was removed: its page tickets and bridge streams end. */
  readonly revoked: (pluginId: string) => void;
  /**
   * Background work the Home holds for a removed plugin (its runs and executions) ends, and
   * what the plugin left in Requests is scrubbed, before its row goes.
   */
  readonly cancelPlugin?: (owner: UserId, pluginId: string) => Promise<void>;
  readonly changed: (owner: UserId, change: PluginChange) => void;
  /** Follow-up work that failed after the command's own effect settled. */
  readonly onError: (error: unknown) => void;
}

const notFound = () =>
  raisedBeforeEffect(new OpensteerError({ code: "not_found", message: commandNotFoundMessage }));
const sandboxStays = () =>
  invalidPublication(
    "This plugin has a sandbox. Publish it with one, or remove the plugin and publish a new one.",
  );
const formatChanged = () =>
  invalidPublication(
    "This plugin is written for the other plugin format, and a plugin keeps its format: its data does not move between them. Publish this source as a new plugin.",
  );
const accountsPredate = () =>
  invalidPublication(
    "That version was published before this plugin declared accounts, so it cannot be restored. Publish its source again as a new version.",
  );
const noHost = () =>
  invalidPublication("This Home cannot run plugins written for the plugin host.");

/**
 * A version that predates migrations the plugin's data already ran still runs, beside their
 * schema; the person and agent are told which, since its code may not expect those tables.
 */
export function unknownMigrations(
  version: number,
  unknown: readonly (readonly [number, string])[],
): string[] {
  if (!unknown.length) return [];
  const listed = unknown.map(([id, name]) => `${id} "${name}"`).join(", ");
  const one = unknown.length === 1;
  return [
    `Version ${version} does not know ${one ? "a migration" : "migrations"} the plugin's data already ran: ${listed}. ${one ? "It stays" : "They stay"} applied, and version ${version} runs beside the schema ${one ? "it" : "they"} made.`.slice(
      0,
      1_000,
    ),
  ];
}

/** Which runtime a version's code runs on: the engine, the plugin host, or none (no code). */
function codeFormat(
  version: {
    readonly sandbox: { readonly accountsOnly?: true } | null;
    readonly host: unknown;
  } | null,
) {
  if (version?.host) return "host";
  return version?.sandbox && !version.sandbox.accountsOnly ? "engine" : null;
}
const hostPending =
  "The version is published. It starts when the plugin host is available and its running calls finish.";
const beforeEffect = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw error instanceof Error ? raisedBeforeEffect(error) : error;
  });

function selectPageSource(
  requested: Publish["pageSource"],
  eligible: readonly NonNullable<PluginPageSource>[],
): PluginPageSource {
  if (requested !== undefined) {
    if (!eligible.includes(requested))
      throw invalidPublication("Choose a page source this publication provides.");
    return requested;
  }
  if (eligible.length > 1)
    throw invalidPublication("Choose pageSource when more than one part serves a page.");
  return eligible[0] ?? null;
}

/**
 * Every change to which parts a plugin has: one pipeline for every combination of parts, onto
 * any plugin ID.
 *
 * A publish reserves the plugin (a new one gets its row and ID first), prepares each part outside
 * the database (pages into content-addressed files, a server as a staged generation on the
 * plugin's own placement), then commits once with `PluginStore.commitVersion`: in the Host's
 * transaction, or, when the version has a sandbox, inside the engine's deploy transaction.
 * Nothing before the commit changes what is active, so a failure leaves the earlier version as
 * it was. Callers serialize per plugin (the owner API's command queue).
 */
export class PluginPublisher {
  readonly #options: PluginPublisherOptions;
  readonly #plugins: PluginStore;
  /**
   * Plugins whose removal runs now. The plugin host's start sweeps removals while commands run,
   * so a sweep leaves one a command is finishing to that command.
   */
  readonly #removing = new Set<string>();
  constructor(options: PluginPublisherOptions) {
    this.#options = options;
    this.#plugins = options.plugins;
  }

  async publish(
    context: PublisherContext,
    command: Publish,
    home?: HomeSandbox,
  ): Promise<{ pluginId: string; version: number; warnings?: string[] }> {
    const { sandbox, pages, server } = command.parts;
    if (server?.kind === "start" && !server.page && !server.mcpPath)
      throw invalidPublication("The HTTP server must serve pages, declare an MCP path, or both.");
    const { owner } = context;
    const key = publishKey(context, command);
    // Agent home's files are read for a sandbox or pages part; a server admits its own placement.
    const admit = this.#admission(context, command, Boolean(sandbox || pages));
    const { execution, binding, widening, reservation } = await beforeEffect(
      (async () => {
        const execution = await admit(this.#options.database);
        if (!sandbox && !home && command.pluginId)
          await this.#keepsSandbox(owner, command.pluginId);
        // Kept for 0.1.808: refuse an unsupported server target before reserving a draft row or
        // preparing any part.
        if (server) {
          const runnerId = await this.#options.deviceRunner(server.targetDeviceId);
          if (runnerId) await this.#options.server.assertServerSupported?.(runnerId, server.kind);
        }
        const binding = await this.#options.connections?.preparePluginBinding({
          userId: owner,
          pluginId: command.pluginId,
          subject: subjectOf(context),
          connection: command.connection,
        });
        // A connected agent delegates within its own grant (parented to its connection); a
        // connectionless agent never creates or widens a binding on its own ("none"); a person
        // creating or widening a sandbox plugin's connection confirms before the build starts,
        // and the engine rechecks under the binding's row lock at commit.
        let widening: PluginBindingWidening =
          context.authority && binding?.originConnectionId != null ? "parent-delegation" : "none";
        if ((sandbox || home) && binding?.connection && !context.authority && binding.widens) {
          if (!context.widens) throw presenceRequired();
          await context.widens();
          widening = "presence-confirmed";
        }
        const reservation = await this.#plugins.reserve({
          ownerId: owner,
          ...(command.pluginId ? { pluginId: command.pluginId } : {}),
          name: command.name,
          ...key,
          source: home?.defaultPlugin
            ? { origin: "default", key: home.defaultPlugin.key }
            : { origin: "files" },
          threadId: execution.threadId,
          runId: execution.runId,
          originConnectionId:
            binding?.originConnectionId ?? execution.agentConnection?.agentConnectionId ?? null,
          admit: async (tx) => void (await admit(tx)),
        });
        return { execution, binding, widening, reservation };
      })(),
    );
    context.authority?.registerReceipt?.(
      async () => reservation.kind === "replay" || (await this.#landed(owner, key)) !== null,
    );
    if (reservation.kind === "replay") return this.#published(context, reservation.receipt);
    const { pluginId, nextVersion } = reservation;
    let staged: StagedServer | undefined;
    let receipt: PluginCommitReceipt;
    /** Whether the host has the plugin's database because this publish prepared it. */
    let prepared = false;
    try {
      const source = home
        ? sandboxSourceFiles(home.files)
        : sandbox && (await beforeEffect(this.#options.sandbox.source(sandbox.path)));
      const host = source && isHostSource(source.files) ? this.#options.host : undefined;
      if (source && !host && isHostSource(source.files)) throw noHost();
      if (source && command.pluginId) {
        const current = codeFormat(
          (await this.#plugins.get(owner, command.pluginId))?.version ?? null,
        );
        if (current && current !== (host ? "host" : "engine")) throw formatChanged();
      }
      const built = host && (await host.build(source!.files, context.signal));
      const pageSource = selectPageSource(command.pageSource, [
        ...(source?.page && !host ? (["sandbox"] as const) : []),
        ...(pages ? (["pages"] as const) : []),
        ...(server?.kind === "start" && server.page ? (["server"] as const) : []),
      ]);
      const stored = pages && (await this.#options.pages.prepare(pages, context.signal));
      staged =
        server &&
        (await this.#options.server.stage({
          ...serverContext(context, command),
          pluginId,
          version: nextVersion,
          server,
          sourceRoot: await this.#options.agentHome(),
        }));
      const commit: SandboxCommit = {
        ownerId: owner,
        pluginId,
        nextVersion,
        ...key,
        name: command.name,
        threadId: execution.threadId,
        runId: execution.runId,
        pages: stored ?? null,
        server: staged?.descriptor ?? null,
        ...(staged
          ? {
              stagedServer: {
                computerId: staged.runnerId,
                generation: staged.generation,
                tools: staged.tools,
              },
            }
          : {}),
        binding: binding
          ? {
              originConnectionId: binding.originConnectionId,
              subject: subjectOf(context),
              connection: binding.connection,
              widening,
            }
          : {
              originConnectionId: execution.agentConnection?.agentConnectionId ?? null,
              subject: subjectOf(context),
              widening: "none",
            },
        pageSource,
        ...(home?.defaultPlugin ? { defaultPlugin: home.defaultPlugin } : {}),
      };
      if (host && built) {
        prepared = true;
        await host.prepare(owner, pluginId, built.code.build, context.signal);
        receipt = await this.#commitHost(context, command, {
          built,
          commit,
          homeSource: !home,
          ...(staged ? { serverTools: staged.tools.map((tool) => tool.name) } : {}),
          readmit: async () => void (await admit(this.#options.database)),
          admit: async (inner) => void (await admit(inner)),
        });
      } else if (source) {
        const installed = await this.#install(context, command, {
          source: { kind: "files", files: source.files },
          homeSource: !home,
          name: command.name,
          commit,
          ...(staged ? { serverTools: staged.tools.map((tool) => tool.name) } : {}),
          readmit: async () => void (await admit(this.#options.database)),
        });
        if (installed.status !== "installed")
          throw invalidPublication(
            buildErrorMessage(installed.error, "The sandbox did not build.").slice(0, 1_800),
          );
        receipt = await this.#committed(owner, key);
      } else {
        receipt = await commitPersonalMutation(this.#options.database, (tx) =>
          this.#plugins.commitVersion(tx, {
            ...commit,
            ...(commit.binding && context.widens && !context.authority
              ? { binding: { ...commit.binding, widens: context.widens } }
              : {}),
            sandbox: null,
            pageSource,
            admit: async (inner) => void (await admit(inner)),
          }),
        );
      }
    } catch (error) {
      // An engine that committed and then lost its reply did publish: the receipt says so. Its
      // commit can still land until the halt closes the staged server to it, so that reads again.
      let landed = await this.#landed(owner, key);
      if (!landed) {
        await this.#abandon(owner, pluginId, staged);
        if (staged) landed = await this.#landed(owner, key);
        // A new plugin that never got a version leaves no data on the host either.
        if (!landed && prepared && !command.pluginId)
          await this.#options.host?.remove(pluginId, { start: true }).catch(this.#options.onError);
      }
      if (landed) return this.#published(context, landed);
      // A staged server ran and is confirmed stopped: a refusal the Home understood is a known
      // failure. Anything else stays as it was thrown, and reads unknown.
      throw staged && error instanceof OpensteerError && error.reason !== "outcome_unknown"
        ? confirmedCommandFailure(error)
        : error;
    }
    return this.#published(context, receipt);
  }

  /** A catalog entry, or a sandbox the Home generates around an MCP, OpenAPI or GraphQL address. */
  async install(
    context: PublisherContext,
    command: Install,
  ): Promise<{ pluginId: string } & SandboxInstall> {
    const { owner } = context;
    const key = publishKey(context, command);
    const { source } = command;
    // A default the Home ships installs again by its catalog ID, from the Home's own source.
    const shipped =
      source.kind === "catalog"
        ? this.#options.defaultPlugins?.find((plugin) => plugin.catalogId === source.catalogId)
        : undefined;
    // The engine names a catalog plugin when it reads the entry; the commit writes that name.
    const name = shipped?.name ?? (source.kind === "catalog" ? source.catalogId : source.name);
    const admit = this.#admission(context, command, false);
    const execution = await beforeEffect(admit(this.#options.database));
    const reservation = await beforeEffect(
      (async () => {
        if (shipped && (await this.#plugins.installedDefaults(owner)).has(shipped.key))
          throw new OpensteerError({
            code: "conflict",
            message: `${shipped.name} is already installed.`,
          });
        return this.#plugins.reserve({
          ownerId: owner,
          name,
          ...key,
          originConnectionId: execution.agentConnection?.agentConnectionId ?? null,
          source: shipped
            ? { origin: "default", key: shipped.key }
            : source.kind === "catalog"
              ? { origin: "catalog", catalogId: source.catalogId }
              : { origin: source.kind, url: source.url },
          admit: async (tx) => void (await admit(tx)),
        });
      })(),
    );
    if (reservation.kind === "replay")
      return { pluginId: reservation.receipt.pluginId, status: "installed" };
    const { pluginId, nextVersion } = reservation;
    try {
      const installed = await this.#install(context, command, {
        source: shipped
          ? { kind: "files", files: shipped.files }
          : source.kind === "catalog"
            ? { kind: "catalog", id: source.catalogId }
            : { kind: source.kind, url: source.url, name: source.name },
        homeSource: false,
        ...(shipped ? { name } : {}),
        // Its author is recorded with the version: catalog code is reviewed upstream, and a
        // wrapper around an address is generated code nobody reviewed.
        commit: {
          ownerId: owner,
          pluginId,
          nextVersion,
          ...key,
          name,
          binding: {
            originConnectionId: execution.agentConnection?.agentConnectionId ?? null,
            subject: subjectOf(context),
            widening: "none",
          },
          ...(shipped ? { defaultPlugin: { key: shipped.key, digest: shipped.digest } } : {}),
        },
        readmit: async () => void (await admit(this.#options.database)),
      });
      if (installed.status !== "installed") {
        await this.#abandon(owner, pluginId);
        return { pluginId, ...installed };
      }
      this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
      return { pluginId, ...installed };
    } catch (error) {
      if (await this.#landed(owner, key)) {
        this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
        return { pluginId, status: "installed" };
      }
      await this.#abandon(owner, pluginId);
      throw error;
    }
  }

  /**
   * Makes a kept version the active one. A running server whose program the target version
   * changes or drops is stopped first, with evidence; the target's server starts again when the
   * plugin's server was running.
   */
  async activate(
    context: PublisherContext,
    command: Activate,
  ): Promise<{ readonly warnings: readonly string[] }> {
    const { owner } = context;
    const { pluginId } = command;
    const admit = this.#admission(context, command, false);
    const { current, target } = await beforeEffect(
      (async () => {
        await admit(this.#options.database);
        const [current, target] = await Promise.all([
          this.#plugins.get(owner, pluginId),
          this.#plugins.get(owner, pluginId, command.version),
        ]);
        if (!current?.version || !target?.version) throw notFound();
        return { current, target: target.version };
      })(),
    );
    if (target.version === current.version!.version) {
      // The only change it can make: background work the watchdog stopped starts again.
      if (target.host) await this.#options.host?.resume(owner, pluginId);
      return { warnings: [] };
    }
    const [from, to] = [codeFormat(current.version!), codeFormat(target)];
    if (from && to && from !== to) throw formatChanged();
    if (from && !to) throw sandboxStays();
    if (current.version!.sandbox && !target.sandbox)
      throw target.host ? accountsPredate() : sandboxStays();
    const host = target.host ? this.#options.host : undefined;
    if (target.host && !host) throw noHost();
    // The target's migrations run before it takes traffic; data the host refuses for it stops here.
    const prepared =
      host && target.host
        ? await host.prepare(owner, pluginId, target.host.build, context.signal)
        : undefined;
    const warnings = prepared ? unknownMigrations(target.version, prepared.migrated.unknown) : [];
    // Kept for 0.1.808: refuse activating a version with a server part on an unsupported computer
    // before stopping a waiting server or committing the version switch.
    if (target.server && current.placement) {
      try {
        await this.#options.server.assertServerSupported?.(
          current.placement.computerId,
          target.server.kind,
        );
      } catch (error) {
        throw error instanceof Error ? raisedBeforeEffect(error) : error;
      }
    }
    const running = current.placement?.desiredState === "running";
    const sameServer = isDeepStrictEqual(current.version!.server, target.server);
    // The running program is not the target version's: it stops, with evidence, before the switch.
    const restarts = running && !sameServer;
    const start = () =>
      this.#options.server.start({ ...serverContext(context, command), pluginId });
    if (restarts) await this.#options.server.stop({ ...serverContext(context, command), pluginId });
    try {
      if (target.sandbox)
        await this.#options.sandbox.activate({
          pluginId,
          deploymentId: target.sandbox.deploymentId,
          expectedVersion: current.version!.version,
          readmit: async () => void (await admit(this.#options.database)),
        });
      else
        await commitPersonalMutation(this.#options.database, (tx) =>
          this.#plugins.activateVersion(tx, {
            ownerId: owner,
            pluginId,
            version: target.version,
            expectedVersion: current.version!.version,
            binding: { originConnectionId: null, subject: { kind: "person" }, widening: "none" },
            admit: async (inner) => void (await admit(inner)),
          }),
        );
    } catch (error) {
      // The switch did not happen, or may not have: the active version's server runs as it did.
      if (restarts) await start().catch(this.#options.onError);
      throw error;
    }
    // A page the gateway or a server no longer serves: the Home's own visitors end too.
    if (target.pageSource !== "pages" && target.pageSource !== "server")
      this.#options.hosting.endVisits(pluginId);
    this.#options.revoked(pluginId);
    this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    if (host && !(await this.#activateHost(owner, pluginId))) warnings.push(hostPending);
    if (restarts && target.server) await start();
    return { warnings };
  }

  /**
   * Removes a plugin with every part. It is hidden first; an engine app goes in the transaction
   * that hides it, so the engine's own refusals (webhooks or workflows still active) leave the
   * plugin as it was. The server then stops with evidence, the cloud copy is removed, and the
   * row goes last. Anything left unconfirmed finishes on reconnect or the next sweep.
   */
  async remove(context: PublisherContext, command: Remove): Promise<void> {
    const { owner } = context;
    const { pluginId } = command;
    const admit = this.#admission(context, command, false);
    const versions = await beforeEffect(
      (async () => {
        await admit(this.#options.database);
        const versions = await this.#plugins.versions(owner, pluginId);
        if (versions.length === 0) throw notFound();
        return versions;
      })(),
    );
    if (versions.some((version) => version.sandbox))
      await this.#options.sandbox.remove(
        pluginId,
        async () => void (await admit(this.#options.database)),
      );
    else await this.#plugins.markDeleting(owner, pluginId, async (tx) => void (await admit(tx)));
    this.#options.hosting.endVisits(pluginId);
    this.#options.revoked(pluginId);
    this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    await this.#removeHidden({ ...serverContext(context, command), pluginId }, true);
  }

  /**
   * What a removal does once the plugin is hidden, and the start's sweep again for one left
   * hidden. The server stops and its data is queued first: neither waits for the cloud.
   */
  async #removeHidden(
    input: Parameters<PluginPublisherOptions["server"]["remove"]>[0],
    startHost: boolean,
  ) {
    const { owner, pluginId } = input;
    if (this.#removing.has(pluginId)) return;
    this.#removing.add(pluginId);
    try {
      await this.#options.cancelPlugin?.(owner, pluginId);
      await this.#options.server.remove(input);
      // The row names the plugin's data on the host, so it stays until the host deleted that data.
      const { host } = this.#options;
      if (
        host &&
        (await this.#plugins.versions(owner, pluginId, true)).some((version) => version.host) &&
        !(await host.remove(pluginId, { start: startHost }))
      )
        return;
      try {
        await this.#options.hosting.removed(pluginId);
        await this.#plugins.remove(owner, pluginId);
      } finally {
        // Data no placement names goes from the computer now; its next connect retries.
        void this.#options.server.deliverDataRemovals().catch(this.#options.onError);
      }
    } finally {
      this.#removing.delete(pluginId);
    }
  }

  /** Moves the server part to another computer; the store answers the version it now runs. */
  async place(context: PublisherContext, command: Place): Promise<{ version: number }> {
    const { owner } = context;
    const runnerId = await beforeEffect(this.#options.deviceRunner(command.targetDeviceId));
    if (!runnerId) throw notFound();
    const placed = await this.#options.server.place({
      ...serverContext(context, command),
      pluginId: command.pluginId,
      version: command.version,
      runnerId,
    });
    this.#options.revoked(command.pluginId);
    this.#options.changed(owner, {
      pluginIds: [command.pluginId],
      viewPluginIds: [command.pluginId],
    });
    return placed;
  }

  /**
   * Finishes what a stopped Host left: a new plugin whose publish never committed (skipped while
   * an attempt of its server is open), and a removal whose row was still waiting, by the steps a
   * removal takes. Then deletes page files no version references.
   */
  async collectGarbage(owner: UserId | null, graceMs?: number): Promise<void> {
    // A Home nobody owns yet has no plugins, only page files to look over.
    if (owner) {
      await this.#plugins.reconcileCards(owner).catch(this.#options.onError);
      for (const pluginId of await this.#plugins.drafts(owner))
        await this.#plugins.remove(owner, pluginId, { draft: true }).catch(() => false);
      await this.finishRemovals(owner);
    }
    const referenced = () => this.#plugins.referencedDigests();
    await this.#options.pages.collectGarbage(
      {
        html: async () => (await referenced()).html,
        blobs: async () => (await referenced()).blobs,
      },
      graceMs,
    );
  }

  /**
   * Removals left hidden: a server not confirmed stopped, or a cloud copy not confirmed gone,
   * keeps its plugin hidden for the next sweep, and says why. Data on the plugin host is deleted
   * only while the host runs; the host's next start sweeps again.
   */
  async finishRemovals(owner: UserId): Promise<void> {
    for (const pluginId of await this.#plugins.deleting(owner))
      await this.#removeHidden(
        {
          owner,
          pluginId,
          command: { type: "plugins.remove", pluginId, idempotencyKey: `sweep:${pluginId}` },
        },
        false,
      ).catch(this.#options.onError);
  }

  /**
   * The engine keeps an app's schedules, webhooks and tools for as long as the app exists, and
   * has no way to switch one off: a plugin whose active version has a sandbox keeps one. A plugin
   * whose code runs on the plugin host keeps that code, with its data.
   */
  async #keepsSandbox(owner: UserId, pluginId: string): Promise<void> {
    const version = (await this.#plugins.get(owner, pluginId))?.version;
    if (version?.sandbox || version?.host) throw sandboxStays();
  }

  /**
   * Commits a host version. One that declares accounts, or follows one that did, is also the
   * engine's: its accounts go in as a generated declaration with no code, which the engine's
   * deploy transaction commits with the version, so the version is one unit either way.
   */
  async #commitHost(
    context: PublisherContext,
    command: Publish,
    input: {
      readonly built: HostBuilt;
      readonly commit: SandboxCommit;
      readonly homeSource: boolean;
      readonly serverTools?: readonly string[];
      readonly readmit: () => Promise<void>;
      readonly admit: PluginAdmission;
    },
  ): Promise<PluginCommitReceipt> {
    const { owner } = context;
    const { built } = input;
    const warnings = built.warnings
      .map((w) => w.trim().slice(0, 1000))
      .filter(Boolean)
      .slice(0, 50);
    const commit = { ...input.commit, warnings };
    const previous = command.pluginId ? await this.#plugins.get(owner, command.pluginId) : null;
    const keepsAccounts = Boolean(previous?.version?.sandbox);
    const accountName = previous?.version?.host?.accountName;
    if (built.description.accounts.length || keepsAccounts) {
      // Temporary bridge until accounts move into the Home: the engine stays the one account
      // service, holding this plugin's accounts as an engine plugin of the same id with no code.
      const installed = await this.#install(context, command, {
        source: { kind: "files", files: accountDeclarationSource(built.description) },
        homeSource: input.homeSource,
        name: accountName ?? command.name,
        commit: { ...commit, host: built.code },
        ...(input.serverTools ? { serverTools: input.serverTools } : {}),
        readmit: input.readmit,
      });
      if (installed.status !== "installed")
        throw invalidPublication(
          buildErrorMessage(installed.error, "The plugin's accounts did not build.").slice(
            0,
            1_800,
          ),
        );
      return this.#committed(owner, publishKey(context, command));
    }
    return commitPersonalMutation(this.#options.database, async (tx) => {
      // The engine has no app for this plugin to name its tools by: the Home gives it its address.
      const held = previous?.namespace
        ? { namespace: previous.namespace, accountName: accountName ?? previous.name }
        : await freeHostNamespace(tx, owner, commit.pluginId, commit.name);
      return this.#plugins.commitVersion(tx, {
        ...commit,
        ...(commit.binding && context.widens && !context.authority
          ? { binding: { ...commit.binding, widens: context.widens } }
          : {}),
        namespace: held.namespace,
        sandbox: null,
        host: { ...built.code, accountName: held.accountName },
        pageSource: commit.pageSource ?? null,
        admit: input.admit,
      });
    });
  }

  /** The engine builds the source and commits `commit` in its deploy transaction. */
  #install(
    context: PublisherContext,
    command: Publish | Install,
    input: {
      readonly source: SandboxSource;
      /** Whether the source was read out of Agent home. */
      readonly homeSource: boolean;
      readonly name?: string;
      readonly commit: SandboxCommit;
      readonly serverTools?: readonly string[];
      readonly readmit: () => Promise<void>;
    },
  ) {
    const { callerKey, publishKey: key } = publishKey(context, command);
    const { homeSource, ...install } = input;
    return this.#options.sandbox.install({
      ...install,
      publisher: standing(context, command, homeSource),
      key: JSON.stringify([callerKey, command.type, key]),
      ...(context.signal ? { signal: context.signal } : {}),
    });
  }

  /**
   * The receipt of this publish when it committed, whether or not its reply arrived. It only
   * reads: what the caller holds now does not change what it published.
   */
  async #landed(owner: UserId, key: PublishKey): Promise<PluginCommitReceipt | null> {
    const receipt = await this.#plugins.published({ ownerId: owner, ...key }).catch(() => {
      throw new OperationOutcomeUnknown(
        "Opensteer could not confirm whether this version was published.",
      );
    });
    return receipt ?? null;
  }

  async #committed(owner: UserId, key: PublishKey): Promise<PluginCommitReceipt> {
    const receipt = await this.#landed(owner, key);
    if (!receipt)
      throw new OperationOutcomeUnknown(
        "The plugin engine installed the sandbox but its version is not in the registry.",
      );
    return receipt;
  }

  /** What every committed publish does next, a replayed one included: each step is idempotent. */
  async #published(context: PublisherContext, receipt: PluginCommitReceipt) {
    const { pluginId } = receipt;
    const retired = receipt.retiredServer && serverGeneration(receipt.retiredServer);
    if (retired) await this.#options.server.halt(retired);
    if (receipt.revokedAccess.length)
      this.#options.hosting.endVisits(pluginId, receipt.revokedAccess);
    this.#options.revoked(pluginId);
    this.#options.changed(context.owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    const warnings = [...(receipt.warnings ?? [])];
    if (this.#options.host && !(await this.#activateHost(context.owner, pluginId)))
      warnings.push(hostPending);
    return { pluginId, version: receipt.version, ...(warnings.length ? { warnings } : {}) };
  }

  /**
   * The host runs the version the registry has active, whichever command made it so. The
   * version is committed already, so this cannot fail the command: what the host has not taken
   * up yet it takes up when it next starts. False when it has not yet.
   */
  async #activateHost(owner: UserId, pluginId: string): Promise<boolean> {
    try {
      await this.#options.host?.activate(owner, pluginId);
      return true;
    } catch (error) {
      this.#options.onError(error);
      return false;
    }
  }

  /**
   * A publish that did not commit. Halting its staged server confirms the stop and starts the
   * earlier version's server again; a plugin that never had a version loses its reserved row.
   */
  async #abandon(owner: UserId, pluginId: string, staged?: StagedServer): Promise<void> {
    if (staged) await this.#options.server.halt(staged);
    await this.#plugins.remove(owner, pluginId, { draft: true }).catch(() => false);
  }

  /**
   * The asker's standing for this command, read where it is called and again in the transaction
   * that writes: what they held may have narrowed. `homeSource` adds the Files switch of the
   * hosting computer, for a part read out of Agent home. A refusal is raised before the effect it
   * guards: nothing of that write has happened.
   */
  #admission(context: PublisherContext, command: Command, homeSource: boolean) {
    return (database: Kysely<DatabaseSchema>) =>
      beforeEffect(
        (async () => {
          context.signal?.throwIfAborted();
          if (database.isTransaction && context.readmit)
            await context.readmit(database as Transaction<DatabaseSchema>);
          return admitPluginPublisher(
            database,
            context.owner,
            standing(context, command, homeSource),
            this.#options.runnerActivity,
          );
        })(),
      );
  }
}

/**
 * An agent's command answers to its command rule. A person's own, or their approval of an agent's
 * ask, needs only the asker's standing.
 */
function standing(
  context: PublisherContext,
  command: Command,
  homeSource: boolean,
): PluginPublisherStanding {
  return {
    subject: subjectOf(context),
    ...(context.authority ? { command } : {}),
    homeSource,
  };
}

function subjectOf(context: PublisherContext): AuthoritySubject {
  return context.authority?.subject ?? context.subject ?? { kind: "person" };
}

/**
 * The same command from the same asker is the same publish, whatever it names. The key is bound
 * to that exact command: another under it is an idempotency conflict, never answered as this one.
 */
type PublishKey = ReturnType<typeof publishKey>;
function publishKey(context: PublisherContext, command: Publish | Install) {
  return {
    callerKey: context.authority?.caller.key ?? `person:${context.owner}`,
    publishKey: command.idempotencyKey,
    command: createHash("sha256").update(canonicalJson(command)).digest("hex"),
  };
}

function serverContext(context: PublisherContext, command: Command) {
  return { ...context, command };
}

/** A placement the commit retired, as the server part halts it; nothing to halt without one. */
function serverGeneration(placed: PluginPlacedServer): ServerGeneration | null {
  if (!placed.descriptor || placed.version === null) return null;
  return {
    owner: placed.ownerId,
    pluginId: placed.pluginId,
    runnerId: placed.computerId,
    version: placed.version,
    generation: Number(placed.generation),
    port: placed.port,
    descriptor: placed.descriptor,
  };
}
