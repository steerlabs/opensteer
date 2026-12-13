import { OpensteerError, type UserId } from "@opensteer/core";
import type { PluginAgentStore } from "@opensteer/database";
import {
  pluginDetailPreview,
  pluginReads,
  pluginRunsMax,
  type InstalledPluginView,
  type PluginCatalogEntryView,
  type PluginRequirementView,
  type PluginSummaryView,
  type PluginToolView,
} from "@opensteer/protocol";
import { z } from "zod";
import {
  EngineScheduledApprovalSchema,
  EngineScheduledRunSchema,
  EngineWebhookSchema,
  EngineWebhookSetupSchema,
  EngineWorkflowRunPageSchema,
} from "../engine-feature-schemas.js";
import {
  PluginServiceError,
  type EngineAccountMetadata,
  type PluginCaller,
} from "../engine-protocol.js";
import { keysetPage } from "../keyset-page.js";
import { pluginIconRefOf } from "../plugin-icons.js";
import type { PluginService } from "../plugin-service.js";
import { hostError } from "./sandbox-part.js";

// What the person's screens read from a sandbox: its accounts, tools, skills, schedules, workflows
// and webhooks, and the catalog. Each is a question to the plugin engine, asked as the personal
// owner, with the answer cut to what the wire carries. Nothing here changes the engine. A plugin
// whose code runs on the plugin host keeps only its accounts in the engine: its tools, skills,
// schedules and workflows come from the host's side (`HostCodeView`).

/** The person's own authority over their plugins: the engine's owner, never a client's word. */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };

/** The person's switch and the recorded authors of a plugin, as its screens read them. */
const settingsRow = z.object({
  pluginId: z.string(),
  access: z.enum(["all", "off"]),
  author: z.enum(["catalog", "agent"]),
  versionAuthors: z.record(z.string(), z.enum(["catalog", "agent"])),
});
type PluginSettings = z.infer<typeof settingsRow>;
type SettingsStore = Pick<PluginAgentStore, "settings" | "versionAuthors">;

/** Access for every plugin, and authors for only the versions named. */
export async function pluginSettings(
  store: SettingsStore,
  userId: UserId,
  versions: readonly { pluginId: string; version: string | null }[] = [],
): Promise<PluginSettings[]> {
  const named = versions.flatMap(({ pluginId, version }) =>
    version ? [{ pluginId, version }] : [],
  );
  const [rows, authors] = await Promise.all([
    store.settings(userId),
    store.versionAuthors(userId, named),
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

function authorOf(row: PluginSettings | undefined, version: string | null) {
  return (version ? row?.versionAuthors[version] : undefined) ?? row?.author ?? "agent";
}

const requirementSchema = z.object({
  scope: z.enum(["app", "user"]),
  provider: z.string(),
  cardinality: z.enum(["one", "many"]),
  definition: z.object({ name: z.string().min(1) }).passthrough(),
});
/** The accounts a sandbox's active version declares, by name. */
function requirements(plugin: { requirements: { accounts: Record<string, unknown> } }) {
  return Object.entries(plugin.requirements.accounts).flatMap(([name, value]) => {
    return [[name, requirementSchema.parse(value)] as const];
  });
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
const call = <T>(promise: Promise<T>): Promise<T> => promise.catch(hostError);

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

/** Why a webhook cannot be received at the Home's public address now; null when it can. */
async function webhookIssue(
  origin: (() => Promise<string | undefined>) | undefined,
  urls: readonly string[],
) {
  const current = await origin?.();
  if (!current)
    return "No public callback address is currently available. Webhooks cannot be received; enable Connect or use a public Host address.";
  return urls.some((url) => new URL(url).origin !== current)
    ? "This webhook uses a previous public address. Remove it and reconnect its source to register the current address."
    : null;
}

/** What the person reviews before linking an account: what the plugin asks, and how to give it. */
export async function accountReview(
  sources: {
    readonly service: Pick<PluginService, "installed" | "accounts" | "reviewAccountLink">;
    readonly settings: SettingsStore;
  },
  input: { pluginId: string; requirement: string; scope: "app" | "user" },
  userId: UserId,
  signal?: AbortSignal,
) {
  const { service } = sources;
  const target = { plugin: input.pluginId, requirement: input.requirement, scope: input.scope };
  const [[detail], accounts] = await Promise.all([
    call(service.installed({ plugins: [input.pluginId] }, owner, signal)),
    call(service.accounts({}, owner, signal)),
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
    (await call(service.reviewAccountLink(target, owner, signal)));
  const settings = await pluginSettings(sources.settings, userId, [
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

/** Every saved account with the plugins that use it, by provider then label. */
export async function savedAccounts(service: Pick<PluginService, "accounts" | "installed">) {
  const [accounts, installed] = await Promise.all([
    call(service.accounts({}, owner)),
    call(service.installed({}, owner)),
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
  return {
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
        (a, b) => a.providerName.localeCompare(b.providerName) || a.label.localeCompare(b.label),
      ),
  };
}

/** A plugin's scheduled runs: those waiting for the person with what they would call, then recent ones. */
export async function scheduleRuns(
  service: Pick<PluginService, "scheduleApprovals" | "manage">,
  input: { pluginId: string; cursor?: string | undefined; pending?: boolean | undefined },
) {
  const [pending, history] = await Promise.all([
    call(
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
      : call(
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
        const raw = await call(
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
  return {
    cursor: pending.next,
    pending: pending.runs.filter(({ id }) => invocations.get(id)).map(view),
    runs: recent.map(view),
  };
}

/** A page of a sandbox plugin's workflow runs, live ones first. */
export async function workflowRuns(
  service: Pick<PluginService, "manage">,
  input: {
    pluginId: string;
    workflow?: string | undefined;
    runIds?: string[] | undefined;
    cursor?: string | undefined;
  },
) {
  const page = EngineWorkflowRunPageSchema.parse(
    await call(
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
  return {
    runs: page.items.slice(0, pluginRunsMax).map((run) => ({
      id: run.id,
      workflow: run.workflow.slice(0, 240),
      status: run.status,
      createdAt: run.createdAt.slice(0, 64),
      failure:
        (run.status === "errored" ? (run.failure?.message ?? run.error) : null)?.slice(0, 1_000) ??
        null,
    })),
    cursor: page.next && page.next.length <= 512 ? page.next : null,
  };
}

/** Where a manual webhook setup stands, with what the person copies to or from the service. */
export async function webhookSetup(
  sources: {
    readonly service: Pick<PluginService, "manage">;
    readonly origin: (() => Promise<string | undefined>) | undefined;
  },
  input: { pluginId: string; webhookId: string },
) {
  const { service } = sources;
  const setup = EngineWebhookSetupSchema.parse(
    await call(
      service.manage(
        {
          operation: "webhookSetup.read",
          input: { app: input.pluginId, subscription: input.webhookId },
        },
        owner,
      ),
    ),
  );
  return {
    unavailable: await webhookIssue(sources.origin, [setup.subscription.callbackUrl]),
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
  };
}

/** A page of a sandbox plugin's tools or skills, by name. */
export async function detailPage(
  service: Pick<PluginService, "detailSection">,
  pluginId: string,
  section: "tools" | "skills",
  cursor?: string,
) {
  return call(
    service.detailSection({ plugin: pluginId, section, ...(cursor ? { cursor } : {}) }, owner),
  );
}

/** A page of the catalog as the person browses it, after `shipped`: the Home's own entries. */
export async function catalogPage(
  service: Pick<PluginService, "catalogList">,
  input: { search?: string | undefined; cursor?: string | undefined; limit?: number | undefined },
  shipped: readonly PluginCatalogEntryView[] = [],
) {
  const page = await call(
    service.catalogList(
      {
        ...(input.search?.trim() ? { search: input.search.trim() } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        limit: Math.max(1, (input.limit ?? 30) - shipped.length),
      },
      owner,
    ),
  );
  return {
    items: [...shipped, ...page.items.map(catalogEntry)],
    cursor: page.cursor && page.cursor.length <= 2_048 ? page.cursor : null,
    // The engine lists an unread feed as empty; the person must not read that as no plugins.
    catalog: page.feed.status === "listed" ? ("listed" as const) : ("unavailable" as const),
  };
}

export function catalogEntry(entry: {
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

const clip = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : "";
const nameKey = (item: { name: string }) => item.name;

/** A sandbox plugin as its list row reads: the engine's name, active version and account status. */
export function sandboxSummary(
  plugin: {
    id: string;
    name: string;
    slug: string;
    activeVersion: string | null;
    requirements: { accounts: Record<string, unknown>; icons?: unknown };
  },
  { links, readiness }: EngineAccountMetadata,
  row: PluginSettings | undefined,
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

type EngineDetail = Awaited<ReturnType<PluginService["detail"]>>;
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

/**
 * A sandbox plugin's own part of its screen: the accounts it asks for, its tools and skills, and
 * its schedules, workflows and webhooks, with the engine's summary and the person's switch.
 */
export async function sandboxScreen(
  sources: {
    readonly service: Pick<PluginService, "detail" | "accounts">;
    readonly settings: SettingsStore;
    readonly origin: (() => Promise<string | undefined>) | undefined;
  },
  userId: UserId,
  pluginId: string,
  signal?: AbortSignal,
) {
  const { service } = sources;
  const [detail, accounts] = await Promise.all([
    call(service.detail({ plugin: pluginId }, owner, signal)),
    call(service.accounts({}, owner, signal)),
  ]);
  const settings = await pluginSettings(sources.settings, userId, [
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
  return {
    summary: sandboxSummary(plugin, detail, settingsOf),
    access: settingsOf?.access ?? ("all" as const),
    view: {
      requirements: requirementViews,
      ...(detail.importWarnings ? { importWarnings: detail.importWarnings } : {}),
      tools:
        tools && keysetPage(tools, nameKey, { scope: "", max: pluginDetailPreview.tools }).items,
      toolCount: detail.toolCount,
      skills:
        skills && keysetPage(skills, nameKey, { scope: "", max: pluginDetailPreview.skills }).items,
      skillCount: detail.skillCount,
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
      webhookUnavailable: await webhookIssue(
        sources.origin,
        detail.webhooks.map((webhook) => webhook.callbackUrl),
      ),
    } satisfies Partial<InstalledPluginView>,
  };
}

/** What a plugin whose code runs on the plugin host shows of that code on its screens. */
export interface HostCodeView {
  readonly backgroundUnavailable?: string | null;
  readonly tools: readonly PluginToolView[];
  readonly skills: readonly { readonly name: string; readonly description: string }[];
  readonly schedules: InstalledPluginView["schedules"];
  readonly workflows: NonNullable<InstalledPluginView["workflows"]>;
}

/** A host plugin's code before the agent surface and background work describe it. */
export const unlistedHostCode: HostCodeView = {
  tools: [],
  skills: [],
  schedules: [],
  workflows: [],
};

/**
 * A host plugin's own part of its screen: its accounts from the engine when it declares any, and
 * its code from `code`. Nothing of the engine's accounts-only record reads as code.
 */
export async function hostScreen(
  sources: Parameters<typeof sandboxScreen>[0],
  userId: UserId,
  pluginId: string,
  input: { readonly accounts: boolean; readonly code: HostCodeView },
  signal?: AbortSignal,
) {
  const accounts = input.accounts
    ? await sandboxScreen(sources, userId, pluginId, signal)
    : undefined;
  const access =
    accounts?.access ??
    (await pluginSettings(sources.settings, userId)).find((entry) => entry.pluginId === pluginId)
      ?.access ??
    "all";
  const { tools, skills, schedules, workflows } = input.code;
  return {
    summary: accounts?.summary,
    access,
    view: {
      requirements: accounts?.view.requirements ?? [],
      tools: keysetPage([...tools], nameKey, { scope: "", max: pluginDetailPreview.tools }).items,
      toolCount: tools.length,
      skills: keysetPage([...skills], nameKey, { scope: "", max: pluginDetailPreview.skills })
        .items,
      skillCount: skills.length,
      schedules: schedules.slice(0, 50),
      workflows: workflows.slice(0, 50),
      webhooks: [],
      webhookUnavailable: null,
      backgroundUnavailable:
        input.code.backgroundUnavailable ??
        accounts?.view.backgroundUnavailable ??
        (access === "off" ? "This plugin is off. Its schedules and workflows cannot run." : null),
    } satisfies Partial<InstalledPluginView>,
  };
}
