import {
  isLocalProviderId,
  localNamespace,
  localToolPath,
  pluginNamespace,
} from "./provider-names.js";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { pluginDecision, pluginAskMessage, scopedAccountLinks } from "./plugin-permission.js";
import { intersectToolNames, type Blocked, type RuledTool } from "@opensteer/core";
import { Effect, Schema } from "effect";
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
  type OwnerId,
  type PluginEngine,
  type ToolSearchInput,
  type ToolSearchPage,
  type ToolListOptions,
} from "@opensteer/plugin-engine-sdk/core";
import { UserFacingError } from "@opensteer/plugin-engine-utils/user-facing-error";
import type { ElicitationHandler } from "apps/contracts";
import { CurrentMcpExecution, type McpBackend, type McpTool } from "@opensteer/plugin-engine-mcp";
import { runPermission } from "@opensteer/plugin-engine-authorization";
import {
  grantAuthorization,
  GrantId,
  restrictMcpBackend,
  type Grant,
} from "@opensteer/plugin-engine-mcp-auth";
import { pluginAccessBlocked, pluginToolReason } from "./target-blocked.js";
import type { engineAccounts } from "./engine-accounts.js";
import {
  JsonSchema,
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
const hostFailure = (error: Error) =>
  error instanceof PluginServiceError && error.code === "tool"
    ? new HostToolFailed({ explanation: error.message })
    : error;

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
      input: PluginJson;
    },
    elicitation: ElicitationHandler | undefined,
  ): Effect.Effect<HostToolResult, Error>;
}
export const accountSelectionDigest = (accounts: unknown) =>
  createHash("sha256").update(canonicalJson(accounts)).digest("hex");

function sameBlocked(left: Blocked, right: Blocked) {
  return left.code === right.code && left.message === right.message && left.next === right.next;
}

type GrantApp = Extract<Grant["policy"], { kind: "tools" }>["apps"][number];

/** One entry must cover the entire invocation. A read can span both readable and
 * writable accounts, whereas a mutation receives only the writable subset. */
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
      const entries: GrantApp[] = [];
      // The app target covers only calls without user accounts. Without account
      // overrides the same rule also covers all links, including future ones.
      if (
        (!rule || rule.decision === "allow") &&
        (!readOnly || !names || (toolName && names.includes(toolName)))
      ) {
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
        const given = givenTools?.[app];
        if (given && (!toolName || !given.includes(toolName))) continue;
        const targets = selection
          .filter(
            (row) =>
              (read || row.access === "read-write") &&
              (!row.tools || (toolName && row.tools.includes(toolName))),
          )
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
  approved?: PluginWriteReview;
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
) {
  const requireSandbox = () => {
    if (!sandbox) throw new PluginServiceError("invalid", "This tool needs a sandbox");
    return sandbox;
  };
  const namespaces = reviews?.namespaces ?? new Map<string, string>();
  /** What keeps each app, as this backend last listed it. */
  const appBlockers = new Map<string, Blocked>();
  const retained = new Map<string, readonly Tool[]>();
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
      return {
        code: "access_denied" as const,
        message: pluginAskMessage,
        next: "Call the tool. Opensteer asks the person before it starts.",
      };
    if (decision.because === "tools")
      return {
        code: "access_denied" as const,
        message: "This tool is outside the tools allowed for this plugin.",
        next: "Continue with the tools you can use.",
      };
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
    const blocked = blocker(
      permission,
      tool.app,
      { name: tool.name, readOnly: tool.readOnly === true },
      local,
    );
    const access = permission.grants?.[tool.app];
    const appLine =
      access === "off" ? pluginAccessBlocked(access, tool.readOnly !== true) : local?.blocked;
    return blocked && !(appLine && sameBlocked(blocked, appLine)) ? { ...tool, blocked } : tool;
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
          resolved.reason === "plugin-ask"
            ? new PluginServiceError("forbidden", pluginAskMessage)
            : forbidden(),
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
          return yield* Effect.fail(forbidden());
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
    provider.tools.map((tool) =>
      Schema.decodeUnknownSync(Tool)({ ...tool, app: provider.id, version: provider.version }),
    );
  /**
   * A call the Host refuses: a direct call answers with the blocker as its value; inside a program
   * the call fails with the Host's code, message and next step, so the program cannot read a
   * refusal as a result. A lost answer (`outcome_unknown`) travels the same way; the engine then
   * ends the direct call that holds one as interrupted, not completed (`directOutcomeUnknown`).
   */
  const refused = (blocked: Blocked) =>
    direct
      ? Effect.succeed({
          status: "completed" as const,
          value: { kind: "blocked" as const, blocked },
          toolError: true as const,
        })
      : Effect.fail(
          new HostToolFailed({
            explanation: blocked.message,
            next: blocked.next,
            reason: blocked.code,
          }),
        );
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
      const selection = yield* selectionFor(input, permission);
      return yield* requireSandbox().engine.tools.list(
        { ...input, accounts: selection },
        off ? { ...options, storedOnly: true } : options,
      );
    });
  const searchHost = (
    input: ToolSearchInput,
    providers: ReadonlyMap<string, { name: string; tools: readonly Tool[] }>,
  ): ToolSearchPage => {
    const words = input.query.toLowerCase().split(/\W+/u).filter(Boolean);
    const items = input.targets.flatMap((target, index) => {
      const provider = providers.get(target.app);
      if (!provider) return [];
      return provider.tools
        .filter(
          (tool) =>
            (!target.below ||
              tool.name === target.below ||
              tool.name.startsWith(target.below + ".")) &&
            target.scopes.every(
              (scope) =>
                (!scope.readOnly || tool.readOnly === true) &&
                (scope.names.length === 0 || scope.names.includes(tool.name)),
            ) &&
            words.every((word) =>
              [tool.name, tool.description ?? "", provider.name, ...target.labels]
                .join(" ")
                .toLowerCase()
                .includes(word),
            ),
        )
        .map((tool) => ({ target: index, also: [], tool }));
    });
    return { items, remaining: 0, missing: [] };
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
                ? {
                    code: "access_denied" as const,
                    message: pluginAskMessage,
                    next: "Call the tool. Opensteer asks the person before it starts.",
                  }
                : pluginAccessBlocked(grants?.[app.id], false)) ??
              providers.find((entry) => entry.id === app.id)?.blocked;
            if (blocked) appBlockers.set(app.id, blocked);
            else appBlockers.delete(app.id);
            return blocked ? { ...app, blocked } : app;
          });
      }),
    listAccounts: (input) =>
      Effect.gen(function* () {
        const { grants, accountAccess } = yield* checked("listAccounts", input.app);
        return grants?.[input.app] === "off" || (yield* provider(input.app))
          ? {}
          : scopedAccountLinks(
              yield* userLinks(input.app, input.version),
              accountAccess?.[input.app],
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
        if (component || publishedOnly || grants?.[input.app] === "off") {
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
              limit: input.offset + input.limit,
            })
          : { items: [], remaining: 0, missing: [] };
        const hostCatalog = new Map(
          providers.map((entry) => [
            entry.id,
            {
              name: entry.name,
              tools: hostTools(entry).map((tool) => projectTool(tool, permission, entry)),
            },
          ]),
        );
        for (const [app, tools] of retained)
          hostCatalog.set(app, {
            name: namespaces.get(app) ?? app,
            // The person may have changed this plugin's access since the listing was kept.
            tools: tools.map((tool) => projectTool(tool, permission)),
          });
        const local = searchHost(input, hostCatalog);
        const all = [
          ...remote.items.map((item) => ({
            ...item,
            tool: projectTool(item.tool, permission),
            target: remoteTargets[item.target]!.index,
            also: item.also.map((index) => remoteTargets[index]!.index),
          })),
          ...local.items,
        ];
        return {
          items: all.slice(input.offset, input.offset + input.limit),
          remaining: Math.max(0, all.length + remote.remaining - input.offset - input.limit),
          missing: remote.missing.map((index) => remoteTargets[index]!.index),
        };
      }),
    callTool: (input, options) =>
      Effect.gen(function* () {
        const supplied = input.input;
        let permission = yield* permissionFor("callTool", input.app, input.tool, {
          ...(supplied &&
          typeof supplied === "object" &&
          "accountId" in supplied &&
          typeof supplied.accountId === "string" &&
          supplied.accountId.length <= 240
            ? { requestedAccountId: supplied.accountId }
            : {}),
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
            return yield* raw.callTool(
              { ...input, app: AppId.make(component.id), version: version(component) },
              options,
            );
          }
        }
        const local = yield* provider(input.app);
        const listed = local
          ? hostTools(local).find((tool) => tool.name === input.tool)
          : undefined;
        const write = listed ? listed.readOnly !== true : input.kind !== "query";
        const tool = { name: input.tool, readOnly: !write };
        const blocked = blocker(permission, input.app, tool, local);
        if (blocked) return yield* refused(blocked);
        if (!permission.allowed) return yield* Effect.fail(forbidden());
        if (local) {
          const current = listed;
          if (
            !current ||
            ((permission.pinnedVersion ?? input.version) !== undefined &&
              (permission.pinnedVersion ?? input.version) !== local.version) ||
            (input.kind !== undefined &&
              input.kind !== (current.readOnly === true ? "query" : "mutation"))
          )
            return yield* Effect.fail(
              new PluginServiceError(
                "invalid",
                "Host tool changed; discover it again before calling",
              ),
            );
          const execution = yield* CurrentMcpExecution;
          if (!execution)
            return yield* Effect.fail(
              new PluginServiceError("invalid", "Host tool call has no execution identity"),
            );
          yield* authorizeTool(input.app, input.tool, local.version, write, []);
          const target = {
            plugin: input.app,
            version: local.version,
            tool: input.tool,
            userAccounts: [],
            write,
          };
          recordTarget?.(target);
          if (write && context.mode === "ask") {
            yield* reviewWrite(target, input.input, options?.elicitation, local.componentOf);
            if ((yield* provider(input.app))?.version !== local.version)
              return yield* Effect.fail(forbidden());
            yield* authorizeTool(input.app, input.tool, local.version, true, []);
          }
          const result = yield* host
            .call(
              {
                execution,
                plugin: input.app,
                tool: input.tool,
                input: JsonSchema.parse(input.input ?? null),
              },
              options?.elicitation,
            )
            .pipe(Effect.mapError(hostFailure));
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
        if (!sandbox || isLocalProviderId(input.app)) return yield* Effect.fail(forbidden());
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
        const asking =
          ask &&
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
          const waiting = blocker(permission, input.app, tool);
          if (waiting) return yield* refused(waiting);
          if (!permission.allowed) return yield* Effect.fail(forbidden());
        }
        const selection = yield* selectionFor(
          { app: input.app, version: selectedVersion ?? engineVersion },
          permission,
          write,
          input.tool,
        );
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
              version: selectedVersion,
              write,
            });
            if (
              !fresh.allowed ||
              (yield* engine.apps.get({ app: input.app, owner })).activeVersion !==
                selectedVersion ||
              accountSelectionDigest(
                yield* selectionFor(
                  { app: input.app, version: selectedVersion },
                  fresh,
                  write,
                  input.tool,
                ),
              ) !== target.accountSelection
            )
              return yield* Effect.fail(forbidden());
            yield* authorizeTool(input.app, input.tool, selectedVersion, write, userAccounts);
          }
        } else if (write && context.mode === "ask") return yield* Effect.fail(forbidden());
        return yield* engine.tools
          .call(
            {
              ...input,
              ...(selectedVersion === null ? {} : { version: selectedVersion }),
              accounts: selection,
            },
            options,
          )
          .pipe(Effect.map(wrapDirectResult));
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
        const current = yield* accounts.accounts(
          pending.invocation.app,
          pending.invocation.version,
          permission.accountAccess?.[app],
          pending.invocation.kind !== "query",
          tool,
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
        const permission = yield* checked("listSkills", input.app);
        const selection = yield* selectionFor(input, permission);
        const catalog = yield* requireSandbox().engine.skills.list(
          { ...input, accounts: selection },
          publishedOnly ? { publishedOnly: true } : options,
        );
        return {
          ...catalog,
          app: { ...catalog.app, slug: AppSlug.make(pluginNamespace(catalog.app.slug)) },
        };
      }),
    readSkill: (input) =>
      Effect.gen(function* () {
        const permission = yield* checked("readSkill", input.app);
        const document = yield* requireSandbox().engine.skills.read(
          { ...input, accounts: yield* selectionFor(input, permission) },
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
      const allowed = yield* checked("grant");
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
  const named = (id: AppId) => restricted([id]);
  const backend: McpBackend<Error> = {
    ...restricted(),
    listApps: raw.listApps,
    listAccounts: raw.listAccounts,
    listTools: raw.listTools,
    searchableTools: raw.searchableTools,
    searchTools: raw.searchTools,
    callTool: raw.callTool,
    resumeInvocation: (pending, response, options) =>
      restricted([pending.invocation.app], pending.invocation.tool).resumeInvocation(
        pending,
        response,
        options,
      ),
    authorizeElicitation: (input) =>
      restricted([input.app], input.tool).authorizeElicitation(input),
    listSkills: (input, options) => named(input.app).listSkills(input, options),
    readSkill: (input) => named(input.app).readSkill(input),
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
