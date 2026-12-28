import { homeFailureText } from "../host/failure-text.js";
import { requestDecision, type ReviewedRequest } from "../host/client.js";
import cronstrue from "cronstrue";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { DeviceId, Request, RequestResponse } from "@opensteer/core";
import { LocalMcpSecretValueSchema } from "@opensteer/integration-core/local-mcp";
import type {
  InstalledPluginView,
  PluginAccountFieldView,
  PluginAuthor,
  PluginCatalogEntryView,
  PluginChange,
  PluginResourceCategory,
  PluginCommand,
  PluginCommandResult,
  PluginConsentView,
  PluginEngineStateView,
  PluginRequirementTarget,
  PluginScheduleView,
  PluginScheduledRunView,
  PluginServerSecretView,
  PluginSkillView,
  PluginVersionView,
  PluginWorkflowRunView,
  SkillView,
} from "@opensteer/protocol";
import { pluginStaleRunText, type PluginCallResult } from "@opensteer/protocol";
import { isHostRefusal, type HostClient } from "../host/client.js";
import { hostSnapshotStore } from "../host/host-snapshot-store.js";
import { clientScopeKey } from "../connections/connection-controller.js";
import { ClientOperationError } from "../connections/operation-error.js";
import { clientIssue, presentClientIssue, type ClientIssue } from "../feedback/client-issue.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "../host/host-session-client.js";
import type { KeysetPage } from "../reads/paged-list.js";
import { pluginInputForm, type PluginInputForm } from "./input-form.js";

export type {
  ConnectedAccountView,
  InstalledPluginView,
  PluginAccountReviewView,
  PluginCatalogEntryView,
  PluginEngineStateView,
  PluginRequirementTarget,
  PluginServerSecretView,
  PluginServerView,
  PluginSummaryView,
  PluginsInstalledFilter,
} from "@opensteer/protocol";

export type PluginsHost = Pick<HostClient, "rpc" | "dispatch">;

export * from "./sign-in.js";
export * from "./connect.js";

/**
 * Runs a declared tool as the signed-in owner: the version that answered and the call's result,
 * a read and a write alike. Embedded pages use their own bridge.
 */
export async function callPluginTool(
  client: Pick<HostClient, "rpc">,
  input: Parameters<HostClient["rpc"]["plugins.call"]>[0],
  signal?: AbortSignal,
): Promise<{ readonly version: number; readonly result: PluginCallResult }> {
  return unwrapRpcResult(await client.rpc["plugins.call"](input, signal ? { signal } : undefined));
}

/* ---- Reads ---- */

/** All of a plugin's skills or versions, a page at a time, past the detail's first few. */
export function pluginSkillsReader(client: PluginsHost, pluginId: string) {
  return async (cursor: string | null): Promise<KeysetPage<PluginSkillView>> => {
    const page = await client.rpc["plugins.skills.list"]({
      pluginId,
      ...(cursor ? { cursor } : {}),
    }).then(unwrapRpcResult);
    return { items: page.skills, nextCursor: page.cursor };
  };
}
export function pluginVersionsReader(client: PluginsHost, pluginId: string) {
  return async (cursor: string | null): Promise<KeysetPage<PluginVersionView>> => {
    const page = await client.rpc["plugins.versions.list"]({
      pluginId,
      ...(cursor ? { cursor } : {}),
    }).then(unwrapRpcResult);
    return { items: page.versions, nextCursor: page.cursor };
  };
}
export function readPluginAccountReview(client: PluginsHost, target: PluginRequirementTarget) {
  return client.rpc["plugins.account.review"](target).then(unwrapRpcResult);
}
export function readPluginScheduleRuns(client: PluginsHost, pluginId: string, cursor?: string) {
  return client.rpc["plugins.schedule.runs"]({ pluginId, ...(cursor ? { cursor } : {}) }).then(
    unwrapRpcResult,
  );
}
export function readPluginWorkflowRuns(
  client: PluginsHost,
  pluginId: string,
  cursor?: string,
  runIds?: readonly string[],
) {
  return client.rpc["plugins.workflow.runs"]({
    pluginId,
    ...(cursor ? { cursor } : {}),
    ...(runIds ? { runIds: [...runIds] } : {}),
  }).then(unwrapRpcResult);
}

/** What a screen reads: some categories, for one plugin or for every plugin. */
export interface PluginChangeInterest {
  readonly categories?: readonly PluginResourceCategory[];
  readonly pluginId?: string;
}
export function pluginChangeAffects(
  change: PluginChange,
  categories: readonly PluginResourceCategory[] = [],
  pluginId?: string,
) {
  if (pluginId && change.pluginIds && !change.pluginIds.includes(pluginId)) return false;
  return !change.categories || change.categories.some((category) => categories.includes(category));
}
export function readPluginWebhookSetup(client: PluginsHost, pluginId: string, webhookId: string) {
  return client.rpc["plugins.webhook.setup.get"]({ pluginId, webhookId }).then(unwrapRpcResult);
}

export const pluginCatalogPageSize = 30;
/**
 * The catalog read page by page for one search. The Host pages it; a blank
 * search lists everything in the catalog's own order. A catalog the Host
 * can't reach fails the read with `pluginCatalogUnavailable`, so it is never
 * shown as an empty catalog; what the company gives is there all the same, with
 * that as the page's `issue`.
 */
interface PluginCatalogPage extends KeysetPage<PluginCatalogEntryView> {
  readonly issue: ClientIssue | null;
}
export function pluginCatalogReader(
  client: PluginsHost,
  search: string,
): (cursor: string | null) => Promise<PluginCatalogPage> {
  const text = search.trim();
  return async (cursor) => {
    const page = await client.rpc["plugins.catalog.list"]({
      limit: pluginCatalogPageSize,
      ...(text ? { search: text } : {}),
      ...(cursor ? { cursor } : {}),
    }).then(unwrapRpcResult);
    if (page.catalog !== "unavailable")
      return { items: page.items, nextCursor: page.cursor, issue: null };
    const unreachable = new ClientOperationError(
      "The plugin catalog can't be reached.",
      "blocked",
      {
        kind: "service",
        provenance: "host",
        code: "unavailable",
        reason: pluginCatalogUnavailable,
        retryable: false,
      },
    );
    const given = page.items.filter(({ company }) => company);
    if (!given.length) throw unreachable;
    // The company's come first, so another page has more of them only after a whole one.
    const nextCursor = given.length === page.items.length ? page.cursor : null;
    const issue = clientIssue(unreachable, { operation: "read", label: "the catalog" });
    return { items: given, nextCursor, issue };
  };
}

/** Invalidates a catalog listing whenever installed plugins change or the Home reconnects. */
export function subscribePluginCatalogInvalidation(
  hostClient: HostClient,
): (invalidate: () => void) => () => void {
  const store = hostSnapshotStore(hostClient);
  return (invalidate) => {
    let revision = store.getSnapshot().pluginsRevision;
    const stopSnapshot = store.subscribe(() => {
      const next = store.getSnapshot().pluginsRevision;
      if (next === revision) return;
      revision = next;
      invalidate();
    });
    const stopPlugins = hostClient.subscribePluginsChanged?.(() => undefined);
    return () => {
      stopSnapshot();
      stopPlugins?.();
    };
  };
}

/** The reason a catalog read failed because the Host can't reach the catalog. */
export const pluginCatalogUnavailable = "plugin-catalog-unavailable";

/**
 * What the catalog list shows, the same on every screen: loading, a failed
 * read with nothing to show (with Try again when trying again can help), an
 * empty result, or the entries, with a line when a later read failed and the
 * entries shown are the ones already loaded, or the company's alone.
 */
export type PluginCatalogListView =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly text: string; readonly retry: boolean }
  | { readonly kind: "empty"; readonly text: string }
  | {
      readonly kind: "entries";
      readonly issue: { readonly text: string; readonly retry: boolean } | null;
    };
interface PluginCatalogList {
  readonly loading: boolean;
  readonly items: readonly unknown[];
  readonly error: ClientIssue | null;
  readonly first?: Pick<PluginCatalogPage, "issue"> | null;
}
/** Why the list is not the whole catalog: its last read failed, or the Home can't reach it. */
export const pluginCatalogIssue = (
  list: Pick<PluginCatalogList, "error" | "first">,
): ClientIssue | null => list.error ?? list.first?.issue ?? null;
export function pluginCatalogListView(
  list: PluginCatalogList,
  search: string,
): PluginCatalogListView {
  if (list.loading) return { kind: "loading" };
  const missing = pluginCatalogIssue(list);
  const issue = missing
    ? (() => {
        const presented = presentClientIssue({ ...missing, resource: "the catalog" });
        return { text: presented.title, retry: presented.action === "retry" };
      })()
    : null;
  if (list.items.length) return { kind: "entries", issue };
  if (issue) return { kind: "failed", ...issue };
  return {
    kind: "empty",
    text: search ? `Nothing in the catalog matches “${search}”.` : "The catalog is empty.",
  };
}

/* ---- Commands ---- */

type CommandInput<T extends PluginCommand["type"]> = Omit<
  Extract<PluginCommand, { type: T }>,
  "type" | "idempotencyKey"
>;
async function command<T extends PluginCommand["type"]>(
  client: PluginsHost,
  type: T,
  input: CommandInput<T>,
  idempotencyKey = mutationIdempotencyKey(type),
): Promise<Extract<PluginCommandResult, { type: T }>> {
  const result = await client.dispatch({
    ...input,
    type,
    idempotencyKey,
  } as Extract<PluginCommand, { type: T }>);
  if (result.type !== type) throw new Error(`The Host answered ${result.type} to ${type}.`);
  return result as Extract<PluginCommandResult, { type: T }>;
}

/** The account a plugin asks for next, to open its sign-in at once; null for none. */
async function accountAsked(
  client: PluginsHost,
  pluginId: string,
  asks: (requirement: InstalledPluginView["requirements"][number]) => boolean,
): Promise<PluginRequirementTarget | null> {
  // The plugin is in, whatever this read says, and its page asks for the same account.
  const detail = await client.rpc["plugins.get"]({ pluginId })
    .then(unwrapRpcResult)
    .catch(() => null);
  const asked = detail?.requirements.find(asks);
  return asked ? { pluginId, requirement: asked.name, scope: asked.scope } : null;
}
/**
 * Installs a plugin and says which account it needs next, so connecting it can follow at once.
 * `deviceId` is where one that runs on a computer goes.
 */
export async function installPlugin(
  client: PluginsHost,
  source: CommandInput<"plugins.install">["source"],
  deviceId?: DeviceId,
) {
  const { result } = await command(client, "plugins.install", {
    source,
    ...(deviceId ? { deviceId } : {}),
  });
  if (result.status !== "installed") return result;
  return {
    ...result,
    needs: await accountAsked(
      client,
      result.pluginId,
      ({ consent, links }) => consent !== null && !links.length,
    ),
  };
}
/**
 * Takes the catalog's newest version, over a changed one or one that waits for a sign-in, and says
 * which account the person signs in to before it works again.
 */
export async function updatePlugin(client: PluginsHost, pluginId: string) {
  await command(client, "plugins.update", { pluginId });
  return accountAsked(client, pluginId, ({ readiness }) => readiness !== "usable");
}
export const activatePluginVersion = (client: PluginsHost, pluginId: string, version: number) =>
  command(client, "plugins.version.activate", { pluginId, version });
export const removePlugin = (client: PluginsHost, pluginId: string) =>
  command(client, "plugins.remove", { pluginId });
export const createPluginAccount = (
  client: PluginsHost,
  input: CommandInput<"plugins.account.create">,
  idempotencyKey?: string,
) =>
  command(client, "plugins.account.create", input, idempotencyKey).then(({ account }) => account);

/** An unchanged key submission can recover its receipt after a lost answer. */
export function createPluginAccountAttempt(client: PluginsHost & Pick<HostClient, "connection">) {
  type Input = CommandInput<"plugins.account.create">;
  let uncertain: {
    readonly scope: string | null;
    readonly input: Input;
    readonly key: string;
  } | null = null;
  return async (input: Input) => {
    const scope = clientScopeKey(client.connection.getSnapshot().scope);
    const attempt =
      uncertain?.scope === scope && canonicalJson(uncertain.input) === canonicalJson(input)
        ? uncertain
        : { scope, input, key: mutationIdempotencyKey("plugins.account.create") };
    uncertain = attempt;
    try {
      const account = await createPluginAccount(client, attempt.input, attempt.key);
      if (uncertain === attempt) uncertain = null;
      return account;
    } catch (error) {
      if (uncertain === attempt && isHostRefusal(error)) uncertain = null;
      throw error;
    }
  };
}
export const updatePluginAccount = (
  client: PluginsHost,
  input: CommandInput<"plugins.account.update">,
) => command(client, "plugins.account.update", input);
export const removePluginAccount = (client: PluginsHost, accountId: string) =>
  command(client, "plugins.account.remove", { accountId });
export const linkPluginAccount = (
  client: PluginsHost,
  target: PluginRequirementTarget,
  accountId: string,
  consent: PluginConsentView,
) =>
  command(client, "plugins.account.link", {
    ...target,
    accountId,
    consent: { digest: consent.digest, sites: consent.sites, credential: consent.credential },
  });
export const unlinkPluginAccount = (
  client: PluginsHost,
  target: PluginRequirementTarget,
  accountId: string,
) => command(client, "plugins.account.unlink", { ...target, accountId });
export const configurePluginSchedule = (
  client: PluginsHost,
  input: {
    readonly pluginId: string;
    readonly schedule: string;
    readonly enabled: boolean;
  },
) => command(client, "plugins.schedule.configure", input);
export const startPluginWorkflow = (
  client: PluginsHost,
  pluginId: string,
  workflow: string,
  input: CommandInput<"plugins.workflow.start">["input"],
) => command(client, "plugins.workflow.start", { pluginId, workflow, input });
export const stopPluginWorkflow = (client: PluginsHost, pluginId: string, runId: string) =>
  command(client, "plugins.workflow.stop", { pluginId, runId });
export const completePluginWebhookSetup = (
  client: PluginsHost,
  input: CommandInput<"plugins.webhook.setup.complete">,
) => command(client, "plugins.webhook.setup.complete", input);

export const removePluginWebhook = (client: PluginsHost, pluginId: string, webhookId: string) =>
  command(client, "plugins.webhook.remove", { pluginId, webhookId });
export const confirmPluginWebhookRemoval = (
  client: PluginsHost,
  pluginId: string,
  webhookId: string,
) => command(client, "plugins.webhook.removal.confirm", { pluginId, webhookId });

/** Answers one of the three plugin Requests through the ordinary Request path. */
export function respondToPluginRequest(
  client: PluginsHost,
  request: ReviewedRequest,
  response: RequestResponse,
) {
  return client.dispatch({
    type: "request.respond",
    idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
    ...requestDecision(request),
    response,
  });
}

/* ---- The plugin engine ---- */

/**
 * What the engine's state means to someone waiting on it; null when nothing
 * needs saying. `detail` keeps the Host's own reason, for whoever needs it.
 */
export function pluginEngineNotice(engine: PluginEngineStateView | null): {
  readonly tone: "progress" | "error";
  readonly text: string;
  readonly detail: string | null;
} | null {
  if (!engine) return null;
  if (engine.status === "starting")
    return {
      tone: "progress",
      text: "Starting plugins. The first open can take a few seconds.",
      detail: null,
    };
  if (engine.status === "unavailable")
    return {
      tone: "error",
      text: pluginUnavailableText(engine.unavailable),
      detail: engine.reason ?? null,
    };
  return null;
}

/** What a person can do about why the Host says the plugin sandbox can't run. */
function pluginUnavailableText(unavailable: PluginEngineStateView["unavailable"]) {
  if (unavailable?.code === "missing-runtime")
    return "Plugins aren't installed correctly on this computer. Reinstalling Opensteer should fix it.";
  if (unavailable?.code === "unsupported-system")
    return unavailable.minimumMacOS
      ? `Plugins need macOS ${unavailable.minimumMacOS} or later. Update macOS on this computer to use them.`
      : "Plugins aren't supported on this computer.";
  return "Plugins aren't working on this computer right now.";
}

/** A refused read that means the engine is unavailable, as the state to show instead of an error. */
export function pluginEngineRefusal(error: unknown): PluginEngineStateView | null {
  return typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    error.reason === "plugin-engine-unavailable"
    ? {
        status: "unavailable",
        // The Home's own sentence for why the engine is unavailable, never a raw fault.
        ...(homeFailureText(error, "") ? { reason: homeFailureText(error, "") } : {}),
      }
    : null;
}

export function pluginAuthorText(author: PluginAuthor) {
  return author === "catalog" ? "From the catalog" : "Made by an agent";
}

/**
 * The consent a person gives by linking an account, one short fact a line: who wrote the plugin's
 * code, when it may use the account, and whether that code gets the credential itself. Code that
 * does can send it anywhere, whatever sites it declares, and a sign-in another site finishes is
 * that site's to use, so either comes first and is a warning.
 *
 * The sites a credential may reach are never in a line's words: a plugin controls its own name
 * and its provider's, and a name holding a host beside the real destination would read as one.
 * They are a list (`sites`) after Opensteer's `note`, which names no plugin, each an address a
 * client draws on its own: an https site as its host, any other with its scheme, a warning.
 */
export function pluginConsentLines(input: {
  readonly consent: PluginConsentView;
  readonly author: PluginAuthor;
  /** What the person gives: signing in, or a key they paste. */
  readonly credential?: "sign-in" | "key";
  /** The host that finishes the sign-in, where it isn't the service's own. */
  readonly endsAt?: string | undefined;
}): readonly PluginConsentLine[] {
  const { consent, credential = "sign-in" } = input;
  const sites = consent.sites.map((site) =>
    /^https:\/\//iu.test(site) ? site.replace(/^https:\/\//iu, "") : site,
  );
  const code: PluginConsentLine =
    input.author === "catalog"
      ? { key: "author", tone: "plain", text: "From the catalog", note: null, sites: [] }
      : {
          key: "author",
          tone: "warn",
          text: "Made by an agent, not reviewed",
          note: null,
          sites: [],
        };
  const trust: PluginConsentLine = {
    key: "trust",
    tone: "plain",
    text: "Can use your account right away",
    note: null,
    sites: [],
  };
  const given: PluginConsentLine =
    consent.credential !== "sealed"
      ? {
          key: "credential",
          tone: "warn",
          text: `Can see your ${credential} and send it anywhere`,
          note: sites.length ? "It says it's for" : null,
          sites,
        }
      : input.endsAt
        ? {
            key: "credential",
            tone: "warn",
            text: "Sends your sign-in to another site",
            note: "It ends at",
            sites: [input.endsAt],
          }
        : {
            key: "credential",
            tone: "plain",
            text: `Can't see your ${credential}`,
            note: sites.length ? "It only goes to" : "It doesn't say where it goes",
            sites,
          };
  return [
    ...(given.tone === "warn" ? [given, code, trust] : [code, trust, given]),
    // Google allows sending its data to an AI provider only with the person's consent, and never
    // for training.
    ...(sites.some((site) => /(?:^|\.)googleapis\.com$/iu.test(site))
      ? [
          {
            key: "ai" as const,
            tone: "plain" as const,
            text: "What agents read from this account goes to the AI account running the task",
            note: "Make sure model training is off there.",
            sites: [],
          },
        ]
      : []),
  ];
}

/** One fact of a plugin's consent: words, and the sites it is about, drawn apart from them. */
export interface PluginConsentLine {
  readonly key: "author" | "trust" | "credential" | "ai";
  /** `warn` is a risk to weigh before going on. */
  readonly tone: "plain" | "warn";
  readonly text: string;
  /** Smaller words under it, before any sites. */
  readonly note: string | null;
  /** Each an address of its own, after the note; empty for a fact about no site. */
  readonly sites: readonly string[];
}

/* ---- API-key account form ---- */

/** The values to send for one method's fields; blank optional fields are left out. */
export function pluginAccountValues(
  fields: readonly PluginAccountFieldView[],
  values: Readonly<Record<string, string>>,
): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    const value = values[field.name] ?? "";
    if (value === "" && !field.required) continue;
    result[field.name] =
      field.type === "boolean" ? value === "true" : field.type === "string" ? value : Number(value);
  }
  return result;
}
export function pluginAccountComplete(
  fields: readonly PluginAccountFieldView[],
  values: Readonly<Record<string, string>>,
) {
  return fields.every((field) => {
    const value = values[field.name] ?? "";
    if (value === "") return !field.required;
    return field.type === "number" || field.type === "integer"
      ? Number.isFinite(Number(value)) &&
          (field.type === "number" || Number.isInteger(Number(value)))
      : true;
  });
}
export * from "./input-form.js";
export * from "./server.js";
export * from "./view.js";
export * from "./webhooks.js";
export * from "./accounts.js";
export * from "./runs.js";
/* ---- The three plugin Requests ---- */

type PluginPresentation = NonNullable<Request["presentation"]["plugin"]>;
export type PluginRequestView =
  | {
      readonly kind: "account";
      readonly plugin: PluginPresentation["plugin"];
      readonly target: PluginRequirementTarget;
      readonly consent: PluginConsentView;
    }
  | {
      readonly kind: "approval";
      readonly plugin: PluginPresentation["plugin"];
      readonly tool: string;
      /** The exact arguments the call runs with, formatted for reading. */
      readonly argumentsText: string;
    }
  | {
      readonly kind: "input";
      readonly plugin: PluginPresentation["plugin"];
      readonly tool: string;
      readonly form: PluginInputForm;
      readonly argumentsText?: string;
    };

export function isPluginRequest(request: Pick<Request, "kind">) {
  return (
    request.kind === "plugin.account" ||
    request.kind === "plugin.approval" ||
    request.kind === "plugin.input"
  );
}

/** What a plugin Request asks, from the presentation the Host stored; null for any other. */
export function pluginRequestView(
  request: Pick<Request, "kind" | "presentation">,
): PluginRequestView | null {
  const context = request.presentation.plugin;
  if (!context || !isPluginRequest(request)) return null;
  const decision = context.decision;
  if (request.kind === "plugin.account" && decision.kind === "account")
    return {
      kind: "account",
      plugin: context.plugin,
      target: {
        pluginId: context.plugin.id,
        requirement: decision.requirement,
        scope: decision.scope,
      },
      consent: decision.consent,
    };
  if (request.kind === "plugin.approval" && decision.kind === "approval")
    return {
      kind: "approval",
      plugin: context.plugin,
      tool: decision.tool,
      argumentsText: JSON.stringify(decision.arguments, null, 2) ?? "null",
    };
  if (request.kind === "plugin.input" && decision.kind === "input")
    return {
      kind: "input",
      plugin: context.plugin,
      tool: decision.tool,
      form: pluginInputForm(decision.schema),
      ...(decision.arguments === undefined
        ? {}
        : { argumentsText: JSON.stringify(decision.arguments, null, 2) }),
    };
  return null;
}

/** Replies for each plugin Request, in the shapes the Host accepts. */
export const pluginRequestResponses = {
  accountDeclined: { kind: "external", value: { decision: "declined" } },
  approve: { kind: "choice", optionId: "accept" },
  decline: { kind: "choice", optionId: "decline" },
  inputDeclined: { kind: "external", value: { action: "decline" } },
  inputCancelled: { kind: "external", value: { action: "cancel" } },
  input: (content: Record<string, unknown>): RequestResponse => ({
    kind: "external",
    value: { action: "accept", content: JSON.parse(JSON.stringify(content)) },
  }),
} as const satisfies Record<
  string,
  RequestResponse | ((content: Record<string, unknown>) => RequestResponse)
>;

/* ---- Schedules, workflows, catalog ---- */

export function pluginScheduleText(timing: PluginScheduleView["timing"]) {
  if (timing.kind === "cron") {
    try {
      return `${cronstrue.toString(timing.expression, { verbose: false })} (${timing.timezone})`;
    } catch {
      return `${timing.expression} (${timing.timezone})`;
    }
  }
  const minutes = Math.round(timing.milliseconds / 60_000);
  if (minutes < 60) return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  return `Every ${minutes} minutes`;
}

/** Why an enabled schedule's runs are being skipped, from what the Host reports; null when not. */
export function pluginScheduleSkipped(
  schedule: PluginScheduleView,
  requirements: InstalledPluginView["requirements"],
): string | null {
  const needed = schedule.settings?.enabled ? schedule.settings.accountRequired : null;
  if (!needed) return null;
  const provider = requirements.find(({ name }) => name === needed)?.providerName ?? needed;
  return `Skipped until you connect a ${provider} account`;
}

/** Whether to say why background work can't run: only for a plugin that has some. */
export function pluginBackgroundNotice(data: InstalledPluginView): string | null {
  // The plugin's own state says it of all of it.
  if (data.plugin.refused) return null;
  const background =
    data.schedules.length > 0 || data.webhooks.length > 0 || (data.workflows?.length ?? 0) > 0;
  return background ? data.backgroundUnavailable : null;
}

export function pluginScheduledRunLabel(run: PluginScheduledRunView) {
  switch (run.status) {
    case "awaiting-approval":
      return "Waiting for your approval";
    case "ready":
    case "running":
      return "Running";
    case "succeeded":
      return "Done";
    case "failed":
      if (run.failure === "stale") return pluginStaleRunText.schedule;
      return run.failure ? `Failed: ${run.failure}` : "Failed";
    case "denied":
      return "Declined";
    case "cancelled":
      return "Cancelled";
    case "expired":
      return "Expired before approval";
    case "interrupted":
      return "Interrupted";
  }
}
export function pluginWorkflowRunLabel(run: PluginWorkflowRunView) {
  switch (run.status) {
    case "queued":
      return "Queued";
    case "complete":
      return "Done";
    case "errored":
      if (run.failure === "stale") return pluginStaleRunText.workflow;
      return run.failure ? `Failed: ${run.failure}` : "Failed";
    case "terminated":
      return "Stopped";
    case "paused":
    case "waitingForPause":
      return "Paused";
    default:
      return "Running";
  }
}

/* ---- Plugin server secrets ---- */

/**
 * What to send to `plugins.server.secrets.set`: each entered value, by name. A blank field keeps
 * a stored value and is otherwise the first problem to show.
 */
export function pluginServerSecretsToSend(
  fields: readonly PluginServerSecretView[],
  entered: Readonly<Record<string, string>>,
):
  | { readonly ok: true; readonly secrets: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly message: string } {
  const secrets: Record<string, string> = {};
  for (const field of fields) {
    const value = entered[field.name] ?? "";
    if (value === "") {
      if (field.stored) continue;
      return { ok: false, message: `Enter ${field.title}.` };
    }
    const parsed = LocalMcpSecretValueSchema.safeParse(value);
    if (!parsed.success)
      return {
        ok: false,
        // The field by its title, never a validator's issue text.
        message: `${field.title}: Invalid value`,
      };
    secrets[field.name] = value;
  }
  return { ok: true, secrets };
}

/* ---- Skills in Agent home ---- */

/** The skills in the agent home folder, each with its switch. */
export async function readSkills(client: PluginsHost): Promise<readonly SkillView[]> {
  return unwrapRpcResult(await client.rpc["skills.list"]({})).skills;
}
/** `skill` is the row the person saw; a retry of one press repeats its key. */
export async function setSkillEnabled(
  client: PluginsHost,
  skill: Pick<SkillView, "name" | "revision">,
  enabled: boolean,
  idempotencyKey = mutationIdempotencyKey("skill-enabled"),
): Promise<void> {
  await client.dispatch({
    type: "skill.enabled.set",
    idempotencyKey,
    name: skill.name,
    enabled,
    expectedRevision: skill.revision,
  });
}
