import type { AuthoritySubject, ScheduledPluginInvocation } from "@opensteer/database";
import {
  scheduledExecutionId,
  workflowStarterRefusedMessage,
} from "@opensteer/database/plugin-execution";
import {
  engineHomeTransaction,
  HomeCommits,
  homeStoreLoader,
  HomeStoreLoader,
} from "./engine-home-transaction.js";
import type { PersonalCommit } from "@opensteer/database/personal-mutation";
import {
  pluginDetailPreview,
  pluginScheduleApprovalsPageMax,
  type PluginResourceCategory,
} from "@opensteer/protocol/plugins";
import { pluginAskMessage } from "./plugin-decision.js";
import { CurrentPluginRequest } from "./engine-authority.js";
import {
  engineHomeCall,
  engineHomeControls,
  homeInvocation,
  type EngineHomeOptions,
} from "./engine-home-calls.js";
import { directOutcomeUnknown, projectDirectPluginTools } from "./engine-tool-results.js";
import {
  agentDefinitions,
  sharedWebhook,
  agentScheduledRun,
  agentWorkflowRun,
  detailSection,
  detailPreview,
  previewOutput,
} from "./engine-detail.js";
import {
  engineDeploymentOfBuild,
  unknownEnginePageDeclarations,
  backgroundResourceChanges,
  engineOAuthAttempt,
  scheduledRunPage,
  workflowRunPage,
  engineAppAddresses,
} from "./engine-storage.js";
import { isLocalProviderId, pluginNamespace, slugify } from "./provider-names.js";
import { holdEngineDirectory } from "./engine-ownership.js";
import { folderSkills } from "apps/skills";
import { oauthReviewDigest } from "./oauth-review.js";
import { readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  Option,
  Result,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Redacted,
  Schedule,
  Scope,
  Schema,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  createPluginEngine,
  invocationAccounts,
  toEffectRuntime,
  runtimeAdapter,
  makePluginEngineStorage,
  OwnerId,
  AppId,
  AccountId,
  AccountConnectionId,
  OAuthClientId,
  OAuthAttemptId,
  OAuthClientChoice,
  OAuthSetupFailed,
  OAuthClientInputs,
  OAuthBrokerFailed,
  OAuthAttemptRecord,
  FirstPartyOAuthClient,
  aesGcmCredentials,
  type OAuthOptions,
  AppAccounts,
  VersionId,
  ProviderId,
  SourceFiles,
  publicFileKey,
  CurrentActor,
  InvocationStep,
  ResolvingWorkflowRun,
  ToolApprovalTtlMs,
  RepositoryHost,
  WorkflowHost,
  httpEventSender,
  EventAccessRevoked,
  ScheduleInputs,
  StartWorkflow,
  WorkflowApp,
  WorkflowTarget,
  webhookCallback,
  WebhookTarget,
  CompleteWebhookSetup,
  WebhookSetupView,
  RuntimeProtocolFailed,
  StorageError,
  type AppCopyOrigin,
  type PluginEngine,
} from "@opensteer/plugin-engine-sdk/core";
import { filesystemBlobStore, workerdApps } from "@opensteer/plugin-engine-sdk/node";
import { filesystemRepositories } from "@opensteer/plugin-source";
import { markdownRefusals } from "@opensteer/plugin-engine-sdk/markdown";
import { memoryRegistry } from "@opensteer/plugin-engine-sdk/testing";
import {
  startScheduleWorker,
  type ScheduleDispatch,
  type ScheduleInvocation,
  ScheduleAccessRevoked,
  deliverEvents,
} from "@opensteer/plugin-engine-sdk/scheduling";
import { createCatalog, deployedCopy, officialCatalogUrl } from "@opensteer/plugin-engine-catalog";
import { graphqlAppSource } from "@opensteer/plugin-engine-app-templates";
import { DestinationRefused, safeHttpClient } from "@opensteer/plugin-engine-utils/safe-fetch";
import {
  disallowedOpenapiAddress,
  openapiImport,
  openapiNotices,
  openapiNoticesFile,
} from "./openapi-import.js";
import {
  defaultUrlPolicy,
  httpsOnlyUrlPolicy,
  parseDestination,
} from "@opensteer/plugin-engine-utils/url-policy";
import {
  makeExecutions,
  executeProgram,
  callTools,
  searchCatalog,
  describeCatalog,
  resolveCatalogTools,
  skills,
  SearchInput,
  SkillsInput,
  InteractionId,
  type McpExecutionResult,
} from "@opensteer/plugin-engine-mcp";
import {
  engineAccounts,
  freeAppName,
  InstallAuthor,
  PublishSandbox,
  ActivateSandbox,
  SandboxPage,
  migrateEngineProduct,
} from "./engine-accounts.js";
import {
  accountSelectionDigest,
  type WriteReviews,
  compositeBackend,
  type EngineHostCallbacks,
} from "./engine-backend.js";
import { catalogPage } from "./catalog-page.js";
import { pluginIconReader, readPluginIcons } from "./plugin-icon-reader.js";
import { pluginIconSources } from "./plugin-icons.js";
import { enginePages } from "./engine-pages.js";
import {
  pluginComputerStoppedMessage,
  pluginComputerStoppedReason,
  operations,
  scheduleSubject,
  callbackOperations,
  PluginServiceError,
  PluginExecutionRefused,
  PluginBrokerError,
  executionResultBytes,
  directMcpResultBytes,
  interactionBytes,
  jsonBytes,
  pluginResultTooLarge,
  pluginCallerSubject,
  type EngineInit,
  type PluginCaller,
  type PluginExecution,
  type PluginExecutionTarget,
  type PluginOperation,
  type PluginCallback,
  type PluginHostProvider,
} from "./engine-protocol.js";
import { z } from "zod";
import {
  ElicitationResponse,
  WorkflowFailure,
  type ElicitationHandler,
  type HostContext,
} from "apps/contracts";

const packagedSkills = (files: Schema.Schema.Type<typeof SourceFiles>) =>
  Effect.tryPromise({
    try: () =>
      folderSkills({
        files: files
          .filter((file) => file.path.startsWith("skills/"))
          .map((file) => {
            if (!("content" in file) || "encoding" in file)
              throw new PluginServiceError("invalid", "Skill resources must be UTF-8 text");
            return { path: file.path, content: file.content };
          }),
      }),
    catch: (error) => (error instanceof Error ? error : new Error("Invalid plugin skill source")),
  });

/** The schedule firing whose code is running: a workflow it starts runs under its enabler. */
const CurrentScheduledExecution = Context.Reference<string | undefined>(
  "opensteer/ScheduledExecution",
  { defaultValue: () => undefined },
);
const CurrentScheduleEnabler = Context.Reference<AuthoritySubject | undefined>(
  "opensteer/ScheduleEnabler",
  {
    defaultValue: () => undefined,
  },
);
const scheduledInvocation = ({
  run,
  version,
  tool,
  input,
  approvedLegacyRun,
}: ScheduleInvocation): ScheduledPluginInvocation => ({
  id: run.id,
  pluginId: run.app,
  schedule: run.name,
  deploymentId: version,
  tool,
  input: z.json().parse(input),
  ...(approvedLegacyRun ? { approvedLegacyRun } : {}),
});

type Callback = <K extends PluginCallback>(
  operation: K,
  input: z.infer<(typeof callbackOperations)[K]["input"]>,
  elicitation?: ElicitationHandler,
) => Effect.Effect<z.infer<(typeof callbackOperations)[K]["output"]>, Error>;

async function pruneCompileCaches(directory: string, failed: () => void) {
  const current = process.env.NODE_COMPILE_CACHE;
  const root = dirname(directory);
  const releaseCache = /^plugin-engine-cache-[a-f0-9]{64}$/u;
  if (!current || dirname(current) !== root || !releaseCache.test(basename(current))) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && releaseCache.test(entry.name) && entry.name !== basename(current))
      await rm(join(root, entry.name), { recursive: true, force: true }).catch(failed);
  }
}

export async function startEngine(
  config: EngineInit,
  callback: Callback,
  report: (execution: PluginExecution) => void,
  phase: (name: string, detail?: string) => void = () => {},
  changed: (categories: PluginResourceCategory[]) => void = () => {},
  homeCommitted: (commits: readonly PersonalCommit[]) => void = () => {},
) {
  const started = performance.now();
  const stores = homeStoreLoader(phase);
  // Before workerd opens anything in it: the directory is this process's until it exits.
  phase("directory");
  await holdEngineDirectory(config.directory, () => phase("directory-wait"));
  // A replacement may already be loading its code. Only the owner can prune.
  const cleanupFailed = () =>
    phase("compile-cache-cleanup", "Could not clean up old plugin engine compile caches.");
  void pruneCompileCaches(config.directory, cleanupFailed).catch(cleanupFailed);
  const scope = Scope.makeUnsafe();
  const services = Layer.mergeAll(
    NodeServices.layer,
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
    PgClient.layer({
      url: Redacted.make(config.databaseUrl),
      startupParameters: { search_path: "plugin_engine", timezone: "UTC" },
      maxConnections: 3,
    }),
  );
  const managed = ManagedRuntime.make(services);
  const run = <A, E, R extends Layer.Success<typeof services> | Scope.Scope>(
    effect: Effect.Effect<A, E, R>,
    signal?: AbortSignal,
  ) =>
    managed.runPromise(
      effect.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(ToolApprovalTtlMs, config.limits.interactionTtlMs),
        Effect.provideService(CurrentActor, config.owner),
        Effect.provideService(HomeCommits, homeCommitted),
        Effect.provideService(HomeStoreLoader, stores.load),
      ),
      signal === undefined ? undefined : { signal },
    );
  const close = async () => {
    try {
      await managed.runPromise(Scope.close(scope, Exit.void));
    } finally {
      await managed.dispose();
    }
  };
  try {
    const composed = await run(
      Effect.gen(function* () {
        phase("database");
        const sql = yield* SqlClient.SqlClient;
        // The reserved connection holds this session lock across the SDK's own migration transactions.
        const storedDatabase = yield* sql.reserve.pipe(
          Effect.flatMap((connection) =>
            Effect.acquireUseRelease(
              connection.execute("SELECT pg_advisory_lock(735158023)", [], undefined),
              () =>
                Effect.gen(function* () {
                  yield* sql.unsafe("CREATE SCHEMA IF NOT EXISTS plugin_engine");
                  const database = yield* makePluginEngineStorage({ provider: "postgresql" });
                  phase("migrations");
                  yield* database.migrate;
                  phase("product-migrations");
                  yield* migrateEngineProduct(sql);
                  return database;
                }),
              () =>
                connection
                  .execute("SELECT pg_advisory_unlock(735158023)", [], undefined)
                  .pipe(Effect.orDie),
            ),
          ),
          Effect.scoped,
        );
        const database = { ...storedDatabase, reactivity: { ...storedDatabase.reactivity } };
        phase("runtime");
        const owner = OwnerId.make(config.owner);
        const ready = yield* Deferred.make<PluginEngine>();
        const egress = {
          policy: defaultUrlPolicy,
          client: yield* safeHttpClient(defaultUrlPolicy),
        };
        const blobs = filesystemBlobStore({ directory: join(config.directory, "builds") });
        // A personal computer keeps fewer idle plugin isolates than the engine's server defaults
        // (64 loaded, five idle minutes); each holds its own heap in workerd.
        process.env.PLUGIN_ENGINE_APP_WORKERS ??= "16";
        process.env.PLUGIN_ENGINE_APP_WORKER_IDLE_SECONDS ??= "120";
        const home: EngineHomeOptions = {
          homeCall: (input) => callback("homeCall", input),
          changed: (plugin) => callback("changed", { plugin }),
          deployment: (app, build) => engineDeploymentOfBuild(sql, app, build),
        };
        const local = yield* workerdApps({
          directory: join(config.directory, "workerd"),
          blobs,
          pluginEngine: Deferred.await(ready),
          // A step's Home calls are named by its run and step, the same on every attempt.
          stepHome: ({ app, build, run, step, seq, command }) =>
            engineHomeCall(
              home,
              { app, build },
              { invocation: `workflow:${run}:${step}`, workflowRun: run },
              seq,
              command,
            ),
          encryptionKey: Redacted.make(config.secret),
          ...(config.npmRegistry === undefined ? {} : { npmRegistry: config.npmRegistry }),
          ...(config.selfOrigin === undefined ? {} : { selfOrigin: config.selfOrigin }),
        });
        const scheduleAccess = (plugin: string, name: string) =>
          Effect.gen(function* () {
            const enabler = yield* CurrentScheduleEnabler;
            const permission = yield* callback("authorize", {
              caller: config.owner,
              mode: "automatic",
              operation: "resolve",
              plugin,
              schedule: { name, ...(enabler ? { enabler } : {}) },
            });
            // A revoked enabler has no user links. Listing and reconciling a schedule
            // still work. The firing itself must pass live authorization.
            return permission.allowed ? permission.accountAccess?.[plugin] : [];
          });
        const accountAdapter = engineAccounts({
          scheduleAccess,
          sql,
          engine: Deferred.await(ready),
          owner,
          blobs,
          diagnose: phase,
          purgeAccountData: (plugins) =>
            Effect.forEach(plugins, ({ id }) => local.purgeCache(id), { discard: true }).pipe(
              Effect.andThen(callback("purgeAccountData", { plugins })),
              Effect.asVoid,
            ),
          authorizeBackground: (plugin) =>
            Effect.gen(function* () {
              const run = yield* ResolvingWorkflowRun;
              // The account read fails as storage whatever refused it, so a workflow step's own
              // refusal goes past it: the run ends with the reason its later check would give.
              if (run !== undefined)
                return yield* standing(plugin, undefined, run).pipe(
                  Effect.catchIf(Schema.is(WorkflowFailure), Effect.die),
                );
              const request = yield* CurrentPluginRequest;
              const permission = yield* callback("authorize", {
                caller: config.owner,
                mode: "automatic",
                operation: request ? "resolve" : "background",
                plugin,
              });
              if (!permission.allowed)
                return yield* Effect.fail(
                  new PluginServiceError(
                    "forbidden",
                    permission.reason === "plugin-ask"
                      ? pluginAskMessage
                      : "Plugin access does not allow this work",
                  ),
                );
            }),
        });
        phase("sdk");
        const hostScope = yield* Scope.Scope;
        let backgroundScope: Scope.Closeable | undefined;
        let scheduler: Effect.Success<ReturnType<typeof startScheduleWorker>> | undefined;
        const repositories = filesystemRepositories(join(config.directory, "repositories"));
        let oauthConfiguration = {
          clients: [],
        } as import("./engine-protocol.js").PluginOAuthConfiguration;
        const configureOAuth = (linked: boolean) =>
          callback("oauthConfiguration", { linked }).pipe(
            Effect.tap((configuration) =>
              Effect.sync(() => {
                oauthConfiguration = configuration;
              }),
            ),
          );
        const brokerCall = <K extends import("./engine-protocol.js").PluginBrokerOperation>(
          operation: K,
          input: import("./engine-protocol.js").PluginBrokerInput<K>,
        ) =>
          callback(operation, input).pipe(
            Effect.mapError(
              (error) =>
                new OAuthBrokerFailed({
                  reason: error instanceof PluginBrokerError ? error.reason : "unavailable",
                }),
            ),
          );
        const oauth: OAuthOptions = {
          httpClient: egress.client,
          clientName: "Opensteer",
          urlPolicy: egress.policy,
          get firstPartyClients() {
            return oauthConfiguration.clients.map((client) =>
              Schema.decodeUnknownSync(FirstPartyOAuthClient)(client),
            );
          },
          get clientMetadataUrl() {
            return (
              oauthConfiguration.metadataUrl ??
              new URL("/v1/plugin-oauth/client-metadata.json", config.origin).href
            );
          },
          get clientMetadataRedirectUri() {
            return (
              oauthConfiguration.metadataRedirectUri ??
              new URL("/v1/plugin-oauth/callback", config.origin).href
            );
          },
          broker: {
            start: (input) =>
              brokerCall("oauthStart", {
                connection: input.connection,
                owner: input.owner,
                binding: { ...input.binding, scopes: [...input.binding.scopes] },
                ...(input.drivePicker ? { drivePicker: input.drivePicker } : {}),
              }),
            pull: (input) =>
              brokerCall("oauthPull", {
                attemptId: input.attemptId,
                binding: { ...input.binding, scopes: [...input.binding.scopes] },
              }).pipe(Effect.map(Redacted.make)),
            refresh: (input) =>
              brokerCall("oauthRefresh", {
                attemptId: input.attemptId,
                resultId: input.resultId,
                binding: { ...input.binding, scopes: [...input.binding.scopes] },
                refreshToken: Redacted.value(input.refreshToken),
                grantedScopes: [...input.grantedScopes],
              }).pipe(Effect.map(Redacted.make)),
            acknowledge: (input) =>
              brokerCall("oauthAcknowledge", {
                attemptId: input.attemptId,
                resultId: input.resultId,
                kind: input.kind,
                binding: { ...input.binding, scopes: [...input.binding.scopes] },
              }).pipe(Effect.asVoid),
            revoke: (input) =>
              brokerCall("oauthRevoke", {
                attemptId: input.attemptId,
                binding: { ...input.binding, scopes: [...input.binding.scopes] },
                tokens: {
                  ...Redacted.value(input.tokens),
                  grantedScopes: [...Redacted.value(input.tokens).grantedScopes],
                },
              }).pipe(Effect.asVoid),
            validate: (binding) => accountAdapter.validateBinding(binding.accountLinkGeneration),
          },
        };
        yield* configureOAuth(true).pipe(Effect.catch(() => Effect.void));
        const credentialAdapter = yield* aesGcmCredentials(
          Redacted.make(config.secret),
          globalThis.crypto,
        );
        const check = (
          input: import("./engine-protocol.js").PluginAuthorization,
          refusal: () => Error = () =>
            new PluginServiceError("forbidden", "Plugin authority changed before dispatch"),
        ) =>
          callback("authorize", input).pipe(
            Effect.flatMap(({ allowed, reason }) =>
              allowed
                ? Effect.void
                : Effect.fail(
                    reason === "plugin-ask"
                      ? new PluginServiceError("forbidden", pluginAskMessage)
                      : refusal(),
                  ),
            ),
          );
        /**
         * The owner's standing for background work. With a workflow run, the Home also admits it
         * under its recorded starter. A change in that authority has its own refusal.
         */
        const userAccountIds = (accounts: import("apps/contracts").ResolvedAccounts) =>
          Object.values(accounts.user ?? {}).flatMap((slot) =>
            (Array.isArray(slot) ? slot : [slot]).map(({ id }) => id),
          );
        const standing = (
          plugin: string,
          refusal?: () => Error,
          run?: string,
          userAccounts?: string[],
          write = true,
          tool?: string,
          version?: string,
        ) =>
          Effect.gen(function* () {
            const request = yield* CurrentPluginRequest;
            const scheduledExecution = yield* CurrentScheduledExecution;
            const { allowed, reason } = yield* callback("authorize", {
              caller: config.owner,
              mode: "automatic",
              operation:
                request?.context.caller === config.owner && request.operation !== "webhook"
                  ? "personWorkflow"
                  : "background",
              plugin,
              ...(run ? { workflowRun: run } : {}),
              ...(scheduledExecution ? { scheduledExecution } : {}),
              ...(userAccounts ? { userAccounts, write } : {}),
              ...(tool ? { tool } : {}),
              ...(version ? { version } : {}),
            });
            if (allowed) return;
            if (refusal) return yield* Effect.fail(refusal());
            return yield* Effect.fail(
              reason === "plugin-ask"
                ? new WorkflowFailure({
                    reason: "approval",
                    retryable: false,
                    message: pluginAskMessage,
                  })
                : reason === "starter_changed"
                  ? new WorkflowFailure({
                      reason: "approval",
                      retryable: false,
                      message: workflowStarterRefusedMessage,
                    })
                  : new PluginServiceError("forbidden", "Plugin authority changed before dispatch"),
            );
          });
        const beforeResourceWrite = (
          plugin: string,
          action: "deploy" | "activate" | "schedule" | "workflow",
          workflow?: { readonly run: string; readonly key: string; readonly inherited: boolean },
        ) =>
          Effect.gen(function* () {
            const request = yield* CurrentPluginRequest;
            const step = yield* InvocationStep;
            const workflowRun = step?.split(":", 1)[0];
            if (request && request.context.caller !== config.owner) {
              yield* check({
                ...request.context,
                operation: request.operation,
                ...(action === "workflow" ? { write: true, execution: request.execution } : {}),
                ...(action !== "deploy" || request.plugin ? { plugin } : {}),
              });
            } else if (action === "workflow") {
              yield* standing(plugin, undefined, workflowRun);
            }
            if (!workflow) return;
            const scheduled = yield* CurrentScheduledExecution;
            const executionId = request?.execution ?? scheduled;
            yield* engineHomeTransaction(sql, async (database, stores) => {
              const settings = await stores.findPersonalSettings(database);
              if (!settings) throw new StorageError();
              await stores.recordWorkflowRun(database, settings.ownerId, {
                pluginId: plugin,
                runId: workflow.run,
                ...(workflow.inherited ? {} : { startKey: workflow.key }),
                ...(executionId ? { executionId } : {}),
                ...(workflowRun ? { workflowRun } : {}),
                personal:
                  !scheduled &&
                  !workflowRun &&
                  (!request || request.context.caller === config.owner),
              });
            });
          }).pipe(Effect.orDie);
        const nativeRuntime = toEffectRuntime(local.runtime, blobs);
        const dispatch = <A, E, R>(
          input: { app: string; build: string; tool?: string; name?: string } & HostContext,
          write: boolean,
          work: Effect.Effect<A, E, R>,
        ) =>
          Effect.gen(function* () {
            const request = yield* CurrentPluginRequest;
            const userAccounts = userAccountIds(Redacted.value(input.accounts));
            const tool = input.tool ?? input.name;
            const version = yield* engineDeploymentOfBuild(sql, input.app, input.build).pipe(
              Effect.mapError(() => new RuntimeProtocolFailed({ reason: "unrecognized" })),
            );
            if (!version) return yield* new RuntimeProtocolFailed({ reason: "unrecognized" });
            yield* (
              request
                ? check({
                    ...request.context,
                    operation: request.operation,
                    plugin: input.app,
                    version,
                    ...(tool ? { tool } : {}),
                    write,
                    userAccounts,
                    ...(request.execution ? { execution: request.execution } : {}),
                  })
                : standing(input.app, undefined, undefined, userAccounts, write, tool, version)
            ).pipe(Effect.mapError(() => new RuntimeProtocolFailed({ reason: "unrecognized" })));
            yield* accountAdapter
              .recheckLinks(input.app, Redacted.value(input.accounts))
              .pipe(Effect.mapError(() => new RuntimeProtocolFailed({ reason: "unrecognized" })));
            return yield* work;
          });
        /** The engine stamps `ctx.opensteer`; the isolate never names who is calling. */
        const withHome = <I extends { readonly app: string; readonly build: string }>(
          input: I,
          webhook = false,
        ) =>
          Effect.map(homeInvocation(webhook), (identity) =>
            identity === undefined
              ? input
              : { ...input, opensteer: engineHomeControls(home, input, identity) },
          );
        const runtime = runtimeAdapter({
          ...nativeRuntime,
          call: (input) =>
            Effect.flatMap(withHome(input), (input) =>
              dispatch(input, input.kind !== "query", nativeRuntime.call(input)),
            ),
          query: (input) =>
            Effect.flatMap(withHome(input), (input) =>
              dispatch(input, false, nativeRuntime.query(input)),
            ),
          mutate: (input) =>
            Effect.flatMap(withHome(input), (input) =>
              dispatch(input, true, nativeRuntime.mutate(input)),
            ),
          webhook: (input) =>
            Effect.flatMap(withHome(input, true), (input) =>
              dispatch(input, true, nativeRuntime.webhook(input)),
            ),
          workflow: (input) =>
            dispatch(input, input.command.operation !== "workflows", nativeRuntime.workflow(input)),
        });
        const scheduleWork = new Map<
          string,
          { stop: Deferred.Deferred<void>; finished: Deferred.Deferred<void> }
        >();
        const scheduleDispatch: ScheduleDispatch = {
          decided: (runs) =>
            callback("scheduleDecided", {
              runs: runs.map(({ id, app, name }) => ({ id, pluginId: app, schedule: name })),
            }).pipe(Effect.mapError(() => new StorageError())),
          execute: (invocation, operation) =>
            Effect.gen(function* () {
              const id = scheduledExecutionId(invocation.run.id);
              const stop = yield* Deferred.make<void>();
              const finished = yield* Deferred.make<void>();
              scheduleWork.set(id, { stop, finished });
              return yield* Effect.gen(function* () {
                const admission = yield* callback(
                  "scheduleAdmit",
                  scheduledInvocation(invocation),
                ).pipe(Effect.mapError(() => new StorageError()));
                if (admission !== "run") return { status: admission };
                const response = yield* operation.pipe(
                  Effect.provideService(CurrentScheduledExecution, id),
                  Effect.raceFirst(
                    Deferred.await(stop).pipe(Effect.andThen(Effect.fail(new StorageError()))),
                  ),
                );
                return { status: "ran" as const, response };
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    scheduleWork.delete(id);
                  }).pipe(Effect.andThen(Deferred.succeed(finished, undefined)), Effect.asVoid),
                ),
              );
            }),
          settled: (run) =>
            callback("scheduleSettled", {
              runId: run.id,
              outcome:
                run.status === "succeeded"
                  ? "completed"
                  : run.status === "expired"
                    ? "expired"
                    : run.status === "interrupted"
                      ? "interrupted"
                      : run.status === "cancelled"
                        ? "cancelled"
                        : "failed",
              answered: run.failure === "McpToolError",
              reason: run.failure,
            }).pipe(
              Effect.asVoid,
              Effect.mapError(() => new StorageError()),
            ),
        };
        const engine = yield* createPluginEngine({
          database,
          secret: Redacted.make(config.secret),
          webhookCallbackPath: (app, subscription) => `/hooks/v1/plugins/${app}/${subscription}`,
          webhookOrigin: () =>
            callback("webhookOrigin", {}).pipe(Effect.map((origin) => origin ?? undefined)),
          git: repositories,
          markdown: markdownRefusals,
          hooks: {
            ...accountAdapter.hooks,
            beforeResourceWrite,
            appRemoving: (app) =>
              Effect.gen(function* () {
                const request = yield* CurrentPluginRequest;
                if (request && request.context.caller !== config.owner)
                  yield* check({ ...request.context, operation: "remove", plugin: app }).pipe(
                    Effect.orDie,
                  );
                // Keep the app's ID and namespace available until the Host scrubs its history.
                yield* callback("scrubRemovedWorkspacePlugin", { plugin: app }).pipe(
                  Effect.mapError(() => new StorageError()),
                );
                yield* accountAdapter.hooks.appRemoving(app);
              }),
            scheduleConfigured: ({ app, name, enabled }) =>
              Effect.gen(function* () {
                const enabler = yield* CurrentScheduleEnabler;
                if (!enabler) return yield* new StorageError();
                return yield* engineHomeTransaction(sql, async (database, stores) => {
                  const settings = await stores.findPersonalSettings(database);
                  if (!settings) throw new StorageError();
                  await stores.configurePluginSchedule(
                    database,
                    settings.ownerId,
                    enabler,
                    app,
                    name,
                    enabled,
                  );
                }).pipe(Effect.mapError(() => new StorageError()));
              }),
            workflowContextResolved: (app, context, run) =>
              accountAdapter
                .recheckLinks(app, Redacted.value(context.accounts))
                .pipe(
                  Effect.andThen(
                    standing(app, undefined, run, userAccountIds(Redacted.value(context.accounts))),
                  ),
                ),
          },
          blobs,
          runtime,
          workflows: {
            ...local.workflows,
            start: (run) =>
              Deferred.await(ready).pipe(
                Effect.flatMap((engine) => engine[WorkflowHost].get(run)),
                Effect.flatMap(({ app }) =>
                  standing(app, undefined, run).pipe(
                    Effect.mapError((error) =>
                      Schema.is(WorkflowFailure)(error)
                        ? error
                        : new WorkflowFailure({ reason: "credentials", retryable: false }),
                    ),
                  ),
                ),
                Effect.andThen(local.workflows.start(run)),
              ),
            terminate: (run) =>
              Effect.flatMap(CurrentPluginRequest, (request) =>
                request && request.context.caller !== config.owner && request.plugin
                  ? check({
                      ...request.context,
                      operation: request.operation,
                      plugin: request.plugin,
                    }).pipe(
                      Effect.mapError(
                        () => new WorkflowFailure({ reason: "unavailable", retryable: false }),
                      ),
                    )
                  : Effect.void,
              ).pipe(Effect.andThen(local.workflows.terminate(run))),
          },
          registry: memoryRegistry(),
          cache: { durable: local.declarations },
          background: (work) =>
            Effect.flatMap(CurrentPluginRequest, (request) => {
              const target =
                request?.context.caller === config.owner && request.operation !== "webhook"
                  ? hostScope
                  : backgroundScope;
              return request?.connected || !target
                ? Effect.succeed(false)
                : Effect.forkIn(
                    work.pipe(Effect.provideService(CurrentPluginRequest, undefined)),
                    target,
                  ).pipe(Effect.as(true));
            }),
          oauth,
          events: {
            sender: httpEventSender(egress),
            // No Opensteer surface subscribes to plugin events yet.
            authorize: () => Effect.fail(new EventAccessRevoked()),
          },
        });
        yield* Effect.forkScoped(backgroundResourceChanges(database, changed));
        yield* Deferred.succeed(ready, engine);
        phase("recovery");
        yield* engine[RepositoryHost].recover;
        // Reconcile retained source metadata of migrated versions without loading plugin code.
        // Until a version is known, its page reads fall back to the engine's own detail.
        yield* Effect.forkScoped(
          unknownEnginePageDeclarations(sql).pipe(
            Effect.flatMap((pending) =>
              Effect.forEach(
                pending,
                ({ id, deployment }) =>
                  engine.apps
                    .source({ app: AppId.make(id), owner, version: VersionId.make(deployment) })
                    .pipe(
                      Effect.flatMap(({ files }) =>
                        sql.withTransaction(
                          engineHomeTransaction(sql, (database, { PluginStore }) =>
                            new PluginStore(database).settlePageDeclaration(
                              id,
                              deployment,
                              files.some((file) => file.path === "ui/index.html"),
                            ),
                          ),
                        ),
                      ),
                      Effect.ignore,
                    ),
                { discard: true, concurrency: 4 },
              ),
            ),
            Effect.ignore,
          ),
        );
        yield* Effect.forkScoped(
          engine[RepositoryHost].recover.pipe(
            Effect.catch(() => Effect.void),
            Effect.repeat(Schedule.spaced("10 seconds")),
          ),
        );
        yield* Effect.forkScoped(
          engine[WorkflowHost].reconcile.pipe(
            Effect.catch(() => Effect.void),
            Effect.repeat(Schedule.spaced("5 seconds")),
          ),
        );
        const setAgentWorkStopped = (stopped: boolean) =>
          Effect.gen(function* () {
            if (stopped) {
              const current = backgroundScope;
              backgroundScope = undefined;
              scheduler = undefined;
              if (current) yield* Scope.close(current, Exit.void);
            } else if (!backgroundScope) {
              backgroundScope = yield* Scope.fork(hostScope);
              scheduler = yield* startScheduleWorker(
                engine,
                ({ app }) => standing(app, () => new ScheduleAccessRevoked()),
                { runner: "host", concurrency: 2, pollMilliseconds: 1000 },
                scheduleDispatch,
              ).pipe(Effect.provideService(Scope.Scope, backgroundScope));
            }
            return true;
          });
        yield* setAgentWorkStopped(config.agentWorkStopped ?? false);
        const wakeWebhookSources = Effect.suspend(
          () => scheduler?.wakeWebhookSources ?? Effect.void,
        );
        yield* Effect.forkScoped(deliverEvents(engine));
        phase("catalog");
        const catalog = createCatalog({ egress, feedUrl: config.catalogUrl ?? officialCatalogUrl });
        const readIcon = yield* pluginIconReader({
          catalog: egress,
          // A plugin names its own icon, so the Host reads it only from a public HTTPS address.
          plugin: { policy: httpsOnlyUrlPolicy, client: yield* safeHttpClient(httpsOnlyUrlPolicy) },
        });
        const executions = new Map<
          string,
          {
            view: PluginExecution;
            context: PluginCaller;
            controller: AbortController;
            driving: boolean;
            driverDone: ReturnType<typeof Promise.withResolvers<void>>;
            direct: boolean;
            targets: Map<string, PluginExecutionTarget>;
            reviews: WriteReviews;
            drain?: PromiseWithResolvers<void>;
          }
        >();
        const stoppedExecutions = new Map<string, string>();
        const manager = yield* makeExecutions(
          {
            timeoutMs: config.limits.timeoutMs,
            maxToolCalls: config.limits.maxToolCalls,
            interactionTtlMs: config.limits.interactionTtlMs,
          },
          Effect.void,
          {
            issued: () => {},
            read: () => undefined,
            ended: (id, end) => {
              const record = [...executions.values()].find(
                (record) => record.view.interaction?.requestId === id,
              );
              if (record && end === "expired") {
                record.view = {
                  ...record.view,
                  state: "expired",
                  interaction: null,
                  reason: "Interaction expired",
                };
                report(record.view);
                if (!record.drain) executions.delete(record.view.id);
              }
            },
          },
        );
        const pages = enginePages(engine, local.runtime, blobs, database, accountAdapter);
        return {
          configureOAuth,
          credentialAdapter,
          sql,
          engine,
          owner,
          accountAdapter,
          setAgentWorkStopped,
          scheduleWork,
          wakeWebhookSources,
          catalog,
          readIcon,
          manager,
          executions,
          stoppedExecutions,
          pages,
          blobs,
        };
      }),
    );
    const {
      engine,
      owner,
      accountAdapter,
      catalog,
      readIcon,
      manager,
      executions,
      stoppedExecutions,
      blobs,
    } = composed;
    /** The icons of the catalog as last read, so reading them never reads the feed again. */
    let catalogIcons: readonly unknown[] | undefined;
    const listedCatalog = (listing: Effect.Success<typeof catalog.list>) => {
      if (listing.feed.status === "listed") catalogIcons = listing.apps.map((entry) => entry.icons);
      return listing;
    };
    const startupMs = performance.now() - started;
    /**
     * The version whose source a plugin shows and exports by default: the active one, else the
     * newest. None for a plugin with no version.
     */
    const shownVersion = (plugin: { readonly id: AppId; readonly activeVersion: string | null }) =>
      plugin.activeVersion !== null
        ? Effect.succeed(VersionId.make(plugin.activeVersion))
        : engine.apps
            .versions({ app: plugin.id, owner })
            .pipe(Effect.map((versions) => versions[0]?.id ?? null));
    const authorize = (
      context: PluginCaller,
      operation: string,
      plugin?: string,
      execution?: string,
    ) =>
      callback("authorize", {
        ...context,
        operation,
        ...(plugin === undefined ? {} : { plugin }),
        ...(execution === undefined ? {} : { execution }),
      }).pipe(
        Effect.flatMap((result) =>
          result.allowed
            ? Effect.succeed(result)
            : Effect.fail(
                result.reason === pluginComputerStoppedReason
                  ? new PluginExecutionRefused(
                      "unavailable",
                      pluginComputerStoppedMessage,
                      result.reason,
                    )
                  : new PluginExecutionRefused(
                      "forbidden",
                      result.reason === "plugin-ask"
                        ? pluginAskMessage
                        : "Plugin operation is not authorized",
                      result.reason,
                    ),
              ),
        ),
      );
    const backend = (
      context: PluginCaller,
      execution?: string,
      direct = false,
      providers: EngineHostCallbacks["providers"] = () => callback("providers", context),
      publishedOnly = false,
      targets?: Map<string, PluginExecutionTarget>,
      reviews?: WriteReviews,
    ) =>
      compositeBackend(
        engine,
        accountAdapter,
        owner,
        context,
        {
          authorize: (input) =>
            callback("authorize", {
              ...context,
              ...input,
              ...(execution === undefined ? {} : { execution }),
            }),
          providers,
          call: (input, elicitation) =>
            callback(
              "providerCall",
              {
                ...context,
                ...input,
                ...(execution === undefined ? {} : { execution }),
              },
              elicitation,
            ),
        },
        direct,
        publishedOnly,
        targets && ((target) => targets.set(JSON.stringify(target), target)),
        reviews,
      );
    const update = (
      record: { view: PluginExecution; drain?: PromiseWithResolvers<void>; scopeDrained?: boolean },
      value: Partial<PluginExecution>,
    ) => {
      record.view = { ...record.view, ...value };
      if (!["running", "waiting", "answered", "completed"].includes(record.view.state))
        delete record.view.result;
      if (record.scopeDrained && !["running", "waiting", "answered"].includes(record.view.state)) {
        stoppedExecutions.set(record.view.id, record.view.caller);
        record.view.drained = true;
      }
      report(record.view);
      if (
        (!record.drain || record.view.drained) &&
        !["running", "waiting", "answered"].includes(record.view.state)
      )
        executions.delete(record.view.id);
      return record.view;
    };
    const completed = (
      record: {
        view: PluginExecution;
        direct: boolean;
        targets: Map<string, PluginExecutionTarget>;
        reviews: WriteReviews;
      },
      result: McpExecutionResult,
      catalog: ReturnType<typeof backend>,
    ) =>
      Effect.gen(function* () {
        if (
          (result.status === "completed" &&
            result.execution.toolCalls.some(({ outcome }) => outcome === "interrupted")) ||
          (result.status === "unavailable" && ["lost", "ended", "answered"].includes(result.reason))
        )
          return update(record, { state: "interrupted", interaction: null });
        if (result.status === "unavailable" && result.reason === "expired")
          return update(record, { state: "expired", interaction: null });
        // Unknown stays unknown for every caller: a direct call (one tool or a batch) that reached
        // a server or device tool whose answer was lost ends interrupted, never completed, and
        // nothing repeats it. A refusal the Host knows (Off, offline, outside the grant) is an
        // answer and stays one; a program reads either as data and decides for itself.
        const unknown = record.direct ? directOutcomeUnknown(result) : undefined;
        const pending = result.status === "approval-required" || result.status === "input-required";
        const presented =
          record.direct && !pending
            ? projectDirectPluginTools(result, catalog.blockedNamespace)
            : result;
        const sizeLimit = pending
          ? interactionBytes
          : z.object({ hostPresentation: z.literal("mcp") }).safeParse(presented).success
            ? directMcpResultBytes
            : executionResultBytes;
        if (jsonBytes(presented) > sizeLimit) {
          if (pending)
            yield* manager.discard(
              record.view.caller,
              Schema.decodeUnknownSync(InteractionId)(result.requestId),
            );
          return update(record, {
            state: pending ? "failed" : "interrupted",
            interaction: null,
            reason: pluginResultTooLarge,
          });
        }
        const answer = operations.execute.output.shape.result.parse(
          JSON.parse(JSON.stringify(presented)),
        );
        const token =
          result.status === "input-required"
            ? result.elicitation._meta?.["opensteer/review"]
            : null;
        const review = typeof token === "string" ? record.reviews.pending.get(token) : undefined;
        const interaction = pending ? JSON.parse(JSON.stringify(result)) : null;
        if (review) {
          interaction.status = "approval-required";
          interaction.invocation = {
            app: review.target.plugin,
            version: review.target.version,
            tool: review.target.tool,
            input: review.input,
          };
        }
        const settled = update(record, {
          review,
          state: pending ? "waiting" : unknown ? "interrupted" : "completed",
          targets: [...record.targets.values()],
          interaction,
          result: answer,
          ...(unknown ? { reason: unknown } : {}),
        });
        // An interrupted execution keeps no result; the caller that made this call alone still
        // reads which of its calls lost its answer.
        return unknown ? { ...settled, result: answer } : settled;
      });
    const reconcileEnginePage = (app: AppId, version: VersionId) =>
      Effect.gen(function* () {
        const pending = yield* unknownEnginePageDeclarations(composed.sql, app, version);
        if (pending.length === 0) return;
        const source = yield* engine.apps.source({ app, version, owner });
        yield* composed.sql.withTransaction(
          engineHomeTransaction(composed.sql, (database, { PluginStore }) =>
            new PluginStore(database).settlePageDeclaration(
              app,
              version,
              source.files.some((file) => file.path === "ui/index.html"),
            ),
          ),
        );
      }).pipe(Effect.ignore);
    const publishTools = (app: AppId) =>
      Effect.gen(function* () {
        const accounts = yield* accountAdapter.accounts(app);
        yield* engine.tools.index({ app, accounts });
      }).pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
    const savedAccounts = Effect.gen(function* () {
      const accounts = yield* engine.accounts.list({ owner });
      if (!accounts.length) return [];
      // Stored checks only. Opening Settings never invokes a plugin or contacts a provider.
      const health = yield* engine.accounts.listHealth({ owner, links: [] });
      const identities = new Map(
        health.map(({ account, info }) => [
          account,
          info?.email || info?.username || info?.displayName,
        ]),
      );
      return accounts.map((account) => {
        const identity = identities.get(account.id);
        return identity ? { ...account, identity } : account;
      });
    });
    const perform = (
      operation: PluginOperation,
      raw: unknown,
      context: PluginCaller,
      signal: AbortSignal,
    ): Effect.Effect<unknown, Error, Scope.Scope> => {
      const fields = z
        .object({
          pluginId: z.string().optional(),
          plugin: z.string().optional(),
          execution: z.string().optional(),
          executionId: z.string().optional(),
          publication: z
            .object({ commit: z.object({ pluginId: z.string(), nextVersion: z.number() }) })
            .optional(),
        })
        .parse(raw);
      // An install of a plugin's next version is a change to that plugin, authorized and checked
      // again before the write as one; a first version names no plugin yet.
      const plugin =
        fields.pluginId ??
        fields.plugin ??
        (fields.publication && fields.publication.commit.nextVersion > 1
          ? fields.publication.commit.pluginId
          : undefined);
      const change =
        operation === "resourcesUpdate"
          ? operations.resourcesUpdate.input.parse(raw).change
          : undefined;
      const stop =
        change?.action === "workflow.stop" ||
        change?.action === "webhook.remove" ||
        (change?.action === "schedule.configure" && !change.enabled);
      const authorityOperation = stop ? "resourcesStop" : operation;
      return Effect.gen(function* () {
        if (operation === "agentWork") {
          if (context.caller !== config.owner)
            return yield* Effect.fail(
              new PluginServiceError("forbidden", "Plugin operation is not authorized"),
            );
          return yield* composed.setAgentWorkStopped(operations.agentWork.input.parse(raw).stopped);
        }
        const id = fields.executionId;
        const permission = yield* authorize(
          context,
          authorityOperation,
          plugin,
          fields.execution ?? (id?.startsWith("owner:") ? id : undefined),
        );
        switch (operation) {
          case "health":
            return { pid: process.pid, rss: process.memoryUsage().rss, startupMs };
          case "catalogList": {
            const listing = listedCatalog(yield* catalog.list);
            const input = operations.catalogList.input.parse(raw);
            // An unread feed has no pages: a cursor from before it failed cannot continue.
            if (listing.feed.status !== "listed")
              return { items: [], cursor: null, feed: { status: listing.feed.status } };
            return { ...catalogPage(listing.apps, input), feed: { status: "listed" } };
          }
          case "catalogDetail": {
            const input = operations.catalogDetail.input.parse(raw);
            const entry = listedCatalog(yield* catalog.list).apps.find(
              (entry) => entry.id === input.id,
            );
            if (!entry)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Catalog entry not found"),
              );
            return entry;
          }
          case "icons": {
            const { refs } = operations.icons.input.parse(raw);
            const installed = yield* engine.apps.list({ owner });
            const sources = pluginIconSources(
              refs,
              installed.map((app) => app.requirements.icons),
              "plugin",
            );
            if (sources.size < new Set(refs).size) {
              if (catalogIcons === undefined) listedCatalog(yield* catalog.list);
              pluginIconSources(refs, catalogIcons ?? [], "catalog", sources);
            }
            return { icons: yield* readPluginIcons(readIcon, sources) };
          }
          case "list": {
            const permission = yield* callback("authorize", { ...context, operation: "list" });
            return (yield* engine.apps.list({ owner }))
              .filter((app) => permission.grants?.[app.id] !== "off")
              .map((app) => ({ ...app, slug: pluginNamespace(app.slug) }));
          }
          case "installed": {
            const input = operations.installed.input.parse(raw);
            const ids = input.plugins?.filter(Schema.is(AppId));
            if (ids?.length === 0) return [];
            const installed = yield* Effect.forEach(
              yield* engine.apps.list({ owner, ...(ids ? { ids } : {}) }),
              (plugin) =>
                Effect.gen(function* () {
                  const metadata = yield* accountAdapter.metadata(plugin);
                  const versions = input.versions
                    ? yield* engine.apps.versions({ app: plugin.id, owner })
                    : undefined;
                  return {
                    plugin: { ...plugin, slug: pluginNamespace(plugin.slug) },
                    ...metadata,
                    ...(versions
                      ? {
                          versions: versions
                            .slice(0, pluginDetailPreview.versions)
                            .map(({ id, createdAt }) => ({
                              id,
                              createdAt: createdAt.toISOString(),
                            })),
                          versionCount: versions.length,
                        }
                      : {}),
                  };
                }),
            );
            if (!installed.some((row) => row.links.length)) return installed;
            const names = new Map((yield* savedAccounts).map((a) => [String(a.id), a]));
            return installed.map((row) => ({
              ...row,
              links: row.links.map((link) => {
                const account = names.get(link.account);
                if (!account) return link;
                return {
                  ...link,
                  label: account.label.slice(0, 240),
                  ...("identity" in account && account.identity
                    ? { identity: account.identity.slice(0, 240) }
                    : {}),
                  ...(account.description
                    ? { description: account.description.slice(0, 500) }
                    : {}),
                };
              }),
            }));
          }
          case "scheduleApprovals": {
            const input = operations.scheduleApprovals.input.parse(raw);
            const page = yield* scheduledRunPage(composed.sql, {
              app: input.plugin,
              owner,
              limit: pluginScheduleApprovalsPageMax,
              pending: true,
              ...(input.cursor ? { cursor: input.cursor } : {}),
            });
            return { ...page, next: page.next ?? null };
          }
          case "install": {
            const input = operations.install.input.parse(raw);
            void stores.load();
            const installed = yield* accountAdapter.once(
              input.key,
              "plugin",
              Effect.gen(function* () {
                let files: Schema.Schema.Type<typeof SourceFiles>;
                let origin: AppCopyOrigin | undefined;
                let name: string | undefined;
                let warnings: string[] | undefined;
                // The plugin the Host reserved: an engine app that has this ID takes the new
                // version, and otherwise the app is made under it.
                const id = AppId.make(input.publication.commit.pluginId);
                const app = yield* engine.apps.get({ app: id, owner }).pipe(
                  Effect.map(() => id),
                  Effect.catchTag("AppNotFound", () => Effect.succeed(undefined)),
                );
                if (input.kind === "files") {
                  if (!Schema.is(SourceFiles)(input.files))
                    return {
                      status: "build-error" as const,
                      error: {
                        code: "invalid-source",
                        message:
                          "Plugin source requires unique relative paths and index.ts. Code must be UTF-8 text; binary files belong under ui/public/.",
                      },
                    };
                  files = Schema.decodeUnknownSync(SourceFiles)(input.files);
                  name = input.name;
                } else if (input.kind === "catalog") {
                  const prepared = yield* catalog.prepare({ entry: input.id });
                  files = prepared.files;
                  origin = prepared.origin;
                  name = prepared.name;
                } else if (input.kind === "mcp") {
                  files = (yield* catalog.custom({ ...input, kind: "mcp" })).files;
                  name = input.name;
                } else if (input.kind === "graphql") {
                  files = (yield* graphqlAppSource({
                    name: input.name,
                    url: input.url,
                    methods: {},
                  })).files;
                  name = input.name;
                } else {
                  // The client checks resolved names at connect time; a literal address skips that.
                  const url = parseDestination(input.url, defaultUrlPolicy);
                  if (!url)
                    return yield* Effect.fail(
                      new PluginServiceError("invalid", disallowedOpenapiAddress),
                    );
                  const client = yield* safeHttpClient(defaultUrlPolicy);
                  const sourceError = (message: string) => ({
                    status: "build-error" as const,
                    error: { code: "invalid-openapi", message },
                  });
                  const fetched = yield* client.get(url).pipe(Effect.result);
                  const document = `The OpenAPI document at ${url.origin}`;
                  if (Result.isFailure(fetched))
                    return sourceError(
                      fetched.failure.cause instanceof DestinationRefused
                        ? disallowedOpenapiAddress
                        : `${document} could not be fetched.`,
                    );
                  const response = fetched.success;
                  if (response.status < 200 || response.status >= 300)
                    return sourceError(
                      `${document} could not be fetched (HTTP ${response.status}).`,
                    );
                  const body = yield* response.json.pipe(Effect.result);
                  if (Result.isFailure(body))
                    return sourceError(
                      body.failure.cause instanceof SyntaxError
                        ? `The document at ${url.origin} is not an OpenAPI document.`
                        : `${document} could not be read.`,
                    );
                  const imported = yield* openapiImport(input.name, url, body.success, signal);
                  if ("error" in imported) return sourceError(imported.error);
                  files = imported.files;
                  warnings = imported.warnings;
                  name = input.name;
                }
                if (app === undefined && slugify(name ?? "Plugin") === "opensteer")
                  return yield* Effect.fail(
                    new PluginServiceError("invalid", "The plugin name opensteer is reserved"),
                  );
                const validSkills = yield* packagedSkills(files).pipe(Effect.result);
                if (Result.isFailure(validSkills))
                  return {
                    status: "build-error" as const,
                    error: { code: "invalid-skills", message: validSkills.failure.message },
                  };
                // A catalog install keeps where it came from: the document's address and SHA-256.
                const deployNamed = (created: string) =>
                  Effect.gen(function* () {
                    return origin === undefined
                      ? yield* app === undefined
                          ? engine.apps.deployAs({ owner, id, name: created, files })
                          : engine.apps.deploy({ owner, app, files })
                      : yield* engine.apps
                          .copyAs({
                            owner,
                            id,
                            name: created,
                            from: { files, origin, activation: "deploy" },
                          })
                          .pipe(
                            Effect.flatMap(deployedCopy),
                            Effect.flatMap((copied) =>
                              engine.apps
                                .version({ app: copied.id, owner, version: copied.activeVersion })
                                .pipe(
                                  Effect.map(
                                    ({ id, code, owner, sourceCommit, build, createdAt }) => ({
                                      app: copied,
                                      version: { id, code, owner, sourceCommit, build, createdAt },
                                    }),
                                  ),
                                ),
                            ),
                          );
                  });
                // A new plugin's address is chosen, never refused (`freeAppName`). The engine's own
                // uniqueness is the guard: an install that lost a race for it takes the next one.
                const deployed =
                  app !== undefined
                    ? deployNamed(name ?? "Plugin")
                    : Effect.gen(function* () {
                        const taken = yield* engineAppAddresses(composed.sql, owner).pipe(
                          Effect.mapError(() => new StorageError()),
                        );
                        return yield* deployNamed(
                          freeAppName(name ?? "Plugin", new Set(taken.map(({ slug }) => slug))),
                        );
                      }).pipe(
                        Effect.retry({
                          while: (error) =>
                            error._tag === "AppNameTaken" || error._tag === "AppSlugTaken",
                          times: 5,
                        }),
                      );
                // Whoever installs it is its author, recorded when it becomes active.
                return yield* deployed.pipe(
                  Effect.provideService(
                    InstallAuthor,
                    input.kind === "catalog" ? "catalog" : "agent",
                  ),
                  Effect.provideService(PublishSandbox, input.publication),
                  Effect.provideService(
                    SandboxPage,
                    files.some((file) => file.path === "ui/index.html"),
                  ),
                  Effect.map((result) => ({
                    status: "installed" as const,
                    plugin: result.app,
                    version: result.version,
                    origin: input.kind,
                    ...(warnings ? { warnings } : {}),
                  })),
                  Effect.catchTags({
                    VersionBuildFailed: (error) =>
                      Effect.succeed({ status: "build-error" as const, error }),
                    BuildMemoryExceeded: (error) =>
                      Effect.succeed({ status: "build-error" as const, error }),
                  }),
                );
              }),
              (receipt) => Effect.try(() => operations.install.output.parse(receipt.result)),
              input.kind,
            );
            const result = operations.install.output.parse(JSON.parse(JSON.stringify(installed)));
            if (result.status === "installed") {
              const app = AppId.make(result.plugin.id);
              yield* reconcileEnginePage(app, VersionId.make(result.version.id));
              yield* publishTools(app);
            }
            return result.status === "installed"
              ? {
                  ...result,
                  plugin: { ...result.plugin, slug: pluginNamespace(result.plugin.slug) },
                }
              : result;
          }
          case "detail": {
            const app = AppId.make(operations.detail.input.parse(raw).plugin);
            const plugin = yield* engine.apps.get({ app, owner });
            const selected = yield* accountAdapter.accounts(app).pipe(Effect.option);
            const read = <A, E>(effect: Effect.Effect<A, E>) =>
              effect.pipe(Effect.catch(() => Effect.succeed(null)));
            const versions = yield* engine.apps.versions({ app, owner });
            const shown = yield* shownVersion(plugin);
            const { files } =
              shown === null
                ? { files: [] }
                : yield* engine.apps.source({ app: plugin.id, owner, version: shown });
            const notices = files.find((file) => file.path === openapiNoticesFile);
            const warnings =
              notices &&
              "content" in notices &&
              z
                .preprocess((value) => {
                  try {
                    return JSON.parse(String(value)) as unknown;
                  } catch {
                    return null;
                  }
                }, openapiNotices)
                .safeParse(notices.content).data;
            return detailPreview({
              ...(warnings && warnings.length ? { importWarnings: warnings } : {}),
              plugin: { ...plugin, slug: pluginNamespace(plugin.slug) },
              ...(yield* accountAdapter.metadata(plugin)),
              versions,
              schedules: Option.isSome(selected)
                ? ((yield* read(
                    engine.schedules.definitions({
                      app,
                      owner,
                      actor: owner,
                      accounts: selected.value,
                    }),
                  )) ?? [])
                : [],
              webhooks: yield* engine.webhooks.list({ app }),
              workflows: Option.isSome(selected)
                ? yield* read(engine.apps.workflows.list({ app, accounts: selected.value }))
                : null,
              tools: Option.isSome(selected)
                ? yield* read(engine.tools.index({ app, accounts: selected.value }))
                : null,
              skills: Option.isSome(selected)
                ? yield* read(engine.skills.list({ app, accounts: selected.value }))
                : null,
              hasPage: files.some((file) => file.path === "ui/index.html"),
            });
          }
          case "detailSection": {
            const input = operations.detailSection.input.parse(raw);
            const app = AppId.make(input.plugin);
            const plugin = yield* engine.apps.get({ app, owner });
            const accounts =
              input.section === "versions" ? undefined : yield* accountAdapter.accounts(app);
            return detailSection(
              {
                plugin,
                tools:
                  input.section === "tools" ? yield* engine.tools.index({ app, accounts }) : null,
                skills:
                  input.section === "skills" ? yield* engine.skills.list({ app, accounts }) : null,
                versions:
                  input.section === "versions" ? yield* engine.apps.versions({ app, owner }) : [],
              },
              input.section,
              input.cursor,
            );
          }
          case "export": {
            const input = operations.export.input.parse(raw);
            const app = AppId.make(input.plugin);
            const version =
              input.version === undefined
                ? yield* shownVersion(yield* engine.apps.get({ app, owner }))
                : VersionId.make(input.version);
            const source = yield* engine.apps.source({
              app,
              owner,
              ...(version === null ? {} : { version }),
            });
            const size = source.files.reduce(
              (total, file) =>
                total +
                ("object" in file
                  ? file.size
                  : Buffer.byteLength(file.content, "encoding" in file ? "base64" : "utf8")),
              0,
            );
            if (size > 24 * 1024 * 1024)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Plugin source exceeds the 24 MiB export limit"),
              );
            return yield* Effect.forEach(source.files, (file) =>
              "object" in file
                ? blobs.get(publicFileKey(source.code, file.object)).pipe(
                    Effect.flatMap((found) =>
                      Option.isSome(found) && found.value.length === file.size
                        ? Effect.succeed(found.value)
                        : Effect.fail(
                            new PluginServiceError(
                              "invalid",
                              "Plugin asset is unavailable; export cannot preserve all source files",
                            ),
                          ),
                    ),
                    Effect.map((bytes) => ({
                      path: file.path,
                      content: Buffer.from(bytes).toString("base64"),
                      encoding: "base64" as const,
                    })),
                  )
                : Effect.succeed(file),
            );
          }
          case "versions":
            return yield* engine.apps.versions({
              app: AppId.make(operations.versions.input.parse(raw).plugin),
              owner,
            });
          case "activate": {
            const input = operations.activate.input.parse(raw);
            void stores.load();
            const app = AppId.make(input.plugin);
            const activated = yield* engine.apps
              .activate({
                app,
                version: VersionId.make(input.version),
                owner,
              })
              .pipe(
                Effect.provideService(ActivateSandbox, { expectedVersion: input.expectedVersion }),
              );
            yield* reconcileEnginePage(app, VersionId.make(input.version));
            yield* publishTools(app);
            return activated;
          }
          case "remove":
            return yield* engine.apps.remove({
              app: AppId.make(operations.remove.input.parse(raw).plugin),
              owner,
            });
          case "accounts": {
            return yield* savedAccounts;
          }
          case "updateAccount": {
            const input = operations.updateAccount.input.parse(raw);
            return yield* engine.accounts.update({
              owner,
              account: Schema.decodeUnknownSync(AccountId)(input.account),
              ...(input.label === undefined ? {} : { label: input.label }),
              ...(input.description === undefined
                ? {}
                : { description: input.description || null }),
            });
          }
          case "createApiKeyAccount": {
            const input = operations.createApiKeyAccount.input.parse(raw);
            return yield* accountAdapter.once(
              input.key,
              "account",
              engine.managedAccounts.add({
                owner,
                provider: ProviderId.make(input.provider),
                method: input.method,
                fields: Redacted.make(input.fields),
                ...(input.label === undefined ? {} : { label: input.label }),
              }),
              (receipt) =>
                Effect.try(() => operations.createApiKeyAccount.output.parse(receipt.result)),
            );
          }
          case "removeAccount":
            return yield* accountAdapter.removeAccount(
              Schema.decodeUnknownSync(AccountId)(
                operations.removeAccount.input.parse(raw).account,
              ),
            );
          case "reviewAccountLink":
            return yield* accountAdapter.review(operations.reviewAccountLink.input.parse(raw));
          case "linkAccount": {
            const input = operations.linkAccount.input.parse(raw);
            const result = yield* accountAdapter.link(input);
            yield* publishTools(AppId.make(input.plugin));
            yield* composed.wakeWebhookSources;
            return result;
          }
          case "unlinkAccount":
            const input = operations.unlinkAccount.input.parse(raw);
            yield* accountAdapter.unlink(input);
            yield* publishTools(AppId.make(input.plugin));
            yield* composed.wakeWebhookSources;
            return null;
          case "pinOAuth":
            return yield* accountAdapter.pinConnection(operations.pinOAuth.input.parse(raw));
          case "prepareOAuth":
            return yield* accountAdapter.prepare(operations.prepareOAuth.input.parse(raw));
          case "oauthMethods": {
            const input = operations.oauthMethods.input.parse(raw);
            yield* composed.configureOAuth(input.linked);
            const connection = yield* engine.accountConnections.get({
              connection: AccountConnectionId.make(input.connection),
              owner,
            });
            const methods = [];
            let unavailableManagedMethod: OAuthSetupFailed | undefined;
            for (const [method, definition] of Object.entries(
              connection.provider.definition.auth,
            )) {
              if (definition.type !== "oauth2") {
                methods.push({
                  method,
                  oneClick: false,
                  setup: { ...definition, kind: "secrets", scopes: [] },
                });
                continue;
              }
              const managedProvider =
                definition.grant === "client_credentials" ? undefined : definition.managedProvider;
              const setup = yield* engine.accountConnections
                .oauthSetup({
                  connection: connection.id,
                  owner,
                  provider: connection.provider.id,
                  method,
                  redirectUri: input.redirectUri,
                })
                .pipe(
                  Effect.catchTag("OAuthSetupFailed", (error) => {
                    if (managedProvider === undefined || error.reason !== "service_unavailable")
                      return Effect.fail(error);
                    unavailableManagedMethod = error;
                    return Effect.succeed(undefined);
                  }),
                );
              if (setup === undefined) continue;
              const clients =
                setup.grant === "authorization_code" && managedProvider === undefined
                  ? yield* engine.oauthClients.list({ owner, issuer: setup.issuer })
                  : [];
              methods.push({
                method,
                oneClick: setup.firstParty !== undefined,
                setup: { ...setup, kind: "oauth2", clients },
              });
            }
            if (methods.length === 0 && unavailableManagedMethod)
              return yield* unavailableManagedMethod;
            return methods;
          }
          case "startOAuth": {
            const input = operations.startOAuth.input.parse(raw);
            const configuration = yield* composed.configureOAuth(input.linked);
            if (oauthReviewDigest(configuration) !== input.configurationDigest)
              return yield* Effect.fail(
                new PluginServiceError(
                  "consent-changed",
                  "OAuth client configuration changed since review",
                ),
              );
            yield* accountAdapter.reviewedConnection(input.connection, input.consent);
            const result = yield* engine.accountConnections
              .startOAuth({
                connection: AccountConnectionId.make(input.connection),
                owner,
                method: input.method,
                redirectUri: input.redirectUri,
                ...(input.client
                  ? { client: Schema.decodeUnknownSync(OAuthClientChoice)(input.client) }
                  : {}),
              })
              .pipe(
                // The person can act on this one: the service needs their own app's secret.
                Effect.catchIf(
                  (error) =>
                    Schema.is(OAuthSetupFailed)(error) && error.reason === "client_secret_required",
                  () =>
                    Effect.fail(
                      new PluginServiceError(
                        "invalid",
                        "This service signs in without PKCE, so it needs your own OAuth app with its client secret. Create an app in the service's developer settings with this callback, then enter its client ID and client secret.",
                        "OAuthSetupFailed",
                      ),
                    ),
                ),
              );
            if (result.status !== "redirect" || result.brokerAttemptId) return result;
            const rows = yield* engineOAuthAttempt(composed.sql, input.connection);
            const row = rows[0];
            if (!row)
              return yield* Effect.fail(
                new PluginServiceError("engine", "OAuth preparation is unavailable"),
              );
            const decrypted = yield* composed.credentialAdapter.decrypt(
              OAuthAttemptId.make(row.id),
              Redacted.make(row.encrypted),
            );
            const attempt = yield* Schema.decodeUnknownEffect(OAuthAttemptRecord)(
              Redacted.value(decrypted),
            );
            if (!("server" in attempt))
              return yield* Effect.fail(
                new PluginServiceError("engine", "OAuth relay is unavailable"),
              );
            const connection = yield* engine.accountConnections.get({
              connection: AccountConnectionId.make(input.connection),
              owner,
            });
            const method = connection.provider.definition.auth[input.method];
            const separator = method?.type === "oauth2" ? (method.scopeSeparator ?? " ") : " ";
            return {
              ...result,
              relay: {
                clientId: attempt.client.client_id,
                issuer: attempt.server.issuer_derived ? null : attempt.server.issuer,
                authorizationEndpoint: attempt.server.authorization_endpoint,
                authorizationResponseIssuerParameterSupported:
                  attempt.server.authorization_response_iss_parameter_supported ?? false,
                usesPkce: new URL(result.authorizationUrl).searchParams.has("code_challenge"),
                scopeSeparator: separator,
              },
              scopes: (new URL(result.authorizationUrl).searchParams.get("scope") ?? "")
                .split(separator)
                .filter(Boolean),
            };
          }
          case "completeOAuth": {
            const input = operations.completeOAuth.input.parse(raw);
            const connection = AccountConnectionId.make(input.connection);
            return input.attemptId
              ? yield* engine.managedAccounts.completeBrokeredOAuth({
                  connection,
                  owner,
                  attemptId: input.attemptId,
                })
              : yield* engine.accountConnections.completeOAuth({
                  connection,
                  owner,
                  callbackUrl: Redacted.make(input.callbackUrl ?? ""),
                });
          }
          case "cancelOAuth":
            return yield* engine.accountConnections.cancel({
              connection: AccountConnectionId.make(
                operations.cancelOAuth.input.parse(raw).connection,
              ),
              owner,
            });
          case "oauthStatus":
            return yield* engine.accountConnections.get({
              connection: AccountConnectionId.make(
                operations.oauthStatus.input.parse(raw).connection,
              ),
              owner,
            });
          case "saveOAuthApp": {
            const input = operations.saveOAuthApp.input.parse(raw);
            return yield* accountAdapter.once(
              input.key,
              "oauth-client",
              engine.oauthClients.register(
                Schema.decodeUnknownSync(OAuthClientInputs.register)({ ...input, owner }),
              ),
              (receipt) => Effect.try(() => operations.saveOAuthApp.output.parse(receipt.result)),
            );
          }
          case "removeOAuthApp":
            return yield* engine.oauthClients.remove({
              client: OAuthClientId.make(operations.removeOAuthApp.input.parse(raw).client),
              owner,
            });
          case "resolveTools":
          case "search":
          case "describe": {
            // This response's inventory, which the backend marks each blocked app and tool from.
            const providers = yield* Effect.cached(callback("providers", context));
            const discovery = backend(
              context,
              undefined,
              false,
              () => providers,
              permission.connected,
            );
            if (operation === "resolveTools")
              return yield* resolveCatalogTools(
                // A call is about one operation: each tool of a local provider carries its own
                // reason here, its app's when it has none, where a listing says the app's once.
                backend(
                  context,
                  undefined,
                  false,
                  () => Effect.map(providers, (listed) => listed.map(eachToolSaysWhy)),
                  permission.connected,
                ),
                operations.resolveTools.input.parse(raw).paths,
              );
            const result =
              operation === "search"
                ? yield* searchCatalog(discovery, Schema.decodeUnknownSync(SearchInput)(raw))
                : yield* describeCatalog(discovery, operations.describe.input.parse(raw));
            return result;
          }
          case "skills":
            return yield* skills(
              Schema.decodeUnknownSync(SkillsInput)(raw),
              backend(context, undefined, false, undefined, permission.connected),
            );
          case "skillFiles": {
            const app = AppId.make(operations.skillFiles.input.parse(raw).plugin);
            const plugin = yield* engine.apps.get({ app, owner });
            if (!plugin.activeVersion)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Plugin is not deployed"),
              );
            const source = yield* engine.apps.source({
              app,
              owner,
              version: plugin.activeVersion,
            });
            const skills = yield* packagedSkills(source.files);
            const files = skills.flatMap((skill) =>
              skill.files.map((file) => ({
                path: `${skill.name}/${file.path}`,
                content: file.content,
              })),
            );
            return {
              plugin: app,
              slug: pluginNamespace(plugin.slug),
              version: plugin.activeVersion,
              hasPage: source.files.some((file) => file.path === "ui/index.html"),
              files,
            };
          }
          case "call":
          case "execute": {
            const executionId =
              operation === "call"
                ? operations.call.input.parse(raw).executionId
                : operations.execute.input.parse(raw).executionId;
            const id = executionId ?? randomUUID();
            if (stoppedExecutions.has(id) || executions.has(id))
              return yield* Effect.fail(
                new PluginExecutionRefused("invalid", "Execution already stopped or running"),
              );
            const controller = new AbortController();
            const drain = executionId ? Promise.withResolvers<void>() : undefined;
            let managerStarted = false;
            const record = {
              view: {
                id,
                caller: context.caller,
                state: "running" as const,
                interaction: null,
              } as PluginExecution,
              context,
              controller,
              driving: true,
              driverDone: Promise.withResolvers<void>(),
              direct: operation === "call",
              targets: new Map<string, PluginExecutionTarget>(),
              reviews: {
                pending: new Map(),
                namespaces: new Map(),
                ...(operation === "call"
                  ? { approved: operations.call.input.parse(raw).reviewed }
                  : {}),
              } as WriteReviews,
              scopeDrained: false,
              ...(drain ? { drain } : {}),
            };
            if (drain)
              void drain.promise.then(() => {
                record.scopeDrained = true;
                if (["running", "waiting", "answered"].includes(record.view.state)) return;
                update(record, { drained: true });
              });
            executions.set(id, record);
            report(record.view);
            const abort = () => controller.abort();
            signal.addEventListener("abort", abort, { once: true });
            try {
              const program =
                operation === "call"
                  ? callTools(operations.call.input.parse(raw))
                  : executeProgram(operations.execute.input.parse(raw).code);
              const catalog = backend(
                context,
                id,
                record.direct,
                undefined,
                false,
                record.targets,
                record.reviews,
              );
              const result = yield* Effect.tryPromise({
                try: () =>
                  run(
                    manager
                      .execute(
                        context.caller,
                        catalog,
                        program,
                        "result",
                        // The backend already obtained consent for this exact write, even for
                        // tools without a plugin-defined approval policy.
                        "client",
                        drain
                          ? {
                              id,
                              onAdmitted: () => {
                                managerStarted = true;
                              },
                              onDrained: drain.resolve,
                            }
                          : undefined,
                      )
                      .pipe(
                        Effect.provideService(CurrentPluginRequest, {
                          context,
                          operation: "call",
                          execution: id,
                          ...(permission.connected ? { connected: true as const } : {}),
                        }),
                      ),
                    controller.signal,
                  ),
                catch: (error) =>
                  error instanceof Error ? error : new Error("Plugin execution failed"),
              }).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    controller.abort();
                    update(record, { state: "cancelled", interaction: null });
                  }),
                ),
                Effect.tapError(() =>
                  Effect.sync(() => {
                    update(record, {
                      state: controller.signal.aborted ? "cancelled" : "failed",
                      interaction: null,
                    });
                  }),
                ),
              );
              return yield* completed(record, result, catalog);
            } finally {
              if (!managerStarted) drain?.resolve();
              record.driving = false;
              record.driverDone.resolve();
              signal.removeEventListener("abort", abort);
            }
          }
          case "resultAccess": {
            const { targets } = operations.resultAccess.input.parse(raw);
            for (const target of targets) {
              const permission = yield* callback("authorize", {
                ...context,
                operation: "resultAccess",
                plugin: target.plugin,
                version: target.version,
                tool: target.tool,
                userAccounts: target.userAccounts,
                write: target.write,
              });
              if (!permission.allowed) return false;
              if (isLocalProviderId(target.plugin)) {
                const providers = yield* callback("providers", context);
                if (
                  !providers.some(
                    ({ id, version, blocked, tools }) =>
                      id === target.plugin &&
                      version === target.version &&
                      !blocked &&
                      (!target.tool ||
                        tools.some(
                          (tool) =>
                            tool.name === target.tool && (tool.readOnly !== true) === target.write,
                        )),
                  )
                )
                  return false;
              } else {
                const app = AppId.make(target.plugin);
                if ((yield* engine.apps.get({ app, owner })).activeVersion !== target.version)
                  return false;
                if (
                  accountSelectionDigest(
                    yield* accountAdapter.accounts(
                      app,
                      undefined,
                      permission.accountAccess?.[app],
                      target.write,
                      target.tool,
                    ),
                  ) !== target.accountSelection
                )
                  return false;
              }
            }
            return true;
          }
          case "executions":
            return [...executions.values()]
              .filter((record) => record.context.caller === context.caller)
              .map((record) => record.view);
          case "answer":
          case "resume":
          case "cancel": {
            const input =
              operation === "answer"
                ? operations.answer.input.parse(raw)
                : operations.resume.input.parse(raw);
            if (
              operation === "cancel" &&
              input.execution.startsWith("schedule:") &&
              (context.caller === config.owner || context.caller === input.execution)
            ) {
              const pending = composed.scheduleWork.get(input.execution);
              if (pending) {
                yield* Deferred.succeed(pending.stop, undefined);
                yield* Deferred.await(pending.finished);
              }
              return {
                id: input.execution,
                caller: context.caller,
                state: "cancelled",
                interaction: null,
                drained: true,
              };
            }
            const record = executions.get(input.execution);
            if (!record && operation === "cancel") {
              const prior = stoppedExecutions.get(input.execution);
              if (!prior || prior === context.caller) {
                stoppedExecutions.set(input.execution, context.caller);
                return {
                  id: input.execution,
                  caller: context.caller,
                  state: "cancelled",
                  interaction: null,
                  drained: true,
                };
              }
            }
            if (
              !record ||
              record.context.caller !== context.caller ||
              record.context.mode !== context.mode
            )
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Execution is unavailable to this caller"),
              );
            if (operation === "cancel") {
              record.controller.abort();
              yield* Effect.promise(() => record.driverDone.promise);
              if (record.drain) {
                yield* manager.drain(context.caller, record.view.id);
                yield* Effect.promise(() => record.drain!.promise);
                stoppedExecutions.set(record.view.id, context.caller);
                executions.delete(record.view.id);
                return {
                  id: record.view.id,
                  caller: context.caller,
                  state: "cancelled",
                  interaction: null,
                  drained: true,
                };
              }
              if (record.view.interaction)
                yield* manager.discard(
                  context.caller,
                  Schema.decodeUnknownSync(InteractionId)(record.view.interaction.requestId),
                );
              return update(record, { state: "cancelled", interaction: null });
            }
            if (record.driving)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Execution already has a driver"),
              );
            const interaction = record.view.interaction;
            if (!interaction)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Execution has no open interaction"),
              );
            const requestId = Schema.decodeUnknownSync(InteractionId)(interaction.requestId);
            const pending = yield* manager.pendingInteraction(context.caller, requestId);
            const targets = [...record.targets.values()];
            if (pending?.status === "approval-required") {
              const call = pending.invocation;
              targets.push({
                plugin: call.app,
                tool: call.tool,
                version: call.version,
                write: call.kind !== "query",
                userAccounts: Object.values(invocationAccounts(call).user ?? {}).flat(),
              });
            }
            for (const { plugin, version, tool, write, userAccounts } of targets) {
              const access = yield* callback("authorize", {
                ...context,
                execution: record.view.id,
                operation,
                plugin,
                version,
                tool,
                write,
                userAccounts,
              });
              if (!access.allowed) {
                yield* manager.discard(context.caller, requestId);
                return update(record, {
                  state: "cancelled",
                  interaction: null,
                  reason:
                    access.reason === "plugin-ask"
                      ? pluginAskMessage
                      : "Plugin access changed while the call was waiting.",
                });
              }
            }
            if (pending)
              yield* backend(context, record.view.id, record.direct).authorizeElicitation(
                pending.status === "approval-required"
                  ? { app: pending.invocation.app, tool: pending.invocation.tool }
                  : pending.tool,
              );
            if (operation === "answer") {
              const answered = yield* manager.answerInBrowser(
                context.caller,
                requestId,
                Schema.decodeUnknownSync(ElicitationResponse)(
                  operations.answer.input.parse(raw).response,
                ),
              );
              return answered.status === "answered"
                ? update(record, { state: "answered" })
                : update(record, { state: "expired", interaction: null });
            }
            const response = yield* manager.browserAnswer(context.caller, requestId, 0);
            if (!response)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "The interaction has not been answered"),
              );
            record.driving = true;
            record.driverDone = Promise.withResolvers<void>();
            const abort = () => record.controller.abort();
            signal.addEventListener("abort", abort, { once: true });
            try {
              const catalog = backend(
                context,
                record.view.id,
                record.direct,
                undefined,
                false,
                record.targets,
                record.reviews,
              );
              return yield* completed(
                record,
                yield* Effect.tryPromise({
                  try: () =>
                    run(
                      manager
                        .resume(context.caller, catalog, {
                          requestId,
                          response,
                        })
                        .pipe(
                          Effect.provideService(CurrentPluginRequest, {
                            context,
                            operation: "resume",
                            execution: record.view.id,
                            ...(permission.connected ? { connected: true as const } : {}),
                          }),
                        ),
                      record.controller.signal,
                    ),
                  catch: (error) =>
                    error instanceof Error ? error : new Error("Plugin resume failed"),
                }),
                catalog,
              );
            } finally {
              record.driving = false;
              record.driverDone.resolve();
              signal.removeEventListener("abort", abort);
            }
          }
          case "resourcesRead": {
            const input = operations.resourcesRead.input.parse(raw);
            const app = AppId.make(input.pluginId);
            const accountAccess = permission.accountAccess?.[app];
            yield* engine.apps.get({ app, owner });
            // Definitions come once, with the first page; later pages carry history alone.
            const definitions = (operation: "workflows.list" | "schedules.definitions") =>
              input.cursor
                ? Effect.succeed({})
                : permission.connected
                  ? Effect.succeed({ definitions: null })
                  : manage({ operation, input: { app }, accountAccess }).pipe(
                      Effect.map((value) => ({ definitions: agentDefinitions(value) })),
                      Effect.catch(() => Effect.succeed({ definitions: null })),
                    );
            const cursor = input.cursor ? { cursor: input.cursor } : {};
            if (input.resource === "workflows") {
              const page = yield* workflowRunPage(composed.sql, { app, limit: 10, ...cursor });
              return {
                items: yield* Effect.forEach(page.runs, (run) =>
                  Effect.gen(function* () {
                    if (
                      permission.connected ||
                      !input.outputs ||
                      permission.grants?.[app] === "off" ||
                      (run.status !== "complete" && run.status !== "errored")
                    )
                      return agentWorkflowRun(run);
                    const target = {
                      app,
                      run: Schema.decodeUnknownSync(WorkflowTarget.fields.run)(run.id),
                    };
                    if (accountAccess) {
                      // The pinned version decides which accounts were user accounts. A
                      // later plugin update must not reclassify an old run's output.
                      const pinned = yield* engine.apps.workflowRuns
                        .pinned({ ...target, owner })
                        .pipe(Effect.option);
                      if (
                        Option.isNone(pinned) ||
                        Object.values(pinned.value.accounts.user ?? {})
                          .flat()
                          .some((id) => !accountAccess.some((row) => row.accountId === id))
                      )
                        return agentWorkflowRun(run);
                    }
                    return agentWorkflowRun(
                      previewOutput(yield* engine.apps.workflowRuns.get(target)),
                    );
                  }),
                ),
                ...(page.next ? { next: page.next } : {}),
                ...(yield* definitions("workflows.list")),
              };
            }
            // Connected callers and tasks under selected grants can identify the
            // resource they manage without learning linked accounts or owner IDs.
            const shared = permission.connected || permission.visible !== undefined;
            if (input.resource === "webhooks") {
              const webhooks = yield* engine.webhooks.list({ app });
              return shared ? webhooks.map(sharedWebhook) : webhooks;
            }
            const page = yield* scheduledRunPage(composed.sql, {
              app,
              owner,
              limit: 20,
              ...cursor,
            });
            const schedules = input.cursor
              ? undefined
              : yield* engine.schedules.list({ app, owner });
            return {
              ...(yield* definitions("schedules.definitions")),
              ...(schedules
                ? {
                    schedules: shared
                      ? schedules.map(
                          ({
                            id,
                            name,
                            enabled,
                            timing,
                            nextAt,
                            activeRun,
                            accountRequired,
                            reconnectAccount,
                          }) => ({
                            id,
                            name,
                            enabled,
                            timing,
                            nextAt,
                            activeRun,
                            accountRequired,
                            needsReconnect: !!reconnectAccount,
                          }),
                        )
                      : schedules,
                  }
                : {}),
              runs: page.runs.map((run) => agentScheduledRun(run, shared)),
              ...(page.next ? { next: page.next } : {}),
            };
          }
          case "resourcesUpdate": {
            const parsed = operations.resourcesUpdate.input.parse(raw);
            const app = parsed.pluginId;
            const input = parsed.change;
            switch (input.action) {
              case "schedule.configure":
                return yield* Effect.fail(
                  new PluginServiceError(
                    "invalid",
                    "Configure schedules through plugins.schedule.configure.",
                  ),
                );
              case "schedule.run":
                return yield* accountAdapter.committed(
                  parsed.key,
                  "schedule-run",
                  manage({
                    operation: "schedules.runNow",
                    input: { app, name: input.schedule, copy: input.scheduleId },
                  }),
                );
              case "workflow.start":
                return yield* manage({
                  operation: "workflowRuns.start",
                  accountAccess: permission.accountAccess?.[app],
                  input: {
                    app,
                    workflow: input.workflow,
                    input: input.input,
                    key: createHash("sha256")
                      .update(JSON.stringify([pluginCallerSubject(context.caller), app, input.key]))
                      .digest("hex"),
                  },
                });
              case "workflow.stop":
                return yield* manage({
                  operation: "workflowRuns.stop",
                  input: { app, run: input.runId },
                });
              case "webhook.remove":
                return yield* manage({
                  operation: "webhooks.remove",
                  input: { app, subscription: input.webhookId },
                });
            }
          }
          case "manage":
            return yield* manage(operations.manage.input.parse(raw));
          case "page":
            return yield* composed.pages(raw);
          case "webhook": {
            const input = operations.webhook.input.parse(raw);
            const incoming = HttpServerRequest.fromWeb(
              new Request(input.request.url, {
                method: input.request.method,
                headers: input.request.headers,
                ...(input.request.method === "GET" || input.request.method === "HEAD"
                  ? {}
                  : { body: Buffer.from(input.request.body, "base64") }),
              }),
            );
            const response = yield* webhookCallback(engine).pipe(
              Effect.provideService(HttpServerRequest.HttpServerRequest, incoming),
              Effect.provideService(HttpRouter.RouteContext, {
                route: HttpRouter.route("*", "*", HttpServerResponse.empty()),
                params: { appId: input.plugin, subscriptionId: input.subscription },
              }),
            );
            return HttpServerResponse.toWeb(response);
          }
        }
      }).pipe(
        Effect.provideService(CurrentActor, owner),
        Effect.provideService(CurrentPluginRequest, {
          context,
          operation: authorityOperation,
          ...(plugin === undefined ? {} : { plugin }),
        }),
      );
    };
    const manage = (
      input: z.infer<typeof operations.manage.input>,
    ): Effect.Effect<unknown, Error> => {
      const { accountAccess } = input;
      const write = input.operation === "workflowRuns.start";
      const data = {
        ...input.input,
        owner,
        ...(input.input.actor === undefined && input.input.scope !== "user"
          ? {}
          : { actor: owner }),
      };
      const decode = <S extends Schema.Top>(schema: S) => Schema.decodeUnknownEffect(schema)(data);
      const linked = <I extends { app: AppId; version?: VersionId | undefined }, A, E>(
        schema: Schema.Codec<I, unknown>,
        fn: (
          input: I & { accounts: Schema.Schema.Type<typeof AppAccounts> },
        ) => Effect.Effect<A, E>,
      ) =>
        decode(schema).pipe(
          Effect.flatMap((input) =>
            accountAdapter
              .accounts(input.app, input.version, accountAccess, write)
              .pipe(Effect.flatMap((accounts) => fn({ ...input, accounts }))),
          ),
        );
      switch (input.operation) {
        case "schedules.definitions":
          return linked(ScheduleInputs.definitions, (data) =>
            engine.schedules.definitions({ ...data, actor: owner }),
          );
        case "schedules.list":
          return decode(ScheduleInputs.list).pipe(Effect.flatMap(engine.schedules.list));
        case "schedules.configure": {
          const enabler = scheduleSubject.safeParse(input.input.enabler);
          if (!enabler.success)
            return Effect.fail(new PluginServiceError("invalid", "Schedule enabler is required."));
          return accountAdapter.committed(
            typeof input.input.key === "string" ? input.input.key : undefined,
            "schedule-configuration",
            Effect.gen(function* () {
              const app = AppId.make(String(input.input.app));
              const saved = (yield* engine.schedules.list({ app, owner })).find(
                (schedule) =>
                  schedule.name === input.input.name &&
                  (schedule.actor === null || schedule.actor === owner),
              );
              if (saved)
                return yield* engine.schedules.update({
                  app,
                  name: saved.name,
                  copy: saved.id,
                  owner,
                  enabled: input.input.enabled === true,
                });
              const definitions = yield* engine.schedules.definitions({
                app,
                actor: owner,
                accounts: yield* accountAdapter.scheduleAccounts(app, String(input.input.name)),
              });
              const declaration = definitions.find(
                (schedule) => schedule.name === input.input.name,
              );
              if (!declaration)
                return yield* Effect.fail(
                  new PluginServiceError("invalid", "Plugin does not declare this schedule"),
                );
              return yield* Schema.decodeUnknownEffect(ScheduleInputs.configure)({
                ...data,
                ...(declaration.scope === "app" ? {} : { actor: owner }),
              }).pipe(Effect.flatMap(engine.schedules.configure));
            }).pipe(
              Effect.provideService(CurrentScheduleEnabler, enabler.data as AuthoritySubject),
            ),
          );
        }
        case "schedules.runNow":
          return decode(ScheduleInputs.runNow).pipe(Effect.flatMap(engine.schedules.runNow));
        case "schedules.runs":
          return scheduledRunPage(composed.sql, {
            app: String(input.input.app),
            owner,
            limit: z.coerce.number().int().min(1).max(100).catch(50).parse(input.input.limit),
            pending: input.input.pending === true,
          }).pipe(Effect.map((page) => page.runs));
        case "schedules.approval":
          return decode(ScheduleInputs.approval).pipe(Effect.flatMap(engine.schedules.approval));
        case "workflows.list":
          return linked(WorkflowApp, engine.apps.workflows.list);
        case "workflowRuns.start":
          return linked(StartWorkflow, engine.apps.workflowRuns.start);
        case "workflowRuns.list":
          return Effect.gen(function* () {
            const app = AppId.make(String(input.input.app));
            yield* engine.apps.get({ app, owner });
            const page = yield* workflowRunPage(composed.sql, input.input);
            return {
              items: yield* Effect.forEach(page.runs, (run) =>
                engine.apps.workflowRuns
                  .get({ app, run: Schema.decodeUnknownSync(WorkflowTarget.fields.run)(run.id) })
                  .pipe(
                    Effect.map((run) =>
                      run.status === "complete" ? { ...run, output: null } : run,
                    ),
                  ),
              ),
              ...(page.next ? { next: page.next } : {}),
            };
          });
        case "workflowRuns.get":
          return decode(WorkflowTarget).pipe(Effect.flatMap(engine.apps.workflowRuns.get));
        case "workflowRuns.stop":
          return decode(WorkflowTarget).pipe(Effect.flatMap(engine.apps.workflowRuns.terminate));
        case "webhooks.remove":
          return decode(WebhookTarget).pipe(Effect.flatMap(engine.webhooks.remove));
        case "webhooks.confirmRemoval":
          return decode(WebhookTarget).pipe(Effect.flatMap(engine.webhooks.confirmRemoval));
        case "webhookSetup.read":
          return decode(WebhookTarget).pipe(
            Effect.flatMap(engine.webhookSetup.read),
            Effect.flatMap(Schema.encodeEffect(WebhookSetupView)),
          );
        case "webhookSetup.complete":
          return decode(CompleteWebhookSetup).pipe(
            Effect.flatMap(engine.webhookSetup.complete),
            Effect.tap(() => composed.wakeWebhookSources),
          );
      }
    };
    return {
      startupMs,
      close,
      setIdle: stores.setIdle,
      request: (
        operation: PluginOperation,
        input: unknown,
        context: PluginCaller,
        signal: AbortSignal,
      ) => run(perform(operation, input, context, signal), signal),
      pages: composed.pages,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A local provider as a call to one of its tools reads it: every tool with its own reason. */
function eachToolSaysWhy(provider: PluginHostProvider): PluginHostProvider {
  if (!provider.blocked) return provider;
  const { blocked, ...rest } = provider;
  return {
    ...rest,
    toolBlockers: Object.fromEntries(
      provider.tools.map(({ name }) => [name, provider.toolBlockers?.[name] ?? blocked]),
    ),
  };
}
