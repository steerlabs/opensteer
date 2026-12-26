import {
  isLocalProviderId,
  localNamespace,
  localToolPath,
  localToolVersion,
  pluginNamespace,
} from "./provider-names.js";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  accountAsksFirst,
  askingAccounts,
  mayList,
  nameOneAccount,
  noAccountServes,
  pluginAsksFirst,
  pluginDecision,
  programAsksFirst,
  scopedAccountLinks,
} from "./plugin-decision.js";
import {
  intersectToolNames,
  type Blocked,
  type BlockedCall,
  type RuledTool,
} from "@opensteer/core";
import { Cause, Effect, Schema } from "effect";
import {
  AppId,
  ToolName,
  AccountId,
  AppSlug,
  VersionId,
  Tool,
  ToolSearchListing,
  ElicitationFailed,
  invocationAccounts,
  words,
  type AppAccounts,
  type OwnerId,
  type PluginEngine,
  type ToolSearchInput,
  type ToolListOptions,
} from "@opensteer/plugin-engine-sdk/core";
import { UserFacingError } from "@opensteer/plugin-engine-utils/user-facing-error";
import { HostEvaluationFailed, type ElicitationHandler } from "apps/contracts";
import {
  CurrentMcpExecution,
  type McpBackend,
  type McpSearchPage,
  type McpTool,
} from "@opensteer/plugin-engine-mcp";
import { runPermission } from "@opensteer/plugin-engine-authorization";
import {
  grantAuthorization,
  GrantId,
  restrictMcpBackend,
  type Grant,
} from "@opensteer/plugin-engine-mcp-auth";
import {
  localToolGone,
  outsideGrant,
  pluginAccessBlocked,
  pluginListedOnceAllowed,
  pluginNotListed,
  pluginToolReason,
} from "./target-blocked.js";
import type { engineAccounts } from "./engine-accounts.js";
import {
  JsonSchema,
  pluginFailure,
  PluginServiceError,
  type PluginCaller,
  type PluginHostProvider,
  type PluginExecutionTarget,
  type PluginWriteReview,
  type PluginAuthorizationResult,
  type PluginJson,
  type HostToolResult,
} from "./engine-protocol.js";

/**
 * A device or local-server tool's own refusal or failure. Its text is written by the Host for the
 * agent (offline computer, missing approval, unconfirmed write), never a service's raw reply. The
 * explanation is the description and the next step the recovery, each said once; a refusal keeps
 * the Host's code, as a direct call reports it.
 */
export const HostToolFailed = UserFacingError.define({
  tag: "HostToolFailed",
  status: 422,
  fields: {
    explanation: Schema.String,
    next: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  },
  code: ({ reason }) => reason ?? "HostToolFailed",
  presentation: ({ explanation, next }) => ({
    title: "Local tool unavailable",
    description: explanation,
    recovery:
      next === undefined
        ? { action: "Follow the message.", instructions: "Do what the message says." }
        : { action: "Follow the next step.", instructions: next },
    retryable: false,
  }),
  recorded: () => "Host tool failed",
});
const said = ({ code, message, next }: Blocked) =>
  new HostToolFailed({ explanation: message, next, reason: code });
/**
 * The engine tells an agent only of an error that was made to be read, and names any other: the
 * Home's own would all reach it as "Error". The engine's own errors pass as they are.
 */
const hostFailure = (read: boolean) => (cause: Cause.Cause<Error>) => {
  if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
  const thrown = Cause.squash(cause);
  const error = thrown instanceof Error ? thrown : new Error("Unexpected failure");
  return Effect.fail(inWords(error, read));
};
const inWords = (error: Error, read: boolean) => {
  if (Schema.isSchema(error.constructor)) return error;
  return error instanceof PluginServiceError && error.code === "tool"
    ? new HostToolFailed({ explanation: error.message })
    : said(pluginFailure(error, read));
};
const outsideTools: Blocked = {
  code: "access_denied",
  message: "This tool is outside the tools allowed for this plugin.",
  next: "Continue with the tools you can use.",
};
const changedSinceReview: Blocked = {
  code: "conflict",
  message: "This tool changed after the person was asked about the call, so it did not run.",
  next: "Look at the tool again, then call it to ask the person anew.",
};

export interface EngineHostCallbacks {
  authorize(input: {
    operation: string;
    plugin?: string;
    tool?: string;
    execution?: string;
    version?: string;
    userAccounts?: string[];
    requestedAccountId?: string;
    write?: boolean;
  }): Effect.Effect<PluginAuthorizationResult, Error>;
  providers(): Effect.Effect<PluginHostProvider[], Error>;
  call(
    input: {
      execution: string;
      plugin: string;
      tool: string;
      version: string;
      input: PluginJson;
    },
    elicitation: ElicitationHandler | undefined,
  ): Effect.Effect<HostToolResult, Error>;
}
export const accountSelectionDigest = (accounts: unknown) =>
  createHash("sha256").update(canonicalJson(accounts)).digest("hex");

/** The account a tool call names in its input, or undefined when none is named. */
function requestedAccountIdOf(supplied: unknown): string | undefined {
  const accountId =
    supplied && typeof supplied === "object" && "accountId" in supplied
      ? supplied.accountId
      : undefined;
  // One that can be no account's ID still names none, so that nobody is asked about another.
  return accountId === undefined
    ? undefined
    : typeof accountId === "string" && accountId && accountId.length <= 240
      ? accountId
      : "unknown";
}

/**
 * A selection with just these of its user accounts, so that plugin code running for one never gets
 * another's credentials. A slot that holds none of them keeps what it has.
 */
export function confineAccounts(selection: AppAccounts, named: readonly string[]): AppAccounts {
  if (!selection.user) return selection;
  return {
    ...selection,
    user: Object.fromEntries(
      Object.entries(selection.user).map(([slot, ids]) => {
        const kept = ids.filter((id) => named.includes(id));
        return [slot, kept.length ? kept : ids];
      }),
    ),
  };
}

/** The linked accounts a call names: its `accountId`, and any other its input holds beside it. */
function namedAccounts(selection: AppAccounts, supplied: unknown): readonly string[] {
  if (!requestedAccountIdOf(supplied)) return [];
  const input = JSON.stringify(supplied);
  return Object.values(selection.user ?? {})
    .flat()
    .filter((id) => input.includes(JSON.stringify(id)));
}

function sameBlocked(left: Blocked, right: Blocked) {
  return left.code === right.code && left.message === right.message && left.next === right.next;
}

type GrantApp = Extract<Grant["policy"], { kind: "tools" }>["apps"][number];

/** One entry must cover the entire invocation. A read can span both readable and
 * writable accounts, whereas a mutation receives only the writable subset. Without a tool's name it
 * is about reading the plugin as a whole, which an account limited to some tools serves as well. */
function engineGrantPolicy(
  permission: PluginAuthorizationResult,
  apps: readonly AppId[],
  toolName?: string,
): Grant["policy"] {
  const { grants, visible, accountAccess, rules, givenTools } = permission;
  if (!grants) return { kind: "all" };
  return {
    kind: "tools",
    approval: "client",
    apps: apps.flatMap((app): GrantApp[] => {
      const access = grants[app] ?? "all";
      if (access === "off" || (visible && !visible.includes(app))) return [];
      const rule = rules?.[app];
      const selection = accountAccess?.[app];
      const names = intersectToolNames(
        givenTools?.[app],
        rule?.tools.kind === "selected" ? rule.tools.names : undefined,
      );
      const readOnly = access === "read-only" || rule?.tools.kind === "readOnly";
      const serves = (names: readonly string[] | undefined, read: boolean) =>
        !names || (toolName ? names.includes(toolName) : read && names.length > 0);
      // Whoever may use none of its tools reads nothing of it either.
      const alone = (!rule || rule.decision === "allow") && serves(names, true);
      if (
        !alone &&
        !selection?.some((row) => serves(intersectToolNames(givenTools?.[app], row.tools), true))
      )
        return [];
      const entries: GrantApp[] = [];
      // The app target covers only calls without user accounts. Without account
      // overrides the same rule also covers all links, including future ones.
      if (alone) {
        entries.push({
          app,
          tools: readOnly
            ? { kind: "readOnly" }
            : names
              ? { kind: "selected", names: names.map((name) => ToolName.make(name)) }
              : { kind: "all" },
          ...(selection ? { targets: [{ kind: "app" as const }] } : {}),
        });
      }
      if (!selection) return entries;
      // Each entry must span the entire invocation. Bind any name restriction
      // before granting a query so a name and a read ceiling stay conjunctive.
      for (const read of [true, false]) {
        if (!read && access === "read-only") continue;
        if (!serves(givenTools?.[app], read)) continue;
        const targets = selection
          .filter((row) => (read || row.access === "read-write") && serves(row.tools, read))
          .map(({ accountId }) => ({ kind: "account" as const, id: AccountId.make(accountId) }));
        if (targets.length)
          entries.push({
            app,
            targets,
            tools: read
              ? { kind: "readOnly" }
              : toolName
                ? { kind: "selected", names: [ToolName.make(toolName)] }
                : { kind: "all" },
          });
      }
      return entries;
    }),
  };
}

/** Only this execution's own pending forms can be projected as a write approval. */
export interface WriteReviews {
  readonly pending: Map<string, PluginWriteReview>;
  readonly namespaces: Map<string, string>;
  /** The settings that refused this execution's calls: a program's failure keeps only the words. */
  readonly refusals: BlockedCall[];
  approved?: PluginWriteReview;
}

/**
 * How many of a search's words a tool has in its name, its description or its plugin's labels.
 * A person's need, in the agent's words, rarely has all of them in one tool. Without words a tool
 * ranks by its plugin's place in the list.
 */
function coverage({ query, targets }: Pick<ToolSearchInput, "query" | "targets">) {
  const terms = [...new Set(words(query))];
  return ({ target, tool }: { readonly target: number; readonly tool: Tool }): number => {
    if (!terms.length) return -target;
    const said = [tool.name, tool.description, ...(targets[target]?.labels ?? [])].join(" ");
    // As it is written too: "listevents" finds listEvents.
    const text = `${said.toLowerCase()} ${words(said).join(" ")}`;
    return terms.filter((term) => text.includes(term)).length;
  };
}

/**
 * Two ranked lists as one, neither reordered, so a page never depends on how many were read. Of
 * equals the person's own computers come first: a service with a hundred tools would hide them.
 */
function mergeRanked<Item>(
  services: readonly Ranked<Item>[],
  computers: readonly Ranked<Item>[],
): Item[] {
  const merged: Item[] = [];
  let next = 0;
  for (const { item, covers } of services) {
    while (next < computers.length && computers[next]!.covers >= covers)
      merged.push(computers[next++]!.item);
    merged.push(item);
  }
  return [...merged, ...computers.slice(next).map(({ item }) => item)];
}
interface Ranked<Item> {
  readonly item: Item;
  /** Its rank, the highest first (see `coverage`). */
  readonly covers: number;
}

export interface Sandbox {
  engine: PluginEngine;
  accounts: ReturnType<typeof engineAccounts>;
  owner: OwnerId;
}

/** Home supplies the live device catalog. Only programs and operations reaching a
 * sandbox add the engine's catalog to it. Both use the same authorization and review. */
export function compositeBackend(
  sandbox: Sandbox | undefined,
  context: PluginCaller,
  host: EngineHostCallbacks,
  direct = false,
  publishedOnly = false,
  recordTarget?: (target: PluginExecutionTarget) => void,
  reviews?: WriteReviews,
  /** Only lists tools. A call says itself which account may not be used, and by whose word. */
  looking = false,
) {
  const requireSandbox = () => {
    if (!sandbox) throw new PluginServiceError("invalid", "This tool needs a sandbox");
    return sandbox;
  };
  const namespaces = reviews?.namespaces ?? new Map<string, string>();
  /** What keeps each app, as this backend last listed it. */
  const appBlockers = new Map<string, Blocked>();
  const retained = new Map<string, readonly Tool[]>();
  /** Each local tool as this execution was last told of it. */
  const told = new Map<string, string>();
  /**
   * A tool that cannot be called now is listed as it is, with one marker saying why, which the
   * engine shows wherever discovery lists it: plugin_search, plugin_describe and a program's own
   * tools.search alike. What keeps its whole app (the person's Off, or what keeps a local
   * provider) is said once, on the app (see listApps); a tool carries only what keeps it alone
   * (Read-only for a write, one operation's own blocker).
   */
  const blocker = (
    permission: PluginAuthorizationResult,
    app: string,
    tool: RuledTool,
    local?: PluginHostProvider,
  ) => {
    const decision = pluginDecision(permission, app, tool);
    if (!permission.allowed && permission.accessNext)
      return {
        code: "access_denied" as const,
        message: "The plugin call did not run.",
        next: permission.accessNext,
      };
    if (decision.answer === "ask" || (!permission.allowed && permission.reason === "plugin-ask"))
      return pluginAsksFirst;
    if (decision.because === "tools") return outsideTools;
    return pluginToolReason({
      tool: tool.name,
      write: !tool.readOnly,
      outsideGrant: decision.because === "not-given" || decision.because === "agent-tools",
      setting: permission.grants?.[app],
      ...(local ? { local } : {}),
    });
  };
  const projectTool = (
    tool: Tool,
    permission: PluginAuthorizationResult,
    local?: PluginHostProvider,
  ): McpTool => {
    const { name, inputSchema } = tool;
    const ruled = { name, readOnly: tool.readOnly === true, inputSchema };
    const blocked =
      blocker(permission, tool.app, ruled, local) ??
      (accountAsksFirst(permission, tool.app, ruled)
        ? pluginAsksFirst
        : looking && noAccountServes(permission, tool.app, ruled)
          ? // What a grant leaves out is not told of. The person's own limit is.
            permission.selected
            ? outsideGrant
            : outsideTools
          : undefined);
    const access = permission.grants?.[tool.app];
    const appLine =
      access === "off" ? pluginAccessBlocked(access, tool.readOnly !== true) : local?.blocked;
    if (!blocked || (appLine && sameBlocked(blocked, appLine))) return tool;
    const unlisted = permission.selected && blocked.code === outsideGrant.code;
    return { ...tool, blocked, ...(unlisted ? { unlisted } : {}) };
  };

  const permissionFor = (
    operation: string,
    plugin?: string,
    tool?: string,
    facts?: {
      version?: string | undefined;
      write?: boolean;
      userAccounts?: string[];
      requestedAccountId?: string;
    },
  ) =>
    Effect.flatMap(CurrentMcpExecution, (execution) =>
      host.authorize({
        operation,
        ...(plugin === undefined ? {} : { plugin }),
        ...(tool === undefined ? {} : { tool }),
        ...(facts?.version === undefined ? {} : { version: facts.version }),
        ...(facts?.requestedAccountId ? { requestedAccountId: facts.requestedAccountId } : {}),
        ...(facts?.userAccounts ? { userAccounts: facts.userAccounts } : {}),
        ...(facts?.write === undefined ? {} : { write: facts.write }),
        ...(execution === undefined ? {} : { execution }),
      }),
    );
  const forbidden = () => new PluginServiceError("forbidden", "Plugin operation is not authorized");
  const checked = (operation: string, plugin?: string, tool?: string) =>
    permissionFor(operation, plugin, tool).pipe(
      Effect.flatMap((permission) =>
        permission.allowed ? Effect.succeed(permission) : Effect.fail(forbidden()),
      ),
    );
  const authorizeTool = (
    app: AppId,
    name: ToolName,
    version: string | undefined,
    write: boolean,
    userAccounts: AccountId[],
  ) =>
    Effect.gen(function* () {
      const resolved = yield* permissionFor("callTool", app, name, {
        version,
        write,
        userAccounts,
      });
      if (!resolved.allowed)
        return yield* Effect.fail(
          resolved.reason === "plugin-ask" ? said(pluginAsksFirst) : forbidden(),
        );
      const tool = { name, readOnly: !write };
      const policy = grantAuthorization(engineGrantPolicy(resolved, [app], name));
      const decision = runPermission(policy, { app, tool, accounts: userAccounts });
      if (!decision || (write && decision === "query")) return yield* Effect.fail(forbidden());
    });
  const reviewWrite = (
    target: PluginWriteReview["target"],
    input: unknown,
    elicit?: ElicitationHandler,
    parent?: string,
  ) =>
    Effect.gen(function* () {
      if (context.mode !== "ask") return;
      const namespace = namespaces.get(parent ?? target.plugin) ?? namespaces.get(target.plugin);
      if (!reviews || !elicit || !namespace)
        return yield* Effect.fail(
          new HostToolFailed({
            explanation:
              "This change needs the person's approval. No one can answer here, so it did not run.",
          }),
        );
      const review = {
        target,
        path: localToolPath(namespace, target.tool),
        input: JsonSchema.parse(input ?? null),
      };
      if (reviews.approved) {
        const approved = reviews.approved;
        delete reviews.approved;
        if (canonicalJson(approved) !== canonicalJson(review))
          return yield* Effect.fail(said(changedSinceReview));
        return;
      }
      const token = randomUUID();
      reviews.pending.set(token, review);
      const answer = yield* elicit(
        {
          mode: "form",
          message: "Allow this change once?",
          requestedSchema: { type: "object", properties: {} },
          _meta: { "opensteer/review": token },
        },
        new AbortController().signal,
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            reviews.pending.delete(token);
          }),
        ),
      );
      if (answer.action !== "accept")
        return yield* Effect.fail(
          new HostToolFailed({
            explanation: "The person declined this change. The call did not run.",
          }),
        );
    });
  const provider = (app: string) =>
    isLocalProviderId(app)
      ? Effect.map(host.providers(), (providers) =>
          providers.find((provider) => provider.id === app),
        )
      : Effect.succeed(undefined);
  const version = (provider: PluginHostProvider) => VersionId.make(provider.version);
  const componentFor = (
    app: string,
    component: PluginAuthorizationResult["serverComponent"],
    deployment?: string,
  ) =>
    component && (!deployment || deployment === component.deployment)
      ? Effect.map(host.providers(), (providers) =>
          providers.find((entry) => entry.componentOf === app && entry.id === component.id),
        )
      : Effect.succeed(undefined);
  const hostTools = (provider: PluginHostProvider) =>
    provider.tools.map((tool) => {
      const version = localToolVersion(provider, tool);
      told.set(localToolPath(provider.id, tool.name), version);
      return Schema.decodeUnknownSync(Tool)({ ...tool, app: provider.id, version });
    });
  /**
   * A call the Host refuses: a direct call answers with the blocker as its value; inside a program
   * the call fails with the Host's code, message and next step, so the program cannot read a
   * refusal as a result. A lost answer (`outcome_unknown`) travels the same way; the engine then
   * ends the direct call that holds one as interrupted, not completed (`directOutcomeUnknown`).
   */
  const refused = (blocked: BlockedCall) => {
    if (blocked.access) reviews?.refusals.push(blocked);
    return direct
      ? Effect.succeed({
          status: "completed" as const,
          value: JsonSchema.parse({ kind: "blocked", blocked }),
          toolError: true as const,
        })
      : Effect.fail(said(sameBlocked(blocked, pluginAsksFirst) ? programAsksFirst : blocked));
  };
  /**
   * The words a tool's listing gave, with the setting itself. One that asks first is refused only
   * where nobody can be asked, which the refusal says.
   */
  const inItsWords = (blocked: Blocked | undefined, refusal: BlockedCall | undefined) =>
    blocked && (!refusal || (blocked.code === refusal.code && blocked !== pluginAsksFirst))
      ? { ...blocked, ...(refusal ? { access: refusal.access } : {}) }
      : refusal;
  const wrapDirectResult = <T extends { status: string }>(result: T): T =>
    direct && result.status === "completed" && "value" in result
      ? { ...result, value: { kind: "value", value: result.value } }
      : result;
  const selectionFor = (
    input: { app: AppId; version?: VersionId | undefined },
    permission: PluginAuthorizationResult,
    write = false,
    tool?: string,
  ) =>
    requireSandbox().accounts.accounts(
      input.app,
      input.version,
      permission.accountAccess?.[input.app],
      write,
      tool,
      permission.askAccounts?.[input.app],
    );
  const userLinks = (app: AppId, version?: VersionId) => {
    const { engine, owner, accounts } = requireSandbox();
    return engine.apps.get({ app, owner }).pipe(
      Effect.flatMap((app) => accounts.resolved(app, version)),
      Effect.map((links) => links.userLinks),
    );
  };
  const listCloud = (
    input: Parameters<McpBackend<Error>["listTools"]>[0],
    options: ToolListOptions | undefined,
    off: boolean,
    permission: PluginAuthorizationResult,
  ) =>
    Effect.gen(function* () {
      const { app } = input;
      const listed = permission.listedAccounts?.[app];
      const unlisted =
        !listed &&
        !permission.accountAccess?.[app]?.length &&
        !!permission.askAccounts?.[app]?.length;
      const selection = yield* selectionFor(
        input,
        listed ? { ...permission, accountAccess: { [app]: listed } } : permission,
      ).pipe(
        Effect.catchIf(
          (error) => unlisted && error instanceof PluginServiceError && error.code === "forbidden",
          () => Effect.fail(said(pluginListedOnceAllowed)),
        ),
      );
      const { tools } = requireSandbox().engine;
      const target = { ...input, accounts: selection };
      const page = yield* off || listed
        ? tools.list(target, { ...options, storedOnly: true }).pipe(
            Effect.catchTag("StorageError", () =>
              Effect.fail(
                said(
                  mayList(permission, app, {
                    user: Object.values(selection.user ?? {}).flat(),
                    app: Object.values(selection.app).flat().length > 0,
                  })
                    ? pluginNotListed
                    : pluginListedOnceAllowed,
                ),
              ),
            ),
          )
        : tools.list(target, options);
      if (!unlisted) return page;
      // What needs no account is listed, and the rest says why it is not.
      const root = page.routers.find(({ path }) => path === "");
      const { message } = pluginListedOnceAllowed;
      const error = new HostEvaluationFailed({ source: "app", errorName: "NotListed", message });
      return {
        ...page,
        routers: [
          ...page.routers.filter((router) => router !== root),
          { path: "", ...root, error },
        ],
      };
    });
  const searchHost = (
    input: ToolSearchInput,
    providers: ReadonlyMap<string, readonly McpTool[]>,
    covers: ReturnType<typeof coverage>,
  ): Ranked<McpSearchPage["items"][number]>[] => {
    // What cannot be used now is only told of to a search that is about it.
    const all = new Set(words(input.query)).size;
    const items = input.targets.flatMap((target, index) => {
      return (providers.get(target.app) ?? [])
        .filter(
          (tool) =>
            (!target.below ||
              tool.name === target.below ||
              tool.name.startsWith(target.below + ".")) &&
            target.scopes.every(
              (scope) =>
                (scope.readOnly && tool.readOnly === true) || scope.names.includes(tool.name),
            ),
        )
        .map((tool) => {
          const item = { target: index, also: [], tool };
          return { item, covers: covers(item) };
        })
        .filter(
          ({ item, covers }) =>
            !all || covers >= (appBlockers.has(target.app) || item.tool.blocked ? all : 1),
        );
    });
    return items.sort(
      (left, right) =>
        right.covers - left.covers ||
        // Without words, by name within a plugin, as the engine lists its own.
        (all ? 0 : left.item.tool.name < right.item.tool.name ? -1 : 1),
    );
  };
  const raw: McpBackend<Error> = {
    listApps: (input) =>
      Effect.gen(function* () {
        const permission = yield* checked("listApps");
        const { grants, visible } = permission;
        const installed = sandbox
          ? yield* sandbox.engine.apps.list({
              owner: sandbox.owner,
              ...(input?.ids === undefined ? {} : { ids: input.ids }),
            })
          : [];
        const providers =
          input?.ids?.some(isLocalProviderId) === false
            ? []
            : (yield* host.providers()).filter(
                (entry) => input?.ids === undefined || input.ids.includes(AppId.make(entry.id)),
              );
        const sandboxIds = new Set(
          installed.filter((app) => !visible || visible.includes(app.id)).map(({ id }) => id),
        );
        const listing = [
          ...installed.map((app) => ({ ...app, slug: AppSlug.make(pluginNamespace(app.slug)) })),
          ...providers
            .filter((entry) => !entry.componentOf || !sandboxIds.has(AppId.make(entry.componentOf)))
            .map((entry) => ({
              id: AppId.make(entry.id),
              name: entry.name,
              slug: AppSlug.make(
                entry.componentOf ? entry.slug : localNamespace(entry.slug, entry.id),
              ),
              activeVersion: version(entry),
            })),
        ];
        // A selected grant is never told what else the person installed.
        return listing
          .filter((app) => !visible || visible.includes(app.id))
          .map((app) => {
            namespaces.set(app.id, app.slug);
            // The person's setting first, then what keeps a local provider.
            const blocked =
              (pluginDecision(permission, app.id).answer === "ask"
                ? pluginAsksFirst
                : pluginAccessBlocked(grants?.[app.id], false)) ??
              providers.find((entry) => entry.id === app.id)?.blocked;
            if (blocked) appBlockers.set(app.id, blocked);
            else appBlockers.delete(app.id);
            return blocked ? { ...app, blocked } : app;
          });
      }),
    listAccounts: (input) =>
      Effect.gen(function* () {
        const permission = yield* checked("listAccounts", input.app);
        const { accountAccess, askAccounts, grants, visible } = permission;
        if (grants?.[input.app] === "off" || (yield* provider(input.app))) return {};
        const allowed = accountAccess?.[input.app];
        const asks = askAccounts?.[input.app] ?? [];
        const links = scopedAccountLinks(
          yield* userLinks(input.app, input.version),
          allowed && [...allowed, ...asks],
        );
        if (!visible || !asks.length) return links;
        // A grant tells of an account that asks first by its ID alone.
        return Object.fromEntries(
          Object.entries(links).map(([name, slot]) => [
            name,
            {
              ...slot,
              accounts: slot.accounts.map((account) =>
                asks.some(({ accountId }) => accountId === account.id)
                  ? { ...account, label: "asks first", description: null }
                  : account,
              ),
            },
          ]),
        );
      }),
    listTools: (input, options) =>
      Effect.gen(function* () {
        const permission = yield* checked("listTools", input.app);
        const { grants, serverComponent } = permission;
        const access = grants?.[input.app];
        const local = yield* provider(input.app);
        if (local)
          return {
            version: version(local),
            accounts: { app: {}, user: {} },
            items: hostTools(local).map((tool) => projectTool(tool, permission, local)),
            routers: [],
          };
        const page = yield* listCloud(
          input,
          options,
          publishedOnly || access === "off",
          permission,
        );
        const component = yield* componentFor(input.app, serverComponent, page.version);
        const sandbox = page.items.map((tool) => projectTool(tool, permission));
        return {
          ...page,
          items: component
            ? [
                ...sandbox,
                ...hostTools(component).map((tool) => projectTool(tool, permission, component)),
              ]
            : sandbox,
        };
      }),
    searchableTools: (input, options) =>
      Effect.gen(function* () {
        const permission = yield* checked("searchableTools", input.app);
        const { grants, serverComponent } = permission;
        const local = yield* provider(input.app);
        if (local)
          return {
            listing: ToolSearchListing.make(`host:${local.id}:${local.version}`),
            version: version(local),
            accounts: { app: {}, user: {} },
            routers: [],
          };
        const component = yield* componentFor(input.app, serverComponent, input.version);
        const asks = !!permission.askAccounts?.[input.app]?.length;
        if (component || publishedOnly || asks || grants?.[input.app] === "off") {
          const page = yield* listCloud(
            input,
            { unboundedPages: true },
            publishedOnly || grants?.[input.app] === "off",
            permission,
          );
          retained.set(input.app, [
            ...page.items,
            ...(component
              ? hostTools(component).map((tool) => projectTool(tool, permission, component))
              : []),
          ]);
          return {
            ...page,
            listing: ToolSearchListing.make(`host:${input.app}:${page.version}`),
          };
        }
        return yield* requireSandbox().engine.tools.searchable(
          { ...input, accounts: yield* selectionFor(input, permission) },
          options,
        );
      }),
    searchTools: (input) =>
      Effect.gen(function* () {
        const permission = yield* checked("searchTools");
        const providers = input.targets.some(({ app }) => isLocalProviderId(app))
          ? yield* host.providers()
          : [];
        const remoteTargets = input.targets
          .map((target, index) => ({ target, index }))
          .filter(
            ({ target }) => !isLocalProviderId(target.app) && !target.listing.startsWith("host:"),
          );
        const remote = remoteTargets.length
          ? yield* requireSandbox().engine.tools.search({
              ...input,
              targets: remoteTargets.map(({ target }) => target),
              offset: 0,
              // What this grant is not told of comes out below, so all of them are counted.
              limit: permission.selected ? 100_000 : input.offset + input.limit,
            })
          : { items: [], remaining: 0, missing: [] };
        const hostCatalog = new Map<string, readonly McpTool[]>(
          providers.map((entry) => [
            entry.id,
            hostTools(entry).map((tool) => projectTool(tool, permission, entry)),
          ]),
        );
        for (const [app, tools] of retained)
          hostCatalog.set(
            app,
            // The person may have changed this plugin's access since the listing was kept.
            tools.map((tool) => projectTool(tool, permission)),
          );
        const covers = coverage(input);
        const all = mergeRanked(
          remote.items.map((found) => {
            const item = {
              ...found,
              tool: projectTool(found.tool, permission),
              target: remoteTargets[found.target]!.index,
              also: found.also.map((index) => remoteTargets[index]!.index),
            };
            return { item, covers: covers(item) };
          }),
          searchHost(input, hostCatalog, covers),
        ).filter(({ tool }) => !tool.unlisted);
        return {
          items: all.slice(input.offset, input.offset + input.limit),
          remaining: Math.max(0, all.length + remote.remaining - input.offset - input.limit),
          missing: remote.missing.map((index) => remoteTargets[index]!.index),
        };
      }),
    callTool: (input, options) =>
      Effect.gen(function* () {
        const requestedAccountId = requestedAccountIdOf(input.input);
        let permission = yield* permissionFor("callTool", input.app, input.tool, {
          ...(requestedAccountId ? { requestedAccountId } : {}),
          version: input.version,
          ...(input.kind ? { write: input.kind !== "query" } : {}),
        });
        if (sandbox && !isLocalProviderId(input.app)) {
          const { engine, owner } = sandbox;
          const component = yield* componentFor(
            input.app,
            permission.serverComponent,
            input.version,
          );
          if (component?.tools.some(({ name }) => name === input.tool)) {
            const active = (yield* engine.apps.get({ app: input.app, owner })).activeVersion;
            if (input.version !== undefined && input.version !== active)
              return yield* Effect.fail(
                new PluginServiceError(
                  "invalid",
                  "Plugin version changed; discover it again before calling",
                ),
              );
            const { version: _version, ...call } = input;
            return yield* raw.callTool({ ...call, app: AppId.make(component.id) }, options);
          }
        }
        const local = yield* provider(input.app);
        // A program that found this tool earlier is told so, in words it can act on.
        if (!local && isLocalProviderId(input.app))
          return yield* refused(permission.refusal ?? localToolGone);
        const listed = local?.tools.find((tool) => tool.name === input.tool);
        const write = listed ? listed.readOnly !== true : input.kind !== "query";
        const toolVersion = local && listed && localToolVersion(local, listed);
        // Its plugin may be at another version by now. Only another tool is not called.
        if (
          local &&
          (!toolVersion ||
            [permission.pinnedTool, told.get(localToolPath(input.app, input.tool))].some(
              (expected) => expected !== undefined && expected !== toolVersion,
            ) ||
            (input.kind !== undefined && input.kind !== (write ? "mutation" : "query")))
        )
          return yield* refused(permission.refusal ?? localToolGone);
        const tool = { name: input.tool, readOnly: !write };
        const blocked = blocker(permission, input.app, tool, local);
        const kept = inItsWords(blocked, permission.refusal);
        if (kept) return yield* refused(kept);
        if (!permission.allowed) return yield* Effect.fail(forbidden());
        if (local && toolVersion) {
          const execution = yield* CurrentMcpExecution;
          if (!execution)
            return yield* Effect.fail(
              new PluginServiceError("invalid", "Host tool call has no execution identity"),
            );
          yield* authorizeTool(input.app, input.tool, undefined, write, []);
          const target = {
            plugin: input.app,
            version: toolVersion,
            tool: input.tool,
            userAccounts: [],
            write,
          };
          recordTarget?.(target);
          if (write && context.mode === "ask") {
            yield* reviewWrite(target, input.input, options?.elicitation, local.componentOf);
            const now = yield* provider(input.app);
            const same = now?.tools.find(({ name }) => name === input.tool);
            if (!now || !same || localToolVersion(now, same) !== toolVersion)
              return yield* Effect.fail(said(changedSinceReview));
            yield* authorizeTool(input.app, input.tool, undefined, true, []);
          }
          const result = yield* host.call(
            {
              execution,
              plugin: input.app,
              tool: input.tool,
              version: toolVersion,
              input: JsonSchema.parse(input.input ?? null),
            },
            options?.elicitation,
          );
          switch (result.kind) {
            case "blocked":
              return yield* refused(result.blocked);
            case "mcp":
              return {
                status: "completed",
                value: JsonSchema.parse(direct ? result : result.result),
                ...(result.result.isError ? { toolError: true as const } : {}),
              };
            case "value":
              return { status: "completed", value: direct ? result : result.value };
          }
        }
        if (!sandbox) return yield* Effect.fail(forbidden());
        const { engine, accounts, owner } = sandbox;
        const pinned = permission.pinnedVersion;
        if (pinned && (yield* engine.apps.get({ app: input.app, owner })).activeVersion !== pinned)
          return yield* Effect.fail(
            new PluginServiceError("invalid", "The plugin changed after review"),
          );
        const engineVersion = pinned ? VersionId.make(pinned) : input.version;
        const selectedVersion =
          engineVersion ??
          (recordTarget ? (yield* engine.apps.get({ app: input.app, owner })).activeVersion : null);
        const ask = permission.askAccounts?.[input.app];
        // One the call names is asked for above. Naming another asks for none in its place.
        const asking =
          ask &&
          !requestedAccountId &&
          (yield* accounts.askingAccount(
            input.app,
            selectedVersion ?? engineVersion,
            { access: permission.accountAccess?.[input.app], ask },
            write,
            input.tool,
          ));
        if (asking) {
          permission = yield* permissionFor("callTool", input.app, input.tool, {
            version: selectedVersion ?? engineVersion,
            write,
            requestedAccountId: asking,
          });
          const waiting = inItsWords(blocker(permission, input.app, tool), permission.refusal);
          if (waiting) return yield* refused(waiting);
          if (!permission.allowed) return yield* Effect.fail(forbidden());
        }
        const permitted = yield* selectionFor(
          { app: input.app, version: selectedVersion ?? engineVersion },
          permission,
          write,
          input.tool,
        );
        const selection = confineAccounts(permitted, namedAccounts(permitted, input.input));
        const userAccounts = Object.values(selection.user ?? {}).flat();
        yield* authorizeTool(
          input.app,
          input.tool,
          selectedVersion ?? undefined,
          write,
          userAccounts,
        );
        if (selectedVersion) {
          const target = {
            plugin: input.app,
            version: selectedVersion,
            tool: input.tool,
            userAccounts,
            write,
            accountSelection: accountSelectionDigest(selection),
          };
          recordTarget?.(target);
          if (write && context.mode === "ask") {
            yield* reviewWrite(target, input.input, options?.elicitation);
            const fresh = yield* permissionFor("callTool", input.app, input.tool, {
              ...(requestedAccountId ? { requestedAccountId } : {}),
              version: selectedVersion,
              write,
            });
            if (!fresh.allowed) return yield* Effect.fail(forbidden());
            if (
              (yield* engine.apps.get({ app: input.app, owner })).activeVersion !==
                selectedVersion ||
              accountSelectionDigest(
                confineAccounts(
                  yield* selectionFor(
                    { app: input.app, version: selectedVersion },
                    fresh,
                    write,
                    input.tool,
                  ),
                  userAccounts,
                ),
              ) !== target.accountSelection
            )
              return yield* Effect.fail(said(changedSinceReview));
            yield* authorizeTool(input.app, input.tool, selectedVersion, write, userAccounts);
          }
        } else if (write && context.mode === "ask") return yield* Effect.fail(forbidden());
        const run = (kind = input.kind) =>
          engine.tools.call(
            {
              ...input,
              ...(kind ? { kind } : {}),
              ...(selectedVersion === null ? {} : { version: selectedVersion }),
              accounts: selection,
            },
            options,
          );
        return yield* run().pipe(
          Effect.map(wrapDirectResult),
          // A tool is listed as a write if it is one for any account. This one's may only read.
          Effect.catchTag("ToolKindMismatch", (error) =>
            write && error.actual === "query"
              ? Effect.map(run("query"), wrapDirectResult)
              : Effect.fail(error),
          ),
          // The tools of accounts that ask first are listed, and not there for a call without one.
          Effect.catchTag("ToolNotFound", (error) =>
            Effect.gen(function* () {
              const asks = requestedAccountId ? [] : askingAccounts(permission, input.app, tool);
              if (!asks.length) return yield* Effect.fail(error);
              return yield* refused({
                code: "access_denied",
                message: "The plugin call did not run.",
                next: nameOneAccount(asks),
              });
            }),
          ),
        );
      }),
    resumeInvocation: (pending, response, options) =>
      Effect.gen(function* () {
        const { engine, accounts, owner } = requireSandbox();
        const { app, tool, version } = pending.invocation;
        const permission = yield* permissionFor("resumeInvocation", app, tool, {
          version,
          userAccounts: Object.values(invocationAccounts(pending.invocation).user ?? {}).flat(),
          write: pending.invocation.kind !== "query",
        });
        if (!permission.allowed) return yield* Effect.fail(forbidden());
        if (
          permission.pinnedVersion &&
          (yield* engine.apps.get({ app, owner })).activeVersion !== permission.pinnedVersion
        )
          return yield* Effect.fail(
            new PluginServiceError("invalid", "The plugin changed after review"),
          );
        // Revalidate the reviewed account selection through the current product adapter too.
        const current = confineAccounts(
          yield* accounts.accounts(
            pending.invocation.app,
            pending.invocation.version,
            permission.accountAccess?.[app],
            pending.invocation.kind !== "query",
            tool,
          ),
          Object.values(invocationAccounts(pending.invocation).user ?? {}).flat(),
        );
        if (JSON.stringify(current) !== JSON.stringify(invocationAccounts(pending.invocation)))
          return yield* Effect.fail(
            new PluginServiceError(
              "consent-changed",
              "Linked accounts changed while approval was pending",
            ),
          );
        recordTarget?.({
          plugin: app,
          tool,
          version,
          userAccounts: Object.values(invocationAccounts(pending.invocation).user ?? {}).flat(),
          write: pending.invocation.kind !== "query",
          accountSelection: accountSelectionDigest(current),
        });
        return yield* engine.tools
          .resume({ requestId: pending.requestId, response }, options)
          .pipe(Effect.map(wrapDirectResult));
      }),
    authorizeElicitation: (input) =>
      checked("authorizeElicitation", input.app, input.tool).pipe(
        Effect.asVoid,
        Effect.mapError(() => new ElicitationFailed({ reason: "forbidden" })),
      ),
    listSkills: (input, options) =>
      Effect.gen(function* () {
        const catalog = yield* requireSandbox().engine.skills.list(
          input,
          publishedOnly ? { publishedOnly: true } : options,
        );
        return {
          ...catalog,
          app: { ...catalog.app, slug: AppSlug.make(pluginNamespace(catalog.app.slug)) },
        };
      }),
    readSkill: (input) =>
      Effect.gen(function* () {
        const document = yield* requireSandbox().engine.skills.read(
          input,
          publishedOnly ? { publishedOnly: true } : undefined,
        );
        return {
          ...document,
          app: { ...document.app, slug: AppSlug.make(pluginNamespace(document.app.slug)) },
        };
      }),
    findEventSubscription: (input) =>
      checked("findEventSubscription").pipe(
        Effect.andThen(
          requireSandbox().engine.events.find({ ...input, principal: context.caller }),
        ),
      ),
    subscribeEvent: ({ key, target, ...input }) =>
      checked("subscribeEvent").pipe(
        Effect.andThen(
          requireSandbox().engine.events.subscribe({
            ...input,
            target:
              target.app === null
                ? { owner: requireSandbox().owner, app: null, event: null }
                : target,
            key: { ...key, principal: context.caller },
            subject: context.caller,
          }),
        ),
      ),
    unsubscribeEvent: ({ key }) =>
      checked("unsubscribeEvent").pipe(
        Effect.andThen(
          requireSandbox().engine.events.unsubscribe({ ...key, principal: context.caller }),
        ),
      ),
  };
  const grant = (ids?: readonly AppId[], toolName?: string) =>
    Effect.gen(function* () {
      const allowed = yield* checked("grant", ids?.length === 1 ? ids[0] : undefined);
      const apps = !allowed.grants
        ? []
        : (ids ?? [
            ...(sandbox
              ? (yield* sandbox.engine.apps.list({ owner: sandbox.owner })).map((app) => app.id)
              : []),
            ...(yield* host.providers()).map((provider) => AppId.make(provider.id)),
          ]);
      return {
        id: GrantId.make(context.caller),
        target: { kind: "mcp", mode: context.mode === "automatic" ? "automatic" : "model" },
        policy: engineGrantPolicy(allowed, apps, toolName),
      } satisfies Grant;
    });
  // A named operation already has the ids its live setting applies to.
  const restricted = (ids?: readonly AppId[], toolName?: string) =>
    restrictMcpBackend(raw, grant(ids, toolName));
  /**
   * Skills are read with the accounts the caller may use now, and the grant is checked for just
   * those. The accounts it is told of hold those that ask first too, which nothing read here uses.
   */
  const withUsable = <Input extends { app: AppId; version?: VersionId | undefined }>(
    operation: string,
    input: Input,
  ) =>
    checked(operation, input.app).pipe(
      Effect.flatMap((permission) => selectionFor(input, permission)),
      Effect.map((accounts) => ({ ...input, accounts })),
    );
  const worded =
    <Input extends readonly unknown[], Output, Needs>(
      work: (...input: Input) => Effect.Effect<Output, Error, Needs>,
      read: (...input: Input) => boolean = () => true,
    ) =>
    (...input: Input) =>
      Effect.catchCause(work(...input), hostFailure(read(...input)));
  const backend: McpBackend<Error> = {
    ...restricted(),
    listApps: worded(raw.listApps),
    listAccounts: worded(raw.listAccounts),
    listTools: worded(raw.listTools),
    searchableTools: worded(raw.searchableTools),
    searchTools: worded(raw.searchTools),
    callTool: worded(raw.callTool, ({ kind }) => kind === "query"),
    resumeInvocation: worded(
      (pending, response, options) =>
        restricted([pending.invocation.app], pending.invocation.tool).resumeInvocation(
          pending,
          response,
          options,
        ),
      ({ invocation }) => invocation.kind === "query",
    ),
    authorizeElicitation: (input) =>
      restricted([input.app], input.tool).authorizeElicitation(input),
    listSkills: (input, options) =>
      Effect.flatMap(withUsable("listSkills", input), (usable) =>
        restricted([input.app]).listSkills(usable, options),
      ),
    readSkill: (input) =>
      Effect.flatMap(withUsable("readSkill", input), (usable) =>
        restricted([input.app]).readSkill(usable),
      ),
  };
  return {
    ...backend,
    /** What keeps the app a direct call's path names, when it is the person's setting. */
    blockedNamespace: (path: string) => {
      for (const [app, blocked] of appBlockers) {
        const namespace = namespaces.get(app);
        if (blocked.code !== "access_denied" || !namespace) continue;
        const root = localToolPath(namespace);
        if (path.startsWith(root + ".") || path.startsWith(root + "[")) return blocked;
      }
      return undefined;
    },
  };
}
