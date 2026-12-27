import type { Command } from "@opensteer/protocol/command-table";
import { createHash } from "node:crypto";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { z } from "zod";
import { ownerManagementResults, EngineWorkflowRunSchema } from "./engine-feature-schemas.js";
import {
  hiddenTarget,
  OpensteerError,
  raisedBeforeEffect,
  type AgentGrant,
  type PluginAccountAccess,
  type UserId,
} from "@opensteer/core";
import { pluginAccountLimits } from "./plugin-authority.js";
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
import {
  assertPluginAllowed,
  companyOf,
  type AgentConnectionStore,
  type AuthoritySubject,
  type CommandIdentity,
  type PluginAgentStore,
  type PluginBindingWidening,
  type PluginStore,
} from "@opensteer/database";
import { requireSession } from "../server/rpc-context.js";
import type { CompanyPlugins } from "../company/company-plugins.js";
import { companyCatalogId } from "./company-release.js";
import {
  ConsentSchema,
  type PluginCaller,
  type PluginConsent,
  type PluginJson,
} from "./engine-protocol.js";
import type { PluginService, PluginServiceState } from "./plugin-service.js";
import { assertCallerStanding, type CommandAuthority } from "../commands/dispatch.js";
import type { CommandProposal } from "../commands/actor.js";
import { hostError, installFailure } from "./parts/sandbox-part.js";
import {
  accountReview,
  skillsPage,
  savedAccounts,
  scheduleRuns,
  webhookSetup,
  workflowRuns,
} from "./parts/sandbox-screens.js";
import type { ServerPart } from "./parts/server-part.js";
import {
  agentInventory,
  pluginScreen,
  type PluginCatalogue,
  type PluginScreenSources,
} from "./plugin-catalogue.js";
import type { PluginCatalog } from "./plugin-catalog.js";
import type { HostingActor, PluginHosting } from "./plugin-hosting.js";
import type { PluginPageGateway, PluginPages } from "./plugin-page-gateway.js";
import {
  pluginBindingWidening,
  type PluginPublisher,
  type PublisherContext,
} from "./plugin-publisher.js";
import type { PluginUpdater } from "./plugin-updater.js";

type ConnectionCommand = Extract<PluginCommand, { type: "plugins.connection.set" }>;
/**
 * The person's own authority over their plugins. Every call acts as the
 * personal owner; no caller context ever comes from a client.
 */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };
/** The plugin's record and its served page changed: its open tabs and views reload. */
const pageChange = (pluginId: string) => ({ pluginIds: [pluginId], viewPluginIds: [pluginId] });
const notFound = () => hiddenTarget("That item is unavailable.", "not_found");

type Service = Pick<
  PluginService,
  | "state"
  | "installedInventoryEmpty"
  | "installed"
  | "detail"
  | "skillsPage"
  | "scheduleApprovals"
  | "icons"
  | "install"
  | "activate"
  | "remove"
  | "accounts"
  | "createApiKeyAccount"
  | "updateAccount"
  | "removeAccount"
  | "reviewAccountLink"
  | "linkAccount"
  | "oauthApps"
  | "keyRejected"
  | "unlinkAccount"
  | "manage"
  | "resourcesUpdate"
>;

export interface PluginOwnerApiOptions {
  readonly service: Service;
  /** Every change to which parts a plugin has. */
  readonly publisher: Pick<PluginPublisher, "publish" | "install" | "activate" | "remove">;
  /** The inventory every plugin list, screen and version list reads. */
  readonly catalogue: Pick<PluginCatalogue, "list" | "row" | "detail" | "versions">;
  readonly plugins: Pick<
    PluginStore,
    "database" | "get" | "rename" | "inventoryPage" | "fromCatalog" | "ofCompany"
  >;
  /** What the person can install, and what updates a plugin that came from there. */
  readonly catalog: Pick<PluginCatalog, "list" | "get" | "icons">;
  readonly updater: Pick<PluginUpdater, "update">;
  /** Installs and updates what a company gives, and hears what became of it. */
  readonly company?: Pick<CompanyPlugins, "install" | "update" | "wake">;
  /** Changes of one plugin wait for each other, the Home's own updates included. */
  readonly changes?: KeyedMutationQueue;
  /** Who a page is shared with, and its cloud copy. */
  readonly hosting: Pick<
    PluginHosting,
    | "grantAccess"
    | "revokeAccess"
    | "deploy"
    | "stopUpload"
    | "cancel"
    | "remove"
    | "logs"
    | "inspect"
    | "exec"
  >;
  readonly server: Pick<
    ServerPart,
    "start" | "stop" | "secrets" | "install" | "uninstall" | "selectInstallation"
  >;
  readonly pages?: Pick<PluginPages, "view"> & { readonly previews?: PluginPages["previews"] };
  readonly webhooks?: {
    service: Pick<PluginService, "webhook" | "readStream">;
    origin: () => Promise<string | undefined>;
  };
  readonly settings: Pick<PluginAgentStore, "settings" | "versionAuthors">;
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
  /** One plugin's rules, where it works, and the tools they can name. */
  readonly access: PluginScreenSources["access"];
  readonly cancelPlugin?: (
    owner: UserId,
    plugin: string,
    reason: "off" | "account",
  ) => Promise<void>;
  /** Tells the owner's clients to reread what they show. */
  readonly changed: (owner: UserId, change?: PluginChange) => void;
  /** A published version has a page: counted, anonymously, as the `app_publish` feature. */
  readonly pagePublished?: () => void;
  /** Records who a workflow start runs under, by its key, before the engine makes it. */
  readonly recordWorkflowStart?: (
    owner: UserId,
    subject: CommandAuthority["subject"],
    pluginId: string,
    key: string,
  ) => Promise<AgentGrant | undefined>;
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
    return pluginEngineStateView(this.#options.service.state());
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
  readonly #versions: KeyedMutationQueue;
  constructor(options: PluginOwnerApiOptions) {
    this.#options = options;
    this.#versions = options.changes ?? new KeyedMutationQueue();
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

  async ruleChanged(
    userId: UserId,
    { pluginId, accessChanged, narrowed, off }: import("@opensteer/database").PluginRuleEffect,
  ) {
    if (off || narrowed)
      await this.#options.cancelPlugin?.(userId, pluginId, off ? "off" : "account");
    this.#options.changed(userId, accessChanged ? pageChange(pluginId) : { pluginIds: [pluginId] });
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

  /** One plugin with everything its screen shows; outside the owner's plugins, not found. */
  detail(userId: UserId, pluginId: string, signal?: AbortSignal) {
    const sources = { ...this.#options, database: this.#options.plugins.database };
    return pluginScreen(sources, userId, pluginId, signal);
  }

  review(
    input: { pluginId: string; requirement: string; scope: "app" | "user" },
    userId: UserId,
    signal?: AbortSignal,
  ) {
    return accountReview(this.#options, input, userId, signal);
  }

  async #installed(owner: UserId): Promise<(id: string) => string | null> {
    const plugins = new Map(
      (await this.#options.plugins.fromCatalog(owner)).map(({ id, source }) => [
        source.company ? companyCatalogId(source.company.key) : source.id,
        id,
      ]),
    );
    if (companyOf(this.#options.plugins.database).current)
      for (const { id, key } of await this.#options.plugins.ofCompany(owner))
        plugins.set(companyCatalogId(key), id);
    return (id) => plugins.get(id) ?? null;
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
      "task.preview": async (input, context) => {
        const session = await this.#owner(context);
        const previews = this.pages?.previews;
        if (!previews || !this.#gateway) throw notFound();
        if ("close" in input) {
          previews.close(session, input.close);
          return rpcSuccess({ closed: true as const });
        }
        this.#gateway.requireAppAddress();
        const id = await previews.openWhenReady(
          session,
          input.threadId,
          input.port,
          context.signal,
        );
        if (id === null) return rpcSuccess({ waiting: true as const });
        const entryUrl = this.#gateway.entryUrl(
          id,
          session,
          input.theme,
          context.headers,
          input.path,
        );
        if (!entryUrl) {
          previews.close(session, id);
          throw notFound();
        }
        return rpcSuccess({ id, entryUrl });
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
        const list = await catalogue.list(session.user.id, input);
        return rpcSuccess({
          engine: this.engineState(),
          plugins: list.items.map(({ summary }) => summary),
          cursor: list.cursor,
        });
      },
      "plugins.installed.page": async ({ cursor, ...filter }, context) => {
        const session = await this.#owner(context);
        const page = await catalogue.list(session.user.id, filter, cursor);
        return rpcSuccess({
          plugins: page.items.map(({ summary }) => summary),
          cursor: page.cursor,
        });
      },
      "plugins.hosted.logs": async (input, context) => {
        const session = await this.#owner(context);
        const logs = await this.#options.hosting.logs(session.user.id, input.pluginId);
        return rpcSuccess({ pluginId: input.pluginId, ...logs });
      },
      "plugins.server.secrets.list": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess({
          secrets: await this.#options.server.secrets.list(
            session.user.id,
            input.pluginId,
            input.deviceId,
          ),
        });
      },
      "plugins.get": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.detail(session.user.id, input.pluginId));
      },
      "plugins.skills.list": async (input, context) => {
        await this.#owner(context);
        const page = await skillsPage(service, input.pluginId, input.cursor);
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
        const [page, installed] = await Promise.all([
          this.#options.catalog.list(input),
          this.#installed(session.user.id),
        ]);
        return rpcSuccess({
          ...page,
          items: page.items.map((entry) => ({ ...entry, pluginId: installed(entry.id) })),
        });
      },
      "plugins.catalog.get": async (input, context) => {
        const session = await this.#owner(context);
        const entry = await this.#options.catalog.get(input.catalogId);
        const pluginId = (await this.#installed(session.user.id))(entry.id);
        return rpcSuccess({ ...entry, pluginId });
      },
      "plugins.icons.get": async ({ refs }, context) => {
        await this.#owner(context);
        const catalog = await this.#options.catalog.icons(refs);
        return rpcSuccess(await this.#call(service.icons({ refs, catalog })));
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
        await this.#owner(context);
        return rpcSuccess(await scheduleRuns(service, input));
      },
      "plugins.workflow.runs": async (input, context) => {
        const session = await this.#owner(context);
        // Workflows run only in a sandbox: a plugin without one truthfully has none.
        const row = await catalogue.row(session.user.id, input.pluginId);
        if (!row) throw notFound();
        if (!row.sandbox) return rpcSuccess({ runs: [], cursor: null });
        return rpcSuccess(await workflowRuns(service, input));
      },
      "plugins.webhook.setup.get": async (input, context) => {
        await this.#owner(context);
        return rpcSuccess(await webhookSetup({ service, origin }, input));
      },
    };
  }

  /** `commands.dispatch` for plugin commands; the caller has already parsed the command. */
  async command(command: PluginCommand, context: HostApiServerContext, proposal?: CommandProposal) {
    const session = await this.#owner(context);
    const key =
      command.type === "plugins.workflow.start"
        ? workflowStartKey(session.user.id, command, proposal?.subject)
        : `${session.user.id}:${command.type}:${command.idempotencyKey}`;
    const existing = this.#recent.get(key);
    if (existing) return existing;
    const run = async () => {
      const result = await this.#run(command, session.user.id, session.id, proposal);
      return proposal ? pluginAgentReceipt(command, result) : result;
    };
    // One change at a time per plugin; a new plugin's publish is alone under its own key.
    const queueKey =
      queuedForPerson.has(command.type) &&
      (("pluginId" in command && command.pluginId) ||
        (command.type === "plugins.publish" && `new:${session.user.id}:${command.idempotencyKey}`));
    const actor = { kind: "person", ownerId: session.user.id } as const;
    const result = this.#inTurn(queueKey, actor, command, run);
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
    const run = async () => {
      const result = await this.#run(command, authority.caller.userId, null, undefined, authority);
      return pluginAgentReceipt(command, result);
    };
    const queueKey =
      ("pluginId" in command && command.pluginId) ||
      (command.type === "plugins.publish" &&
        `new:${authority.caller.key}:${command.idempotencyKey}`);
    return this.#inTurn(queueKey, { kind: "agent", authority }, command, run);
  }

  #inTurn<Result>(
    queueKey: string | false,
    actor: HostingActor,
    command: PluginCommand,
    run: () => Promise<Result>,
  ): Promise<Result> {
    if (command.type !== "plugins.hosted.cancel")
      return queueKey ? this.#versions.run(queueKey, run) : run();
    // It would wait for the very upload it ends. A refusal is told in its turn.
    const stopped = this.#options.hosting.stopUpload(actor, command).catch(() => undefined);
    return this.#versions.run(command.pluginId, async () => {
      await stopped;
      return run();
    });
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
      ...(proposal?.compared === undefined ? {} : { compared: proposal.compared }),
      ...(readmit ? { readmit } : {}),
    };
  }

  async #setConnection(
    userId: UserId,
    command: ConnectionCommand,
    subject: AuthoritySubject,
    identity: CommandIdentity,
    widening: PluginBindingWidening,
    compared?: string,
  ) {
    if (!this.#options.connections) throw hiddenTarget("That item is unavailable.", "not_found");
    await this.#options.connections.bindPlugin({
      userId,
      pluginId: command.pluginId,
      subject,
      connection: command.connection,
      identity,
      widening,
      compared,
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
  ): Promise<PluginCommandResult> {
    const { service, settings, publisher, hosting, server } = this.#options;
    if ("pluginId" in command && command.pluginId && startsWork(command))
      await assertPluginAllowed(this.#options.plugins.database, command.pluginId).catch(
        (error: Error) => {
          throw raisedBeforeEffect(error);
        },
      );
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
    const manage = async (
      operation: keyof typeof ownerManagementResults,
      input: object,
      accountAccess?: PluginAccountAccess,
    ) =>
      ownerManagementResults[operation].parse(
        await this.#call(
          service.manage(
            {
              operation,
              input: input as Record<string, PluginJson>,
              ...(accountAccess ? { accountAccess } : {}),
            },
            owner,
          ),
        ),
      );
    switch (command.type) {
      case "plugins.publish": {
        const published = await publisher.publish(context, command);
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
          pluginBindingWidening(authority),
          proposal?.compared,
        );
      }
      case "plugins.install": {
        const { company } = this.#options;
        const given = await company?.install(context, command).catch(hostError);
        const result = given ?? (await publisher.install(context, command).catch(hostError));
        return {
          type: command.type,
          result:
            result.status === "build-error"
              ? {
                  status: result.status,
                  message: "message" in result ? result.message : installFailure(result.error),
                }
              : {
                  status: "installed",
                  pluginId: result.pluginId,
                  ...("warnings" in result && result.warnings
                    ? { warnings: [...result.warnings] }
                    : {}),
                },
        };
      }
      case "plugins.update":
        return {
          type: command.type,
          ...((await this.#options.company?.update(context, command).catch(hostError)) ??
            (await this.#options.updater.update(context, command).catch(hostError))),
        };
      case "plugins.version.activate":
        await publisher.activate(context, command).catch(hostError);
        return { type: command.type };
      case "plugins.remove":
        await publisher.remove(context, command).catch(hostError);
        // What the company only offered is offered again.
        this.#options.company?.wake();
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
          installationId: await server.selectInstallation(
            userId,
            command.pluginId,
            command.deviceId,
          ),
          secrets: command.secrets,
        });
        this.#options.changed(userId, { pluginIds: [command.pluginId] });
        return { type: command.type };
      case "plugins.server.start":
      case "plugins.server.stop": {
        // The part announces its own change.
        const input = {
          ...context,
          command,
          pluginId: command.pluginId,
          installationId: await server.selectInstallation(
            userId,
            command.pluginId,
            command.deviceId,
          ),
        };
        await (command.type === "plugins.server.start" ? server.start(input) : server.stop(input));
        return { type: command.type };
      }
      case "plugins.server.install":
        return {
          type: command.type,
          ...(await server.install({
            ...context,
            command,
            pluginId: command.pluginId,
            deviceId: command.deviceId,
          })),
        };
      case "plugins.server.uninstall":
        await assertPluginAllowed(this.#options.plugins.database, command.pluginId, "removed");
        await server.uninstall({
          ...context,
          command,
          pluginId: command.pluginId,
          deviceId: command.deviceId,
        });
        return { type: command.type };
      case "plugins.hosted.exec":
        return hosting.exec(actor, command);
      case "plugins.hosted.inspect":
        return hosting.inspect(actor, command);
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
      case "plugins.account.create": {
        // A mistyped key is caught while it is still on screen, not by the first task to use it.
        if (command.link) {
          const { consent, pluginId: plugin, requirement, scope } = command.link;
          const { fields, method, provider } = command;
          const rejected = await this.#call(
            service.keyRejected(
              { plugin, requirement, scope, consent, provider, method, fields },
              owner,
            ),
          );
          if (rejected)
            throw new OpensteerError({
              code: "bad_request",
              reason: "plugin-key-rejected",
              message: "The service refused this key.",
            });
        }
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
      case "plugins.account.update": {
        await this.#call(
          service.updateAccount(
            {
              account: command.accountId,
              label: command.label,
              ...(command.description === undefined ? {} : { description: command.description }),
            },
            owner,
          ),
        );
        changed();
        return { type: command.type };
      }
      case "plugins.account.remove": {
        const { affectedPlugins } = await this.#call(
          service.removeAccount({ account: command.accountId }, owner),
        );
        await Promise.all(
          affectedPlugins.map((plugin) => this.#options.cancelPlugin?.(userId, plugin, "account")),
        );
        changed();
        return { type: command.type };
      }
      case "plugins.account.link":
        await this.#link(command, userId, personSession(sessionId));
        changed();
        return { type: command.type };
      case "plugins.account.unlink":
        await this.#call(
          service.unlinkAccount(
            {
              plugin: command.pluginId,
              requirement: command.requirement,
              scope: command.scope,
              account: command.accountId,
            },
            owner,
          ),
        );
        await this.#options.cancelPlugin?.(userId, command.pluginId, "account");
        changed();
        return { type: command.type };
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
        const grant = await this.#options.recordWorkflowStart?.(
          userId,
          subject ?? { kind: "person" },
          command.pluginId,
          key,
        );
        const accounts =
          subject && subject.kind !== "person"
            ? pluginAccountLimits(await settings.settings(userId), grant).accountAccess?.[
                command.pluginId
              ]
            : undefined;
        const run = EngineWorkflowRunSchema.parse(
          await manage(
            "workflowRuns.start",
            {
              app: command.pluginId,
              workflow: command.workflow,
              input: command.input,
              key,
            },
            accounts,
          ),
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
    await assertPluginAllowed(this.#options.plugins.database, input.pluginId, {
      account: input.requirement,
    });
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
  "plugins.update",
  "plugins.version.activate",
  "plugins.share.grant",
  "plugins.share.revoke",
  "plugins.schedule.configure",
  "plugins.connection.set",
  "plugins.server.install",
  "plugins.server.uninstall",
  "plugins.hosted.exec",
  "plugins.hosted.inspect",
  "plugins.hosted.deploy",
  "plugins.hosted.cancel",
  "plugins.hosted.remove",
  "plugins.server.start",
  "plugins.server.stop",
]);

/**
 * Whether a command starts something of a plugin or gives it more. The rest stops, removes or takes
 * back, or is only its name, which no limit of a company's ever refuses.
 */
function startsWork(command: PluginCommand): boolean {
  switch (command.type) {
    case "plugins.schedule.configure":
      return command.enabled;
    case "plugins.connection.set":
      return command.connection !== null;
    case "plugins.remove":
    case "plugins.rename":
    case "plugins.server.stop":
    case "plugins.server.uninstall":
    case "plugins.share.revoke":
    case "plugins.hosted.cancel":
    case "plugins.hosted.remove":
    case "plugins.account.unlink":
    case "plugins.workflow.stop":
    case "plugins.webhook.remove":
    case "plugins.webhook.removal.confirm":
      return false;
    default:
      return true;
  }
}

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
  "plugins.update",
  "plugins.version.activate",
  "plugins.server.start",
  "plugins.server.stop",
  "plugins.server.install",
  "plugins.server.uninstall",
  "plugins.hosted.deploy",
  "plugins.hosted.cancel",
  "plugins.hosted.remove",
  "plugins.share.grant",
  "plugins.share.revoke",
  "plugins.rename",
  "plugins.server.secrets.set",
  "plugins.remove",
]);

/** Include only public selectors from the admitted command. Never copy a source, webhook URL or workflow input. */
function pluginAgentReceipt(
  command: PluginCommand,
  result: PluginCommandResult,
): PluginCommandResult {
  const details = () => {
    switch (command.type) {
      case "plugins.install":
        return result.type === command.type && result.result.status === "installed"
          ? {
              next: "Plugin installed. The person approves new account links separately. Check tool readiness in plugin_search.",
            }
          : {};
      case "plugins.publish":
        return {
          next: "Version published. Check the active version and server state in opensteer_plugin_list. Publication does not open the page.",
        };
      case "plugins.update":
        return {
          pluginId: command.pluginId,
          next: "Updated from the catalog. Check its accounts and tools before calling it.",
        };
      case "plugins.version.activate":
        return {
          pluginId: command.pluginId,
          version: command.version,
          next: "Version activated. Check installation readiness in opensteer_plugin_list.",
        };
      case "plugins.remove":
        return {
          pluginId: command.pluginId,
          next: "Removed from Home. Offline computers may retain data until they reconnect.",
        };
      case "plugins.server.start":
      case "plugins.server.stop":
        return {
          pluginId: command.pluginId,
          ...(command.deviceId ? { deviceId: command.deviceId } : {}),
          desiredState: command.type === "plugins.server.start" ? "running" : "stopped",
          next: "Check this installation’s state and lastError in opensteer_plugin_list.",
        };
      case "plugins.schedule.configure":
        return {
          pluginId: command.pluginId,
          schedule: command.schedule,
          enabled: command.enabled,
          next: "Schedule updated. Check its next firing in plugin_resources.",
        };
      case "plugins.schedule.run":
        return {
          pluginId: command.pluginId,
          scheduleId: command.scheduleId,
          next: "Schedule run requested. Check run history in plugin_resources for completion.",
        };
      case "plugins.workflow.start":
        return {
          pluginId: command.pluginId,
          workflow: command.workflow,
          next: "Workflow start recorded. Check the runId in plugin_resources for completion.",
        };
      case "plugins.workflow.stop":
        return {
          pluginId: command.pluginId,
          runId: command.runId,
          next: "Stop requested. Check the run status in plugin_resources.",
        };
      case "plugins.webhook.remove":
        return {
          pluginId: command.pluginId,
          webhookId: command.webhookId,
          next: "Removal requested. Check plugin_resources for any remaining provider cleanup.",
        };
      default:
        return {};
    }
  };
  return { ...result, ...details() };
}
