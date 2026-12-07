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
  admitExecution,
  admitPluginHomeSource,
  admitPluginServerCommand,
  commandNotFoundMessage,
  type AgentConnectionStore,
  type AuthoritySubject,
  type DatabaseSchema,
  type PluginCommitReceipt,
  type PluginPageSource,
  type PluginPlacedServer,
  type PluginStore,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import type { PluginChange } from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import type { PluginCommand } from "@opensteer/protocol/plugins";
import type { Kysely } from "kysely";
import type { CommandProposal } from "../commands/actor.js";
import { confirmedCommandFailure } from "../commands/command-effect.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import type { SandboxCommit } from "./engine-protocol.js";
import type { PagesPart } from "./parts/pages-part.js";
import {
  buildErrorMessage,
  invalidPublication,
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
  readonly authority?: CommandAuthority | undefined;
  /** The person's approval of an agent's ask, admitted again where it is written. */
  readonly proposal?: CommandProposal | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PluginPublisherOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly plugins: PluginStore;
  readonly pages: Pick<PagesPart, "prepare" | "collectGarbage">;
  readonly sandbox: Pick<SandboxPart, "source" | "install" | "activate" | "remove">;
  readonly server: Pick<
    ServerPart,
    "stage" | "halt" | "start" | "stop" | "place" | "remove" | "reconcile"
  >;
  readonly hosting: Pick<PluginHosting, "endVisits" | "removed">;
  readonly connections?: Pick<AgentConnectionStore, "preparePluginBinding">;
  /** The hosting computer's Agent home, which a part's source folder is read from. */
  readonly agentHome: () => Promise<ComputerFolder>;
  readonly deviceRunner: (deviceId: DeviceId) => Promise<RunnerId | undefined>;
  readonly runnerActivity?: (runnerId: RunnerId) => { asleep: boolean; stopped: boolean };
  /** A plugin's version changed or it was removed: its page tickets and bridge streams end. */
  readonly revoked: (pluginId: string) => void;
  /** Background work the Home holds for a removed plugin (its runs and executions) ends. */
  readonly cancelPlugin?: (owner: UserId, pluginId: string) => Promise<void>;
  readonly changed: (owner: UserId, change: PluginChange) => void;
}

const notFound = () =>
  raisedBeforeEffect(new OpensteerError({ code: "not_found", message: commandNotFoundMessage }));
const outcomeUnknown = (message: string) =>
  new OpensteerError({ code: "conflict", reason: "outcome_unknown", message });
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
  constructor(options: PluginPublisherOptions) {
    this.#options = options;
    this.#plugins = options.plugins;
  }

  async publish(
    context: PublisherContext,
    command: Publish,
  ): Promise<{ pluginId: string; version: number }> {
    const { sandbox, pages, server } = command.parts;
    if (server?.kind === "start" && !server.page && !server.mcpPath)
      throw invalidPublication("The HTTP server must serve pages, declare an MCP path, or both.");
    const { owner } = context;
    const key = publishKey(context, command);
    // Agent home's files are read for a sandbox or pages part; a server admits its own placement.
    const admit = this.#admission(context, command, Boolean(sandbox || pages));
    const { execution, binding, reservation } = await beforeEffect(
      (async () => {
        const execution = await admit(this.#options.database);
        const binding = await this.#options.connections?.preparePluginBinding({
          userId: owner,
          pluginId: command.pluginId,
          subject: subjectOf(context),
          connection: command.connection,
        });
        const originConnectionId =
          binding?.originConnectionId ?? execution.agentConnection?.agentConnectionId ?? null;
        const reservation = await this.#plugins.reserve({
          ownerId: owner,
          ...(command.pluginId ? { pluginId: command.pluginId } : {}),
          name: command.name,
          ...key,
          source: { origin: "files" },
          threadId: execution.threadId,
          runId: execution.runId,
          originConnectionId,
          admit: async (tx) => void (await admit(tx)),
        });
        return { execution, binding, reservation };
      })(),
    );
    if (reservation.kind === "replay") return this.#published(context, reservation.receipt);
    const { pluginId, nextVersion } = reservation;
    let staged: StagedServer | undefined;
    let receipt: PluginCommitReceipt;
    try {
      const source = sandbox && (await beforeEffect(this.#options.sandbox.source(sandbox.path)));
      const pageSource = selectPageSource(command.pageSource, [
        ...(source?.page ? (["sandbox"] as const) : []),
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
        ...(binding
          ? {
              binding: {
                originConnectionId: binding.originConnectionId,
                subject: subjectOf(context),
                connection: binding.connection,
              },
            }
          : {}),
        pageSource,
      };
      if (source) {
        const installed = await this.#install(context, command, {
          source: { kind: "files", files: source.files },
          name: command.name,
          commit,
          ...(staged ? { serverTools: staged.tools.map((tool) => tool.name) } : {}),
          readmit: async () => void (await admit(this.#options.database)),
        });
        if (installed.status !== "installed")
          throw invalidPublication(
            buildErrorMessage(installed.error, "The sandbox did not build.").slice(0, 1_800),
          );
        receipt = await this.#receipt(owner, key);
      } else {
        receipt = await commitPersonalMutation(this.#options.database, (tx) =>
          this.#plugins.commitVersion(tx, {
            ...commit,
            sandbox: null,
            pageSource,
            admit: async (inner) => void (await admit(inner)),
          }),
        );
      }
    } catch (error) {
      // An engine that committed and then lost its reply did publish: the receipt says so.
      const landed = await this.#plugins.receipt(owner, key.callerKey, key.publishKey).catch(() => {
        throw outcomeUnknown("Opensteer could not confirm whether this version was published.");
      });
      if (landed) return this.#published(context, landed);
      await this.#abandon(owner, pluginId, staged);
      if (staged && error instanceof OpensteerError && error.reason !== "outcome_unknown")
        throw confirmedCommandFailure(error);
      throw error;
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
    const reservation = await beforeEffect(
      this.#plugins.reserve({
        ownerId: owner,
        // The engine names a catalog plugin when it reads the entry; the commit writes that name.
        name: source.kind === "catalog" ? source.catalogId : source.name,
        ...key,
        source:
          source.kind === "catalog"
            ? { origin: "catalog", catalogId: source.catalogId }
            : { origin: source.kind, url: source.url },
      }),
    );
    if (reservation.kind === "replay")
      return { pluginId: reservation.receipt.pluginId, status: "installed" };
    const { pluginId, nextVersion } = reservation;
    try {
      const installed = await this.#install(context, command, {
        source:
          source.kind === "catalog"
            ? { kind: "catalog", id: source.catalogId }
            : { kind: source.kind, url: source.url, name: source.name },
        // Its author is recorded with the version: catalog code is reviewed upstream, and a
        // wrapper around an address is generated code nobody reviewed.
        commit: {
          ownerId: owner,
          pluginId,
          nextVersion,
          ...key,
          name: source.kind === "catalog" ? source.catalogId : source.name,
        },
      });
      if (installed.status !== "installed") {
        await this.#abandon(owner, pluginId);
        return { pluginId, ...installed };
      }
      this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
      return { pluginId, ...installed };
    } catch (error) {
      const landed = await this.#plugins.receipt(owner, key.callerKey, key.publishKey).catch(() => {
        throw outcomeUnknown("Opensteer could not confirm whether this plugin was installed.");
      });
      if (landed) {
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
  async activate(context: PublisherContext, command: Activate): Promise<void> {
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
    if (target.version === current.version!.version) return;
    const running = current.placement?.desiredState === "running";
    const sameServer = isDeepStrictEqual(current.version!.server, target.server);
    if (running && !sameServer)
      await this.#options.server.stop({ ...serverContext(context, command), pluginId });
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
          admit: async (inner) => void (await admit(inner)),
        }),
      );
    // A page the gateway or a server no longer serves has no links left: their visitors end too.
    if (target.pageSource !== "pages" && target.pageSource !== "server")
      this.#options.hosting.endVisits(pluginId);
    this.#options.revoked(pluginId);
    this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    if (running && !sameServer && target.server)
      await this.#options.server.start({ ...serverContext(context, command), pluginId });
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
      await this.#options.sandbox.remove(pluginId, async () => void (await admit(this.#options.database)));
    await this.#plugins.markDeleting(owner, pluginId, async (tx) => void (await admit(tx)));
    this.#options.hosting.endVisits(pluginId);
    this.#options.revoked(pluginId);
    this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    await this.#options.cancelPlugin?.(owner, pluginId);
    await this.#options.hosting.removed(pluginId);
    await this.#options.server.remove({ ...serverContext(context, command), pluginId }).catch(() => {
      throw outcomeUnknown(
        "Opensteer could not confirm this plugin's server stopped. The plugin is hidden and its removal finishes when its computer reconnects.",
      );
    });
    await this.#plugins.remove(owner, pluginId);
  }

  /** Moves the server part to another computer; the store answers the version it now runs. */
  async place(context: PublisherContext, command: Place): Promise<{ version: number }> {
    const { owner } = context;
    const runnerId = await beforeEffect(
      (async () => {
        const plugin = await this.#plugins.get(owner, command.pluginId);
        if (!plugin?.version?.server) throw notFound();
        if (plugin.version.version !== command.version)
          throw new OpensteerError({ code: "conflict", message: "The server's version changed." });
        const runnerId = await this.#options.deviceRunner(command.targetDeviceId);
        if (!runnerId) throw notFound();
        return runnerId;
      })(),
    );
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
   * Finishes what a stopped Host left: a new plugin whose publish never committed, and a removal
   * whose row was still waiting. Each is skipped while an attempt of its server is open. Then
   * deletes page files no version references.
   */
  async collectGarbage(owner: UserId, graceMs?: number): Promise<void> {
    for (const pluginId of await this.#plugins.drafts(owner))
      await this.#plugins.remove(owner, pluginId, { draft: true }).catch(() => false);
    for (const pluginId of await this.#plugins.deleting(owner))
      await this.#plugins.remove(owner, pluginId).catch(() => false);
    const referenced = () => this.#plugins.referencedDigests();
    await this.#options.pages.collectGarbage(
      {
        html: async () => (await referenced()).html,
        blobs: async () => (await referenced()).blobs,
      },
      graceMs,
    );
  }

  /** The engine builds the source and commits `commit` in its deploy transaction. */
  #install(
    context: PublisherContext,
    command: Publish | Install,
    input: {
      readonly source: SandboxSource;
      readonly name?: string;
      readonly commit: SandboxCommit;
      readonly serverTools?: readonly string[];
      readonly readmit?: () => Promise<void>;
    },
  ) {
    const { proposal } = context;
    const readmit =
      input.readmit ??
      (proposal?.readmit ? () => proposal.readmit!(this.#options.database) : undefined);
    return this.#options.sandbox.install({
      ...input,
      key: JSON.stringify([
        context.authority?.caller.key ?? context.owner,
        command.type,
        command.idempotencyKey,
      ]),
      ...(readmit ? { readmit } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
    });
  }

  async #receipt(
    owner: UserId,
    key: { readonly callerKey: string; readonly publishKey: string },
  ): Promise<PluginCommitReceipt> {
    const receipt = await this.#plugins.receipt(owner, key.callerKey, key.publishKey);
    if (!receipt)
      throw new OpensteerError({
        code: "conflict",
        message:
          "The plug-in engine committed the sandbox but its registry version is unavailable.",
      });
    return receipt;
  }

  /** What every committed publish does next, a replayed one included: each step is idempotent. */
  async #published(context: PublisherContext, receipt: PluginCommitReceipt) {
    const { pluginId } = receipt;
    const retired = receipt.retiredServer && serverGeneration(receipt.retiredServer);
    if (retired)
      await this.#options.server.halt(retired).catch(() => {
        throw outcomeUnknown("The computer did not confirm the previous server stopped.");
      });
    if (receipt.revokedAccess.length)
      this.#options.hosting.endVisits(pluginId, receipt.revokedAccess);
    this.#options.revoked(pluginId);
    this.#options.changed(context.owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    return { pluginId, version: receipt.version };
  }

  /**
   * A publish that did not commit: its staged server is halted with evidence, the earlier
   * version's server starts again by the computer's ordinary reconcile, and a plugin that never
   * had a version loses its reserved row.
   */
  async #abandon(owner: UserId, pluginId: string, staged?: StagedServer): Promise<void> {
    if (staged) {
      await this.#options.server.halt(staged).catch(() => {
        throw outcomeUnknown("The unpublished server could not be confirmed stopped.");
      });
      void this.#options.server.reconcile(staged.runnerId).catch(() => undefined);
    }
    await this.#plugins.remove(owner, pluginId, { draft: true }).catch(() => false);
  }

  /**
   * The asker's standing for this command, read where it is called and again in the transaction
   * that writes: what they held may have narrowed. `homeSource` adds the Files switch, for a
   * part read out of Agent home.
   */
  #admission(context: PublisherContext, command: Command, homeSource: boolean) {
    return async (database: Kysely<DatabaseSchema>) => {
      const subject = subjectOf(context);
      await context.proposal?.readmit?.(database);
      const execution =
        subject.kind === "person"
          ? await admitExecution(database, { ownerUserId: context.owner, subject })
          : await admitPluginServerCommand(database, context.owner, subject, command);
      if (
        homeSource &&
        (await admitPluginHomeSource(database, execution, this.#options.runnerActivity)).answer !==
          "now"
      )
        throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
      return execution;
    };
  }
}

function subjectOf(context: PublisherContext): AuthoritySubject {
  return context.authority?.subject ?? context.proposal?.subject ?? { kind: "person" };
}

/** The same command from the same asker is the same publish, whatever it names. */
function publishKey(context: PublisherContext, command: Publish | Install) {
  return {
    callerKey: context.authority?.caller.key ?? `person:${context.owner}`,
    publishKey: command.idempotencyKey,
  };
}

function serverContext(context: PublisherContext, command: Command) {
  return {
    owner: context.owner,
    command,
    ...(context.authority ? { authority: context.authority } : {}),
    ...(context.signal ? { signal: context.signal } : {}),
  };
}

/** A placement the commit retired, as the server part halts it; nothing to halt without one. */
function serverGeneration(placed: PluginPlacedServer): ServerGeneration | null {
  if (!placed.descriptor || placed.version === null) return null;
  return {
    pluginId: placed.pluginId,
    runnerId: placed.computerId,
    version: placed.version,
    generation: Number(placed.generation),
    port: placed.port,
    descriptor: placed.descriptor,
  };
}
