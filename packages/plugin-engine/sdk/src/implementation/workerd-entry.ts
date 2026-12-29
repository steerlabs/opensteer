/** Trusted workerd host. App modules get isolated Workers/facets, never this environment. */
import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type {
  DurableObjectId,
  DurableObjectState,
  ExecutionContext,
  WorkerLoader,
  WorkerLoaderModule,
  Workflow,
  Fetcher,
  WebSocket as NativeWebSocket,
} from "@cloudflare/workers-types";
import { RpcTarget, newWorkersRpcResponse, type RpcStub } from "capnweb";
import { Cause, Effect, Redacted, Schema } from "effect";
import {
  DeclaredRequirements,
  HostRequirementsError,
  HostResponse,
  HostAccounts,
  NetworkRefused,
  OpensteerCallFailed,
  OpensteerReply,
  WorkflowRunId,
  WorkflowFailure,
  WorkflowRpcResult,
  WorkflowValue,
  type HostContext,
  type OpensteerCommand,
  type OpensteerHostControls,
  type WorkflowExecution,
  type WorkflowRpc,
  type WorkflowStepOptions,
  type WorkflowDuration,
} from "apps/contracts";
import {
  loadWorker,
  makeFacetSupervisor,
  FacetInvocation,
  type FacetBundle,
} from "@opensteer/plugin-engine-app-data/cloudflare";
import {
  EvaluatedCommandJson,
  EvaluatedReplyJson,
} from "@opensteer/plugin-engine-app-data/evaluated";
import { makeAppRunner } from "./app-runner.ts";
import { runnerReply } from "./remote-app-runner.ts";
import { credentialFetch, credentialKey } from "./credential-handles.ts";
import {
  defaultAppWorkerLimit,
  defaultAppWorkerIdleSeconds,
  makeAppWorkerResidency,
  type AppWorkerResidency,
} from "./app-worker-residency.ts";
import type Compiler from "./workerd-compiler.ts";
import type { ModuleFile } from "./workerd-artifact.ts";
import { assembleWorkerBundle } from "./worker-build-storage.ts";
import { declarationFailed } from "./worker-source-map.ts";
import {
  CompileWorkerApp,
  CompilerFailure,
  CompileWorkerResult,
  PreparedWorkflow,
  WorkerInvocation,
  type AppHostCallbacks,
  type WorkflowHostCommand,
} from "../contracts/workerd-host.ts";
import { LoadedWorkerBuild } from "../contracts/worker-build.ts";
import { HostApiCheck } from "../contracts/host-api.ts";
import { PrivateFetch, privateFetchHeader } from "../contracts/private-fetch.ts";
import { describeBuildCause, RuntimeBuildFailed } from "../contracts/runtime.ts";
import {
  decodeWorkflowFailure,
  isWorkflowHeld,
  workflowFailureFinish,
  workflowFailureMessage,
  workflowHeld,
} from "../contracts/workflow-errors.ts";

declare const WebSocketPair: { new (): { 0: NativeWebSocket; 1: NativeWebSocket } };

type Callback = (input: unknown) => Promise<unknown>;
interface DataEntrypoint {
  cache(namespace: string, command: unknown): Promise<unknown>;
  purgeCache(): Promise<void>;
  evaluated(command: unknown): Promise<unknown>;
  invoke(
    input: typeof FacetInvocation.Type,
    load: () => Promise<typeof FacetBundle.Type>,
    elicit: Callback | null,
    controls: Callback | null,
  ): Promise<unknown>;
  cancel(id: string): Promise<void>;
  unload(identity: string): Promise<boolean>;
  fetch(request: Request): Promise<Response>;
}
interface NativeStepPort {
  do(
    name: string,
    options: WorkflowStepOptions,
    work: () => Promise<Schema.Json>,
  ): Promise<unknown>;
  sleep(name: string, duration: WorkflowDuration): Promise<void>;
  sleepUntil(name: string, timestamp: number): Promise<void>;
}
const NativeStep = Schema.declare(
  (value): value is NativeStepPort =>
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    "do" in value &&
    typeof value.do === "function" &&
    "sleep" in value &&
    typeof value.sleep === "function" &&
    "sleepUntil" in value &&
    typeof value.sleepUntil === "function",
);
interface HttpService {
  fetch(request: Request): Promise<Response>;
}
interface Environment {
  readonly AUTH: string;
  /**
   * The secret credential handles are sealed with, derived from the instance's encryption key so
   * it is the same after a restart and never a value anyone else knows. Only this host's runner
   * and outbound read it; app code never does.
   */
  readonly CREDENTIAL_SECRET: string;
  /** Host decision, not an app capability: apps never see or change this binding. */
  readonly APPS_PRIVATE_FETCH: boolean;
  /** workerd network service that refuses private, loopback and link-local destinations. */
  readonly PUBLIC_FETCH: HttpService;
  /** The host's own way to the private origins it gives an app; see `privateFetchHeader`. */
  readonly PRIVATE_FETCH?: HttpService;
  /** This instance's own dashboard origin, or empty when the host serves none. */
  readonly SELF_ORIGIN: string;
  /** Reaches the product that serves `SELF_ORIGIN` without the network. */
  readonly SELF?: HttpService;
  /** The npm registry builds resolve packages from, or empty for the public registry. */
  readonly NPM_REGISTRY: string;
  readonly COMPILER_FILES: readonly ModuleFile[];
  readonly COMPILER_ASSETS: HttpService;
  readonly LOADER: WorkerLoader;
  /** Most app Workers this process keeps loaded, or null for the default. */
  readonly APP_WORKERS?: number | null;
  /** Seconds an idle app Worker stays loaded, zero for no idle unloading, or null for the default. */
  readonly APP_WORKER_IDLE_SECONDS?: number | null;
  readonly DATA: {
    getByName(name: string): DataEntrypoint;
    idFromName(name: string): DurableObjectId;
  };
  readonly RUNS: Workflow<{ run: string }>;
  readonly HOST: Fetcher;
}
const failure = () => new WorkflowFailure({ reason: "engine", retryable: true });
/** The deployer sees the underlying failure; builds bind no accounts. */
const buildFailed = (stage: RuntimeBuildFailed["stage"], cause: unknown) =>
  new RuntimeBuildFailed({ stage, message: describeBuildCause(cause) });
/** What the runner binds to one app's outbound network. App code cannot set it. */
const OutboundProps = Schema.Struct({
  app: Schema.NonEmptyString,
  hostApi: Schema.optionalKey(HostApiCheck),
  privateOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
});
type OutboundProps = typeof OutboundProps.Type;
/** Handles are sealed with a key derived from the secret only this host and its runner share. */
const credentials = (env: Environment) => credentialKey(env.CREDENTIAL_SECRET);
/**
 * Every app isolate's global `fetch`, bound to its app. It substitutes the credential handles the
 * request carries when its target is allowed; see credential-handles.ts.
 *
 * `global_fetch_strictly_public` cannot do this here: it routes global fetch through workerd's
 * `internet` service, which this runtime configures to allow private addresses. Requests for this
 * instance's own dashboard origin go to the product through a service binding, so the bundled
 * PluginEngine app works when that origin resolves to a private address. A private origin the host
 * gave this app goes through the host, which never lets it reach the host itself. Everything else
 * uses the public-only network service unless the operator allows private fetch. Redirects return to
 * the isolate, which sends each hop back here.
 */
export class AppOutbound extends WorkerEntrypoint<Environment> {
  async fetch(request: Request): Promise<Response> {
    const self = this.env.SELF === undefined ? undefined : URL.parse(this.env.SELF_ORIGIN)?.origin;
    const props = Schema.decodeUnknownSync(OutboundProps)(this.ctx.props);
    const given = (url: string) => props.privateOrigins?.includes(new URL(url).origin) === true;
    return credentialFetch(request, {
      app: props.app,
      ...(props.hostApi === undefined ? {} : { hostApi: props.hostApi }),
      key: await Effect.runPromise(credentials(this.env)),
      // Refuse a private destination by name, before the public-only network refuses its
      // address with an error app code cannot tell apart from any other connection failure.
      egress: {
        refusePrivateAddresses: !this.env.APPS_PRIVATE_FETCH && !given(request.url),
        selfOrigin: self,
      },
      send: (request) => {
        // Asked again of the address it is sent to: what was filled in may have changed it.
        if (this.env.PRIVATE_FETCH !== undefined && given(request.url))
          return sendPrivately(this.env.PRIVATE_FETCH, props.app, request);
        if (this.env.SELF !== undefined && new URL(request.url).origin === self)
          return this.env.SELF.fetch(request);
        return this.env.APPS_PRIVATE_FETCH ? fetch(request) : this.env.PUBLIC_FETCH.fetch(request);
      },
    });
  }
}
/** Sends a request through the host, and reads what became of it. */
const sendPrivately = async (host: HttpService, app: string, request: Request) => {
  const headers = new Headers(request.headers);
  // The way to the host has headers of its own, with its secret.
  const names = [...headers.keys()].filter((name) => !name.startsWith("loopback-"));
  headers.set(
    privateFetchHeader,
    Schema.encodeSync(PrivateFetch)({ app, url: request.url, headers: names }),
  );
  const response = await host.fetch(
    new Request(new Request("https://host.internal/private-fetch", request), {
      headers,
      redirect: "manual",
    }),
  );
  const outcome = response.headers.get(privateFetchHeader);
  if (outcome === "refused")
    throw new NetworkRefused({
      host: new URL(request.url).host,
      refusal: { reason: "private_address" },
    });
  if (outcome !== "answered") throw new Error("The private service did not answer");
  const answered = new Headers(response.headers);
  answered.delete(privateFetchHeader);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: answered,
  });
};
type OutboundLoopback = (options: { readonly props: OutboundProps }) => Fetcher;
const OutboundExports = Schema.Struct({
  AppOutbound: Schema.declare((value): value is OutboundLoopback => typeof value === "function"),
});
/** The loopback binding to `AppOutbound` that workerd supplies on every context's exports. */
const appOutbound =
  (context: { readonly exports: unknown }) =>
  (app: string, hostApi: HostApiCheck | undefined, privateOrigins?: readonly string[]): Fetcher =>
    Schema.decodeUnknownSync(OutboundExports)(context.exports).AppOutbound({
      props: {
        app,
        ...(hostApi === undefined ? {} : { hostApi }),
        ...(privateOrigins === undefined ? {} : { privateOrigins }),
      },
    });
const rpcOptions = { onSendError: () => new Error("App runtime request failed") };
const json = Schema.decodeUnknownSync(Schema.Json);
const hostRequest = (env: Environment, command: WorkflowHostCommand) =>
  Effect.tryPromise({
    try: async () => {
      const response = await env.HOST.fetch("https://host.internal/workflows", {
        method: "POST",
        body: JSON.stringify(command),
      });
      return response.json();
    },
    catch: failure,
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(WorkflowRpcResult)),
    Effect.mapError(failure),
    Effect.flatMap((reply) => (reply.ok ? Effect.succeed(reply.value) : Effect.fail(reply.error))),
  );

/** Ends when the host takes the run's next step, however long that is. It waits on no step's clock. */
const released = (env: Environment, run: WorkflowRunId): Effect.Effect<void> =>
  hostRequest(env, { operation: "held", run }).pipe(
    Effect.catch(() => Effect.as(Effect.sleep("5 seconds"), true)),
    Effect.flatMap((held) => (held === true ? released(env, run) : Effect.void)),
  );
/** Asks the host for what a run needs outside its steps, once the host takes new work. */
const whenReleased = (
  env: Environment,
  command: WorkflowHostCommand,
): ReturnType<typeof hostRequest> =>
  hostRequest(env, command).pipe(
    Effect.catchIf(isWorkflowHeld, () =>
      released(env, command.run).pipe(Effect.andThen(whenReleased(env, command))),
    ),
  );

const unanswered = (command: OpensteerCommand) =>
  command.method === "home.tools.list" || command.method === "changed"
    ? new OpensteerCallFailed({
        code: "unavailable",
        message: "The Home did not answer. Nothing changed; try again.",
        retryable: true,
      })
    : new OpensteerCallFailed({
        code: "outcome_unknown",
        message:
          command.method === "home.tools.call"
            ? "The Home did not answer, so the call may have happened. It was not repeated: call again with the same idempotencyKey to read its receipt."
            : "The Home did not answer, so the call may have happened. It was not repeated.",
      });

/**
 * One `step.do` attempt's `ctx.opensteer`. It counts the attempt's calls that may act, as the
 * engine counts an invocation's, so a retried attempt makes the same calls under the same names.
 */
const stepHomeControls = (
  env: Environment,
  run: WorkflowRunId,
  step: string,
): OpensteerHostControls => {
  let seq = 0;
  return {
    request: (command) =>
      hostRequest(env, {
        operation: "opensteer",
        run,
        step,
        seq: command.method === "home.tools.list" || command.method === "changed" ? 0 : seq++,
        command: json(command),
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(OpensteerReply)),
        Effect.mapError(() => unanswered(command)),
        Effect.flatMap((reply) =>
          reply.ok ? Effect.succeed(reply.value) : Effect.fail(reply.error),
        ),
      ),
  };
};

/**
 * workerd keeps this isolate, and every app Worker it loads, for the life of the process. One
 * residency, shared by every request, bounds how many app Workers stay loaded.
 */
// oxlint-disable-next-line pluginEngine/no-module-level-mutable-state -- one process-wide residency bounds loaded app Workers across requests
let residency: AppWorkerResidency | undefined;
// oxlint-disable-next-line pluginEngine/no-module-level-mutable-state -- invalidates cache capabilities already handed to a live app invocation
const cacheEpochs = new Map<string, number>();
// oxlint-disable-next-line pluginEngine/no-module-level-mutable-state -- a request to end a run asks what the run's own request is doing
const stepsAtWork = new Map<string, number>();
/** Counts a step from before it asks the host to admit it until nothing of it runs any more. */
const atWork = async <A>(run: string, step: () => Promise<A>): Promise<A> => {
  stepsAtWork.set(run, (stepsAtWork.get(run) ?? 0) + 1);
  try {
    return await step();
  } finally {
    const left = (stepsAtWork.get(run) ?? 1) - 1;
    if (left > 0) stepsAtWork.set(run, left);
    else stepsAtWork.delete(run);
  }
};
/** The shared runner over this Worker's loader, data supervisors and outbound network. */
const runner = (env: Environment, context: Pick<ExecutionContext, "waitUntil" | "exports">) =>
  makeAppRunner({
    loader: env.LOADER,
    residency: (residency ??= makeAppWorkerResidency({
      limit: env.APP_WORKERS ?? defaultAppWorkerLimit,
      idleSeconds: env.APP_WORKER_IDLE_SECONDS ?? defaultAppWorkerIdleSeconds,
    })),
    // A later call's trim runs this, so the stub is made then, in that call's request.
    unloadFacet: (app, identity) =>
      Effect.tryPromise({
        try: () => env.DATA.getByName(app).unload(identity),
        catch: (cause) => cause,
      }),
    outbound: appOutbound(context),
    credentialKey: credentials(env),
    data: (app) => {
      const target = env.DATA.getByName(app);
      const epoch = cacheEpochs.get(app);
      const current = () => cacheEpochs.get(app) === epoch;
      return {
        invoke: (input, load, elicit, controls) =>
          Effect.tryPromise({
            try: () =>
              current()
                ? target.invoke(input, load, elicit, controls)
                : Promise.reject(new Error("Plugin account changed")),
            catch: (cause) => cause,
          }),
        cancel: (id) =>
          Effect.tryPromise({ try: () => target.cancel(id), catch: (cause) => cause }),
        cache: (namespace, command) =>
          Effect.tryPromise({
            try: () =>
              current()
                ? target.cache(namespace, command)
                : Promise.reject(new Error("Plugin cache was cleared")),
            catch: (cause) => cause,
          }),
      };
    },
    waitUntil: (task) => context.waitUntil(task.then(ignore, ignore)),
  });
const ignore = () => undefined;
/** Only a build opens these release files. The app runtime has no build imports. */
const compiler = (env: Environment) => {
  const { worker } = loadWorker(env.LOADER, "pluginEngine:compiler", async () => {
    const files = await Promise.all(
      env.COMPILER_FILES.map(async ({ name, type }): Promise<[string, WorkerLoaderModule]> => {
        const file = await env.COMPILER_ASSETS.fetch(new Request(`http://compiler/${name}`));
        if (!file.ok) throw new Error("The packaged compiler module is unavailable.");
        if (type === "Wasm") return [name, { wasm: await file.arrayBuffer() }];
        const text = await file.text();
        return [name, type === "Text" ? { text } : { js: text }];
      }),
    );
    return {
      mainModule: "main.js",
      compatibilityDate: "2026-07-30",
      compatibilityFlags: ["nodejs_compat", "no_brotli_content_encoding"],
      modules: Object.fromEntries(files),
      env: { PUBLIC_FETCH: env.PUBLIC_FETCH, NPM_REGISTRY: env.NPM_REGISTRY },
    };
  });
  // The installed main.js exports Compiler as its default Workerd entrypoint.
  return worker.getEntrypoint() as unknown as Pick<Compiler, "compile">;
};
const encodedJson = Schema.fromJsonString(Schema.Json);

/** Each WebSocket session owns its invocation lifetime and host capabilities. */
class AppApi extends RpcTarget {
  readonly #env: Environment;
  readonly #lifetime = new AbortController();
  readonly #context: Pick<ExecutionContext, "waitUntil" | "exports">;
  #active: Promise<unknown> | undefined;
  constructor(env: Environment, context: Pick<ExecutionContext, "waitUntil" | "exports">) {
    super();
    this.#env = env;
    this.#context = context;
  }
  #run<A>(work: Effect.Effect<A, unknown>): Promise<A> {
    if (this.#active !== undefined)
      return Promise.reject(new Error("This app session already has an invocation"));
    const active = Effect.runPromise(work, { signal: this.#lifetime.signal });
    this.#active = active;
    // Keep cleanup I/O alive if the RPC socket disappears mid-transaction.
    this.#context.waitUntil(
      active.then(
        () => undefined,
        () => undefined,
      ),
    );
    return active;
  }
  async cancel(): Promise<void> {
    this.#lifetime.abort();
    try {
      await this.#active;
    } catch {
      /* The invocation reports its own failure. */
    }
  }
  [Symbol.dispose]() {
    this.#lifetime.abort();
  }
  async compile(input: string): Promise<string> {
    return this.#run(
      Effect.gen({ self: this }, function* () {
        const request = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CompileWorkerApp))(
          input,
        ).pipe(Effect.mapError((cause) => buildFailed("source", cause)));
        const result = yield* Effect.tryPromise({
          try: () => compiler(this.#env).compile(request),
          catch: (cause) => buildFailed("compile", cause),
        });
        if (!result.ok) return yield* Schema.decodeUnknownSync(CompilerFailure)(result.error);
        const compiled = result.value;
        const { bundle, framework, ui, sourceMap } = compiled;
        const requirements = yield* runner(this.#env, this.#context)
          .declare({ ...assembleWorkerBundle(bundle, framework), protocol: compiled.protocol }, {})
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(HostResponse)),
            Effect.flatMap((envelope) =>
              envelope.ok
                ? Schema.decodeUnknownEffect(DeclaredRequirements)(envelope.value)
                : Schema.decodeUnknownEffect(HostRequirementsError)(envelope.error).pipe(
                    Effect.flatMap(Effect.fail),
                  ),
            ),
            Effect.mapError((cause) =>
              declarationFailed(cause, {
                mainModule: bundle.mainModule,
                sourceMap,
                files: request.files,
              }),
            ),
          );
        return {
          ok: true as const,
          value: {
            bundle,
            framework,
            protocol: compiled.protocol,
            requirements: json(yield* Schema.encodeEffect(DeclaredRequirements)(requirements)),
            ...(ui === undefined ? {} : { ui }),
          },
        };
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({
            ok: false as const,
            error: Schema.is(CompilerFailure)(error) ? error : buildFailed("compile", error),
          }),
        ),
        Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(CompileWorkerResult))),
      ),
    );
  }
  async invoke(value: string, callbacks: RpcStub<AppHostCallbacks>): Promise<string> {
    return this.#run(
      runnerReply(
        Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerInvocation))(value).pipe(
          Effect.flatMap(({ elicitation, workflowControls, ...invocation }) =>
            runner(this.#env, this.#context).invoke(invocation, {
              load: async () =>
                Schema.decodeUnknownSync(Schema.fromJsonString(LoadedWorkerBuild))(
                  await callbacks.load(),
                ),
              elicit: elicitation
                ? async (input) =>
                    Schema.decodeUnknownSync(encodedJson)(
                      await callbacks.elicit(JSON.stringify(input)),
                    )
                : null,
              controls: workflowControls
                ? async (input) =>
                    Schema.decodeUnknownSync(encodedJson)(
                      await callbacks.control(JSON.stringify(input)),
                    )
                : null,
            }),
          ),
          Effect.map((value) => ({ value })),
        ),
      ),
    );
  }
}

/** Native app data stays in isolated facets and retains its database across code updates. */
export class AppDataSupervisor extends DurableObject<Environment> {
  readonly #supervisor: Promise<Effect.Success<ReturnType<typeof makeFacetSupervisor>>>;
  constructor(ctx: DurableObjectState, env: Environment) {
    super(ctx, env);
    this.#supervisor = Effect.runPromise(
      makeFacetSupervisor(
        ctx,
        env.LOADER,
        appOutbound(ctx),
        (app) => ctx.id.equals(env.DATA.idFromName(app)),
        true,
      ),
    );
  }
  async invoke(
    input: typeof FacetInvocation.Type,
    load: () => Promise<typeof FacetBundle.Type>,
    elicit: Callback | null,
    controls: Callback | null,
  ) {
    const result = Effect.runPromise(
      (await this.#supervisor).invoke(input, load, elicit, controls),
    );
    // The supervisor owns rollback even if the original RPC caller disconnects.
    this.ctx.waitUntil(
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }
  async cache(namespace: string, command: unknown) {
    return Effect.runPromise((await this.#supervisor).cache(namespace, command));
  }
  async purgeCache() {
    return Effect.runPromise((await this.#supervisor).purgeCache);
  }
  async evaluated(command: unknown) {
    return Effect.runPromise((await this.#supervisor).evaluated(command));
  }
  async cancel(id: string) {
    return Effect.runPromise((await this.#supervisor).cancel(id));
  }
  async unload(identity: string) {
    return Effect.runPromise((await this.#supervisor).unload(identity));
  }
  async alarm() {
    return Effect.runPromise((await this.#supervisor).recover);
  }
  async fetch(): Promise<Response> {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    await Effect.runPromise((await this.#supervisor).initial(pair[1]));
    const responseOptions: ResponseInit & { readonly webSocket: NativeWebSocket } = {
      status: 101,
      webSocket: pair[0],
    };
    return new Response(null, responseOptions);
  }
  webSocketMessage() {}
  webSocketClose(socket: NativeWebSocket) {
    socket.close(1000, "Closed");
  }
  webSocketError(socket: NativeWebSocket) {
    socket.close(1011, "Reconnect");
  }
}

/** The workflow body and every durable step execute in workerd; Node supplies only host data. */
export class AppWorkflows extends WorkflowEntrypoint<Environment, { run: string }> {
  async run(event: Readonly<{ payload: { run: string } }>, step: unknown): Promise<Schema.Json> {
    const lifetime = new AbortController();
    const nativeStep = Schema.decodeUnknownSync(NativeStep)(step);
    try {
      return await Effect.runPromise(
        Effect.gen({ self: this }, function* () {
          const run = Schema.decodeUnknownSync(WorkflowRunId)(event.payload.run);
          /** Ends the run with its failure, as the product reads it, then fails this attempt. */
          const fail = (error: WorkflowFailure) =>
            Effect.gen({ self: this }, function* () {
              const finish = workflowFailureFinish(error);
              if (finish !== undefined)
                yield* hostRequest(this.env, { operation: "finish", run, result: finish });
              return yield* error;
            });
          // Preparing reads the run's context as each step does: a refusal there ends the run
          // with that failure, not a bare engine error.
          const prepared = yield* whenReleased(this.env, { operation: "prepare", run }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(PreparedWorkflow)),
            Effect.catch((error) => fail(decodeWorkflowFailure(error))),
          );
          if (prepared.state === "complete") return prepared.output;
          const { seed, accounts, privateOrigins } = prepared;
          const native = <A>(work: () => Promise<A>) =>
            Effect.tryPromise({ try: work, catch: decodeWorkflowFailure });
          // An app built by an older framework passes on that a step was refused, not why.
          let held = false;
          const noticing = <A>(asked: Effect.Effect<A, WorkflowFailure>) =>
            asked.pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  held ||= isWorkflowHeld(error);
                }),
              ),
            );
          const orHeld = (error: WorkflowFailure) =>
            held && error.reason === "unavailable" && !error.retryable && !error.errorName
              ? workflowHeld()
              : error;
          /**
           * A step that was held failed for good, and the native engine keeps that: a run that
           * starts again waits here again, and then does the step under its next name.
           */
          const doStep = (
            name: string,
            options: WorkflowStepOptions,
            work: () => Effect.Effect<Schema.Json, WorkflowFailure>,
            holds = 0,
          ): Effect.Effect<Schema.Json, WorkflowFailure> =>
            native(() =>
              nativeStep.do(holds === 0 ? name : `${name}:held:${holds}`, options, () =>
                atWork(run, () =>
                  Effect.runPromise(
                    work().pipe(
                      Effect.mapError(orHeld),
                      Effect.catch((error) =>
                        Effect.die(
                          error.retryable
                            ? new Error(workflowFailureMessage(error))
                            : new NonRetryableError(workflowFailureMessage(error)),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(WorkflowValue)),
              Effect.mapError(decodeWorkflowFailure),
              Effect.catchIf(isWorkflowHeld, () =>
                released(this.env, run).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      held = false;
                    }),
                  ),
                  Effect.andThen(doStep(name, options, work, holds + 1)),
                ),
              ),
            );
          const execution: WorkflowExecution = {
            runId: seed.runId,
            driver: {
              do: (name, options, work) => doStep(name, options, work),
              sleep: (name, duration) => native(() => nativeStep.sleep(name, duration)),
              sleepUntil: (name, timestamp) => native(() => nativeStep.sleepUntil(name, timestamp)),
            },
            resolve: () =>
              noticing(hostRequest(this.env, { operation: "context", run: seed.runId })).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(HostAccounts)),
                Effect.map(
                  (accounts) => ({ accounts: Redacted.make(accounts) }) satisfies HostContext,
                ),
                Effect.mapError(decodeWorkflowFailure),
              ),
            invoke: (input) =>
              noticing(hostRequest(this.env, { operation: "invoke", run: seed.runId, ...input })),
            opensteer: (step) => stepHomeControls(this.env, seed.runId, step),
          };
          const controls: WorkflowRpc = (input) =>
            Effect.runPromise(
              hostRequest(this.env, {
                operation: "control",
                run: seed.runId,
                command: json(input),
              }),
            );
          const result = yield* runner(this.env, this.ctx)
            .invoke(
              {
                app: seed.app,
                build: seed.build,
                ...(seed.hostApi === undefined ? {} : { hostApi: seed.hostApi }),
                ...(privateOrigins === undefined ? {} : { privateOrigins }),
                database: false,
                accounts,
                command: { operation: "workflow-run", name: seed.name, input: seed.input },
                headers: {},
              },
              {
                // Only a cold start of the run's Worker reads its build from the product.
                load: () =>
                  Effect.runPromise(
                    whenReleased(this.env, { operation: "load", run: seed.runId }).pipe(
                      Effect.flatMap(Schema.decodeUnknownEffect(LoadedWorkerBuild)),
                    ),
                  ),
                elicit: null,
                controls,
                workflow: execution,
              },
            )
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(HostResponse)),
              Effect.flatMap((reply): Effect.Effect<Schema.Json, WorkflowFailure> =>
                reply.ok
                  ? Schema.decodeUnknownEffect(WorkflowValue)(reply.value).pipe(
                      Effect.mapError(decodeWorkflowFailure),
                    )
                  : Effect.fail(decodeWorkflowFailure(reply.error)),
              ),
              Effect.matchCause({
                onSuccess: (output) => ({ ok: true as const, output }),
                onFailure: (cause) => ({
                  ok: false as const,
                  error: decodeWorkflowFailure(Cause.squash(cause)),
                }),
              }),
            );
          if (!result.ok) return yield* fail(result.error);
          yield* hostRequest(this.env, { operation: "finish", run: seed.runId, result });
          return result.output;
        }),
      );
    } finally {
      lifetime.abort();
    }
  }
}

/** Only the authenticated Node host can reach administration or create an RPC session. */
export default {
  async fetch(request: Request, env: Environment, context: ExecutionContext): Promise<Response> {
    if (request.headers.get("authorization") !== `Bearer ${env.AUTH}`)
      return new Response(null, { status: 401 });
    const url = new URL(request.url);
    if (url.pathname === "/rpc")
      return newWorkersRpcResponse(request, new AppApi(env, context), rpcOptions);
    if (url.pathname === "/changes")
      return env.DATA.getByName(url.searchParams.get("app") ?? "").fetch(request);
    if (url.pathname === "/purge-cache" && request.method === "POST") {
      const app = url.searchParams.get("app");
      if (!app) return new Response(null, { status: 400 });
      cacheEpochs.set(app, (cacheEpochs.get(app) ?? 0) + 1);
      await env.DATA.getByName(app).purgeCache();
      return new Response(null, { status: 204 });
    }
    // Evaluated results the host keeps in the app's supervisor, beside its app cache.
    if (url.pathname === "/evaluated") {
      const command = Schema.decodeUnknownOption(EvaluatedCommandJson)(await request.text());
      if (command._tag === "None") return new Response(null, { status: 400 });
      const reply = await env.DATA.getByName(url.searchParams.get("app") ?? "").evaluated(
        command.value,
      );
      return new Response(Schema.encodeUnknownSync(EvaluatedReplyJson)(reply), {
        headers: { "content-type": "application/json" },
      });
    }
    const input = Schema.decodeUnknownSync(
      Schema.Struct({
        operation: Schema.Literals(["start", "status", "terminate"]),
        run: Schema.NonEmptyString,
        idle: Schema.optionalKey(Schema.Boolean),
      }),
    )(await request.json());
    try {
      const handle = await env.RUNS.get(input.run);
      let state = await handle.status();
      const finished = () => ["complete", "errored", "terminated"].includes(state.status);
      const busy = () => input.idle === true && stepsAtWork.has(input.run);
      if (input.operation === "terminate" && !finished() && !busy()) {
        try {
          await handle.terminate();
        } catch (error) {
          // The run can finish after the status read; terminating a finished instance fails.
          state = await handle.status();
          if (!finished()) throw error;
        }
        state = await handle.status();
      }
      return Response.json(state);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("instance.not_found"))
        return Response.json({ error: "engine" }, { status: 503 });
      if (input.operation === "start") {
        try {
          await env.RUNS.create({ id: input.run, params: { run: input.run } });
        } catch {
          // Another request may have created this same retained run meanwhile.
          const retained = await (await env.RUNS.get(input.run)).status();
          if (retained.status === "unknown")
            return Response.json({ error: "engine" }, { status: 503 });
          return Response.json(retained);
        }
        return Response.json({ status: "queued" });
      }
      return Response.json({ status: "missing" });
    }
  },
};
