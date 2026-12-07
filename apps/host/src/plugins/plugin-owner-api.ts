import type { Command } from "@opensteer/protocol/command-table";
import { createHash } from "node:crypto";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { z } from "zod";
import { pluginIconRefOf } from "./plugin-icons.js";
import {
  ownerManagementResults,
  EngineScheduledRunSchema,
  EngineScheduledApprovalSchema,
  EngineWorkflowRunSchema,
  EngineWorkflowRunPageSchema,
  EngineWebhookSetupSchema,
  EngineWebhookSchema,
} from "./engine-feature-schemas.js";
import { OpensteerError, type UserId } from "@opensteer/core";
import {
  pluginDetailPageMax,
  pluginDetailPreview,
  pluginLocalToolsMax,
  pluginReads,
  pluginRunsMax,
  pluginToolsMax,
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
  type PluginLocalToolView,
  type InstalledPluginView,
  type PluginRequirementView,
  type PluginSummaryView,
  type PluginToolView,
} from "@opensteer/protocol";
import type {
  AgentConnectionStore,
  AuthoritySubject,
  CommandIdentity,
  PluginAgentStore,
  PluginStore,
} from "@opensteer/database";
import { requireSession } from "../server/rpc-context.js";
import {
  PluginServiceError,
  ConsentSchema,
  type EngineAccountMetadata,
  type PluginCaller,
  type PluginConsent,
  type PluginJson,
} from "./engine-protocol.js";
import type { PluginService, PluginServiceState } from "./plugin-service.js";
import { keysetPage } from "./keyset-page.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import type { CommandProposal } from "../commands/actor.js";
import { hostError } from "./parts/sandbox-part.js";
import type { ServerPart } from "./parts/server-part.js";
import type { CatalogueRow, PluginCatalogue } from "./plugin-catalogue.js";
import type { PluginHosting } from "./plugin-hosting.js";
import type { PluginPageGateway, PluginPages } from "./plugin-page-gateway.js";
import type { PluginPublisher, PublisherContext } from "./plugin-publisher.js";

type ServerCommand = Extract<
  PluginCommand,
  { type: "plugins.server.start" | "plugins.server.stop" }
>;
type PublishCommand = Extract<PluginCommand, { type: "plugins.publish" }>;
type ConnectionCommand = Extract<PluginCommand, { type: "plugins.connection.set" }>;
type PlaceCommand = Extract<PluginCommand, { type: "plugins.server.place" }>;
type HostedCommand = Extract<
  PluginCommand,
  { type: "plugins.hosted.deploy" | "plugins.hosted.cancel" | "plugins.hosted.remove" }
>;
type ShareCommand = Extract<
  PluginCommand,
  { type: "plugins.share.grant" | "plugins.share.revoke" }
>;
type RemoveCommand = Extract<PluginCommand, { type: "plugins.remove" }>;
type ActivateCommand = Extract<PluginCommand, { type: "plugins.version.activate" }>;
/**
 * The person's own authority over their plugins. Every call acts as the
 * personal owner; no caller context ever comes from a client.
 */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };
/** The plugin's record and its served page changed: its open tabs and views reload. */
const pageChange = (pluginId: string) => ({ pluginIds: [pluginId], viewPluginIds: [pluginId] });
type LocalTool = Omit<PluginLocalToolView, "access" | "toolCount" | "readOnlyToolCount">;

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
  readonly bindingChanged?: (owner: UserId) => void;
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
  /** Records who an agent's workflow start runs under, by its key, before the engine makes it. */
  readonly recordWorkflowStart?: (
    owner: UserId,
    subject: CommandAuthority["subject"],
    pluginId: string,
    key: string,
  ) => Promise<void>;
}

const settingsRow = z.object({
  pluginId: z.string(),
  access: z.enum(["all", "off"]),
  author: z.enum(["catalog", "agent"]),
  versionAuthors: z.record(z.string(), z.enum(["catalog", "agent"])),
});
type Settings = z.infer<typeof settingsRow>;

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

const requirementSchema = z.object({
  scope: z.enum(["app", "user"]),
  provider: z.string(),
  cardinality: z.enum(["one", "many"]),
  definition: z.object({ name: z.string().min(1) }).passthrough(),
});
function requirements(plugin: { requirements: { accounts: Record<string, unknown> } }) {
  return Object.entries(plugin.requirements.accounts).flatMap(([name, value]) => {
    return [[name, requirementSchema.parse(value)] as const];
  });
}

function authorOf(row: Settings | undefined, version: string | null) {
  return (version ? row?.versionAuthors[version] : undefined) ?? row?.author ?? "agent";
}

function summary(
  plugin: {
    id: string;
    name: string;
    slug: string;
    activeVersion: string | null;
    requirements: { accounts: Record<string, unknown>; icons?: unknown };
  },
  { links, readiness }: EngineAccountMetadata,
  row: Settings | undefined,
): Omit<PluginSummaryView, "version" | "hasPage" | "taskId" | "server" | "updatedAt"> {
  const required = requirements(plugin);
  const linked = required.filter(([name, r]) =>
    links.some((link) => link.requirement === name && link.scope === r.scope),
  );
  const states = Object.values(readiness).map(({ state }) => state);
  const accountReadiness = states.includes("consent-needs-review")
    ? "consent-needs-review"
    : states.includes("required-but-missing")
      ? "required-but-missing"
      : "usable";
  return {
    id: plugin.id,
    name: plugin.name.slice(0, 240),
    slug: plugin.slug.slice(0, 240),
    icon: null,
    iconRef: pluginIconRefOf(plugin.requirements.icons, "plugin"),
    author: authorOf(row, plugin.activeVersion),
    access: row?.access ?? "all",
    activeVersion: plugin.activeVersion,
    status:
      plugin.activeVersion === null
        ? "not-built"
        : accountReadiness === "usable"
          ? "ready"
          : "needs-account",
    accountReadiness,
    accounts: { required: required.length, linked: linked.length },
  };
}

function each<T>(values: unknown[], schema: z.ZodType<T>, max: number): T[] {
  const result: T[] = [];
  for (const value of values) {
    if (result.length >= max) break;
    result.push(schema.parse(value));
  }
  return result;
}
const iso = (value: unknown) => {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
};
const clip = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : "";

const nameKey = (item: { name: string }) => item.name;
const notFound = () =>
  new OpensteerError({ code: "not_found", message: "That item is unavailable." });
/** A provider no installed plugin names any more still reads as a word, not an identifier. */
function providerTitle(provider: string) {
  const words = provider.replace(/[-_]+/gu, " ").trim();
  return words ? `${words[0]!.toLocaleUpperCase()}${words.slice(1)}` : provider;
}

const webhookView = (w: z.infer<typeof EngineWebhookSchema>) => ({
  id: w.id,
  name: w.name.slice(0, 240),
  status: w.status,
  failure: w.failure,
  account: w.sourceAccount,
  createdAt: w.createdAt,
});

type EngineDetail = Awaited<ReturnType<Service["detail"]>>;
/** A plugin's tools, skills and versions whole, in the shapes the detail and its pages send. */
function sections(detail: EngineDetail) {
  const tools: PluginToolView[] | null = detail.tools
    ? each(
        detail.tools.items,
        z.object({
          name: z.string().min(1),
          description: z.string().optional(),
          readOnly: z.boolean().optional(),
        }),
        detail.tools.items.length,
      ).map((tool) => ({
        name: tool.name.slice(0, 240),
        description: (tool.description ?? "").slice(0, 2_000),
        readOnly: tool.readOnly === true,
      }))
    : null;
  const skills =
    detail.skills === null
      ? null
      : detail.skills.skills.map((skill) => ({
          name: skill.name.slice(0, 240),
          description: (skill.description ?? "").slice(0, 2_000),
        }));
  return { tools, skills };
}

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
  /** Access for every plugin, and authors for only the versions named. */
  async #settings(
    userId: UserId,
    versions: readonly { pluginId: string; version: string | null }[] = [],
  ) {
    const named = versions.flatMap(({ pluginId, version }) =>
      version ? [{ pluginId, version }] : [],
    );
    const [rows, authors] = await Promise.all([
      this.#options.settings.settings(userId),
      this.#options.settings.versionAuthors(userId, named),
    ]);
    return z.array(settingsRow).parse(
      rows.map((row) => ({
        ...row,
        versionAuthors: Object.fromEntries(
          named.flatMap(({ pluginId, version }) => {
            const author = authors.get(`${pluginId}\u0000${version}`);
            return pluginId === row.pluginId && author ? [[version, author]] : [];
          }),
        ),
      })),
    );
  }
  #call<T>(promise: Promise<T>): Promise<T> {
    return promise.catch(hostError);
  }

  async #webhookIssue(urls: readonly string[]) {
    const origin = await this.webhooks?.origin();
    if (!origin)
      return "No public callback address is currently available. Webhooks cannot be received; enable Connect or use a public Host address.";
    return urls.some((url) => new URL(url).origin !== origin)
      ? "This webhook uses a previous public address. Remove it and reconnect its source to register the current address."
      : null;
  }

  /**
   * The first screen of Plugins, or of Apps with `hasPage`: one page of the inventory by name.
   * A sandbox plugin's account status comes from the engine when the engine is running; a list
   * never waits for the engine and never starts it. Local tools come from the device stack.
   */
  async installed(userId: UserId, filter: PluginsInstalledFilter = {}, signal?: AbortSignal) {
    const [page, settings, local] = await Promise.all([
      this.#page(userId, filter, undefined, signal),
      this.#settings(userId),
      this.#options.localTools?.(userId) ?? [],
    ]);
    const access = (id: string) => settings.find((row) => row.pluginId === id)?.access ?? "all";
    return {
      engine: this.engineState(),
      plugins: page.plugins,
      cursor: page.cursor,
      local: local
        .slice(0, pluginLocalToolsMax)
        .map(({ tools, ...tool }) => ({
          ...tool,
          toolCount: tools.length,
          readOnlyToolCount: tools.filter(({ readOnly }) => readOnly).length,
          access: access(tool.pluginId ?? tool.id),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /** One page of installed plugins, with the engine's account status for this page's rows. */
  async #page(
    userId: UserId,
    filter: PluginsInstalledFilter,
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<{ plugins: PluginSummaryView[]; cursor: string | null }> {
    const page = await this.#options.catalogue.list(userId, filter, cursor);
    const sandboxed = page.items.filter((row) => row.sandbox).map((row) => row.summary.id);
    const engine =
      sandboxed.length && this.#options.service.state().status === "ready"
        ? await this.#options.service
            .installed({ plugins: sandboxed }, owner, signal)
            .catch((error: unknown) => {
              if (error instanceof PluginServiceError && error.code === "unavailable") return [];
              return hostError(error);
            })
        : [];
    const settings = engine.length
      ? await this.#settings(
          userId,
          engine.map(({ plugin }) => ({ pluginId: plugin.id, version: plugin.activeVersion })),
        )
      : [];
    return {
      plugins: page.items.map((row) => {
        const installed = engine.find(({ plugin }) => plugin.id === row.summary.id);
        return installed
          ? {
              ...row.summary,
              ...summary(
                installed.plugin,
                installed,
                settings.find((entry) => entry.pluginId === row.summary.id),
              ),
            }
          : row.summary;
      }),
      cursor: page.cursor,
    };
  }

  /**
   * Every plugin an agent may see, as its list shows it: the inventory cut to what `visible`
   * holds, each with where its server runs. A server that serves a page carries the local URL its
   * computer calls it at, and every server the provider its tools list under.
   */
  async agentInventory(
    userId: UserId,
    visible: (pluginId: string, provider: string | null) => boolean,
    filter: PluginsInstalledFilter = {},
  ) {
    const { items } = await this.#options.catalogue.list(userId, filter, undefined, 500);
    return items.flatMap((row) => {
      const { summary: plugin, provider } = row;
      if (!visible(plugin.id, provider)) return [];
      return [
        {
          id: plugin.id,
          name: plugin.name,
          namespace: row.namespace,
          sandbox: row.sandbox,
          version: plugin.version,
          hasPage: plugin.hasPage,
          provider,
          server: plugin.server && {
            ...plugin.server,
            ...(row.localUrl ? { localUrl: row.localUrl } : {}),
          },
        },
      ];
    });
  }

  /** The engine's version ID of a plugin's numbered version, when it has a sandbox. */
  async engineVersion(userId: UserId, pluginId: string, version: number) {
    const plugin = await this.#options.plugins.get(userId, pluginId, version);
    return plugin?.version?.sandbox?.deploymentId;
  }

  /** One plugin's kept versions as an agent reads them, newest first. */
  async agentVersions(userId: UserId, pluginId: string) {
    const { items } = await this.#options.catalogue.versions(userId, pluginId, { max: 10_000 });
    return items.map(({ version, active }) => ({ version, active }));
  }

  /**
   * One plugin with everything its screen shows: its accounts, tools and background work when it
   * has a sandbox, its server part, who it is shared with and its cloud copy. Outside the owner's
   * plugins it reads as not found.
   */
  async detail(userId: UserId, pluginId: string, signal?: AbortSignal) {
    const detail = await this.#options.catalogue.detail(userId, pluginId, { refreshCloud: true });
    if (!detail) throw notFound();
    const { row, plugin: _plugin, ...parts } = detail;
    if (row.sandbox) return this.#engineDetail(userId, row, parts, signal);
    const [settings, local] = await Promise.all([
      this.#settings(userId),
      row.provider ? this.#options.localTools?.(userId, row.provider) : undefined,
    ]);
    const tools = local?.[0]?.tools;
    return pluginReads["plugins.get"].output.parse({
      plugin: row.summary,
      requirements: [],
      tools:
        tools
          ?.slice(0, pluginDetailPreview.tools)
          .map(({ name, readOnly }) => ({ name, description: "", readOnly })) ?? null,
      toolCount: tools?.length ?? 0,
      skills: null,
      skillCount: 0,
      schedules: [],
      workflows: null,
      webhooks: [],
      webhookUnavailable: null,
      backgroundUnavailable: null,
      page: row.summary.hasPage
        ? this.#pageView(
            pluginId,
            settings.find((entry) => entry.pluginId === pluginId),
          )
        : null,
      ...parts,
    } satisfies InstalledPluginView);
  }

  async #engineDetail(
    userId: UserId,
    row: CatalogueRow,
    parts: Pick<InstalledPluginView, "versions" | "versionCount" | "server" | "share" | "hosted">,
    signal?: AbortSignal,
  ) {
    const pluginId = row.summary.id;
    const service = this.#options.service;
    const [detail, accounts] = await Promise.all([
      this.#call(service.detail({ plugin: pluginId }, owner, signal)),
      this.#call(service.accounts({}, owner, signal)),
    ]);
    const settings = await this.#settings(userId, [
      { pluginId, version: detail.plugin.activeVersion },
    ]);
    const settingsOf = settings.find((entry) => entry.pluginId === pluginId);
    const plugin = detail.plugin;
    const requirementViews: PluginRequirementView[] = requirements(plugin)
      .slice(0, 50)
      .map(([name, r]) => {
        const readiness = detail.readiness[name]!;
        return {
          name,
          scope: r.scope,
          provider: r.provider,
          providerName: r.definition.name.slice(0, 240),
          cardinality: r.cardinality,
          readiness: readiness.state,
          consent: readiness.consent,
          links: detail.links
            .filter((link) => link.requirement === name && link.scope === r.scope)
            .slice(0, 50)
            .map((link) => {
              const account = accounts.find((entry) => entry.id === link.account);
              return {
                account: {
                  id: link.account,
                  provider: r.provider,
                  label: (account?.label || link.account).slice(0, 240),
                },
                current: link.current,
              };
            }),
        };
      });
    const { tools, skills } = sections(detail);
    const view: InstalledPluginView = {
      plugin: { ...row.summary, ...summary(plugin, detail, settingsOf) },
      requirements: requirementViews,
      ...(detail.importWarnings ? { importWarnings: detail.importWarnings } : {}),
      tools:
        tools && keysetPage(tools, nameKey, { scope: "", max: pluginDetailPreview.tools }).items,
      toolCount: detail.toolCount,
      skills:
        skills && keysetPage(skills, nameKey, { scope: "", max: pluginDetailPreview.skills }).items,
      skillCount: detail.skillCount,
      ...parts,
      schedules: detail.schedules.slice(0, 50).map((schedule) => ({
        name: schedule.name.slice(0, 240),
        tool: schedule.tool.slice(0, 240),
        timing:
          schedule.timing.kind === "interval"
            ? schedule.timing
            : {
                kind: "cron" as const,
                expression: schedule.timing.calendar.expression.slice(0, 200),
                timezone: schedule.timing.calendar.timezone.slice(0, 100),
              },
        settings: schedule.settings
          ? {
              id: schedule.settings.id,
              enabled: schedule.settings.enabled,
              nextAt: iso(schedule.settings.nextAt),
              running: schedule.settings.activeRun !== null,
              accountRequired: schedule.settings.accountRequired?.slice(0, 240) ?? null,
            }
          : null,
      })),
      workflows:
        detail.workflows === null
          ? null
          : detail.workflows.slice(0, 50).map((workflow) => ({
              name: workflow.name.slice(0, 240),
              description: workflow.description?.slice(0, 2_000) ?? null,
              inputSchema: workflow.inputSchema,
            })),
      webhooks: detail.webhooks.slice(0, 50).map(webhookView),
      backgroundUnavailable:
        settingsOf?.access === "off"
          ? "This plugin is off. Its schedules, webhooks and workflows cannot run."
          : requirementViews.some(({ readiness }) => readiness === "consent-needs-review")
            ? "Review and link the changed account declaration before this plugin can run."
            : null,
      webhookUnavailable: await this.#webhookIssue(
        detail.webhooks.map((webhook) => webhook.callbackUrl),
      ),
      page: row.summary.hasPage ? this.#pageView(pluginId, settingsOf) : null,
    };
    return pluginReads["plugins.get"].output.parse(view);
  }

  #pageView(pluginId: string, row: Settings | undefined) {
    return {
      reference: { kind: "plugin" as const, pluginId },
      unavailable:
        row?.access === "off"
          ? "Turn this plugin on to open its page."
          : this.pages
            ? null
            : "Plugin pages are unavailable on this Host.",
    };
  }

  async review(
    input: { pluginId: string; requirement: string; scope: "app" | "user" },
    userId: UserId,
    signal?: AbortSignal,
  ) {
    const service = this.#options.service;
    const target = { plugin: input.pluginId, requirement: input.requirement, scope: input.scope };
    const [[detail], accounts] = await Promise.all([
      this.#call(service.installed({ plugins: [input.pluginId] }, owner, signal)),
      this.#call(service.accounts({}, owner, signal)),
    ]);
    const requirement =
      detail &&
      requirements(detail.plugin).find(
        ([name, r]) => name === input.requirement && r.scope === input.scope,
      )?.[1];
    if (!detail || !requirement)
      throw new OpensteerError({
        code: "conflict",
        reason: "plugin-consent-changed",
        message: "This plugin no longer asks for that account.",
      });
    const consent =
      detail.readiness[input.requirement]?.consent ??
      (await this.#call(service.reviewAccountLink(target, owner, signal)));
    const settings = await this.#settings(userId, [
      { pluginId: input.pluginId, version: detail.plugin.activeVersion },
    ]);
    const fieldSchema = z.object({
      type: z.enum(["string", "number", "integer", "boolean"]),
      title: z.string().optional(),
      description: z.string().optional(),
      enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    });
    const nullable = z.object({
      anyOf: z.array(z.unknown()),
      title: z.string().optional(),
      description: z.string().optional(),
    });
    const methods = Object.entries(
      z.record(z.string(), z.unknown()).catch({}).parse(requirement.definition.auth),
    )
      .flatMap(([method, value]) => {
        const declared = z
          .object({
            type: z.literal("secrets"),
            label: z.string(),
            fields: z.object({
              properties: z.record(z.string(), z.unknown()),
              required: z.array(z.string()).optional(),
            }),
            plain: z.array(z.string()).optional(),
          })
          .safeParse(value);
        if (!declared.success) return [];
        const fields = Object.entries(declared.data.fields.properties).flatMap(([name, raw]) => {
          let field = fieldSchema.safeParse(raw).data;
          if (!field) {
            const wrapped = nullable.safeParse(raw).data;
            const inner = wrapped?.anyOf
              .map((option) => fieldSchema.safeParse(option).data)
              .find((option) => option !== undefined);
            if (inner && wrapped)
              field = {
                ...inner,
                ...(wrapped.title ? { title: wrapped.title } : {}),
                ...(wrapped.description ? { description: wrapped.description } : {}),
              };
          }
          if (!field) return [];
          return [
            {
              name: name.slice(0, 240),
              title: (field.title ?? name).slice(0, 240),
              description: field.description?.slice(0, 1_000) ?? null,
              type: field.type,
              choices: field.enum?.slice(0, 100) ?? null,
              required: declared.data.fields.required?.includes(name) ?? false,
              plain: declared.data.plain?.includes(name) ?? false,
            },
          ];
        });
        return [{ method, label: declared.data.label.slice(0, 240) || method, fields }];
      })
      .slice(0, 8);
    const row = settings.find((entry) => entry.pluginId === input.pluginId);
    return pluginReads["plugins.account.review"].output.parse({
      plugin: {
        id: detail.plugin.id,
        name: detail.plugin.name.slice(0, 240),
        author: authorOf(row, detail.plugin.activeVersion),
      },
      requirement: {
        name: input.requirement,
        scope: input.scope,
        provider: requirement.provider,
        providerName: requirement.definition.name.slice(0, 240),
        cardinality: requirement.cardinality,
      },
      consent,
      methods,
      signIn: Object.values(
        z.record(z.string(), z.unknown()).catch({}).parse(requirement.definition.auth),
      ).some((value) => z.object({ type: z.literal("oauth2") }).safeParse(value).success),
      accounts: accounts
        .filter((account) => account.provider === requirement.provider)
        .slice(0, 100)
        .map((account) => ({
          id: account.id,
          provider: account.provider,
          label: account.label.slice(0, 240),
        })),
      linked: each(
        detail.links,
        z.object({ requirement: z.string(), scope: z.string(), account: z.string() }),
        500,
      )
        .filter((link) => link.requirement === input.requirement && link.scope === input.scope)
        .map((link) => link.account)
        .slice(0, 50),
    });
  }

  async callTool(...args: Parameters<NonNullable<PluginOwnerApiOptions["call"]>>) {
    if (!this.#options.call)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    return this.#options.call(...args);
  }

  /** The reads, registered on a personal Host only. */
  reads(): Pick<HostApiHandlers, keyof typeof pluginReads> {
    const service = this.#options.service;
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
        const view = await this.pages.view(session.user.id, input.pluginId, input.theme);
        const entryUrl = this.#gateway?.entryUrl(
          input.pluginId,
          session,
          input.theme,
          context.headers,
        );
        return rpcSuccess({ ...view, ...(entryUrl ? { entryUrl } : {}) });
      },
      "plugins.installed.list": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.installed(session.user.id, input, context.signal));
      },
      "plugins.installed.page": async ({ cursor, ...filter }, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.#page(session.user.id, filter, cursor, context.signal));
      },
      "devices.data-tools.get": async (input, context) => {
        const session = await this.#owner(context);
        const [local, settings] = await Promise.all([
          input.id.startsWith("app_device_")
            ? (this.#options.localTools?.(session.user.id, input.id) ?? [])
            : [],
          this.#settings(session.user.id),
        ]);
        const tool = local.find((entry) => entry.id === input.id && entry.kind === "device-app");
        if (!tool)
          throw new OpensteerError({
            code: "not_found",
            message:
              "This isn't available to agents anymore. It may have been removed on its device.",
          });
        const tools = tool.tools.slice(0, pluginToolsMax);
        return rpcSuccess({
          ...tool,
          tools,
          toolCount: tool.tools.length,
          readOnlyToolCount: tool.tools.filter(({ readOnly }) => readOnly).length,
          access: settings.find((row) => row.pluginId === tool.id)?.access ?? "all",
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
          secrets: await this.#options.server.secrets.list(session.user.id, input.pluginId),
        });
      },
      "plugins.get": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.detail(session.user.id, input.pluginId));
      },
      "plugins.tools.list": async (input, context) => {
        await this.#owner(context);
        const page = await this.#call(
          service.detailSection(
            {
              plugin: input.pluginId,
              section: "tools",
              ...(input.cursor ? { cursor: input.cursor } : {}),
            },
            owner,
          ),
        );
        return rpcSuccess({
          tools: z
            .array(z.object({ name: z.string(), description: z.string(), readOnly: z.boolean() }))
            .parse(page.items),
          cursor: page.cursor,
        });
      },
      "plugins.skills.list": async (input, context) => {
        await this.#owner(context);
        const page = await this.#call(
          service.detailSection(
            {
              plugin: input.pluginId,
              section: "skills",
              ...(input.cursor ? { cursor: input.cursor } : {}),
            },
            owner,
          ),
        );
        return rpcSuccess({
          skills: z
            .array(z.object({ name: z.string(), description: z.string() }))
            .parse(page.items),
          cursor: page.cursor,
        });
      },
      "plugins.versions.list": async (input, context) => {
        const session = await this.#owner(context);
        const page = await this.#options.catalogue.versions(session.user.id, input.pluginId, {
          max: pluginDetailPageMax,
          ...(input.cursor ? { cursor: input.cursor } : {}),
        });
        if (page.count === 0) throw notFound();
        return rpcSuccess({ versions: page.items, cursor: page.cursor });
      },
      "plugins.catalog.list": async (input, context) => {
        await this.#owner(context);
        const page = await this.#call(
          service.catalogList(
            {
              ...(input.search?.trim() ? { search: input.search.trim() } : {}),
              ...(input.cursor ? { cursor: input.cursor } : {}),
              limit: input.limit ?? 30,
            },
            owner,
          ),
        );
        return rpcSuccess({
          items: page.items.map(catalogEntry),
          cursor: page.cursor && page.cursor.length <= 2_048 ? page.cursor : null,
          // The engine lists an unread feed as empty; the person must not read that as no plugins.
          catalog: page.feed.status === "listed" ? ("listed" as const) : ("unavailable" as const),
        });
      },
      "plugins.catalog.get": async (input, context) => {
        await this.#owner(context);
        return rpcSuccess(
          catalogEntry(await this.#call(service.catalogDetail({ id: input.catalogId }, owner))),
        );
      },
      "plugins.icons.get": async (input, context) => {
        await this.#owner(context);
        return rpcSuccess(await this.#call(service.icons({ refs: input.refs }, owner)));
      },
      "plugins.accounts.list": async (_input, context) => {
        await this.#owner(context);
        const [accounts, installed] = await Promise.all([
          this.#call(service.accounts({}, owner)),
          this.#call(service.installed({}, owner)),
        ]);
        const providerNames = new Map<string, string>();
        const linked = new Map<string, Map<string, string>>();
        for (const { plugin, links } of installed) {
          for (const [, requirement] of requirements(plugin))
            providerNames.set(requirement.provider, requirement.definition.name);
          for (const { account } of links)
            linked.set(
              account,
              (linked.get(account) ?? new Map()).set(plugin.id, plugin.name.slice(0, 240)),
            );
        }
        return rpcSuccess({
          accounts: accounts
            .slice(0, 500)
            .map((account) => ({
              id: account.id,
              provider: account.provider,
              providerName: (
                providerNames.get(account.provider) ?? providerTitle(account.provider)
              ).slice(0, 240),
              label: account.label.slice(0, 240),
              links: [...(linked.get(account.id) ?? [])]
                .map(([pluginId, pluginName]) => ({ pluginId, pluginName }))
                .sort((a, b) => a.pluginName.localeCompare(b.pluginName))
                .slice(0, 50),
            }))
            .sort(
              (a, b) =>
                a.providerName.localeCompare(b.providerName) || a.label.localeCompare(b.label),
            ),
        });
      },
      "plugins.account.review": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.review(input, session.user.id));
      },
      "plugins.schedule.runs": async (input, context) => {
        await this.#owner(context);
        const [pending, history] = await Promise.all([
          this.#call(
            service.scheduleApprovals(
              {
                plugin: input.pluginId,
                ...(input.cursor ? { cursor: input.cursor } : {}),
              },
              owner,
            ),
          ),
          input.cursor
            ? []
            : this.#call(
                service.manage(
                  {
                    operation: "schedules.runs",
                    input: {
                      app: input.pluginId,
                      limit: pluginRunsMax,
                      ...(input.pending ? { pending: true } : {}),
                    },
                  },
                  owner,
                ),
              ),
        ]);
        const recent = z.array(EngineScheduledRunSchema).parse(history).slice(0, pluginRunsMax);
        const invocations = new Map(
          await Promise.all(
            pending.runs.map(async ({ id }) => {
              const raw = await this.#call(
                service
                  .manage(
                    {
                      operation: "schedules.approval",
                      input: { run: id },
                    },
                    owner,
                  )
                  .catch((error: unknown) => {
                    if (error instanceof PluginServiceError && error.tag === "ScheduleNotFound")
                      return null;
                    throw error;
                  }),
              );
              if (raw === null) return [id, null] as const;
              const { invocation } = EngineScheduledApprovalSchema.parse(raw);
              return [id, { tool: invocation.tool, arguments: invocation.input }] as const;
            }),
          ),
        );
        const view = (run: z.infer<typeof EngineScheduledRunSchema>) => ({
          id: run.id,
          schedule: run.name.slice(0, 240) || run.id,
          status: run.status,
          scheduledAt: iso(run.scheduledAt),
          expiresAt: iso(run.expiresAt),
          failure: run.failure?.slice(0, 1_000) ?? null,
          approval: invocations.get(run.id) ?? null,
        });
        return rpcSuccess({
          cursor: pending.next,
          pending: pending.runs.filter(({ id }) => invocations.get(id)).map(view),
          runs: recent.map(view),
        });
      },
      "plugins.workflow.runs": async (input, context) => {
        const session = await this.#owner(context);
        // Workflows run only in a sandbox: a plugin without one truthfully has none.
        const row = await this.#options.catalogue.row(session.user.id, input.pluginId);
        if (!row) throw notFound();
        if (!row.sandbox) return rpcSuccess({ runs: [], cursor: null });
        const page = EngineWorkflowRunPageSchema.parse(
          await this.#call(
            service.manage(
              {
                operation: "workflowRuns.list",
                input: {
                  app: input.pluginId,
                  limit: String(pluginRunsMax),
                  live: true,
                  ...(input.workflow ? { workflow: input.workflow } : {}),
                  ...(input.runIds ? { runIds: input.runIds } : {}),
                  ...(input.cursor ? { cursor: input.cursor } : {}),
                },
              },
              owner,
            ),
          ),
        );
        return rpcSuccess({
          runs: page.items.slice(0, pluginRunsMax).map((run) => ({
            id: run.id,
            workflow: run.workflow.slice(0, 240),
            status: run.status,
            createdAt: run.createdAt.slice(0, 64),
            failure:
              (run.status === "errored" ? (run.failure?.message ?? run.error) : null)?.slice(
                0,
                1_000,
              ) ?? null,
          })),
          cursor: page.next && page.next.length <= 512 ? page.next : null,
        });
      },
      "plugins.webhook.setup.get": async (input, context) => {
        await this.#owner(context);
        const setup = EngineWebhookSetupSchema.parse(
          await this.#call(
            service.manage(
              {
                operation: "webhookSetup.read",
                input: { app: input.pluginId, subscription: input.webhookId },
              },
              owner,
            ),
          ),
        );
        return rpcSuccess({
          unavailable: await this.#webhookIssue([setup.subscription.callbackUrl]),
          step: setup.step,
          webhook: webhookView(setup.subscription),
          callbackUrl: setup.subscription.callbackUrl.slice(0, 2_048),
          instructions: setup.step !== "done" ? setup.instructions.slice(0, 8_000) : null,
          revision: setup.step === "configure" ? setup.revision.slice(0, 200) : null,
          stateSchema: setup.step === "configure" ? setup.stateSchema : null,
          signingSecret:
            setup.step === "configure" && "value" in setup.signingSecret
              ? setup.signingSecret.value.slice(0, 1_000)
              : null,
        });
      },
    };
  }

  /** `commands.dispatch` for plugin commands; the caller has already parsed the command. */
  async command(command: PluginCommand, context: HostApiServerContext, proposal?: CommandProposal) {
    const session = await this.#owner(context);
    const key = `${session.user.id}:${command.type}:${command.idempotencyKey}`;
    const existing = this.#recent.get(key);
    if (existing) return existing;
    const run = async () => {
      // An agent's start the person approved runs under that agent, as one the door ran now.
      if (command.type === "plugins.workflow.start" && proposal?.subject)
        await this.#options.recordWorkflowStart?.(
          session.user.id,
          proposal.subject,
          command.pluginId,
          workflowStartKey(session.user.id, command),
        );
      return this.#run(command, session.user.id, session.id, proposal);
    };
    const versioned =
      command.type === "plugins.publish" ||
      command.type === "plugins.connection.set" ||
      command.type === "plugins.version.activate" ||
      command.type === "plugins.server.start" ||
      command.type === "plugins.server.stop" ||
      command.type === "plugins.server.place" ||
      command.type === "plugins.hosted.deploy" ||
      command.type === "plugins.hosted.cancel" ||
      command.type === "plugins.hosted.remove" ||
      command.type === "plugins.share.grant" ||
      command.type === "plugins.share.revoke" ||
      command.type === "plugins.rename" ||
      command.type === "plugins.server.secrets.set" ||
      command.type === "plugins.remove";
    // One change at a time per plugin; a new plugin's publish is alone under its own key.
    const queueKey =
      versioned &&
      (command.pluginId ??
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
    const userId = authority.caller.userId;
    const run = async (): Promise<PluginCommandResult> => {
      if (command.type === "plugins.publish") return this.#publish(command, userId, authority);
      if (command.type === "plugins.remove") return this.#remove(command, userId, authority);
      if (command.type === "plugins.version.activate")
        return this.#activate(command, userId, authority);
      if (command.type === "plugins.share.grant" || command.type === "plugins.share.revoke")
        return this.#share(command, userId, authority);
      if (command.type === "plugins.schedule.configure")
        return this.#configureSchedule(
          command,
          authority.subject,
          JSON.stringify([authority.caller.key, command.idempotencyKey]),
          userId,
        );
      if (command.type === "plugins.connection.set")
        return this.#setConnection(userId, command, authority.subject, authority.identity);
      if (command.type === "plugins.server.place") return this.#place(command, userId, authority);
      if (
        command.type === "plugins.hosted.deploy" ||
        command.type === "plugins.hosted.cancel" ||
        command.type === "plugins.hosted.remove"
      )
        return this.#hosted(command, userId, authority);
      if (command.type === "plugins.server.start" || command.type === "plugins.server.stop")
        return this.#serverState(userId, command, authority);
      if (command.type === "plugins.workflow.start")
        await this.#options.recordWorkflowStart?.(
          userId,
          authority.subject,
          command.pluginId,
          workflowStartKey(userId, command),
        );
      return this.#run(command, userId, null);
    };
    const queueKey =
      ("pluginId" in command && command.pluginId) ||
      (command.type === "plugins.publish" &&
        `new:${authority.caller.key}:${command.idempotencyKey}`);
    return queueKey ? this.#versions.run(queueKey, run) : run();
  }

  /** Who asks, as the publisher and the parts admit them where they write. */
  #context(
    userId: UserId,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ): PublisherContext {
    return {
      owner: userId,
      ...(authority ? { authority } : {}),
      ...(proposal?.subject ? { subject: proposal.subject } : {}),
      ...(proposal?.readmit ? { readmit: proposal.readmit } : {}),
    };
  }

  /** A plugin's cloud copy: the page source of its active version is what ships. */
  async #hosted(
    command: HostedCommand,
    userId: UserId,
    authority?: CommandAuthority,
  ): Promise<PluginCommandResult> {
    const { hosting } = this.#options;
    const actor = authority
      ? ({ kind: "agent", authority } as const)
      : ({ kind: "person", ownerId: userId } as const);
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

  /** Who other than the person may open a plugin's page: stored pages and a server's page. */
  async #share(
    command: ShareCommand,
    userId: UserId,
    authority?: CommandAuthority,
  ): Promise<PluginCommandResult> {
    const { hosting } = this.#options;
    const actor = authority
      ? ({ kind: "agent", authority } as const)
      : ({ kind: "person", ownerId: userId } as const);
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

  async #setConnection(
    userId: UserId,
    command: ConnectionCommand,
    subject: AuthoritySubject,
    identity: CommandIdentity,
  ) {
    if (!this.#options.connections)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    await this.#options.connections.bindPlugin({
      userId,
      pluginId: command.pluginId,
      subject,
      connection: command.connection,
      identity,
    });
    this.#options.bindingChanged?.(userId);
    this.#options.changed(userId);
    return { type: command.type } as const;
  }

  /** Starts or stops the server part; the part announces its own change. */
  async #serverState(
    userId: UserId,
    command: ServerCommand,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ) {
    const input = {
      ...this.#context(userId, authority, proposal),
      command,
      pluginId: command.pluginId,
    };
    await (command.type === "plugins.server.start"
      ? this.#options.server.start(input)
      : this.#options.server.stop(input));
    return { type: command.type } as const;
  }

  async #publish(
    command: PublishCommand,
    userId: UserId,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ) {
    const published = await this.#options.publisher.publish(
      this.#context(userId, authority, proposal),
      command,
    );
    this.#options.bindingChanged?.(userId);
    const { pagePublished } = this.#options;
    // Counting is never part of the publication: a failed read only goes uncounted.
    if (pagePublished)
      void this.#options.catalogue
        .row(userId, published.pluginId)
        .then((row) => row?.summary.hasPage && pagePublished())
        .catch(() => {});
    return { type: command.type, ...published };
  }

  async #activate(
    command: ActivateCommand,
    userId: UserId,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ): Promise<PluginCommandResult> {
    await this.#options.publisher
      .activate(this.#context(userId, authority, proposal), command)
      .catch(hostError);
    return { type: command.type };
  }

  async #remove(
    command: RemoveCommand,
    userId: UserId,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ): Promise<PluginCommandResult> {
    await this.#options.publisher
      .remove(this.#context(userId, authority, proposal), command)
      .catch(hostError);
    return { type: command.type };
  }

  async #place(
    command: PlaceCommand,
    userId: UserId,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ) {
    const placed = await this.#options.publisher.place(
      this.#context(userId, authority, proposal),
      command,
    );
    return { type: command.type, ...placed };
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
            enabler: { ...subject },
            key,
          },
        },
        owner,
      ),
    );
    this.#options.changed(userId, { pluginIds: [command.pluginId], categories: ["schedules"] });
    return { type: command.type } as const;
  }

  async #run(
    command: PluginCommand,
    userId: UserId,
    /** The person's session; null for an agent the door admitted, which links no account. */
    sessionId: string | null,
    proposal?: CommandProposal,
  ): Promise<PluginCommandResult> {
    const { service, settings } = this.#options;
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
    switch (command.type) {
      case "plugins.publish":
        return this.#publish(command, userId, undefined, proposal);
      case "plugins.connection.set":
        return this.#setConnection(userId, command, proposal?.subject ?? { kind: "person" }, {
          type: command.type,
          requestedBy: userId,
          idempotencyKey: command.idempotencyKey,
          request: { pluginId: command.pluginId, connection: command.connection },
          authoritySource: { kind: "person" },
          ...(proposal?.readmit ? { admit: proposal.readmit } : {}),
        });
      case "plugins.install": {
        const result = await this.#options.publisher
          .install(this.#context(userId, undefined, proposal), command)
          .catch(hostError);
        if (result.status === "build-error") {
          const stage = z
            .enum(["source", "dependencies", "compile", "declaration", "retain", "migrate"])
            .safeParse(result.error.stage).data;
          const imported = result.error.code === "invalid-openapi";
          // The detailed diagnostic can quote source text. Keep it in the approved receipt,
          // and log only the engine's known stage and a fixed sentence.
          console.warn("Plugin install failed", {
            stage: imported ? "openapi-import" : (stage ?? "build"),
            message: imported
              ? "The OpenAPI document did not compile."
              : "The plugin did not build.",
          });
          const message = z.object({ message: z.string() }).safeParse(result.error).data?.message;
          return {
            type: command.type,
            result: {
              status: "build-error",
              message: (message ?? "The plugin did not build.").slice(0, 4_000),
            },
          };
        }
        return {
          type: command.type,
          result: {
            status: "installed",
            pluginId: result.pluginId,
            ...(result.warnings ? { warnings: [...result.warnings] } : {}),
          },
        };
      }
      case "plugins.version.activate":
        return this.#activate(command, userId, undefined, proposal);
      case "plugins.remove":
        return this.#remove(command, userId, undefined, proposal);
      case "plugins.rename":
        // The name is the plugin's own record; its tab's title follows in the same transaction.
        await this.#options.plugins.rename(userId, command.pluginId, command.name);
        this.#options.changed(userId, pageChange(command.pluginId));
        return { type: command.type };
      case "plugins.share.grant":
      case "plugins.share.revoke":
        return this.#share(command, userId);
      case "plugins.server.secrets.set":
        await this.#options.server.secrets.set({
          ...this.#context(userId, undefined, proposal),
          command,
          pluginId: command.pluginId,
          secrets: command.secrets,
        });
        this.#options.changed(userId, { pluginIds: [command.pluginId] });
        return { type: command.type };
      case "plugins.server.start":
      case "plugins.server.stop":
        return this.#serverState(userId, command, undefined, proposal);
      case "plugins.server.place":
        return this.#place(command, userId, undefined, proposal);
      case "plugins.hosted.deploy":
      case "plugins.hosted.cancel":
      case "plugins.hosted.remove":
        return this.#hosted(command, userId);
      case "plugins.access.set": {
        // A server's tools list under its provider name; access is the plugin's.
        const pluginId = command.pluginId.startsWith("app_server_")
          ? (await this.#options.catalogue.list(userId, {}, undefined, 500)).items.find(
              (row) => row.provider === command.pluginId,
            )?.summary.id
          : command.pluginId;
        if (!pluginId) throw notFound();
        await settings.setAccess(userId, pluginId, command.access);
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
        await this.#options.cancelPlugin?.(userId, command.pluginId);
        changed();
        return { type: command.type };
      case "plugins.schedule.configure":
        return this.#configureSchedule(
          command,
          proposal?.subject ?? { kind: "person" },
          creationKey,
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
        const run = EngineWorkflowRunSchema.parse(
          await manage("workflowRuns.start", {
            app: command.pluginId,
            workflow: command.workflow,
            input: command.input,
            key: workflowStartKey(userId, command),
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
 * The plugin commands whose effect admits an agent again where it is written (a publish, a
 * placement, a connection, a share): every other agent's plugin command acts as the owner, its
 * attempt recorded by the door under the last admission.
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
function workflowStartKey(userId: UserId, command: PluginCommand) {
  return createHash("sha256")
    .update(JSON.stringify([userId, command.type, command.idempotencyKey]))
    .digest("hex");
}

export function isPluginCommand(command: { type: string }): command is PluginCommand {
  return command.type.startsWith("plugins.");
}

function catalogEntry(entry: {
  id: string;
  name: string;
  description: string;
  category?: string | undefined;
  icons: unknown;
  auth: unknown[];
}) {
  return {
    id: entry.id.slice(0, 240),
    name: entry.name.slice(0, 240),
    description: clip(entry.description, 1_000),
    icon: null,
    iconRef: pluginIconRefOf(entry.icons, "catalog"),
    auth: each(
      entry.auth,
      z.object({
        method: z.string().min(1),
        kind: z.enum(["secrets", "oauth2"]),
        label: z.string().optional(),
      }),
      8,
    ).map((auth) => ({
      method: auth.method.slice(0, 240),
      kind: auth.kind,
      label: (auth.label || (auth.kind === "secrets" ? "API key" : "Sign in")).slice(0, 240),
    })),
  };
}
