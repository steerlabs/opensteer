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
  headers,
  routes,
  type Stamp,
  type CallbackInput,
  type CallContext,
} from "../protocol.ts";
import { APP_DATABASE_FACET, openInvocation, type Invocation } from "./app-database.ts";
import {
  Accounts,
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
import { acquire, discard, forget, type Eviction } from "./residency.ts";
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
  Response.json({ ok: false, error: message }, { status });
const earlier = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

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
  async inspect(build: string) {
    const code = await readBuild(this.env, build);
    return {
      description: await describe(this.env.LOADER, code.modules),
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

export class PluginHost extends DurableObject<Env> {
  #calls = new Map<string, { call: Call; bridge: Invocation }>();
  #waking: Promise<void> | undefined;
  #pending: { source: "wake" | "alarm" | "queued"; invocation: string | undefined } | undefined;
  #duringWake: number | null = null;
  #preparing = false;
  #removing = false;

  get #exports() {
    return (this.ctx as unknown as { exports: Exports }).exports;
  }
  get #active() {
    return this.ctx.storage.kv.get<Stamp>("active");
  }
  #db() {
    return this.ctx.facets.get(APP_DATABASE_FACET, () => ({
      class: this.#exports.AppDatabase,
    })) as unknown as AppSql;
  }

  capability(key: string, kind: "accounts" | "settings" | "pages" | "telemetry" | "files") {
    const found = this.#calls.get(key);
    if (!found) throw new Error("This invocation has ended");
    const { call } = found;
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
        return new Files(this.ctx.storage, call.live);
    }
  }

  #entry({ plugin, build }: Stamp, key: string) {
    const { name, release } = acquire(this.#exports.Eviction, this.ctx, plugin, build);
    const entry = this.#exports.Dispatch({
      props: { plugin, build, key, name },
    }) as unknown as AppEntrypoint;
    return { entry, release };
  }

  async #arm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current)
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 5, at));
  }
  async #take(stamp: Stamp, source: Source, bridge: Invocation, entry: AppEntrypoint, key: string) {
    const raw = await bridge.reportWithin(60000);
    if (!raw) throw new Error("Plugin did not report.");
    const report = checkedReport(raw, stamp.build);
    if (this.#calls.has(key)) {
      if (source === "wake" || source === "alarm" || source === "queued") {
        const at = earlier(report.nextWakeAt, this.#duringWake);
        report.nextWakeAt = at;
        if (at === null) await this.ctx.storage.deleteAlarm();
        else await this.ctx.storage.setAlarm(Math.max(Date.now() + 5, at));
      } else if (report.nextWakeAt !== null) {
        if (this.#waking) this.#duringWake = earlier(this.#duringWake, report.nextWakeAt);
        await this.#arm(report.nextWakeAt);
      }
      if (!this.#calls.has(key)) return;
      await home(this.env, "/report", { ...stamp, source, report });
      const last = report.events?.at(-1);
      if (last && this.#calls.has(key)) {
        // No subscriptions are active. Acknowledge only the page the Home
        // accepted, without recursively consuming events from the next page.
        const ack = openInvocation(this.#db());
        try {
          await entry.eventsTaken(last.seq, ack.bridge as unknown as AppInvocation);
        } finally {
          ack.end("events acknowledged");
        }
      }
    }
  }

  async #call<T>(
    stamp: Stamp,
    source: Source,
    invoke: (entry: AppEntrypoint, db: AppInvocation) => Promise<T>,
    request?: Request,
    caller: string | null = null,
  ): Promise<T> {
    const key = crypto.randomUUID();
    const bridge = openInvocation(this.#db(), {
      onWorkQueued: () => {
        if (!this.#removing) this.ctx.waitUntil(this.#wake("queued"));
      },
    });
    const live = () => {
      if (!this.#calls.has(key)) throw new Error("Invocation ended");
    };
    this.#calls.set(key, { call: { stamp, caller, env: this.env, live }, bridge });
    const stop = () => bridge.stop();
    request?.signal.addEventListener("abort", stop, { once: true });
    const { entry, release } = this.#entry(stamp, key);
    const end = () => {
      release();
      request?.signal.removeEventListener("abort", stop);
      this.#calls.delete(key);
      bridge.end("call complete");
    };
    let deferred = false;
    try {
      const result = await invoke(entry, bridge.bridge as unknown as AppInvocation).catch(
        async (error) => {
          // Even a rejected method can have queued a job. A missing entrypoint
          // cannot report, so do not hold its caller open for the full report limit.
          deferred = true;
          this.ctx.waitUntil(this.#take(stamp, source, bridge, entry, key).finally(end));
          throw error;
        },
      );
      const report = this.#take(stamp, source, bridge, entry, key);
      if (result instanceof Response && result.body) {
        // serve() reports only after pipeTo has drained. Stream straight through
        // and keep the invocation live through both the body and its report.
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        const body = result.body.pipeTo(writable, { preventClose: true });
        deferred = true;
        this.ctx.waitUntil(
          Promise.all([body, report])
            .then(
              () => writable.close(),
              async (error) => {
                stop();
                await writable.abort(error).catch(() => undefined);
                await report;
              },
            )
            .finally(end),
        );
        const responseHeaders = new Headers(result.headers);
        responseHeaders.delete("content-length");
        return new Response(readable, {
          status: result.status,
          statusText: result.statusText,
          headers: responseHeaders,
        }) as T;
      }
      await report;
      return result;
    } finally {
      if (!deferred) end();
    }
  }

  #nextWake() {
    return this.#pending;
  }
  #wake(source: "wake" | "alarm" | "queued", invocation?: string): Promise<void> {
    if (this.#waking) {
      if (invocation !== undefined || !this.#pending) this.#pending = { source, invocation };
      return this.#waking;
    }
    this.#waking = (async () => {
      for (;;) {
        this.#pending = undefined;
        this.#duringWake = null;
        const active = this.#active;
        if (!active || this.#removing) return;
        const stamp = { ...active, invocation: invocation ?? active.invocation };
        try {
          await this.#call(stamp, source, (entry, db) => entry.wake(db));
        } catch (error) {
          if (!this.#removing && this.#active?.build === active.build)
            await this.#arm(Date.now() + 1000);
          throw error;
        }
        const next = this.#nextWake();
        if (!next) return;
        source = next.source;
        invocation = next.invocation;
      }
    })().finally(() => {
      this.#waking = undefined;
    });
    return this.#waking;
  }
  override async alarm() {
    await this.#wake("alarm");
  }

  async #prepare(stamp: Stamp) {
    if (this.#preparing) return failure("A build is being prepared.", 409);
    this.#preparing = true;
    try {
      const { description, migrations: next } = await this.#exports.Dispatch.inspect(stamp.build);
      const known = this.ctx.storage.kv.get<Migration[]>("applied") ?? [];
      const latest = Math.max(0, ...known.map((m) => m.id));
      for (const m of next) {
        const previous = known.find((item) => item.id === m.id);
        if (previous && (previous.file !== m.file || previous.digest !== m.digest))
          throw new Error("Cannot change applied migration " + m.file);
        if (!previous && m.id <= latest)
          throw new Error("Cannot insert a lower-numbered migration " + m.file);
      }
      try {
        const migrated = await this.#call(stamp, "migrate", (entry, db) => entry.migrate(db));
        return Response.json({ description, migrated });
      } finally {
        // Each migration commits independently. Keep hashes even when a later
        // migration failed, and keep newer hashes across a rollback.
        const applied = await this.#db().readOnly({
          sql: "SELECT migration_id FROM apps_migrations",
          maxRows: 100000,
          maxCellChars: 100,
          maxBytes: 10000000,
        });
        if (applied.ok) {
          const ids = new Set(applied.value.rows.map((row) => Number(row[0])));
          this.ctx.storage.kv.put("applied", [
            ...known,
            ...next.filter((m) => m.id > latest && ids.has(m.id)),
          ]);
        }
      }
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
    forwarded.set(CALL_HEADER, JSON.stringify({ ...context, build: named }));
    return this.#call(
      { plugin, build: named, invocation: context.invocation },
      "call",
      (entry, db) => entry.serve(new Request(request, { headers: forwarded }), db),
      request,
      caller,
    );
  }

  override async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    const plugin = request.headers.get(headers.plugin)!;
    if (this.#removing) return failure("Plugin is being removed", 409);
    if (!path.startsWith("/__host/")) return this.#serve(request, plugin);
    if (request.method !== "POST") return failure("Expected POST", 405);
    const stamp = (build: string, invocation = callContext(request).invocation) => ({
      build,
      invocation,
      plugin,
    });
    switch (path) {
      case "/__host/prepare": {
        const input = routes[path].input.parse(await request.json());
        return this.#prepare(stamp(input.build));
      }
      case "/__host/activate": {
        const input = routes[path].input.parse(await request.json());
        this.ctx.storage.kv.put("active", stamp(input.build));
        await this.#wake("wake");
        return accepted();
      }
      case "/__host/wake": {
        if (!this.#active) return failure("No active build", 409);
        await this.#wake(
          "wake",
          request.headers.has(headers.context) ? callContext(request).invocation : undefined,
        );
        return accepted();
      }
      case "/__host/query":
        return Response.json(
          await this.#db().readOnly(routes[path].input.parse(await request.json())),
        );
      case "/__host/account-event": {
        const { build, event } = routes[path].input.parse(await request.json());
        return Response.json(
          await this.#call(stamp(build, event.invocation), "hook", (entry, db) =>
            entry.accountEvent(event, db),
          ),
        );
      }
      case "/__host/check-account": {
        const { build, account, invocation } = routes[path].input.parse(await request.json());
        return Response.json(
          await this.#call(stamp(build, invocation), "check", (entry, db) =>
            entry.checkAccount(account, db, { invocation }),
          ),
        );
      }
      case "/__host/run": {
        const input = routes[path].input.parse(await request.json());
        return Response.json(
          await this.#call(stamp(input.build), "run", (entry, db) =>
            input.action === "runJob"
              ? entry.runJob(input.run, db)
              : input.action === "cancel"
                ? entry.cancelRun(input.run, db)
                : entry.rerunRun(input.run, db),
          ),
        );
      }
      case "/__host/remove": {
        if (this.#preparing) return failure("A build is being prepared.", 409);
        this.#removing = true;
        try {
          for (const { bridge } of this.#calls.values()) {
            bridge.stop();
            bridge.end("plugin removed");
          }
          this.#pending = undefined;
          this.#calls.clear();
          await forget(this.#exports.Eviction, plugin);
          this.ctx.facets.delete(APP_DATABASE_FACET);
          await this.ctx.storage.deleteAlarm();
          await this.ctx.storage.deleteAll();
          return accepted();
        } finally {
          this.#removing = false;
        }
      }
      default:
        return failure("Unknown host route", 404);
    }
  }
}

export default {
  async fetch(request: Request, env: Env) {
    if (request.headers.get("authorization") !== "Bearer " + env.HOST_TOKEN)
      return failure("Unauthorized", 401);
    const path = new URL(request.url).pathname;
    if (path === "/__host/health")
      return request.method === "GET"
        ? Response.json({ ok: true, workerdVersion: WORKERD_VERSION })
        : failure("Expected GET", 405);
    if (path === "/__host/compile")
      return request.method === "POST"
        ? Response.json(await compilePlugin(env, request))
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
