import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  CALL_HEADER,
  IDENTITY_HEADER,
  CONTRACT_VERSION,
  type AppEntrypoint,
  type AppInvocation,
  type AppSql,
} from "@opensteer/plugin-framework/contract";
import {
  build,
  context,
  framing,
  headers,
  hostHeader,
  limits,
  routes,
  type InvocationEnded,
  type Stamp,
  type CallbackInput,
  type CallContext,
} from "../protocol.ts";
import { APP_DATABASE_FACET, openInvocation, type Invocation } from "./app-database.ts";
import {
  Accounts,
  HomeRefusal,
  Pages,
  Settings,
  Telemetry,
  home,
  type Binding,
  type Call,
} from "./capabilities.ts";
import { compilePlugin, describe, digest, archive, type Migration } from "./compiler.ts";
import { compatibilityDate, type Env } from "./env.ts";
export { Eviction } from "./residency.ts";
import {
  acquire,
  codeLingers,
  discard,
  forget,
  leaveCode,
  retire,
  type Eviction,
} from "./residency.ts";
import { Files } from "./files.ts";
import { checkedReport } from "./report.ts";
export { AppDatabase } from "./app-database.ts";
export { Capabilities, Outbound } from "./capabilities.ts";

type Source = CallbackInput<"/report">["source"];
interface Exports {
  AppDatabase: DurableObjectClass;
  Eviction: Pick<Eviction, "retire">;
  Dispatch: ((options: { props: DispatchProps }) => Fetcher) & Pick<Dispatch, "inspect">;
  Capabilities: (options: { props: Binding }) => Fetcher;
  Outbound: (options: { props: { plugin: string } }) => Fetcher;
}
const accepted = () => Response.json({ ok: true });
const failure = (message: string, status = 400) =>
  lingering(
    Response.json(
      { ok: false, error: message },
      { status, headers: status < 500 ? { [headers.refused]: "1" } : {} },
    ),
  );

async function readBuild(env: Env, id: string) {
  const response = await env.BUILDS.fetch("http://builds/" + build.parse(id) + ".js");
  if (!response.ok) throw new Error("Plugin build is unavailable.");
  const text = await response.text();
  if ((await digest(text)) !== id) throw new Error("Plugin build failed its digest check.");
  return archive.parse(JSON.parse(text));
}

function callContext(request: Request): CallContext {
  return context.parse(JSON.parse(request.headers.get(headers.context) ?? "null"));
}

interface DispatchProps extends Binding {
  build: string;
  name: string;
}

// Keep Worker Loader references on a request-scoped service. A Durable Object's
// I/O context can retain the last loaded isolate even after it was retired.
export class Dispatch extends WorkerEntrypoint<Env, DispatchProps> {
  get #exports() {
    return (this.ctx as unknown as { exports: Exports }).exports;
  }
  /** The build's description and migrations; its code must describe itself within `ms`. */
  async inspect(build: string, ms: number) {
    const code = await readBuild(this.env, build);
    return {
      description: await describe(this.env.LOADER, code.modules, AbortSignal.timeout(ms)),
      migrations: code.migrations,
    };
  }
  get #entry() {
    const { plugin, build, key, name } = this.ctx.props;
    // Worker Loader caches the environment with the build. Only getEntrypoint's
    // props are per call. The service binding holds a fresh lookup key that stops
    // resolving as soon as the call ends, even if a plugin kept a reference.
    const worker = this.env.LOADER.get(name, async () => {
      try {
        return {
          compatibilityDate,
          mainModule: "entry.js",
          modules: {
            ...(await readBuild(this.env, build)).modules,
            "entry.js": `import App from "./app.js";
          import { WorkerEntrypoint, abortIsolate } from "cloudflare:workers";
          export class Retire extends WorkerEntrypoint {
            retire(){ abortIsolate("Unloading idle plugin"); }
          }
          export default class extends App {
            constructor(ctx,env) {
              const {host}=ctx.props;
              const capability = (name) => new Proxy({}, {
                get: (_, method) => async (...args) => {
                  const target = await host.open(name);
                  try { return await target[method](...args); }
                  finally { target[Symbol.dispose](); }
                }
              });
              super(ctx,{...env,OPENSTEER:{
                accounts:capability("accounts"),files:capability("files"),
                settings:capability("settings"),pages:capability("pages"),telemetry:capability("telemetry")
              }});
            }
          }`,
          },
          env: {
            OPENSTEER_APP_ID: plugin,
            OPENSTEER_APP_BUILD: build,
            OPENSTEER_APP_URL: "https://" + plugin + ".plugins.invalid",
            OPENSTEER_CONTRACT_VERSION: CONTRACT_VERSION,
          },
          globalOutbound: this.#exports.Outbound({ props: { plugin } }),
        };
      } catch (error) {
        discard(plugin, build, name);
        throw error;
      }
    });
    const host = this.#exports.Capabilities({ props: { plugin, key } });
    return worker.getEntrypoint(undefined, { props: { host } }) as unknown as AppEntrypoint;
  }

  serve(...args: Parameters<AppEntrypoint["serve"]>) {
    return this.#entry.serve(...args);
  }
  wake(...args: Parameters<AppEntrypoint["wake"]>) {
    return this.#entry.wake(...args);
  }
  migrate(...args: Parameters<AppEntrypoint["migrate"]>) {
    return this.#entry.migrate(...args);
  }
  accountEvent(...args: Parameters<AppEntrypoint["accountEvent"]>) {
    return this.#entry.accountEvent(...args);
  }
  checkAccount(...args: Parameters<AppEntrypoint["checkAccount"]>) {
    return this.#entry.checkAccount(...args);
  }
  cancelRun(...args: Parameters<AppEntrypoint["cancelRun"]>) {
    return this.#entry.cancelRun(...args);
  }
  rerunRun(...args: Parameters<AppEntrypoint["rerunRun"]>) {
    return this.#entry.rerunRun(...args);
  }
  runJob(...args: Parameters<AppEntrypoint["runJob"]>) {
    return this.#entry.runJob(...args);
  }
  eventsTaken(...args: Parameters<AppEntrypoint["eventsTaken"]>) {
    return this.#entry.eventsTaken(...args);
  }
}

/**
 * Carries the plugin's body to the Home so that a cut body never reads as complete. A declared
 * length lets the Home detect truncation, but it takes the last byte as EOF: keep that byte until
 * the host has accepted the report, just as the end frame of a framed body waits for it. Any other
 * body is framed (`frame`), because workerd ends a chunked response cleanly even when its body
 * fails. `cut` fails the body at once, even while a write waits for the Home to read.
 */
function responsePipe(headers: Headers) {
  let left = Number(headers.get("content-length"));
  if (!Number.isSafeInteger(left) || left <= 0 || headers.has("content-encoding")) {
    const { readable, writable, cut } = framing();
    return { readable, writable, framed: true, cut };
  }
  const exact = new FixedLengthStream(left);
  const writer = exact.writable.getWriter();
  // A write waits for the Home to read; a cut must not wait for it.
  const cutting = Promise.withResolvers<never>();
  cutting.promise.catch(() => {});
  const send = (chunk: Uint8Array) => Promise.race([writer.write(chunk), cutting.promise]);
  let last: Uint8Array | undefined;
  let sink!: WritableStreamDefaultController;
  const writable = new WritableStream<Uint8Array>({
    start: (controller) => void (sink = controller),
    async write(chunk) {
      if (!chunk.byteLength) return;
      left -= chunk.byteLength;
      if (left < 0) {
        const error = new Error("Response exceeds its declared length");
        await writer.abort(error);
        throw error;
      }
      if (left === 0) last = chunk;
      else await send(chunk);
    },
    async close() {
      if (last) await send(last);
      await writer.close();
    },
    abort: (reason) => writer.abort(reason),
  });
  return {
    readable: exact.readable,
    writable,
    framed: false,
    // Error this side too: aborting it would abort the cut stream again, which never settles.
    cut: (reason: unknown) => {
      cutting.reject(reason);
      sink.error(reason);
      void writer.abort(reason).catch(() => {});
    },
  };
}

/** Tells the Home, on an answer the worker made, that plugin code may run on in this process. */
function lingering(response: Response) {
  if (codeLingers()) response.headers.set(headers.lingering, "1");
  return response;
}

/** The headers of the plugin's answer without any in the host's namespace: those are the host's
 * alone, and the Home reads them as its word. */
function pluginHeaders(response: Response) {
  const own = new Headers(response.headers);
  for (const name of Array.from(own.keys())) if (hostHeader(name)) own.delete(name);
  return own;
}

class PreparationInterrupted extends Error {
  constructor() {
    super("The plugin host was interrupted during preparation. Please try publishing again.");
  }
}

class Interrupted extends Error {
  constructor(readonly reason: InvocationEnded["error"]["reason"]) {
    super(
      reason === "PluginRemoved"
        ? "The plugin was removed."
        : reason === "BuildReplaced"
          ? "The plugin build was replaced."
          : "The plugin did not finish in time, so its call was ended.",
    );
  }
}

interface Running extends Call {
  readonly done: Promise<void>;
  /** The isolate this invocation runs in. */
  readonly isolate: string;
  /** Settles the invocation as interrupted without waiting for its plugin code. */
  readonly expire: () => void;
  /** Set once the invocation is asked to stop: its credential handles stop working at once. */
  stopped?: true;
  /** Ends the invocation because the Home no longer wants its answer: asks the plugin code to
   * stop and fails a body already streaming. workerd cancels the plugin's own stream when it next
   * writes. */
  abandon: () => void;
}

export class PluginHost extends DurableObject<Env> {
  #calls = new Map<string, Running>();
  /** Isolates an invocation outlived its deadline in: they take no new invocation, and are retired
   * once no invocation runs in them. */
  #tainted = new Set<string>();
  #waking: Promise<void> | undefined;
  #wakeStop: AbortController | undefined;
  #preparing = false;
  #lifetime = new AbortController();
  #removing: Promise<void> | undefined;
  #pendingIO = new Set<Promise<unknown>>();

  // A plugin may return without awaiting a capability call or a transaction.
  #track = async <T>(work: Promise<T>): Promise<T> => {
    this.#pendingIO.add(work);
    try {
      return await work;
    } finally {
      this.#pendingIO.delete(work);
    }
  };

  get #exports() {
    return (this.ctx as unknown as { exports: Exports }).exports;
  }
  /** The build the Home activated: the only one its wakes and runs may use. */
  get #active() {
    return this.ctx.storage.kv.get<{ build: string }>("active");
  }
  #db() {
    return this.ctx.facets.get(APP_DATABASE_FACET, () => ({
      class: this.#exports.AppDatabase,
    })) as unknown as AppSql;
  }

  capability(key: string, kind: "accounts" | "settings" | "pages" | "telemetry" | "files") {
    const call = this.#calls.get(key);
    if (!call) throw new Error("This invocation has ended");
    call.live();
    switch (kind) {
      case "accounts":
        return new Accounts(call);
      case "settings":
        return new Settings(call);
      case "telemetry":
        return new Telemetry(call);
      case "pages":
        return new Pages(call);
      case "files":
        return new Files(this.ctx.storage, call);
    }
  }

  /**
   * Whether a call of this plugin under `invocation` runs and has not been stopped, cancelled or
   * interrupted. Its outbound opens a credential handle only while this holds for the invocation
   * that obtained it.
   */
  live(invocation: string) {
    for (const call of this.#calls.values())
      if (call.stamp.invocation === invocation && !call.stopped && !call.signal.aborted)
        return true;
    return false;
  }

  #entry({ plugin, build }: Stamp, key: string) {
    const { name, release } = acquire(this.#exports.Eviction, this.ctx, plugin, build);
    const entry = this.#exports.Dispatch({
      props: { plugin, build, key, name },
    }) as unknown as AppEntrypoint;
    return { entry, release, isolate: name };
  }

  /** Retire an isolate now and settle every invocation running there: their RPCs can stay
   * pending after the abort. */
  #retire({ plugin, build }: Stamp, isolate: string) {
    this.#tainted.delete(isolate);
    for (const call of this.#calls.values()) if (call.isolate === isolate) call.expire();
    this.ctx.waitUntil(retire(this.#exports.Eviction, plugin, build, isolate));
  }

  /**
   * Plugin code past its deadline may never return, even to a stop. The invocation ends now, and
   * with it its database bridge, capabilities and credential handles; its isolate takes no new
   * invocation and is retired once the others running there end. A drain retires it at once,
   * since every invocation there is ending anyway. Retiring does not stop the code (`retire`).
   */
  #timedOut(stamp: Stamp, isolate: string, key: string) {
    leaveCode();
    if (this.#lifetime.signal.aborted) return this.#retire(stamp, isolate);
    discard(stamp.plugin, stamp.build, isolate);
    this.#tainted.add(isolate);
    this.#calls.get(key)?.expire();
  }

  async #take(stamp: Stamp, source: Source, bridge: Invocation, entry: AppEntrypoint) {
    const { signal } = this.#lifetime;
    const raw = await bridge.reportWithin(60000);
    if (signal.aborted) return;
    if (!raw) throw new Error("Plugin did not report.");
    const report = checkedReport(raw, stamp.build);
    try {
      await home(this.env, "/report", { ...stamp, source, report });
    } catch (error) {
      // The Home can release a call before its report arrives. Its 403 leaves
      // events unacknowledged, but the plugin's HTTP answer is still valid.
      if (source === "call" && error instanceof HomeRefusal && error.status === 403) return;
      if (source === "migrate") throw new PreparationInterrupted();
      throw error;
    }
    const last = report.events?.at(-1);
    if (last && !signal.aborted) {
      // No subscriptions are active. Acknowledge only the page the Home
      // accepted, without recursively consuming events from the next page.
      const ack = openInvocation(this.#db(), { track: this.#track });
      signal.addEventListener("abort", ack.stop, { once: true });
      try {
        await entry.eventsTaken(last.seq, ack.bridge as unknown as AppInvocation);
      } finally {
        signal.removeEventListener("abort", ack.stop);
        ack.end("events acknowledged");
      }
    }
  }

  /**
   * One invocation of plugin code under the grant the Home issued. It ends by its deadline
   * (`limits.invocationMs`) whatever the plugin does: a stop asks the plugin to give up and
   * brings the deadline to `limits.stopGraceMs` away, and past the deadline the invocation
   * settles as interrupted (`#timedOut`).
   */
  async #call<T>(
    stamp: Stamp,
    source: Source,
    request: Request,
    invoke: (entry: AppEntrypoint, db: AppInvocation) => Promise<T>,
    caller: string | null = null,
    stopped?: AbortSignal,
  ): Promise<T> {
    const { signal } = this.#lifetime;
    const key = crypto.randomUUID();
    const expired = Promise.withResolvers<never>();
    expired.promise.catch(() => {});
    const bounded = <V>(work: Promise<V>) => Promise.race([work, expired.promise]);
    const { entry, release, isolate } = this.#entry(stamp, key);
    // A migration that loses its isolate or its transaction is retried by the publisher.
    const reason = () =>
      source === "migrate"
        ? new PreparationInterrupted()
        : signal.aborted
          ? (signal.reason as Error)
          : new Interrupted("TimedOut");
    const endsBy = request.headers.has(headers.context) ? callContext(request).endsBy : undefined;
    let endsAt = Math.min(endsBy ?? Infinity, Date.now() + limits.invocationMs[source]);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(deadline);
      deadline = setTimeout(
        () => this.#timedOut(stamp, isolate, key),
        Math.max(0, endsAt - Date.now()),
      );
    };
    const bridge = openInvocation(this.#db(), {
      ...(source === "migrate" ? { onTransactionAborted: () => this.#retire(stamp, isolate) } : {}),
      track: this.#track,
      onWorkQueued: () => {
        if (!signal.aborted)
          this.ctx.waitUntil(home(this.env, "/work-queued", stamp).catch(() => {}));
      },
    });
    const live = () => {
      signal.throwIfAborted();
      if (!this.#calls.has(key)) throw new Error("Invocation ended");
    };
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const expire = () => {
      clearTimeout(deadline);
      expired.reject(reason());
    };
    const stop = () => {
      running.stopped = true;
      bridge.stop();
      endsAt = Math.min(endsAt, Date.now() + (source === "migrate" ? 0 : limits.stopGraceMs));
      schedule();
    };
    const running: Running = {
      stamp,
      caller,
      env: this.env,
      live,
      done,
      track: this.#track,
      signal,
      isolate,
      expire,
      abandon: stop,
    };
    this.#calls.set(key, running);
    schedule();
    signal.addEventListener("abort", stop, { once: true });
    request.signal.addEventListener("abort", stop, { once: true });
    stopped?.addEventListener("abort", stop, { once: true });
    const end = () => {
      clearTimeout(deadline);
      release();
      signal.removeEventListener("abort", stop);
      request.signal.removeEventListener("abort", stop);
      stopped?.removeEventListener("abort", stop);
      this.#calls.delete(key);
      if (
        this.#tainted.has(isolate) &&
        !Array.from(this.#calls.values()).some((call) => call.isolate === isolate)
      )
        this.#retire(stamp, isolate);
      bridge.end(signal.aborted ? (signal.reason as Error).message : "call complete");
      resolve();
    };
    let deferred = false;
    try {
      const work = invoke(entry, bridge.bridge as unknown as AppInvocation).catch(async (error) => {
        // A rejected method can still have queued a job. Keep its invocation
        // live until the Home has accepted the report.
        if (await bridge.reportWithin(60000)) await this.#take(stamp, source, bridge, entry);
        throw error;
      });
      work.catch(() => {});
      const result = await bounded(work);
      const report = this.#take(stamp, source, bridge, entry);
      report.catch(() => {});
      if (result instanceof Response && result.body) {
        // serve() reports only after pipeTo has drained. Stream straight through
        // and keep the invocation live through both the body and its report.
        const { readable, writable, framed, cut } = responsePipe(result.headers);
        const pipe = new AbortController();
        running.abandon = () => {
          const error = new Error("The Home stopped reading the plugin's answer.");
          stop();
          // Fail the body first: aborting the pipe waits for a write the Home will never read.
          cut(error);
          pipe.abort(error);
        };
        const body = result.body.pipeTo(writable, {
          preventClose: true,
          signal: AbortSignal.any([signal, pipe.signal]),
        });
        deferred = true;
        this.ctx.waitUntil(
          bounded(Promise.all([body, report]))
            .then(
              // The pipe may already have drained when shutdown interrupts
              // the report. It must not turn that interruption into EOF.
              () => (signal.aborted ? cut(signal.reason) : writable.close()),
              async (error) => {
                stop();
                cut(error);
                pipe.abort(error);
                await bounded(Promise.allSettled([body, report])).catch(() => {});
              },
            )
            .finally(end),
        );
        signal.throwIfAborted();
        const responseHeaders = pluginHeaders(result);
        responseHeaders.delete("content-length");
        // A framed body carries the plugin's own bytes: workerd must not encode the frames.
        if (framed) {
          responseHeaders.delete("content-encoding");
          responseHeaders.set(headers.framed, "1");
        }
        return new Response(readable, {
          status: result.status,
          statusText: result.statusText,
          headers: responseHeaders,
        }) as T;
      }
      await bounded(report);
      signal.throwIfAborted();
      if (result instanceof Response)
        return new Response(null, {
          status: result.status,
          statusText: result.statusText,
          headers: pluginHeaders(result),
        }) as T;
      return result;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      if (!deferred) end();
    }
  }

  /**
   * The migrations applied to the plugin's database, with the digest each had when it ran. The
   * migrations a prepare was about to run (`applying`) are settled first: those whose id the
   * database records join them, the rest are dropped. A recorded digest never changes, through a
   * retry or a rollback to an older build. Throws, keeping that intent, when the database cannot be
   * read, so no later prepare can write another over it.
   */
  async #applied() {
    const known = this.ctx.storage.kv.get<Migration[]>("applied") ?? [];
    const intended = this.ctx.storage.kv.get<Migration[]>("applying");
    if (!intended) return known;
    const read = async (sql: string, params: number[] = []) => {
      const result = await this.#db().readOnly({
        sql,
        params,
        maxRows: intended.length,
        maxCellChars: 100,
        maxBytes: 1_000_000,
      });
      if (!result.ok)
        throw new Error("Cannot read the plugin's applied migrations: " + result.error.message);
      return result.value.rows;
    };
    // Without the table, no migration ran.
    const table = await read(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'apps_migrations'",
    );
    const ids = new Set(
      table.length === 0
        ? []
        : (
            await read(
              "SELECT migration_id FROM apps_migrations WHERE migration_id IN (" +
                intended.map(() => "?").join(", ") +
                ")",
              intended.map((m) => m.id),
            )
          ).map((row) => Number(row[0])),
    );
    const applied = [...known, ...intended.filter((m) => ids.has(m.id))];
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.kv.put("applied", applied);
      this.ctx.storage.kv.delete("applying");
    });
    return applied;
  }

  async #prepare(stamp: Stamp, request: Request) {
    if (this.#preparing) return failure("A build is being prepared.", 409);
    this.#preparing = true;
    try {
      // Plugin code runs in describe() too, under the deadline a migration has.
      const endsBy = request.headers.has(headers.context) ? callContext(request).endsBy : undefined;
      const ms =
        Math.min(endsBy ?? Infinity, Date.now() + limits.invocationMs.migrate) - Date.now();
      const { description, migrations: next } = await this.#exports.Dispatch.inspect(
        stamp.build,
        Math.max(0, ms),
      );
      const known = await this.#applied();
      const latest = Math.max(0, ...known.map((m) => m.id));
      for (const m of next) {
        const previous = known.find((item) => item.id === m.id);
        if (previous && (previous.file !== m.file || previous.digest !== m.digest))
          throw new Error("Cannot change applied migration " + m.file);
        if (!previous && m.id <= latest)
          throw new Error("Cannot insert a lower-numbered migration " + m.file);
      }
      // The plugin's database records which migrations ran, and only the host what they were: their
      // digests are on disk before any of them can commit, whenever the process dies.
      const intended = next.filter((m) => m.id > latest);
      if (intended.length > 0) {
        this.ctx.storage.kv.put("applying", intended);
        await this.ctx.storage.sync();
      }
      try {
        request.signal.throwIfAborted();
        const migrated = await this.#call(stamp, "migrate", request, (entry, db) =>
          entry.migrate(db),
        );
        return Response.json({ description, migrated });
      } finally {
        // An unreadable database leaves the intent for the next prepare to settle first.
        await this.#applied().catch(() => {});
      }
    } catch (error) {
      if (error instanceof PreparationInterrupted) return failure(error.message, 503);
      throw error;
    } finally {
      this.#preparing = false;
    }
  }

  async #serve(request: Request, plugin: string) {
    const named = build.parse(request.headers.get(headers.build));
    const context = callContext(request);
    if (context.build !== undefined && context.build !== named) return failure("Mismatched build");
    const caller = request.headers.get(headers.caller);
    const forwarded = new Headers(request.headers);
    for (const key of ["authorization", ...Object.values(headers), IDENTITY_HEADER, CALL_HEADER])
      forwarded.delete(key);
    if (caller)
      forwarded.set(
        IDENTITY_HEADER,
        JSON.stringify({ user: { id: caller }, organization: { id: "local" } }),
      );
    const { endsBy: _endsBy, ...call } = context;
    forwarded.set(CALL_HEADER, JSON.stringify({ ...call, build: named }));
    return this.#call(
      { plugin, build: named, invocation: context.invocation },
      "call",
      request,
      (entry, db) => entry.serve(new Request(request, { headers: forwarded }), db),
      caller,
    );
  }

  // Stop admission and callbacks first. The runner still needs SQL to release
  // shards and finish its report. Only retire code and storage once every call
  // (including response pipes), the wake and outstanding I/O have settled: each
  // stopped invocation settles within the stop grace, cooperative or not.
  async #drain(plugin: string, reason: InvocationEnded["error"]["reason"]) {
    this.#lifetime.abort(new Interrupted(reason));
    await Promise.allSettled([this.#waking, ...Array.from(this.#calls.values(), (c) => c.done)]);
    await Promise.allSettled(this.#pendingIO);
    await forget(this.#exports.Eviction, plugin);
    if (reason === "PluginRemoved") {
      this.ctx.facets.delete(APP_DATABASE_FACET);
      await this.ctx.storage.deleteAll();
    }
  }

  /** One background run of the active build at a time, under the grant the Home issued. */
  async #wake(stamp: Stamp, request: Request) {
    if (this.#waking) return failure("A wake is running.", 409);
    const stop = (this.#wakeStop = new AbortController());
    const waking = this.#call(
      stamp,
      "wake",
      request,
      (entry, db) => entry.wake(db),
      null,
      stop.signal,
    );
    this.#waking = waking.then(
      () => {},
      () => {},
    );
    try {
      await waking;
      return accepted();
    } catch (error) {
      // The Home stopped this wake itself; a drain of the plugin still ends it as interrupted.
      if (stop.signal.aborted && !this.#lifetime.signal.aborted) return accepted();
      throw error;
    } finally {
      this.#waking = undefined;
      this.#wakeStop = undefined;
    }
  }

  override async fetch(request: Request) {
    try {
      return lingering(await this.#route(request));
    } catch (error) {
      if (!(error instanceof Interrupted)) throw error;
      const { reason, message } = error;
      return lingering(
        Response.json({ ok: false, error: { reason, message } } satisfies InvocationEnded, {
          status: 410,
          headers: { [headers.ended]: "1" },
        }),
      );
    }
  }

  async #route(request: Request) {
    const path = new URL(request.url).pathname;
    const plugin = request.headers.get(headers.plugin)!;
    if (path === "/__host/remove" && request.method === "POST" && this.#removing) {
      await this.#removing;
      return accepted();
    }
    const { signal } = this.#lifetime;
    if (signal.aborted) return failure(signal.reason.message, 409);
    if (!path.startsWith("/__host/")) return this.#serve(request, plugin);
    if (request.method !== "POST") return failure("Expected POST", 405);
    if (!Object.hasOwn(routes, path)) return failure("Unknown host route", 404);
    const body =
      path === "/__host/stop-wake" || path === "/__host/remove" ? undefined : await request.json();
    // A slow request body must not admit an old call into a new installation.
    signal.throwIfAborted();
    const stamp = (build: string, invocation = callContext(request).invocation) => ({
      build,
      invocation,
      plugin,
    });
    switch (path) {
      case "/__host/prepare": {
        const input = routes[path].input.parse(body);
        return this.#prepare(stamp(input.build), request);
      }
      case "/__host/activate": {
        const next = routes[path].input.parse(body);
        const active = this.#active;
        if (this.#preparing) return failure("A build is being prepared.", 409);
        if (active && active.build !== next.build) {
          try {
            await this.#drain(plugin, "BuildReplaced");
          } finally {
            this.#lifetime = new AbortController();
          }
        }
        this.ctx.storage.kv.put("active", { build: next.build });
        return accepted();
      }
      case "/__host/wake": {
        const { build } = routes[path].input.parse(body);
        const active = this.#active;
        if (!active) return failure("No active build", 409);
        if (active.build !== build) return failure("Build is no longer active", 409);
        return this.#wake(stamp(build), request);
      }
      case "/__host/stop-wake":
        this.#wakeStop?.abort();
        await this.#waking;
        return accepted();
      case "/__host/stop-call": {
        const { invocation } = routes[path].input.parse(body);
        const calls = Array.from(this.#calls.values()).filter(
          (call) => call.stamp.invocation === invocation,
        );
        for (const call of calls) call.abandon();
        // Answer once it has ended, so the answer says whether its code was left to run on.
        await Promise.all(calls.map((call) => call.done));
        return accepted();
      }
      case "/__host/query":
        return Response.json(
          await this.#track(this.#db().readOnly(routes[path].input.parse(body))),
        );
      case "/__host/account-event": {
        const { build, event } = routes[path].input.parse(body);
        return Response.json(
          await this.#call(stamp(build, event.invocation), "hook", request, (entry, db) =>
            entry.accountEvent(event, db),
          ),
        );
      }
      case "/__host/check-account": {
        const { build, account, invocation } = routes[path].input.parse(body);
        return Response.json(
          await this.#call(stamp(build, invocation), "check", request, (entry, db) =>
            entry.checkAccount(account, db, { invocation }),
          ),
        );
      }
      case "/__host/run": {
        const input = routes[path].input.parse(body);
        if (input.action === "runJob" && input.once) {
          if (this.#active || !plugin.startsWith("try-"))
            return failure("Only an inactive plugin draft can run a single slot.");
        } else if (this.#active?.build !== input.build)
          return failure("Build is no longer active", 409);
        const result = await this.#call(stamp(input.build), "run", request, (entry, db) =>
          input.action === "runJob"
            ? entry.runJob(input.run, db)
            : input.action === "cancel"
              ? entry.cancelRun(input.run, db)
              : entry.rerunRun(input.run, db),
        );
        // A try never activates the object, so the Home never wakes it.
        if (input.action === "runJob" && input.once && result.ok)
          await this.#call(stamp(input.build), "run", request, (entry, db) =>
            entry.wake(db, input.run.name),
          );
        return Response.json(result);
      }
      case "/__host/remove": {
        // Preparation commits migrations independently of the host's hash
        // record. Refuse removal until both sides agree about what was applied.
        if (this.#preparing) return failure("A build is being prepared.", 409);
        this.#removing = this.#drain(plugin, "PluginRemoved");
        try {
          await this.#removing;
          return accepted();
        } finally {
          this.#lifetime = new AbortController();
          this.#removing = undefined;
        }
      }
      default:
        return failure("Unknown host route", 404);
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (request.headers.get("authorization") !== "Bearer " + env.HOST_TOKEN)
      return failure("Unauthorized", 401);
    const path = new URL(request.url).pathname;
    if (path === "/__host/health")
      return request.method === "GET"
        ? lingering(Response.json({ ok: true, workerdVersion: WORKERD_VERSION }))
        : failure("Expected GET", 405);
    if (path === "/__host/compile")
      return request.method === "POST"
        ? lingering(Response.json(await compilePlugin(env, request, ctx)))
        : failure("Expected POST", 405);
    const plugin = request.headers.get(headers.plugin);
    if (!plugin || plugin.length > 1024) return failure("Missing or invalid plugin");
    const forwarded = new Headers(request.headers);
    forwarded.delete("authorization");
    try {
      return await env.PLUGINS.get(env.PLUGINS.idFromName(plugin)).fetch(
        new Request(request, { headers: forwarded }),
      );
    } catch (error) {
      return failure(error instanceof Error ? error.message.slice(0, 2000) : "Plugin failed", 500);
    }
  },
};
