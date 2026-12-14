import {
  isLocalProviderId,
  localNamespace,
  localToolPath,
  pluginNamespace,
} from "./provider-names.js";
import { createHash } from "node:crypto";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { Blocked } from "@opensteer/core";
import { Effect, Schema } from "effect";
import {
  AppId,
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
import { scopedAccountLinks, type engineAccounts } from "./engine-accounts.js";
import {
  JsonSchema,
  PluginServiceError,
  type PluginCaller,
  type PluginHostProvider,
  type PluginExecutionTarget,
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
  { grants, visible, accountAccess }: PluginAuthorizationResult,
  apps: readonly AppId[],
): Grant["policy"] {
  if (!grants) return { kind: "all" };
  return {
    kind: "tools",
    approval: "client",
    apps: apps.flatMap((app): GrantApp[] => {
      const access = grants[app] ?? "all";
      if (access === "off" || (visible && !visible.includes(app))) return [];
      const selection = accountAccess?.[app];
      if (!selection)
        return [{ app, tools: { kind: access === "read-only" ? "readOnly" : "all" } }];
      // Executor uses the app target for calls with zero user accounts (including an
      // empty many() slot). It never grants access to a user account.
      const targets = (rows: typeof selection) => [
        { kind: "app" as const },
        ...rows.map(({ accountId }) => ({
          kind: "account" as const,
          id: AccountId.make(accountId),
        })),
      ];
      const read: GrantApp = { app, tools: { kind: "readOnly" }, targets: targets(selection) };
      const writable = selection.filter((row) => row.access === "read-write");
      return access === "read-only" || !writable.length
        ? [read]
        : [read, { app, tools: { kind: "all" }, targets: targets(writable) }];
    }),
  };
}

export function compositeBackend(
  engine: PluginEngine,
  accounts: ReturnType<typeof engineAccounts>,
  owner: OwnerId,
  context: PluginCaller,
  host: EngineHostCallbacks,
  direct = false,
  publishedOnly = false,
  recordTarget?: (target: PluginExecutionTarget) => void,
) {
  const namespaces = new Map<string, string>();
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
  const projectTool = (
    tool: Tool,
    access: "all" | "read-only" | "off" | undefined,
    local?: PluginHostProvider,
    /** Apps a connection's grant holds for reading only. */
    readOnlyGrant?: readonly string[],
  ): McpTool => {
    // The one order a call reads too (pluginToolReason). A write a connection's grant does not
    // hold is marked so every listing leaves it out; what keeps the whole app (the person's Off,
    // what keeps a local provider) is said once, on the app: a tool carries only a reason of its
    // own, other than its app's.
    const write = tool.readOnly !== true;
    const blocked = pluginToolReason({
      tool: tool.name,
      write,
      outsideGrant: write && readOnlyGrant?.includes(tool.app) === true,
      setting: access,
      ...(local ? { local } : {}),
    });
    const appLine = access === "off" ? pluginAccessBlocked(access, write) : local?.blocked;
    return blocked && !(appLine && sameBlocked(blocked, appLine)) ? { ...tool, blocked } : tool;
  };

  const permissionFor = (
    operation: string,
    plugin?: string,
    tool?: string,
    facts?: { version?: string | undefined; write?: boolean },
  ) =>
    Effect.flatMap(CurrentMcpExecution, (execution) =>
      host.authorize({
        operation,
        ...(plugin === undefined ? {} : { plugin }),
        ...(tool === undefined ? {} : { tool }),
        ...(facts?.version === undefined ? {} : { version: facts.version }),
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
  ) => accounts.accounts(input.app, input.version, permission.accountAccess?.[input.app], write);
  const userLinks = (app: AppId, version?: VersionId) =>
    engine.apps.get({ app, owner }).pipe(
      Effect.flatMap((app) => accounts.resolved(app, version)),
      Effect.map((links) => links.userLinks),
    );
  const listCloud = (
    input: Parameters<McpBackend<Error>["listTools"]>[0],
    options: ToolListOptions | undefined,
    off: boolean,
    permission: PluginAuthorizationResult,
  ) =>
    Effect.gen(function* () {
      const selection = yield* selectionFor(input, permission);
      return yield* engine.tools.list(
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
        const { grants, visible } = yield* checked("listApps");
        const installed = yield* engine.apps.list({
          owner,
          ...(input?.ids === undefined ? {} : { ids: input.ids }),
        });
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
              pluginAccessBlocked(grants?.[app.id], false) ??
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
        const { grants, readOnlyGrant, serverComponent } = permission;
        const access = grants?.[input.app];
        const local = yield* provider(input.app);
        if (local)
          return {
            version: version(local),
            accounts: { app: {}, user: {} },
            items: hostTools(local).map((tool) => projectTool(tool, access, local, readOnlyGrant)),
            routers: [],
          };
        const page = yield* listCloud(
          input,
          options,
          publishedOnly || access === "off",
          permission,
        );
        const component = yield* componentFor(input.app, serverComponent, page.version);
        const sandbox = page.items.map((tool) =>
          projectTool(tool, access, undefined, readOnlyGrant),
        );
        return {
          ...page,
          items: component
            ? [
                ...sandbox,
                ...hostTools(component).map((tool) =>
                  projectTool(tool, grants?.[component.id], component, readOnlyGrant),
                ),
              ]
            : sandbox,
        };
      }),
    searchableTools: (input, options) =>
      Effect.gen(function* () {
        const permission = yield* checked("searchableTools", input.app);
        const { grants, readOnlyGrant, serverComponent } = permission;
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
              ? hostTools(component).map((tool) =>
                  projectTool(tool, grants?.[component.id], component, readOnlyGrant),
                )
              : []),
          ]);
          return {
            ...page,
            listing: ToolSearchListing.make(`host:${input.app}:${page.version}`),
          };
        }
        return yield* engine.tools.searchable(
          { ...input, accounts: yield* selectionFor(input, permission) },
          options,
        );
      }),
    searchTools: (input) =>
      Effect.gen(function* () {
        const { grants, readOnlyGrant } = yield* checked("searchTools");
        const providers = input.targets.some(({ app }) => isLocalProviderId(app))
          ? yield* host.providers()
          : [];
        const remoteTargets = input.targets
          .map((target, index) => ({ target, index }))
          .filter(
            ({ target }) => !isLocalProviderId(target.app) && !target.listing.startsWith("host:"),
          );
        const remote = remoteTargets.length
          ? yield* engine.tools.search({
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
              tools: hostTools(entry).map((tool) =>
                projectTool(tool, grants?.[entry.id], entry, readOnlyGrant),
              ),
            },
          ]),
        );
        for (const [app, tools] of retained)
          hostCatalog.set(app, {
            name: namespaces.get(app) ?? app,
            // The person may have changed this plugin's access since the listing was kept.
            tools: tools.map((tool) => projectTool(tool, grants?.[app], undefined, readOnlyGrant)),
          });
        const local = searchHost(input, hostCatalog);
        const all = [
          ...remote.items.map((item) => ({
            ...item,
            tool: projectTool(item.tool, grants?.[item.tool.app], undefined, readOnlyGrant),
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
        const permission = yield* permissionFor("callTool", input.app, input.tool, {
          version: input.version,
        });
        if (!isLocalProviderId(input.app)) {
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
        // The order its listing said it in (pluginToolReason).
        const blocked = pluginToolReason({
          tool: input.tool,
          write,
          outsideGrant: write && permission.readOnlyGrant?.includes(input.app) === true,
          setting: permission.grants?.[input.app],
          ...(local ? { local } : {}),
        });
        if (blocked) return yield* refused(blocked);
        if (!permission.allowed) return yield* Effect.fail(forbidden());
        if (local) {
          const current = hostTools(local).find((tool) => tool.name === input.tool);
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
          recordTarget?.({
            plugin: input.app,
            version: local.version,
            write: current.readOnly !== true,
          });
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
        const pinned = permission.pinnedVersion;
        if (pinned && (yield* engine.apps.get({ app: input.app, owner })).activeVersion !== pinned)
          return yield* Effect.fail(
            new PluginServiceError("invalid", "The plugin changed after review"),
          );
        const engineVersion = pinned ? VersionId.make(pinned) : input.version;
        const selectedVersion =
          engineVersion ??
          (recordTarget ? (yield* engine.apps.get({ app: input.app, owner })).activeVersion : null);
        const selection = yield* selectionFor(
          { app: input.app, version: selectedVersion ?? engineVersion },
          permission,
          write,
        );
        if (permission.accountAccess?.[input.app]) {
          const policy = grantAuthorization(engineGrantPolicy(permission, [input.app]));
          const decision = runPermission(policy, {
            app: input.app,
            tool: { name: input.tool, readOnly: !write },
            accounts: Object.values(selection.user ?? {}).flat(),
          });
          if (!decision || (write && decision === "query")) return yield* Effect.fail(forbidden());
        }
        if (selectedVersion)
          recordTarget?.({
            plugin: input.app,
            version: selectedVersion,
            write: input.kind !== "query",
            accountSelection: accountSelectionDigest(selection),
          });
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
        const { app, tool, version } = pending.invocation;
        const permission = yield* permissionFor("resumeInvocation", app, tool, {
          version,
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
          version,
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
        const catalog = yield* engine.skills.list(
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
        const document = yield* engine.skills.read(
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
        Effect.andThen(engine.events.find({ ...input, principal: context.caller })),
      ),
    subscribeEvent: ({ key, target, ...input }) =>
      checked("subscribeEvent").pipe(
        Effect.andThen(
          engine.events.subscribe({
            ...input,
            target: target.app === null ? { owner, app: null, event: null } : target,
            key: { ...key, principal: context.caller },
            subject: context.caller,
          }),
        ),
      ),
    unsubscribeEvent: ({ key }) =>
      checked("unsubscribeEvent").pipe(
        Effect.andThen(engine.events.unsubscribe({ ...key, principal: context.caller })),
      ),
  };
  const grant = (ids?: readonly AppId[]) =>
    Effect.gen(function* () {
      const allowed = yield* checked("grant");
      const apps = !allowed.grants
        ? []
        : (ids ?? [
            ...(yield* engine.apps.list({ owner })).map((app) => app.id),
            ...(yield* host.providers()).map((provider) => AppId.make(provider.id)),
          ]);
      return {
        id: GrantId.make(context.caller),
        target: { kind: "mcp", mode: context.mode === "automatic" ? "automatic" : "model" },
        policy: engineGrantPolicy(allowed, apps),
      } satisfies Grant;
    });
  // A named operation already has the ids its live setting applies to.
  const restricted = (ids?: readonly AppId[]) => restrictMcpBackend(raw, grant(ids));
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
      named(pending.invocation.app).resumeInvocation(pending, response, options),
    authorizeElicitation: (input) => named(input.app).authorizeElicitation(input),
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
