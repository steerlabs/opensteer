import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  hiddenTarget,
  OpensteerError,
  raisedBeforeEffect,
  type ComputerFolder,
  type DeviceId,
  type PluginSource,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  admitPluginPublisher,
  assertHomeTakesChanges,
  assertPluginSourceAllowed,
  assertPluginAllowed,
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
  type PluginUpstream,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import type { CatalogDocument } from "@opensteer/plugin-engine-catalog/feed";
import type { PluginChange, PluginCommand } from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import type { Kysely, Transaction } from "kysely";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { confirmedCommandFailure } from "../commands/command-effect.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import type { SandboxCommit } from "./engine-protocol.js";
import type { PagesPart } from "./parts/pages-part.js";
import { fromAgentHome } from "./parts/server-source.js";
import {
  buildErrorMessage,
  invalidPublication,
  type SandboxInstall,
  type SandboxPart,
  type SandboxSource,
} from "./parts/sandbox-part.js";
import type {
  ServerGeneration,
  ServerPart,
  ServerPublishInput,
  StagedServer,
} from "./parts/server-part.js";
import type { CatalogRelease, PluginCatalog, ReleaseDocument } from "./plugin-catalog.js";
import type { PluginComputer } from "./plugin-computers.js";
import type { PluginHosting } from "./plugin-hosting.js";

type Publish = Extract<PluginCommand, { type: "plugins.publish" }>;
type Install = Extract<PluginCommand, { type: "plugins.install" }>;
type Activate = Extract<PluginCommand, { type: "plugins.version.activate" }>;
type Remove = Extract<PluginCommand, { type: "plugins.remove" }>;
type Update = Extract<PluginCommand, { type: "plugins.update" }>;
type Added = { pluginId: string } & (
  | (Extract<SandboxInstall, { status: "installed" }> & { readonly version: number })
  | Exclude<SandboxInstall, { status: "installed" }>
);
/** A signed Mac app from the catalog: `ServerPart` places it without starting anything. */
type AppServer = Extract<CatalogDocument, { server: unknown }>["server"] & {
  readonly targetDeviceId: DeviceId;
  readonly tools: Extract<CatalogDocument, { server: unknown }>["tools"];
  readonly permissions: readonly string[];
};

/** Who asked for a change to a plugin, as the door or the person's session admitted it. */
export interface PublisherContext {
  readonly owner: UserId;
  /** An agent's command the door admitted; absent on the person's own session. */
  readonly authority?: CommandAuthority;
  /** The agent whose ask the person approved, and its admission where the change is written. */
  readonly subject?: AuthoritySubject;
  /** What the person said yes to of the plugin's connection (`PluginBindingRequest`). */
  readonly compared?: string;
  /**
   * The asker read again in each transaction that writes: an approved ask's admission, or an
   * admitted agent's own standing (a Run's tool grant, a program's binding).
   */
  readonly readmit?: PluginAdmission;
  readonly signal?: AbortSignal;
  /** The Home carrying out its company's rules, which alone may touch a plugin the company gave. */
  readonly company?: true;
}

/** The Host supplies this from dispatch. The store verifies the parent and its grant at commit. */
export function pluginBindingWidening(
  authority: CommandAuthority | undefined,
): PluginBindingWidening {
  if (!authority) return "person";
  const caller = authority.caller;
  return caller.kind === "connection" || caller.agentConnection != null
    ? "parent-delegation"
    : "none";
}

export interface PluginPublisherOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly plugins: PluginStore;
  readonly pages: Pick<PagesPart, "prepare" | "collectGarbage">;
  readonly sandbox: Pick<SandboxPart, "source" | "install" | "activate" | "remove">;
  readonly server: Pick<
    ServerPart,
    "install" | "halt" | "start" | "stop" | "remove" | "deliverDataRemovals"
  > &
    Partial<Pick<ServerPart, "assertServerSupported" | "choose" | "converge" | "online">> & {
      stage(
        input: Omit<Parameters<ServerPart["stage"]>[0], "server"> & {
          readonly server: ServerPublishInput | AppServer;
        },
      ): Promise<StagedServer>;
    };
  readonly hosting: Pick<PluginHosting, "endVisits" | "removed">;
  readonly connections?: Pick<AgentConnectionStore, "preparePluginBinding">;
  readonly catalog: Pick<PluginCatalog, "release">;
  /** The computers a plugin for these platforms can go on. */
  readonly computers: (owner: UserId, platforms: readonly string[]) => Promise<PluginComputer[]>;
  /** The hosting computer's Agent home, which a part's source folder is read from. */
  readonly agentHome: () => Promise<ComputerFolder>;
  readonly deviceRunner: (deviceId: DeviceId) => Promise<RunnerId | undefined>;
  /** A restored Home waits for its owner: a removal it had begun goes on after that. */
  readonly restorePending?: () => boolean;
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

const notFound = () => raisedBeforeEffect(hiddenTarget(commandNotFoundMessage, "not_found"));
const sandboxStays = () =>
  invalidPublication(
    "This plugin has a sandbox. Publish it with one, or remove the plugin and publish a new one.",
  );
const beforeEffect = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw error instanceof Error ? raisedBeforeEffect(error) : error;
  });

/** A staged server as its commit takes it. */
const stagedCommit = ({
  runnerId,
  installationId,
  generation,
  tools,
  desiredState,
}: StagedServer) => ({
  computerId: runnerId,
  installationId,
  generation,
  tools,
  ...(desiredState ? { desiredState } : {}),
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
  readonly #removing = new KeyedMutationQueue();
  /** The sweep that runs, and the one owed to whoever asked meanwhile. */
  #sweep: Promise<void> | null = null;
  #nextSweep: Promise<void> | null = null;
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
    const { execution, binding, widening, reservation } = await beforeEffect(
      (async () => {
        const execution = await admit(this.#options.database);
        if (!sandbox && command.pluginId) await this.#keepsSandbox(owner, command.pluginId);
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
        const widening = pluginBindingWidening(context.authority);
        const reservation = await this.#plugins.reserve({
          ownerId: owner,
          ...(command.pluginId ? { pluginId: command.pluginId } : {}),
          ...(command.expectedVersion ? { expectedVersion: command.expectedVersion } : {}),
          name: command.name,
          ...key,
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
    try {
      // Counted from Agent home only now: the publish is known by the command as it was given.
      const { home, folders } = await beforeEffect(
        (async () => {
          const home = await this.#options.agentHome();
          return { home, folders: partsFromAgentHome(home, command) };
        })(),
      );
      const source =
        folders.sandbox && (await beforeEffect(this.#options.sandbox.source(folders.sandbox.path)));
      const pageSource = selectPageSource(command.pageSource, [
        ...(source?.page ? (["sandbox"] as const) : []),
        ...(pages ? (["pages"] as const) : []),
        ...(server?.kind === "start" && server.page ? (["server"] as const) : []),
      ]);
      const stored =
        folders.pages && (await this.#options.pages.prepare(folders.pages, context.signal));
      staged =
        folders.server &&
        (await this.#options.server.stage({
          ...serverContext(context, command),
          pluginId,
          version: nextVersion,
          server: folders.server,
          sourceRoot: home,
        }));
      const commit: SandboxCommit = {
        ownerId: owner,
        pluginId,
        nextVersion,
        ...(command.expectedVersion ? { expectedVersion: command.expectedVersion } : {}),
        ...key,
        name: command.name,
        threadId: execution.threadId,
        runId: execution.runId,
        pages: stored ?? null,
        server: staged?.descriptor ?? null,
        ...(staged ? { stagedServer: stagedCommit(staged) } : {}),
        binding: binding
          ? {
              originConnectionId: binding.originConnectionId,
              subject: subjectOf(context),
              connection: binding.connection,
              compared: context.compared,
              widening,
            }
          : {
              originConnectionId: execution.agentConnection?.agentConnectionId ?? null,
              subject: subjectOf(context),
              widening: "none",
            },
        pageSource,
      };
      if (source) {
        const installed = await this.#install(context, command, {
          source: { kind: "files", files: source.files },
          homeSource: true,
          name: command.name,
          commit,
          ...(staged ? { serverTools: staged.tools.map((tool) => tool.name) } : {}),
          readmit: async () => void (await admit(this.#options.database)),
        });
        if (installed.status === "build-error")
          throw invalidPublication(
            buildErrorMessage(installed.error, "The sandbox did not build.").slice(0, 1_800),
          );
        receipt = await this.#committed(owner, key);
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
      // An engine that committed and then lost its reply did publish: the receipt says so. Its
      // commit can still land until the halt closes the staged server to it, so that reads again.
      let landed = await this.#landed(owner, key);
      if (!landed) {
        await this.#abandon(owner, pluginId, staged);
        if (staged) landed = await this.#landed(owner, key);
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

  /**
   * A catalog plugin, or a sandbox the Home generates around an MCP, OpenAPI or GraphQL address.
   * One the Home has goes on another computer from the version it keeps, without the catalog.
   * `release` is the one to install otherwise, when the caller already has it.
   */
  async install(
    context: PublisherContext,
    command: Install,
    release?: CatalogRelease,
  ): Promise<Added> {
    const { source } = command;
    if (source.kind !== "catalog")
      // A plugin of the person's own: refused by the reservation where only the company's may be.
      return this.#add(context, command, {
        name: source.name,
        upstream: { origin: source.kind, url: source.url },
        document: { source: { kind: source.kind, url: source.url, name: source.name } },
      });
    const { owner } = context;
    await beforeEffect(this.#admission(context, command, false)(this.#options.database));
    // The company's is another one than the person's of the same name in the catalog.
    const given = release?.company?.key;
    const has = (await this.#plugins.fromCatalog(owner)).find(
      ({ source: from }) =>
        from.id === (release?.id ?? source.catalogId) && from.company?.key === given,
    );
    const placed = has && (await this.#plugins.get(owner, has.id));
    const platforms = placed?.version?.server?.platforms;
    if (placed && platforms) {
      const { id: pluginId } = placed;
      const deviceId = await this.#computer(owner, placed.name, platforms, command);
      const { idempotencyKey } = command;
      await this.#options.server.install({
        ...serverContext(context, {
          type: "plugins.server.install",
          pluginId,
          deviceId,
          idempotencyKey,
        }),
        pluginId,
        deviceId,
      });
      return { pluginId, version: has.activeVersion, status: "installed" };
    }
    const listed = release ?? (await this.#options.catalog.release(source.catalogId));
    const { name } = listed;
    const deviceId =
      listed.platforms && (await this.#computer(owner, name, listed.platforms, command));
    return this.#add(context, command, {
      name,
      release: listed,
      document: await listed.document(),
      ...(deviceId ? { deviceId } : {}),
    });
  }

  /**
   * The catalog's document as a plugin's next version, on the engine app and the computers it has.
   * `automatic` leaves alone a version somebody made or went back to, and an account the new
   * version would need linked again.
   */
  async update(
    context: PublisherContext,
    command: Update,
    release: CatalogRelease,
    automatic: boolean,
  ): Promise<{ version: number } | Exclude<SandboxInstall, { status: "installed" }>> {
    const document = await release.document();
    const [placement] =
      (await this.#plugins.get(context.owner, command.pluginId))?.installations ?? [];
    const result = await this.#add(context, command, {
      name: release.name,
      release,
      document,
      ...(automatic ? { automatic: true } : {}),
      ...(placement?.deviceId ? { deviceId: placement.deviceId } : {}),
    });
    return result.status === "installed" ? { version: result.version } : result;
  }

  /** Where a plugin that runs on a computer goes: the one asked for, or the only one it can. */
  async #computer(
    owner: UserId,
    name: string,
    platforms: readonly string[],
    { deviceId }: Install,
  ): Promise<DeviceId> {
    const computers = await this.#options.computers(owner, platforms);
    const chosen = deviceId
      ? computers.find((computer) => computer.deviceId === deviceId)
      : computers.length === 1
        ? computers[0]
        : undefined;
    if (chosen) return chosen.deviceId;
    throw invalidPublication(
      computers.length === 0
        ? `${name} runs on a Mac, and no Mac is connected to this Home.`
        : `Choose the Mac ${name} goes on (deviceId): ${computers
            .map((computer) => `${computer.name} is ${computer.deviceId}`)
            .join(", ")}.`,
    );
  }

  /** One document that needs nothing from Agent home, onto a new plugin or as the next version. */
  async #add(
    context: PublisherContext,
    command: Install | Update,
    input: {
      readonly name: string;
      readonly document: ReleaseDocument;
      readonly release?: CatalogRelease;
      /** Where a document that is not the catalog's comes from. */
      readonly upstream?: Exclude<PluginSource, { origin: "catalog" | "company" }>;
      readonly deviceId?: DeviceId;
      readonly automatic?: true;
    },
  ): Promise<Added> {
    const { owner } = context;
    const { release, document, automatic } = input;
    const key = publishKey(context, command);
    const admit = this.#admission(context, command, false);
    const execution = await beforeEffect(admit(this.#options.database));
    // Only the company's own files and servers are nobody else's; what it gives of ours stays ours.
    const given = release?.company;
    const onlyTheirs = !!given && !("package" in document);
    const upstream: PluginUpstream | undefined = release && {
      id: release.id,
      ...(onlyTheirs ? { origin: "company" as const } : {}),
      ...(given ? { company: { key: given.key } } : {}),
      digest: release.digest,
      ...(release.default ? { default: true } : {}),
      // The company's word goes over a version somebody made, as the person's own update does.
      ...(automatic && !given ? {} : { asked: true }),
    };
    const reservation = await beforeEffect(
      this.#plugins.reserve({
        ownerId: owner,
        ...(command.type === "plugins.update" ? { pluginId: command.pluginId } : {}),
        name: input.name,
        ...key,
        originConnectionId: execution.agentConnection?.agentConnectionId ?? null,
        ...(given ? { company: true as const } : {}),
        ...(release
          ? {
              source: {
                origin: onlyTheirs ? ("company" as const) : ("catalog" as const),
                id: release.id,
                installed: { version: 1, digest: release.digest },
                ...(given && !onlyTheirs ? { company: { key: given.key } } : {}),
              },
            }
          : input.upstream
            ? { source: input.upstream }
            : {}),
        admit: async (tx) => void (await admit(tx)),
      }),
    );
    const settled = async (receipt: PluginCommitReceipt) => ({
      ...(await this.#published(context, receipt)),
      status: "installed" as const,
    });
    if (reservation.kind === "replay") return settled(reservation.receipt);
    const { pluginId, nextVersion } = reservation;
    // Its author is recorded with the version: catalog code is reviewed upstream, and a wrapper
    // around an address is generated code nobody reviewed.
    const commit = {
      ownerId: owner,
      pluginId,
      nextVersion,
      ...key,
      name: input.name,
      ...(release ? { description: release.description } : {}),
      ...(upstream ? { upstream } : {}),
      binding: {
        originConnectionId: execution.agentConnection?.agentConnectionId ?? null,
        subject: subjectOf(context),
        widening: "none" as const,
      },
    };
    let staged: StagedServer | undefined;
    try {
      if ("server" in document) {
        if (!input.deviceId)
          throw invalidPublication(`${input.name} is on no computer. Install it on one first.`);
        staged = await this.#options.server.stage({
          ...serverContext(context, command),
          pluginId,
          version: nextVersion,
          server: {
            ...document.server,
            targetDeviceId: input.deviceId,
            tools: document.tools,
            permissions: release?.permissions ?? [],
          },
        });
        const placed = staged;
        return await settled(
          await commitPersonalMutation(this.#options.database, (tx) =>
            this.#plugins.commitVersion(tx, {
              ...commit,
              author: "catalog",
              sandbox: null,
              pageSource: null,
              server: placed.descriptor,
              stagedServer: stagedCommit(placed),
              admit: async (inner) => void (await admit(inner)),
            }),
          ),
        );
      }
      const installed = await this.#install(context, command, {
        source: "source" in document ? document.source : { kind: "files", files: document.files },
        homeSource: false,
        name: input.name,
        commit,
        ...(release ? { author: "catalog" } : {}),
        ...(automatic ? { keepsAccounts: true } : {}),
        readmit: async () => void (await admit(this.#options.database)),
      });
      if (installed.status !== "installed") {
        await this.#abandon(owner, pluginId);
        return { pluginId, ...installed };
      }
      return { ...installed, ...(await settled(await this.#committed(owner, key))) };
    } catch (error) {
      let landed = await this.#landed(owner, key);
      if (!landed) {
        await this.#abandon(owner, pluginId, staged);
        if (staged) landed = await this.#landed(owner, key);
      }
      if (landed) return settled(landed);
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
    const app = target.server?.kind === "app";
    const onMacs = () => {
      if (app)
        void this.#options.server
          .choose?.(owner, pluginId, target.version)
          .catch(this.#options.onError);
    };
    // Chosen already, it is tried again on a Mac that could not take it.
    if (target.version === current.version!.version) return onMacs();
    if (current.version!.sandbox && !target.sandbox) throw sandboxStays();
    await beforeEffect(
      (async () => assertPluginSourceAllowed(this.#options.database, current.source, "changed"))(),
    );
    // Kept for 0.1.808: refuse activating a version with a server part on an unsupported computer
    // before stopping a waiting server or committing the version switch.
    if (target.sandbox && target.server && current.installations.length > 1)
      throw invalidPublication("Choose one installation before activating a sandbox.");
    if (target.server?.kind === "start" && current.installations.length > 1)
      throw invalidPublication("Choose one installation before activating a page or start server.");
    if (target.server)
      for (const placement of current.installations) {
        try {
          await this.#options.server.assertServerSupported?.(
            placement.computerId,
            target.server.kind,
            target.server.platforms,
          );
        } catch (error) {
          throw error instanceof Error ? raisedBeforeEffect(error) : error;
        }
      }
    // Each Mac goes on with the app it has until it has the target's.
    const running = current.installations.filter(
      (i) => i.desiredState === "running" && this.#options.server.online?.(i.computerId) !== false,
    );
    const sameServer = app || isDeepStrictEqual(current.version!.server, target.server);
    // The running program is not the target version's: it stops, with evidence, before the switch.
    const stopped: string[] = [];
    const start = async () => {
      for (const installationId of stopped)
        await this.#options.server.start({
          ...serverContext(context, command),
          pluginId,
          installationId,
        });
    };
    try {
      if (!sameServer)
        for (const { installationId } of running) {
          await this.#options.server.stop({
            ...serverContext(context, command),
            pluginId,
            installationId,
          });
          stopped.push(installationId);
        }
      if (target.sandbox)
        await this.#options.sandbox.activate({
          pluginId,
          deploymentId: target.sandbox.deploymentId,
          expectedVersion: current.version!.version,
          publisher: standing(context, command, false),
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
      await start().catch(this.#options.onError);
      throw error;
    }
    // A page the gateway or a server no longer serves: the Home's own visitors end too.
    if (target.pageSource !== "pages" && target.pageSource !== "server")
      this.#options.hosting.endVisits(pluginId);
    this.#options.revoked(pluginId);
    this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    if (target.server) await start();
    onMacs();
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
    // What the company takes back is no new work: it goes also from a Home that may start none.
    const admit = context.company
      ? (database: Kysely<DatabaseSchema>) =>
          beforeEffect(
            (async () => {
              await assertHomeTakesChanges(database);
              await context.readmit?.(database as Transaction<DatabaseSchema>);
            })(),
          )
      : this.#admission(context, command, false);
    const versions = await beforeEffect(
      (async () => {
        await admit(this.#options.database);
        const versions = await this.#plugins.versions(owner, pluginId);
        if (versions.length === 0) throw notFound();
        if (!context.company)
          await assertPluginAllowed(this.#options.database, pluginId, "removed");
        return versions;
      })(),
    );
    if (versions.some((version) => version.sandbox))
      await this.#options.sandbox.remove(
        pluginId,
        async () => void (await admit(this.#options.database)),
        context.company,
      );
    else await this.#plugins.markDeleting(owner, pluginId, async (tx) => void (await admit(tx)));
    this.#options.hosting.endVisits(pluginId);
    this.#options.revoked(pluginId);
    this.#options.changed(owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    await this.#removeHidden({ ...serverContext(context, command), pluginId });
  }

  /**
   * What a removal does once the plugin is hidden, and the start's sweep again for one left
   * hidden. The server stops and its data is queued first: neither waits for the cloud. One at
   * a time per plugin, and nothing for one that is gone by its turn.
   */
  #removeHidden(input: Parameters<PluginPublisherOptions["server"]["remove"]>[0]): Promise<void> {
    const { owner, pluginId } = input;
    return this.#removing.run(pluginId, async () => {
      if (!(await this.#plugins.deleting(owner)).includes(pluginId)) return;
      await this.#options.cancelPlugin?.(owner, pluginId);
      try {
        await this.#options.server.remove(input);
        await this.#options.hosting.removed(pluginId);
        await this.#plugins.remove(owner, pluginId);
      } finally {
        // Data no placement names goes from the computer now; its next connect retries.
        void this.#options.server.deliverDataRemovals().catch(this.#options.onError);
      }
    });
  }

  /**
   * Finishes the removals a stopped Host left. A server not confirmed stopped, or a cloud copy not
   * confirmed gone, keeps its plugin hidden for the next sweep, and says why. Calls coalesce: one
   * sweep runs, and whoever asks meanwhile gets the one after it.
   */
  finishRemovals(owner: UserId): Promise<void> {
    if (this.#sweep)
      return (this.#nextSweep ??= this.#sweep
        .catch(() => undefined)
        .then(() => {
          this.#nextSweep = null;
          return this.finishRemovals(owner);
        }));
    this.#sweep = this.#sweepRemovals(owner).finally(() => {
      this.#sweep = null;
    });
    return this.#sweep;
  }

  async #sweepRemovals(owner: UserId): Promise<void> {
    for (const pluginId of await this.#plugins.deleting(owner))
      await this.#removeHidden({
        owner,
        pluginId,
        command: { type: "plugins.remove", pluginId, idempotencyKey: `sweep:${pluginId}` },
      }).catch(this.#options.onError);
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
      if (!this.#options.restorePending?.()) await this.finishRemovals(owner);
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
   * The engine keeps an app's schedules, webhooks and tools for as long as the app exists, and
   * has no way to switch one off: a plugin whose active version has a sandbox keeps one.
   */
  async #keepsSandbox(owner: UserId, pluginId: string): Promise<void> {
    if ((await this.#plugins.get(owner, pluginId))?.version?.sandbox) throw sandboxStays();
  }

  /** The engine builds the source and commits `commit` in its deploy transaction. */
  #install(
    context: PublisherContext,
    command: Publish | Install | Update,
    input: {
      readonly source: SandboxSource;
      /** Whether the source was read out of Agent home. */
      readonly homeSource: boolean;
      readonly name?: string;
      readonly commit: SandboxCommit;
      readonly serverTools?: readonly string[];
      readonly author?: "catalog";
      readonly keepsAccounts?: true;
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
    for (const row of receipt.otherRetiredServers ?? []) {
      const server = serverGeneration(row);
      if (server) void this.#options.server.halt(server).catch(this.#options.onError);
    }
    // The version is live whatever its computer says: a stop it can't confirm now is asked for
    // again when it connects.
    if (retired) await this.#options.server.halt(retired).catch(this.#options.onError);
    if (receipt.revokedAccess.length)
      this.#options.hosting.endVisits(pluginId, receipt.revokedAccess);
    this.#options.revoked(pluginId);
    this.#options.changed(context.owner, { pluginIds: [pluginId], viewPluginIds: [pluginId] });
    void this.#options.server
      .converge?.(context.owner, pluginId, receipt.version)
      .catch(this.#options.onError);
    return { pluginId, version: receipt.version };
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

/** The parts with their folders counted from Agent home, whichever way the agent named them. */
export function partsFromAgentHome(home: ComputerFolder, { parts }: Pick<Publish, "parts">) {
  const { sandbox, pages, server } = parts;
  const elsewhere = server?.kind === "start" && server.sourceOnTarget;
  return {
    ...parts,
    ...(sandbox ? { sandbox: { ...sandbox, path: fromAgentHome(home, sandbox.path) } } : {}),
    ...(pages ? { pages: { ...pages, path: fromAgentHome(home, pages.path) } } : {}),
    ...(server && "source" in server && server.source !== undefined && !elsewhere
      ? { server: { ...server, source: fromAgentHome(home, server.source) } }
      : {}),
  } as Publish["parts"];
}

/**
 * The same command from the same asker is the same publish, whatever it names. The key is bound
 * to that exact command: another under it is an idempotency conflict, never answered as this one.
 */
type PublishKey = ReturnType<typeof publishKey>;
function publishKey(context: PublisherContext, command: Publish | Install | Update) {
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
    installationId: placed.installationId ?? placed.pluginId,
    runnerId: placed.computerId,
    version: placed.version,
    generation: Number(placed.generation),
    port: placed.port,
    descriptor: placed.descriptor,
  };
}
