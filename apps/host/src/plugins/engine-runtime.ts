import type { AuthoritySubject, ScheduledPluginInvocation } from "@opensteer/database";
import { companyFromElsewhere, SharedCompany } from "@opensteer/database/company";
import {
  scheduledExecutionId,
  workflowStarterRefusedMessage,
} from "@opensteer/database/plugin-execution";
import {
  engineHomeTransaction,
  HomeCommits,
  HomeCompany,
  homeStoreLoader,
  HomeStoreLoader,
} from "./engine-home-transaction.js";
import type { PersonalCommit } from "@opensteer/database/personal-mutation";
import {
  pluginDetailPreview,
  pluginScheduleApprovalsPageMax,
  type PluginResourceCategory,
} from "@opensteer/protocol/plugins";
import { mayList, pluginAskMessage } from "./plugin-decision.js";
import { CurrentPluginRequest } from "./engine-authority.js";
import {
  engineHomeCall,
  engineHomeControls,
  homeInvocation,
  type EngineHomeOptions,
} from "./engine-home-calls.js";
import { toolRuntime, requirePermission } from "./tool-runtime.js";
import {
  agentDefinitions,
  sharedWebhook,
  agentScheduledRun,
  agentWorkflowRun,
  detailPreview,
  skillsPage,
  previewOutput,
} from "./engine-detail.js";
import {
  accountName,
  engineDeploymentOfBuild,
  isUnnamedAccount,
  unknownEnginePageDeclarations,
  backgroundResourceChanges,
  engineOAuthAttempt,
  scheduledRunPage,
  workflowRunPage,
  engineAppAddresses,
} from "./engine-storage.js";
import { pluginNamespace, slugify } from "./provider-names.js";
import { holdEngineDirectory } from "./engine-ownership.js";
import { folderSkills } from "apps/skills";
import { oauthReviewDigest } from "./oauth-review.js";
import { pluginSignIn } from "./sign-in-services.js";
import { readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  Clock,
  Option,
  Result,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Redacted,
  Scope,
  Schema,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  createPluginEngine,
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
  OAuthCompletionFailed,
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
  AccountRequired,
  defaultToolListingPolicy,
  makeDeclarationCache,
  isWorkflowHeld,
  workflowHeld,
  type PluginEngine,
  type ToolListOptions,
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
  watchOpenWork,
} from "@opensteer/plugin-engine-sdk/scheduling";
import { generateCustomApp } from "@opensteer/plugin-engine-catalog";
import { graphqlAppSource } from "@opensteer/plugin-engine-app-templates";
import {
  DestinationRefused,
  safeHttpClient,
  type OwnAddress,
} from "@opensteer/plugin-engine-utils/safe-fetch";
import {
  disallowedOpenapiAddress,
  openapiImport,
  openapiNotices,
  openapiNoticesFile,
} from "./openapi-import.js";
import {
  defaultUrlPolicy,
  HttpOrigin,
  parseDestination,
} from "@opensteer/plugin-engine-utils/url-policy";
import { skills, SkillsInput } from "@opensteer/plugin-engine-mcp";
import {
  engineAccounts,
  freeAppName,
  InstallAuthor,
  KeepsAccounts,
  PublishSandbox,
  ActivateSandbox,
  SandboxPage,
  migrateEngineProduct,
  renewConsents,
} from "./engine-accounts.js";
import { enginePages } from "./engine-pages.js";
import {
  operations,
  scheduleSubject,
  callbackOperations,
  homeHeldReason,
  pluginComputerStoppedMessage,
  pluginComputerStoppedReason,
  type EngineCompany,
  PluginServiceError,
  pluginServerUnreachable,
  PluginBrokerError,
  pluginCallerSubject,
  type EngineInit,
  type PluginCaller,
  type PluginExecution,
  type PluginOperation,
  type PluginCallback,
} from "./engine-protocol.js";
import { homeAddress, isThisComputer } from "./own-address.js";
import { z } from "zod";
import { WorkflowFailure, type ElicitationHandler, type HostContext } from "apps/contracts";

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
  let company: EngineCompany;
  let leadsHome: ReturnType<typeof homeAddress>;
  const inForce = new SharedCompany();
  /** The Host says it anew with each change (`PluginService.companyChanged`). */
  const hearOfCompany = (said: EngineCompany) => {
    company = said;
    leadsHome = homeAddress(said.home, config.selfOrigin?.origin);
    inForce.set(companyFromElsewhere(said.inForce));
  };
  hearOfCompany(config.company);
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
        Effect.provideService(HomeCompany, inForce),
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
  /** What the rules say now of listing this version's tools; who wrote it counts. */
  const listingRules = (app: string, version: string) =>
    callback("authorize", {
      caller: config.owner,
      mode: "automatic",
      operation: "prepareTools",
      plugin: app,
      version,
    });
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
                  yield* renewConsents(sql);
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
        // Where nothing of a company's leads, asked at every connection it has the Host make.
        const ownAddress: OwnAddress = (address) =>
          leadsHome(address) || (!company.development && isThisComputer(address));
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
          privateOrigins: (app) => company.origins[app],
          ownAddress,
          ...(config.npmRegistry === undefined ? {} : { npmRegistry: config.npmRegistry }),
          ...(config.selfOrigin === undefined ? {} : { selfOrigin: config.selfOrigin }),
        });
        const listings = makeDeclarationCache();
        /** What a plugin's listings were made from was replaced: they are gone, and the Home knows. */
        const replaced = (app: string, at: number) => {
          if (listings.outdated(app, at)) return;
          listings.changed(app, at);
          Effect.runFork(Effect.ignore(callback("toolsDropped", { plugin: app, at })));
        };
        const followCache = (app: string) =>
          Effect.map(local.declarations.changed(app), (at) => {
            if (at !== undefined) replaced(app, at);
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
          company: () => inForce.current !== null,
          diagnose: phase,
          purgeAccountData: (plugins) =>
            Effect.forEach(
              plugins,
              ({ id }) => local.purgeCache(id).pipe(Effect.andThen(followCache(id))),
              { discard: true },
            ).pipe(Effect.andThen(callback("purgeAccountData", { plugins })), Effect.asVoid),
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
                operation:
                  request?.operation === "prepareTools"
                    ? request.operation
                    : request
                      ? "resolve"
                      : "background",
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
        let configurationRequest = 0;
        const configureOAuth = (linked: boolean) =>
          Effect.gen(function* () {
            const request = ++configurationRequest;
            const configuration = yield* callback("oauthConfiguration", { linked });
            // A slow answer from before activation must not replace the client list another
            // caller is using to check a renewal. A confirmed empty list still removes clients.
            if (configuration.clientsUnavailable || request !== configurationRequest)
              return yield* Effect.fail(
                new PluginServiceError("engine", "OAuth configuration is unavailable"),
              );
            oauthConfiguration = configuration;
            return configuration;
          });
        // One lookup checks every missing client. Share it briefly so a removed service
        // does not poll Account on every use. An empty list during startup can retry at once.
        const loadClients = configureOAuth(true).pipe(Effect.isSuccess);
        const recheckClients = yield* Effect.cachedWithTTL(loadClients, (exit) =>
          Exit.isSuccess(exit) && exit.value ? "30 seconds" : 0,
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
            loadClients: () => (oauthConfiguration.clients.length ? recheckClients : loadClients),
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
            const person =
              request?.context.caller === config.owner && request.operation !== "webhook";
            const { allowed, because, reason } = yield* callback("authorize", {
              caller: config.owner,
              mode: "automatic",
              operation: person ? "personWorkflow" : "background",
              plugin,
              ...(run ? { workflowRun: run } : {}),
              ...(scheduledExecution ? { scheduledExecution } : {}),
              ...(userAccounts ? { userAccounts, write } : {}),
              ...(tool ? { tool } : {}),
              ...(version ? { version } : {}),
            });
            if (allowed) return;
            // A run waits before its step, and an occurrence stays due.
            if (reason === homeHeldReason) return yield* Effect.fail(workflowHeld());
            if (refusal) return yield* Effect.fail(refusal());
            // Its next step waits, too, until the stop has ended the run. Only a start by the person
            // is refused, and says why.
            if (reason === pluginComputerStoppedReason)
              return yield* Effect.fail(
                person && run === undefined
                  ? new PluginServiceError(
                      "unavailable",
                      pluginComputerStoppedMessage,
                      pluginComputerStoppedReason,
                    )
                  : workflowHeld(pluginComputerStoppedMessage),
              );
            if (because)
              return yield* Effect.fail(
                new WorkflowFailure({ reason: "approval", retryable: false, message: because }),
              );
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
        const following = new Set<string>();
        /** A run may have replaced what its plugin had cached, or do so just after it answered. */
        const followRun = (app: string) =>
          Effect.gen(function* () {
            yield* followCache(app);
            if (following.has(app)) return;
            following.add(app);
            yield* Effect.sleep("10 seconds");
            following.delete(app);
            yield* followCache(app);
          }).pipe(Effect.forkIn(hostScope), Effect.asVoid);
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
            return yield* work.pipe(Effect.ensuring(followRun(input.app)));
          });
        /**
         * The Home lists a plugin's tools by itself, with accounts it chose a moment ago. A rule
         * saved since then counts.
         */
        const inspect = (input: Parameters<typeof nativeRuntime.inspect>[0]) =>
          Effect.gen(function* () {
            const request = yield* CurrentPluginRequest;
            if (request?.operation === "prepareTools") {
              const refused = () => new RuntimeProtocolFailed({ reason: "unrecognized" });
              const version = yield* engineDeploymentOfBuild(sql, input.app, input.build).pipe(
                Effect.mapError(refused),
              );
              if (!version) return yield* refused();
              const permission = yield* listingRules(input.app, version).pipe(
                Effect.mapError(refused),
              );
              const accounts = Redacted.value(input.accounts);
              const used = {
                user: userAccountIds(accounts),
                app: Object.values(accounts.app).flat().length > 0,
              };
              if (!permission.allowed || !mayList(permission, input.app, used))
                return yield* refused();
            }
            return yield* nativeRuntime.inspect(input);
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
          inspect,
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
                    // A run saved while agents were being stopped ends here: it must not start
                    // by itself once they go on.
                    Effect.tapError((error) =>
                      isWorkflowHeld(error) && error.message === pluginComputerStoppedMessage
                        ? Deferred.await(ready).pipe(
                            Effect.flatMap((engine) =>
                              engine.apps.workflowRuns.terminate({ app: AppId.make(app), run }),
                            ),
                            Effect.provideService(CurrentPluginRequest, undefined),
                            Effect.ignore,
                          )
                        : Effect.void,
                    ),
                    Effect.mapError((error) =>
                      isWorkflowHeld(error)
                        ? // It stays queued, and is started by the next look at queued runs.
                          new WorkflowFailure({ reason: "engine", retryable: true })
                        : Schema.is(WorkflowFailure)(error)
                          ? error
                          : new WorkflowFailure({ reason: "credentials", retryable: false }),
                    ),
                  ),
                ),
                Effect.andThen(local.workflows.start(run)),
              ),
            terminate: (run, options) =>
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
              ).pipe(Effect.andThen(local.workflows.terminate(run, options))),
          },
          registry: memoryRegistry(),
          cache: {
            durable: local.declarations,
            memory: { ...listings, changed: replaced },
          },
          background: (work) =>
            Effect.flatMap(CurrentPluginRequest, (request) => {
              const target =
                request?.context.caller === config.owner && request.operation !== "webhook"
                  ? hostScope
                  : backgroundScope;
              return request?.connected || !target
                ? Effect.succeed(false)
                : Effect.forkIn(
                    work.pipe(
                      Effect.provideService(
                        CurrentPluginRequest,
                        // The Home's own listing goes on as what it is once nobody waits for it.
                        request?.operation === "prepareTools" ? request : undefined,
                      ),
                    ),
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
        // An app is saved before its repository is made.
        yield* Effect.forkScoped(
          watchOpenWork(database.reactivity, {
            tables: ["apps"],
            look: engine[RepositoryHost].recover,
            failure: "App repository recovery failed",
            every: "10 seconds",
          }),
        );
        // workerd runs a workflow, and can end one without the engine hearing of it.
        yield* Effect.forkScoped(
          watchOpenWork(database.reactivity, {
            tables: ["workflowRuns"],
            look: engine[WorkflowHost].reconcile,
            failure: "Workflow reconciliation failed",
            every: "5 seconds",
          }),
        );
        const setAgentWorkStopped = (stopped: boolean) =>
          Effect.gen(function* () {
            if (stopped) {
              const current = backgroundScope;
              backgroundScope = undefined;
              scheduler = undefined;
              if (current) yield* Scope.close(current, Exit.void);
              // A step at work can't be called back, so its run stays open and the Stop unconfirmed
              // until it ends. Its next step waits, and whoever stops asks again and ends it then.
              const open = yield* sql<{ id: string }>`
                select id from plugin_engine_workflow_runs
                where status in ('queued', 'running')`;
              yield* Effect.forEach(
                open,
                ({ id }) =>
                  engine[WorkflowHost].endIdle(
                    Schema.decodeUnknownSync(WorkflowTarget.fields.run)(id),
                  ),
                { concurrency: 4, discard: true },
              );
            } else if (!backgroundScope) {
              backgroundScope = yield* Scope.fork(hostScope);
              scheduler = yield* startScheduleWorker(
                engine,
                database.reactivity,
                ({ app }) => standing(app, () => new ScheduleAccessRevoked()),
                { runner: "host", concurrency: 2, pollMilliseconds: 1000 },
                scheduleDispatch,
              ).pipe(
                Effect.provideService(Scope.Scope, backgroundScope),
                // The person's request may resume this. What it does from then on is not theirs.
                Effect.provideService(CurrentPluginRequest, undefined),
              );
            } else {
              yield* database.reactivity.write(["schedules"], Effect.void);
            }
            return true;
          });
        yield* setAgentWorkStopped(config.agentWorkStopped ?? false);
        const wakeWebhookSources = Effect.suspend(
          () => scheduler?.wakeWebhookSources ?? Effect.void,
        );
        yield* Effect.forkScoped(deliverEvents(engine, database.reactivity));
        const pages = enginePages(engine, local.runtime, blobs, database, accountAdapter);
        return {
          ownAddress,
          configureOAuth,
          credentialAdapter,
          sql,
          engine,
          owner,
          accountAdapter,
          setAgentWorkStopped,
          scheduleWork,
          wakeWebhookSources,
          egress,
          pages,
          blobs,
        };
      }),
    );
    const { engine, owner, accountAdapter, blobs } = composed;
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
    const tools = await run(
      toolRuntime(
        config.limits,
        report,
        run,
        (input) => callback("authorize", input),
        (context) => callback("providers", context),
        (input, elicit) => callback("providerCall", input, elicit),
        { engine, accounts: accountAdapter, owner },
      ),
    );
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
    /**
     * Has the plugin's tools listed for every account they are listed for, or for these alone, unless
     * a listing of the last day is there. Whether one is now; where a required account is missing
     * there is nothing to list.
     */
    const publishTools = (app: AppId, given?: readonly string[]) =>
      Effect.gen(function* () {
        const { activeVersion: version } = yield* engine.apps.get({ app, owner });
        if (version === null) return false;
        const permission = yield* listingRules(app, version);
        if (given && !mayList(permission, app, { user: given, app: false })) return false;
        const accounts = yield* accountAdapter.accounts(
          app,
          version,
          given?.map((accountId) => ({ accountId, access: "read" as const })) ??
            permission.listedAccounts?.[app] ??
            permission.accountAccess?.[app],
        );
        const newerThan = (yield* Clock.currentTimeMillis) - defaultToolListingPolicy.renewMillis;
        const list = (options: ToolListOptions) =>
          engine.tools.list({ app, version, accounts, limit: 1 }, options);
        yield* list({ refreshStale: false, newerThan }).pipe(Effect.timeoutOption("5 seconds"));
        yield* list({ storedOnly: true });
        return true;
      }).pipe(
        Effect.provideService(CurrentPluginRequest, {
          context: { caller: config.owner, mode: "automatic" },
          operation: "prepareTools",
          plugin: app,
        }),
        Effect.catch((error) =>
          Effect.succeed(
            Schema.is(AccountRequired)(error) ||
              (error instanceof PluginServiceError && error.code === "forbidden"),
          ),
        ),
      );
    /** Ends what would keep an app, or these accounts of it, from being removed. */
    const stopWork = (app: AppId, accounts?: readonly string[]) =>
      Effect.gen(function* () {
        if (!accounts)
          for (const schedule of yield* engine.schedules.list({ app, owner }))
            if (schedule.enabled)
              yield* engine.schedules
                .update({ app, owner, name: schedule.name, copy: schedule.id, enabled: false })
                .pipe(Effect.provideService(CurrentScheduleEnabler, { kind: "person" }));
        for (const webhook of yield* engine.webhooks.list({ app })) {
          if (webhook.status === "stopped") continue;
          if (accounts && !accounts.includes(webhook.sourceAccount)) continue;
          const target = { app, subscription: webhook.id };
          // It is taken off at the service where that still works, and given up here either way.
          if ((yield* engine.webhooks.remove(target)).status === "disabled")
            yield* engine.webhooks.confirmRemoval(target);
        }
        let cursor: typeof WorkflowTarget.Type.run | undefined;
        do {
          const page = yield* engine.apps.workflowRuns.list({
            app,
            ...(cursor ? { cursor } : {}),
          });
          for (const run of page.items)
            if (!["complete", "errored", "terminated"].includes(run.status))
              yield* engine.apps.workflowRuns.terminate({ app, run: run.id });
          cursor = page.next;
        } while (cursor);
      });
    const savedAccounts = Effect.gen(function* () {
      const listed = yield* engine.accounts.list({ owner });
      if (!listed.length) return [];
      // The company's own are nobody's to look at, link or change.
      const provided = new Set((yield* accountAdapter.provided()).map(({ account }) => account));
      const accounts = provided.size ? listed.filter(({ id }) => !provided.has(id)) : listed;
      // Stored checks only. Opening Settings never invokes a plugin or contacts a provider.
      const health = yield* engine.accounts.listHealth({ owner, links: [] });
      const identities = new Map(
        health.map(({ account, info }) => [
          account,
          info?.email || info?.username || info?.displayName,
        ]),
      );
      const providers = accounts.some(({ label }) => isUnnamedAccount(label))
        ? new Map(
            (yield* engine.apps.list({ owner })).flatMap(({ requirements }) =>
              Object.values(requirements.accounts).map(
                ({ definition, provider }) => [String(provider), definition.name] as const,
              ),
            ),
          )
        : undefined;
      return accounts.map((account) => {
        const identity = identities.get(account.id);
        const service = providers?.get(account.provider);
        const label = accountName({ label: account.label, identity, service });
        return { ...account, label, ...(identity ? { identity } : {}) };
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
        if (operation === "company" || operation === "provideAccounts") {
          if (context.caller !== config.owner)
            return yield* Effect.fail(
              new PluginServiceError("forbidden", "Plugin operation is not authorized"),
            );
          if (operation === "company") {
            hearOfCompany(operations.company.input.parse(raw));
            return null;
          }
          const input = operations.provideAccounts.input.parse(raw);
          const app = AppId.make(input.plugin);
          const gone = yield* accountAdapter.providedBeside(app, Object.keys(input.accounts));
          if (gone.length) yield* stopWork(app, gone);
          const result = yield* accountAdapter.provideAccounts(app, input.accounts);
          yield* publishTools(app);
          yield* composed.wakeWebhookSources;
          return result;
        }
        const id = fields.executionId;
        const execution = fields.execution ?? (id?.startsWith("owner:") ? id : undefined);
        const permission = yield* callback("authorize", {
          ...context,
          operation: authorityOperation,
          ...(plugin === undefined ? {} : { plugin }),
          ...(execution === undefined ? {} : { execution }),
        }).pipe(requirePermission);
        switch (operation) {
          case "health":
            return { pid: process.pid, rss: process.memoryUsage().rss, startupMs };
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
                  const { readiness, links } = yield* accountAdapter.metadata(plugin);
                  const versions = input.versions
                    ? yield* engine.apps.versions({ app: plugin.id, owner })
                    : undefined;
                  return {
                    plugin: { ...plugin, slug: pluginNamespace(plugin.slug) },
                    readiness,
                    links,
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
                } else if (input.kind === "mcp") {
                  const policy = {
                    ...defaultUrlPolicy,
                    allowedHttpOrigins: (input.privateOrigins ?? []).map((origin) =>
                      HttpOrigin.make(origin),
                    ),
                  };
                  const generated = generateCustomApp(
                    {
                      kind: "mcp",
                      name: input.name,
                      url: input.url,
                      ...(input.bearer ? { bearer: true } : {}),
                    },
                    {
                      egress: input.privateOrigins
                        ? {
                            policy,
                            client: yield* safeHttpClient(policy, undefined, composed.ownAddress),
                          }
                        : composed.egress,
                    },
                  );
                  files = (yield* input.privateOrigins
                    ? generated.pipe(
                        Effect.catchTag("CatalogImportFailed", ({ _tag, code, reason }) =>
                          Effect.fail(
                            new PluginServiceError(
                              "engine",
                              reason,
                              code === "mcp_probe" || code === "mcp_timeout"
                                ? pluginServerUnreachable
                                : _tag,
                            ),
                          ),
                        ),
                      )
                    : generated).files;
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
                const deployNamed = (created: string) =>
                  app === undefined
                    ? engine.apps.deployAs({ owner, id, name: created, files })
                    : engine.apps.deploy({ owner, app, files });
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
                    (input.kind === "files" && input.author) || "agent",
                  ),
                  Effect.provideService(
                    KeepsAccounts,
                    input.kind === "files" && input.keepsAccounts === true,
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
            // What it declares is read by running it, which is not done for one that may not run.
            const selected = permission.codeRefused
              ? Option.none()
              : yield* accountAdapter.accounts(app).pipe(Effect.option);
            const read = <A, E>(effect: Effect.Effect<A, E>) =>
              effect.pipe(Effect.catch(() => Effect.succeed(null)));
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
              skills: Option.isSome(selected)
                ? yield* read(engine.skills.list({ app, accounts: selected.value }))
                : null,
              hasPage: files.some((file) => file.path === "ui/index.html"),
            });
          }
          case "skillsPage": {
            const input = operations.skillsPage.input.parse(raw);
            const app = AppId.make(input.plugin);
            const plugin = yield* engine.apps.get({ app, owner });
            if (permission.codeRefused) return skillsPage({ plugin, skills: { skills: [] } }, "");
            const accounts = yield* accountAdapter.accounts(app);
            return skillsPage(
              { plugin, skills: yield* engine.skills.list({ app, accounts }) },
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
                Effect.provideService(ActivateSandbox, {
                  expectedVersion: input.expectedVersion,
                  publisher: input.publisher,
                }),
              );
            yield* reconcileEnginePage(app, VersionId.make(input.version));
            yield* publishTools(app);
            return activated;
          }
          case "prepareTools": {
            const input = operations.prepareTools.input.parse(raw);
            return yield* Effect.forEach(
              input.accounts,
              (accounts) => publishTools(AppId.make(input.plugin), accounts),
              { concurrency: "unbounded" },
            );
          }
          case "remove": {
            const input = operations.remove.input.parse(raw);
            const app = AppId.make(input.plugin);
            if (input.stopWork) yield* stopWork(app);
            return yield* engine.apps.remove({ app, owner });
          }
          case "accounts": {
            return yield* savedAccounts;
          }
          case "updateAccount": {
            const input = operations.updateAccount.input.parse(raw);
            yield* accountAdapter.notProvided(input.account);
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
            const created = yield* accountAdapter.once(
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
            // Named as every list of accounts names it.
            return (yield* savedAccounts).find(({ id }) => id === created.id) ?? created;
          }
          case "keyRejected": {
            const { consent, fields, method, provider, ...target } =
              operations.keyRejected.input.parse(raw);
            const current = yield* accountAdapter.review(target);
            if (current.digest !== consent.digest)
              return yield* Effect.fail(
                new PluginServiceError("consent-changed", "Plugin account requirement changed"),
              );
            const checked = yield* engine.apps.checkCredentials({
              app: AppId.make(target.plugin),
              owner,
              provider: ProviderId.make(provider),
              method,
              fields: Redacted.make(fields),
            });
            // Only the service's own refusal counts: a check that can't run says nothing of the key.
            return checked?.status === "credentials_rejected";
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
            if (!permission.codeRefused) yield* publishTools(AppId.make(input.plugin));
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
                  service: null,
                  ownApp: false,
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
              const { service, takesOwnApp } = pluginSignIn(
                definition,
                connection.provider.definition.name,
                setup.firstParty !== undefined,
              );
              const ownApp =
                takesOwnApp &&
                setup.grant === "authorization_code" &&
                managedProvider === undefined;
              const clients = ownApp
                ? yield* engine.oauthClients.list({ owner, issuer: setup.issuer })
                : [];
              methods.push({
                method,
                oneClick: setup.firstParty !== undefined,
                service,
                ownApp,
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
              : yield* engine.accountConnections
                  .completeOAuth({
                    connection,
                    owner,
                    callbackUrl: Redacted.make(input.callbackUrl ?? ""),
                  })
                  .pipe(
                    // Two endings the person can act on: they said no, or their app's codes are wrong.
                    Effect.catchIf(
                      (error) =>
                        Schema.is(OAuthCompletionFailed)(error) &&
                        (error.reason === "denied" || error.reason === "invalid_client"),
                      (error) =>
                        Effect.fail(
                          new PluginServiceError(
                            "invalid",
                            "The service did not complete this sign-in.",
                            Schema.is(OAuthCompletionFailed)(error) && error.reason === "denied"
                              ? "OAuthDenied"
                              : "OAuthClientRejected",
                          ),
                        ),
                    ),
                  );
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
            const { key, ...input } = operations.saveOAuthApp.input.parse(raw);
            const app = Schema.decodeUnknownSync(OAuthClientInputs.register)({ ...input, owner });
            return yield* accountAdapter.once(
              key,
              "oauth-client",
              Effect.gen(function* () {
                const own = Effect.map(
                  engine.oauthClients.list({ owner, issuer: app.issuer }),
                  (clients) => clients.filter(({ source }) => source === "manual"),
                );
                const inUse = (yield* own).at(-1);
                // Saved before anything goes, so a save that fails leaves the one in use. Codes
                // kept before are saved again, as the newest, unless they are the ones in use.
                const saved = yield* engine.oauthClients
                  .register(app)
                  .pipe(
                    Effect.catchTag("OAuthClientExists", (exists) =>
                      exists.client === inUse?.id
                        ? Effect.succeed(inUse)
                        : engine.oauthClients
                            .remove({ client: exists.client, owner })
                            .pipe(Effect.andThen(engine.oauthClients.register(app))),
                    ),
                  );
                // It takes the place of the one in use, and of its own earlier secret.
                for (const { clientId, id } of yield* own)
                  if (id !== saved.id && (id === inUse?.id || clientId === saved.clientId))
                    yield* engine.oauthClients.remove({ client: id, owner });
                return saved;
              }),
              (receipt) => Effect.try(() => operations.saveOAuthApp.output.parse(receipt.result)),
            );
          }
          case "oauthApps":
            return (yield* engine.oauthClients.list({ owner })).flatMap(
              ({ id, issuer, clientId, source }) =>
                source === "manual" && issuer !== null ? [{ id, issuer, clientId }] : [],
            );
          case "identifyAccount": {
            const input = operations.identifyAccount.input.parse(raw);
            yield* engine.accounts.check({
              account: Schema.decodeUnknownSync(AccountId)(input.account),
              owner,
              apps: [AppId.make(input.plugin)],
            });
            return null;
          }
          case "removeOAuthApp":
            return yield* engine.oauthClients.remove({
              client: OAuthClientId.make(operations.removeOAuthApp.input.parse(raw).client),
              owner,
            });
          case "resolveTools":
          case "search":
          case "describe":
          case "resultAccess":
          case "executions":
          case "answer":
          case "resume":
          case "call":
          case "execute":
            return yield* tools.request(operation, raw, context, signal, permission);
          case "skills":
            return yield* skills(
              Schema.decodeUnknownSync(SkillsInput)(raw),
              tools.backend(context, undefined, false, undefined, permission.connected),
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
          case "cancel": {
            const input = operations.cancel.input.parse(raw);
            if (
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
            return yield* tools.request(operation, raw, context, signal, permission);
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
                  ? Effect.succeed({ definitions: null, definitionsStatus: "withheld" })
                  : manage({ operation, input: { app }, accountAccess }).pipe(
                      Effect.map((value) => ({ definitions: agentDefinitions(value) })),
                      Effect.catch(() =>
                        Effect.succeed({ definitions: null, definitionsStatus: "unavailable" }),
                      ),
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
