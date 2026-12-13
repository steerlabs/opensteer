import type { Command } from "@opensteer/protocol/command-table";
import { createHash } from "node:crypto";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { z } from "zod";
import type { PresenceWidensCheck } from "../commands/presence.js";
import { ownerManagementResults, EngineWorkflowRunSchema } from "./engine-feature-schemas.js";
import { OpensteerError, type UserId } from "@opensteer/core";
import {
  pluginDetailPageMax,
  pluginReads,
  rpcSuccess,
  type HostApiHandlers,
  type HostApiServerContext,
  appShareNext,
  type PluginChange,
  type PluginResourceCategory,
  type PluginsInstalledFilter,
  type PluginCommand,
  type PluginCommandResult,
  type PluginEngineStateView,
} from "@opensteer/protocol";
import type {
  AgentConnectionStore,
  AuthoritySubject,
  CommandIdentity,
  PluginAgentStore,
  PluginBindingWidening,
  PluginStore,
} from "@opensteer/database";
import { requireSession } from "../server/rpc-context.js";
import {
  ConsentSchema,
  type PluginCaller,
  type PluginConsent,
  type PluginJson,
} from "./engine-protocol.js";
import type { PluginService, PluginServiceState } from "./plugin-service.js";
import { assertCallerStanding, type CommandAuthority } from "../commands/dispatch.js";
import type { CommandProposal } from "../commands/actor.js";
import { defaultCatalogEntry, type DefaultPlugin } from "./default-plugins.js";
import { hostError, installFailure } from "./parts/sandbox-part.js";
import {
  accountReview,
  catalogEntry,
  catalogPage,
  detailPage,
  savedAccounts,
  scheduleRuns,
  unlistedHostCode,
  webhookSetup,
  workflowRuns,
  type HostCodeView,
} from "./parts/sandbox-screens.js";
import type { HostTools } from "./host/host-tools.js";
import type { HostBackground } from "./host/host-background.js";
import {
  hostScheduleRuns,
  hostWorkflowRuns,
  hostBackgroundCommand,
} from "./host/host-resources.js";
import type { HostPart } from "./host/host-part.js";
import type { PluginHostState } from "./host/host-process.js";
import { keysetPage } from "./keyset-page.js";
import type { ServerPart } from "./parts/server-part.js";
import {
  agentInventory,
  deviceDataTool,
  installedList,
  installedPage,
  pluginScreen,
  type LocalTool,
  type PluginCatalogue,
} from "./plugin-catalogue.js";
import type { PluginHosting } from "./plugin-hosting.js";
import type { PluginPageGateway, PluginPages } from "./plugin-page-gateway.js";
import type { PluginPublisher, PublisherContext } from "./plugin-publisher.js";

type ConnectionCommand = Extract<PluginCommand, { type: "plugins.connection.set" }>;
/**
 * The person's own authority over their plugins. Every call acts as the
 * personal owner; no caller context ever comes from a client.
 */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };
/** The plugin's record and its served page changed: its open tabs and views reload. */
const pageChange = (pluginId: string) => ({ pluginIds: [pluginId], viewPluginIds: [pluginId] });
const notFound = () =>
  new OpensteerError({ code: "not_found", message: "That item is unavailable." });

type Service = Pick<
  PluginService,
  | "state"
  | "installedInventoryEmpty"
  | "installed"
  | "detail"
  | "detailSection"
  | "scheduleApprovals"
  | "catalogList"
  | "catalogDetail"
  | "icons"
  | "install"
  | "activate"
  | "remove"
  | "accounts"
  | "createApiKeyAccount"
  | "removeAccount"
  | "reviewAccountLink"
  | "linkAccount"
  | "unlinkAccount"
  | "manage"
  | "resourcesUpdate"
>;

export interface PluginOwnerApiOptions {
  readonly service: Service;
  /** Every change to which parts a plugin has. */
  readonly publisher: Pick<
    PluginPublisher,
    "publish" | "install" | "activate" | "remove" | "place"
  >;
  /** The inventory every plugin list, screen and version list reads. */
  readonly catalogue: Pick<PluginCatalogue, "list" | "row" | "detail" | "versions">;
  readonly plugins: Pick<PluginStore, "get" | "rename">;
  /** The defaults this Home ships that the person does not have, which the catalog lists first. */
  readonly defaultCatalog?: (owner: UserId, search?: string) => Promise<readonly DefaultPlugin[]>;
  /** Who a page is shared with, and its cloud copy. */
  readonly hosting: Pick<
    PluginHosting,
    "grantAccess" | "revokeAccess" | "deploy" | "cancel" | "remove" | "logs"
  >;
  readonly server: Pick<ServerPart, "start" | "stop" | "secrets">;
  readonly pages?: Pick<PluginPages, "view">;
  readonly webhooks?: {
    service: Pick<PluginService, "webhook" | "readStream">;
    origin: () => Promise<string | undefined>;
  };
  readonly settings: Pick<PluginAgentStore, "settings" | "versionAuthors" | "setAccess">;
  readonly connections?: Pick<AgentConnectionStore, "bindPlugin" | "preparePluginBinding">;
  readonly call?: import("./plugin-executions.js").PluginExecutions["callOwner"];
  /** Fulfils Requests waiting on this link; called after a person-reviewed link commits. */
  readonly accountLinked: (input: {
    owner: UserId;
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    consent: PluginConsent;
    settlementSessionId?: string;
  }) => Promise<void>;
  readonly assertOwner: (userId: UserId) => Promise<void>;
  /** The owner's device data apps and local servers in the plugin namespace, read live. */
  readonly localTools?: (owner: UserId, id?: string) => Promise<readonly LocalTool[]>;
  readonly cancelPlugin?: (owner: UserId, plugin: string) => Promise<void>;
  /** Tells the owner's clients to reread what they show. */
  readonly changed: (owner: UserId, change?: PluginChange) => void;
  /** A published version has a page: counted, anonymously, as the `app_publish` feature. */
  readonly pagePublished?: () => void;
  /** Plugins whose code runs on the plugin host: their account hooks and their source. */
  readonly host?: Pick<HostPart, "unlinking" | "accountsChanged" | "source">;
  /** What a host plugin's code shows: its tools, skills, schedules and workflows. */
  readonly hostTools?: HostTools;
  readonly background?: Pick<HostBackground, "changed">;
  readonly hostCode?: (owner: UserId, pluginId: string) => Promise<HostCodeView>;
  /** The plugin host's state, shown in the engine's banner when the engine itself is fine. */
  readonly hostState?: () => PluginHostState;
  /** A follow-up that failed after its command's effect settled. */
  readonly onError?: (error: unknown) => void;
  /** Records who a workflow start runs under, by its key, before the engine makes it. */
  readonly recordWorkflowStart?: (
    owner: UserId,
    subject: CommandAuthority["subject"],
    pluginId: string,
    key: string,
  ) => Promise<void>;
}

export function pluginEngineStateView(state: PluginServiceState): PluginEngineStateView {
  const status =
    state.status === "ready"
      ? "ready"
      : state.status === "starting" || state.status === "restarting"
        ? "starting"
        : state.status === "unavailable"
          ? "unavailable"
          : "idle";
  return {
    status,
    ...(state.unavailable ? { unavailable: state.unavailable } : {}),
    ...(status === "unavailable" && state.reason ? { reason: state.reason.slice(0, 500) } : {}),
  };
}

/**
 * The person's plugin reads and every plugin command, routed: a read to the catalogue or the
 * sandbox's screens, a command to the publisher, a part, hosting or the engine. Nothing is decided
 * here but who the command acts as and which plugin's queue it waits in.
 */
export class PluginOwnerApi {
  engineState(): PluginEngineStateView {
    const engine = pluginEngineStateView(this.#options.service.state());
    const host = this.#options.hostState?.();
    if (engine.status === "unavailable" || host?.status !== "unavailable") return engine;
    return {
      status: "unavailable",
      ...(host.unavailable ? { unavailable: host.unavailable } : {}),
      ...(host.reason ? { reason: host.reason.slice(0, 500) } : {}),
    };
  }
  readonly #options: PluginOwnerApiOptions;
  readonly pages: PluginOwnerApiOptions["pages"];
  readonly webhooks: PluginOwnerApiOptions["webhooks"];
  #gateway: Pick<PluginPageGateway, "requireAppAddress" | "entryUrl"> | undefined;
  gateway(gateway: Pick<PluginPageGateway, "requireAppAddress" | "entryUrl">) {
    this.#gateway = gateway;
  }
  /** Retried commands from a weak connection resolve to the first attempt's result. */
  readonly #recent = new Map<string, Promise<PluginCommandResult>>();
  readonly #versions = new KeyedMutationQueue();
  constructor(options: PluginOwnerApiOptions) {
    this.#options = options;
    this.pages = options.pages;
    this.webhooks = options.webhooks;
  }

  async #owner(context: HostApiServerContext) {
    const session = requireSession(context);
    await this.#options.assertOwner(session.user.id);
    return session;
  }
  #call<T>(promise: Promise<T>): Promise<T> {
    return promise.catch(hostError);
  }

  /** Every plugin an agent may see, as its list shows it: the inventory cut to `visible`. */
  agentInventory(
    userId: UserId,
    visible: (pluginId: string) => boolean,
    filter: PluginsInstalledFilter = {},
  ) {
    return agentInventory(this.#options.catalogue, userId, visible, filter);
  }

  /** The engine's version ID of a plugin's numbered version, when it has a sandbox. */
  async engineVersion(userId: UserId, pluginId: string, version: number) {
    const plugin = await this.#options.plugins.get(userId, pluginId, version);
    return plugin?.version?.sandbox?.deploymentId;
  }

  /** The source a host plugin's version was built from; undefined for any other plugin. */
  hostSource(userId: UserId, pluginId: string, version?: number) {
    return this.#options.host?.source(userId, pluginId, version) ?? Promise.resolve(undefined);
  }

  /** A host plugin's code as its screens list it, or undefined for any other plugin. */
  async #hostCode(userId: UserId, pluginId: string) {
    // Any other plugin, or none, reads as it always did: through the engine.
    if (!(await this.#options.catalogue.row(userId, pluginId))?.host) return undefined;
    return (await this.#options.hostCode?.(userId, pluginId)) ?? unlistedHostCode;
  }

  /** One plugin with everything its screen shows; outside the owner's plugins, not found. */
  detail(userId: UserId, pluginId: string, signal?: AbortSignal) {
    return pluginScreen(this.#options, userId, pluginId, signal);
  }

  review(
    input: { pluginId: string; requirement: string; scope: "app" | "user" },
    userId: UserId,
    signal?: AbortSignal,
  ) {
    return accountReview(this.#options, input, userId, signal);
  }

  async #defaultCatalog(owner: UserId, search?: string) {
    return (await this.#options.defaultCatalog?.(owner, search)) ?? [];
  }

  async callTool(...args: Parameters<NonNullable<PluginOwnerApiOptions["call"]>>) {
    if (!this.#options.call) throw notFound();
    return this.#options.call(...args);
  }

  /** The reads, registered on a personal Host only. */
  reads(): Pick<HostApiHandlers, keyof typeof pluginReads> {
    const { service, catalogue } = this.#options;
    const origin = this.webhooks?.origin;
    return {
      "plugins.call": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.callTool(session.user.id, input, context.signal));
      },
      "plugins.page.view": async (input, context) => {
        const session = await this.#owner(context);
        this.#gateway?.requireAppAddress();
        // One page path for every plugin, whatever part serves its page.
        if (!this.pages)
          throw new OpensteerError({ code: "not_found", message: "Plugin pages are unavailable" });
        const view = await this.pages.view(
          session.user.id,
          input.pluginId,
          input.theme,
          input.path,
        );
        const entryUrl = this.#gateway?.entryUrl(
          input.pluginId,
          session,
          input.theme,
          context.headers,
          input.path,
        );
        return rpcSuccess({ ...view, ...(entryUrl ? { entryUrl } : {}) });
      },
      "plugins.installed.list": async (input, context) => {
        const session = await this.#owner(context);
        const list = await installedList(this.#options, session.user.id, input, context.signal);
        return rpcSuccess({ engine: this.engineState(), ...list });
      },
      "plugins.installed.page": async ({ cursor, ...filter }, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(
          await installedPage(this.#options, session.user.id, filter, cursor, context.signal),
        );
      },
      "devices.data-tools.get": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await deviceDataTool(this.#options, session.user.id, input.id));
      },
      "plugins.hosted.logs": async (input, context) => {
        const session = await this.#owner(context);
        const logs = await this.#options.hosting.logs(session.user.id, input.pluginId);
        return rpcSuccess({ pluginId: input.pluginId, ...logs });
      },
      "plugins.server.secrets.list": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess({
          secrets: await this.#options.server.secrets.list(session.user.id, input.pluginId),
        });
      },
      "plugins.get": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.detail(session.user.id, input.pluginId));
      },
      "plugins.tools.list": async (input, context) => {
        const session = await this.#owner(context);
        const code = await this.#hostCode(session.user.id, input.pluginId);
        if (code) {
          const tools = keysetPage([...code.tools], (tool) => tool.name, {
            scope: `host-tools/${input.pluginId}`,
            ...(input.cursor ? { cursor: input.cursor } : {}),
            max: pluginDetailPageMax,
          });
          return rpcSuccess({ tools: tools.items, cursor: tools.cursor });
        }
        const page = await detailPage(service, input.pluginId, "tools", input.cursor);
        return rpcSuccess({
          tools: z
            .array(z.object({ name: z.string(), description: z.string(), readOnly: z.boolean() }))
            .parse(page.items),
          cursor: page.cursor,
        });
      },
      "plugins.skills.list": async (input, context) => {
        const session = await this.#owner(context);
        const code = await this.#hostCode(session.user.id, input.pluginId);
        if (code) {
          const skills = keysetPage([...code.skills], (skill) => skill.name, {
            scope: `host-skills/${input.pluginId}`,
            ...(input.cursor ? { cursor: input.cursor } : {}),
            max: pluginDetailPageMax,
          });
          return rpcSuccess({ skills: skills.items, cursor: skills.cursor });
        }
        const page = await detailPage(service, input.pluginId, "skills", input.cursor);
        return rpcSuccess({
          skills: z
            .array(z.object({ name: z.string(), description: z.string() }))
            .parse(page.items),
          cursor: page.cursor,
        });
      },
      "plugins.versions.list": async (input, context) => {
        const session = await this.#owner(context);
        const page = await catalogue.versions(session.user.id, input.pluginId, {
          max: pluginDetailPageMax,
          ...(input.cursor ? { cursor: input.cursor } : {}),
        });
        if (page.count === 0) throw notFound();
        return rpcSuccess({ versions: page.items, cursor: page.cursor });
      },
      "plugins.catalog.list": async (input, context) => {
        const session = await this.#owner(context);
        const shipped = input.cursor
          ? []
          : await this.#defaultCatalog(session.user.id, input.search);
        return rpcSuccess(await catalogPage(service, input, shipped.map(defaultCatalogEntry)));
      },
      "plugins.catalog.get": async (input, context) => {
        const session = await this.#owner(context);
        const shipped = (await this.#defaultCatalog(session.user.id)).find(
          ({ catalogId }) => catalogId === input.catalogId,
        );
        return rpcSuccess(
          shipped
            ? defaultCatalogEntry(shipped)
            : catalogEntry(await this.#call(service.catalogDetail({ id: input.catalogId }, owner))),
        );
      },
      "plugins.icons.get": async (input, context) => {
        await this.#owner(context);
        return rpcSuccess(await this.#call(service.icons({ refs: input.refs }, owner)));
      },
      "plugins.accounts.list": async (_input, context) => {
        await this.#owner(context);
        return rpcSuccess(await savedAccounts(service));
      },
      "plugins.account.review": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.review(input, session.user.id));
      },
      "plugins.schedule.runs": async (input, context) => {
        const session = await this.#owner(context);
        if (this.#options.hostTools) {
          const result = await hostScheduleRuns(this.#options.hostTools, session.user.id, input);
          if (result) return rpcSuccess(result);
        }
        return rpcSuccess(await scheduleRuns(service, input));
      },
      "plugins.workflow.runs": async (input, context) => {
        const session = await this.#owner(context);
        // Workflows run only in a sandbox: a plugin without one truthfully has none. A host
        // plugin's workflows are its own background work's.
        const row = await catalogue.row(session.user.id, input.pluginId);
        if (!row) throw notFound();
        if (row.host && this.#options.hostTools) {
          const result = await hostWorkflowRuns(this.#options.hostTools, session.user.id, input);
          if (result) return rpcSuccess(result);
        }
        if (!row.sandbox || row.host) return rpcSuccess({ runs: [], cursor: null });
        return rpcSuccess(await workflowRuns(service, input));
      },
      "plugins.webhook.setup.get": async (input, context) => {
        await this.#owner(context);
        return rpcSuccess(await webhookSetup({ service, origin }, input));
      },
    };
  }

  /** `commands.dispatch` for plugin commands; the caller has already parsed the command. */
  /**
   * `widens`: the person's door asking them present, called only by a change that lets agents
   * do more (raising a plugin's access), under that setting's row lock.
   */
  async command(
    command: PluginCommand,
    context: HostApiServerContext,
    proposal?: CommandProposal,
    widens?: PresenceWidensCheck,
  ) {
    const session = await this.#owner(context);
    const key =
      command.type === "plugins.workflow.start"
        ? workflowStartKey(session.user.id, command, proposal?.subject)
        : `${session.user.id}:${command.type}:${command.idempotencyKey}`;
    const existing = this.#recent.get(key);
    if (existing) return existing;
    const run = () => this.#run(command, session.user.id, session.id, proposal, undefined, widens);
    // One change at a time per plugin; a new plugin's publish is alone under its own key.
    const queueKey =
      queuedForPerson.has(command.type) &&
      (("pluginId" in command && command.pluginId) ||
        (command.type === "plugins.publish" && `new:${session.user.id}:${command.idempotencyKey}`));
    const result = queueKey ? this.#versions.run(queueKey, run) : run();
    this.#recent.set(key, result);
    result.catch(() => this.#recent.delete(key));
    if (this.#recent.size > 200) this.#recent.delete(this.#recent.keys().next().value!);
    return result;
  }

  /**
   * An agent's plugin command, after the door admitted it: as the subject the door admitted. A
   * command with its own authority on the effect (a publish, a placement, a connection) hands it
   * on; any other acts as the owner, its attempt recorded by the door under that admission.
   */
  async agentCommand(command: PluginCommand, authority: CommandAuthority) {
    const run = () => this.#run(command, authority.caller.userId, null, undefined, authority);
    const queueKey =
      ("pluginId" in command && command.pluginId) ||
      (command.type === "plugins.publish" &&
        `new:${authority.caller.key}:${command.idempotencyKey}`);
    return queueKey ? this.#versions.run(queueKey, run) : run();
  }

  /**
   * Who asks, as the publisher and the parts admit them where they write. Each write transaction
   * reads the asker again: the approved ask's admission, or the agent's own standing (a Run's
   * tool grant, a program's binding) beside the command's admission.
   */
  #context(
    userId: UserId,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ): PublisherContext {
    const readmit: PublisherContext["readmit"] =
      proposal?.readmit ??
      (authority && ((transaction) => assertCallerStanding(transaction, authority.caller)));
    return {
      owner: userId,
      ...(authority ? { authority } : {}),
      ...(proposal?.subject ? { subject: proposal.subject } : {}),
      ...(readmit ? { readmit } : {}),
    };
  }

  async #setConnection(
    userId: UserId,
    command: ConnectionCommand,
    subject: AuthoritySubject,
    identity: CommandIdentity,
    widening: PluginBindingWidening,
    widens?: PresenceWidensCheck,
  ) {
    if (!this.#options.connections)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    await this.#options.connections.bindPlugin({
      userId,
      pluginId: command.pluginId,
      subject,
      connection: command.connection,
      identity,
      widening,
      ...(widens ? { widens } : {}),
    });
    this.#options.changed(userId);
    return { type: command.type } as const;
  }

  async #configureSchedule(
    command: Command<"plugins.schedule.configure">,
    subject: AuthoritySubject,
    key: string,
    userId: UserId,
  ) {
    await this.#call(
      this.#options.service.manage(
        {
          operation: "schedules.configure",
          input: {
            app: command.pluginId,
            name: command.schedule,
            enabled: command.enabled,
            enabler: z.json().parse(subject),
            key,
          },
        },
        owner,
      ),
    );
    this.#options.changed(userId, { pluginIds: [command.pluginId], categories: ["schedules"] });
    return { type: command.type } as const;
  }

  /**
   * One plugin command. `authority` is an agent the door admitted; without it the person asked,
   * with `proposal` when they approved an agent's Request. Handlers that check standing at the
   * effect use this authority to do it.
   */
  async #run(
    command: PluginCommand,
    userId: UserId,
    /** The person's session; null for an agent the door admitted, which links no account. */
    sessionId: string | null,
    proposal?: CommandProposal,
    authority?: CommandAuthority,
    widens?: PresenceWidensCheck,
  ): Promise<PluginCommandResult> {
    const { service, settings, publisher, hosting, server } = this.#options;
    const context = this.#context(userId, authority, proposal);
    const asOwner = this.#context(userId, undefined, proposal);
    const actor = authority
      ? ({ kind: "agent", authority } as const)
      : ({ kind: "person", ownerId: userId } as const);
    const subject = authority?.subject ?? proposal?.subject;
    const creationKey = JSON.stringify([userId, command.type, command.idempotencyKey]);
    const changed = () => this.#options.changed(userId);
    const resourceChanged = (pluginId: string, ...categories: PluginResourceCategory[]) =>
      this.#options.changed(userId, { pluginIds: [pluginId], categories });
    const manage = async (operation: keyof typeof ownerManagementResults, input: object) =>
      ownerManagementResults[operation].parse(
        await this.#call(
          service.manage({ operation, input: input as Record<string, PluginJson> }, owner),
        ),
      );
    if (this.#options.hostTools) {
      const result = await hostBackgroundCommand(this.#options.hostTools, userId, command);
      if (result) return result;
    }
    switch (command.type) {
      case "plugins.publish": {
        const published = await publisher.publish(
          widens ? { ...context, widens } : context,
          command,
        );
        const { pagePublished } = this.#options;
        // Counting is never part of the publication: a failed read only goes uncounted.
        if (pagePublished)
          void this.#options.catalogue
            .row(userId, published.pluginId)
            .then((row) => row?.summary.hasPage && pagePublished())
            .catch(() => {});
        return { type: command.type, ...published };
      }
      case "plugins.connection.set": {
        // A connected agent (or a Run/automation in its lineage) delegates within its own grant
        // (verified with `parentConnectionId !== null` under the binding's row lock). A
        // connectionless agent never widens on its own ("none"); the person confirms via `widens`.
        const hasParentConnection =
          authority !== undefined &&
          (authority.caller.kind === "connection" || authority.caller.agentConnection != null);
        return this.#setConnection(
          userId,
          command,
          subject ?? { kind: "person" },
          authority?.identity ?? {
            type: command.type,
            requestedBy: userId,
            idempotencyKey: command.idempotencyKey,
            request: { pluginId: command.pluginId, connection: command.connection },
            authoritySource: { kind: "person" },
            ...(proposal?.readmit ? { admit: proposal.readmit } : {}),
          },
          hasParentConnection ? "parent-delegation" : "none",
          widens,
        );
      }
      case "plugins.install": {
        const result = await publisher.install(context, command).catch(hostError);
        return {
          type: command.type,
          result:
            result.status === "build-error"
              ? { status: "build-error", message: installFailure(result.error) }
              : {
                  status: "installed",
                  pluginId: result.pluginId,
                  ...(result.warnings ? { warnings: [...result.warnings] } : {}),
                },
        };
      }
      case "plugins.version.activate": {
        const { warnings } = await publisher.activate(context, command).catch(hostError);
        return { type: command.type, ...(warnings.length ? { warnings: [...warnings] } : {}) };
      }
      case "plugins.remove":
        await publisher.remove(context, command).catch(hostError);
        return { type: command.type };
      case "plugins.rename":
        // The name is the plugin's own record; its tab's title follows in the same transaction.
        await this.#options.plugins.rename(userId, command.pluginId, command.name);
        this.#options.changed(userId, pageChange(command.pluginId));
        return { type: command.type };
      case "plugins.share.grant":
      case "plugins.share.revoke": {
        // Who other than the person may open a plugin's page: stored pages and a server's page.
        const result: PluginCommandResult =
          command.type === "plugins.share.grant"
            ? {
                type: command.type,
                pluginId: command.pluginId,
                shared: true,
                next: appShareNext,
                ...(await hosting.grantAccess(actor, command)),
              }
            : { type: command.type, ...(await hosting.revokeAccess(actor, command)) };
        this.#options.changed(userId, { pluginIds: [command.pluginId] });
        return result;
      }
      case "plugins.server.secrets.set":
        await server.secrets.set({
          ...asOwner,
          command,
          pluginId: command.pluginId,
          secrets: command.secrets,
        });
        this.#options.changed(userId, { pluginIds: [command.pluginId] });
        return { type: command.type };
      case "plugins.server.start":
      case "plugins.server.stop": {
        // The part announces its own change.
        const input = { ...context, command, pluginId: command.pluginId };
        await (command.type === "plugins.server.start" ? server.start(input) : server.stop(input));
        return { type: command.type };
      }
      case "plugins.server.place":
        return { type: command.type, ...(await publisher.place(context, command)) };
      case "plugins.hosted.deploy":
      case "plugins.hosted.cancel":
      case "plugins.hosted.remove": {
        // A plugin's cloud copy: the page source of its active version is what ships.
        let result: PluginCommandResult;
        if (command.type === "plugins.hosted.deploy")
          result = { type: command.type, ...(await hosting.deploy(actor, command)) };
        else {
          await (command.type === "plugins.hosted.cancel"
            ? hosting.cancel(actor, command)
            : hosting.remove(actor, command));
          result = { type: command.type };
        }
        this.#options.changed(userId, { pluginIds: [command.pluginId] });
        return result;
      }
      case "plugins.access.set": {
        // A server's tools list under its provider name; access is the plugin's.
        const pluginId = command.pluginId.startsWith("app_server_")
          ? (await this.#options.catalogue.list(userId, {}, undefined, 500)).items.find(
              (row) => row.provider === command.pluginId,
            )?.summary.id
          : command.pluginId;
        if (!pluginId) throw notFound();
        await settings.setAccess(userId, pluginId, command.access, widens);
        await this.#options.background?.changed(pluginId);
        if (command.access === "off") await this.#options.cancelPlugin?.(userId, pluginId);
        // Off takes the page away, and On brings it back.
        this.#options.changed(userId, pageChange(pluginId));
        return { type: command.type, access: command.access };
      }
      case "plugins.account.create": {
        const account = await this.#call(
          service.createApiKeyAccount(
            {
              provider: command.provider,
              method: command.method,
              fields: command.fields,
              key: creationKey,
              ...(command.label ? { label: command.label } : {}),
            },
            owner,
          ),
        );
        if (command.link)
          await this.#link(
            { ...command.link, accountId: account.id },
            userId,
            personSession(sessionId),
          );
        changed();
        return {
          type: command.type,
          account: {
            id: account.id,
            provider: account.provider,
            label: account.label.slice(0, 240),
          },
        };
      }
      case "plugins.account.remove": {
        const { affectedPlugins } = await this.#call(
          service.removeAccount({ account: command.accountId }, owner),
        );
        await Promise.all(
          affectedPlugins.map((plugin) => this.#options.cancelPlugin?.(userId, plugin)),
        );
        changed();
        return { type: command.type };
      }
      case "plugins.account.link":
        await this.#link(command, userId, personSession(sessionId));
        changed();
        return { type: command.type };
      case "plugins.account.unlink": {
        const { host } = this.#options;
        const reported = (error: unknown) => this.#options.onError?.(error);
        const link = {
          requirement: command.requirement,
          scope: command.scope,
          account: command.accountId,
        };
        // Its unlink hooks run while the account's token still works; a failing hook never
        // keeps the account linked.
        await host?.unlinking(userId, command.pluginId, link).catch(reported);
        await this.#call(service.unlinkAccount({ plugin: command.pluginId, ...link }, owner));
        await host?.accountsChanged(userId, command.pluginId).catch(reported);
        await this.#options.cancelPlugin?.(userId, command.pluginId);
        changed();
        return { type: command.type };
      }
      case "plugins.schedule.configure":
        return this.#configureSchedule(
          command,
          subject ?? { kind: "person" },
          authority ? JSON.stringify([authority.caller.key, command.idempotencyKey]) : creationKey,
          userId,
        );
      case "plugins.schedule.run":
        // The engine's own record of this key: the same run again is the same run, never another.
        await this.#call(
          service.resourcesUpdate(
            {
              pluginId: command.pluginId,
              change: {
                action: "schedule.run",
                schedule: command.schedule,
                scheduleId: command.scheduleId,
              },
              key: createHash("sha256").update(creationKey).digest("hex"),
            },
            owner,
          ),
        );
        resourceChanged(command.pluginId, "schedules", "scheduledRuns");
        return { type: command.type };
      case "plugins.workflow.start": {
        const key = workflowStartKey(userId, command, subject);
        await this.#options.recordWorkflowStart?.(
          userId,
          subject ?? { kind: "person" },
          command.pluginId,
          key,
        );
        const run = EngineWorkflowRunSchema.parse(
          await manage("workflowRuns.start", {
            app: command.pluginId,
            workflow: command.workflow,
            input: command.input,
            key,
          }),
        );
        resourceChanged(command.pluginId, "workflowRuns");
        return { type: command.type, runId: run.id };
      }
      case "plugins.workflow.stop":
        await manage("workflowRuns.stop", { app: command.pluginId, run: command.runId });
        resourceChanged(command.pluginId, "workflowRuns");
        return { type: command.type };
      case "plugins.webhook.remove":
      case "plugins.webhook.removal.confirm":
        await manage(
          command.type === "plugins.webhook.remove" ? "webhooks.remove" : "webhooks.confirmRemoval",
          { app: command.pluginId, subscription: command.webhookId },
        );
        resourceChanged(command.pluginId, "webhooks");
        return { type: command.type };
      case "plugins.webhook.setup.complete":
        await manage("webhookSetup.complete", {
          app: command.pluginId,
          subscription: command.webhookId,
          revision: command.revision,
          state: command.state,
          ...(command.secret ? { secret: command.secret } : {}),
        });
        resourceChanged(command.pluginId, "webhooks");
        return { type: command.type };
    }
  }

  async #link(
    input: {
      pluginId: string;
      requirement: string;
      scope: "app" | "user";
      accountId: string;
      consent: PluginConsent;
    },
    userId: UserId,
    sessionId: string,
  ) {
    const consent = await this.#call(
      this.#options.service.linkAccount(
        {
          plugin: input.pluginId,
          requirement: input.requirement,
          scope: input.scope,
          account: input.accountId,
          consent: input.consent,
        },
        owner,
      ),
    );
    await this.#options.accountLinked({
      owner: userId,
      plugin: input.pluginId,
      requirement: input.requirement,
      scope: input.scope,
      consent: ConsentSchema.parse(consent),
      settlementSessionId: sessionId,
    });
  }
}

/**
 * Plugin commands whose handlers own admission and bookkeeping at the effect. For other commands
 * the door records the attempt, including installs that also check standing before they commit.
 */
export const pluginCommandsAdmittedAtEffect: ReadonlySet<string> = new Set([
  "plugins.publish",
  "plugins.remove",
  "plugins.version.activate",
  "plugins.share.grant",
  "plugins.share.revoke",
  "plugins.schedule.configure",
  "plugins.connection.set",
  "plugins.server.place",
  "plugins.hosted.deploy",
  "plugins.hosted.cancel",
  "plugins.hosted.remove",
  "plugins.server.start",
  "plugins.server.stop",
]);

/** Linking an account is the person's own consent: only their session gives it. */
function personSession(sessionId: string | null): string {
  if (sessionId === null)
    throw new OpensteerError({ code: "internal", message: "Linking an account needs the person" });
  return sessionId;
}

/** The engine key of a workflow start: the Host's starter record is found by it too. */
function workflowStartKey(
  userId: UserId,
  command: Extract<PluginCommand, { type: "plugins.workflow.start" }>,
  subject: AuthoritySubject = { kind: "person" },
) {
  return createHash("sha256")
    .update(canonicalJson([userId, command.type, command.idempotencyKey, subject]))
    .digest("hex");
}

export function isPluginCommand(command: { type: string }): command is PluginCommand {
  return command.type.startsWith("plugins.");
}

/** The person's commands that wait their turn on the plugin they change. */
const queuedForPerson: ReadonlySet<string> = new Set([
  "plugins.publish",
  "plugins.connection.set",
  "plugins.version.activate",
  "plugins.server.start",
  "plugins.server.stop",
  "plugins.server.place",
  "plugins.hosted.deploy",
  "plugins.hosted.cancel",
  "plugins.hosted.remove",
  "plugins.share.grant",
  "plugins.share.revoke",
  "plugins.rename",
  "plugins.server.secrets.set",
  "plugins.remove",
]);
