import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { frameBytes, headers, hostHeader, invocationEnded, limits } from "../src/protocol.ts";
import { Home, fixture } from "./home.ts";

const home = new Home();
const alice = "alice",
  bob = "bob";
const ledger = "ledger";
const handle = /^oscred_[a-f0-9]+_$/u;
const bank = home.link(ledger, alice, "personal");
const tool = (name: string, args: Record<string, unknown> = {}, user = alice) =>
  home.tool(ledger, user, name, args);
const content = async (name: string, args: Record<string, unknown> = {}, user = alice) => {
  const { result } = await tool(name, args, user);
  expect(result.isError).not.toBe(true);
  return result.structuredContent;
};
beforeAll(async () => {
  await home.worker.start();
  await home.stage(ledger, await fixture(ledger));
});
afterAll(() => home.worker.stop());

test("validates the launch bearer before routing", async () => {
  const url = home.worker.url + "/__host/health";
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  expect(await home.control("/__host/health", undefined)).toEqual({
    ok: true,
    workerdVersion: "1.20260918.1",
  });
  expect((await home.worker.request("/mcp")).status).toBe(400);
  expect((await home.worker.request("/__host/compile")).status).toBe(405);
  // No plugin code has run yet, so none can be running on.
  const health = await home.request("/__host/health", { method: "GET" });
  expect(health.headers.has(headers.lingering)).toBe(false);
});

test("installs the build from disk, describes its accounts and discovers MCP tools", async () => {
  const { description, migrated } = await home.install(ledger);
  expect(description.accounts).toMatchObject([
    { name: "bank", owner: "user", provider: { hosts: ["api.bank.example"] } },
  ]);
  expect(description.scheduledJobs).toMatchObject([{ name: "tick" }]);
  expect(migrated.applied).toEqual([[1, "init"]]);
  const { result } = await home.mcp(ledger, alice, "tools/list");
  expect(result.tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "count",
        annotations: expect.objectContaining({ readOnlyHint: true }),
      }),
      expect.objectContaining({ name: "transfer" }),
    ]),
  );
  expect(
    result.tools.find((t: { name: string }) => t.name === "transfer").annotations?.readOnlyHint,
  ).not.toBe(true);
});

test("forwards account checks and both link transitions with their Home invocation", async () => {
  const build = home.builds.get(ledger)!;
  const account = {
    name: "bank",
    owner: { kind: "user" as const, userId: alice },
    accountId: bank.accountId,
  };
  const invoke = (invocation: string) => ({ plugin: ledger, user: alice, invocation });
  const profile = { status: "unchecked" };
  expect(
    await home.control(
      "/__host/check-account",
      { build, account, invocation: "check" },
      invoke("check"),
    ),
  ).toEqual({ ok: true, value: profile });
  for (const kind of ["linked", "unlinking"] as const) {
    const event = {
      kind,
      id: kind,
      invocation: kind,
      cause: kind === "linked" ? ("link" as const) : ("unlink" as const),
      account: { ...account, label: bank.label, externalId: null },
    };
    expect(await home.control("/__host/account-event", { build, event }, invoke(kind))).toEqual(
      kind === "linked" ? { ok: true, profile } : { ok: true },
    );
  }
  for (const invocation of ["check", "linked", "unlinking"])
    expect(home.reports.find((r) => r.invocation === invocation)?.source).toBe(
      invocation === "check" ? "check" : "hook",
    );
});

test("cancel and rerun reach the selected build's run controller", async () => {
  const build = home.builds.get(ledger)!;
  const run = { kind: "scheduled" as const, job: "missing", slot: "2026-12-11T00:00:00.000Z" };
  for (const action of ["cancel", "rerun"] as const)
    expect(
      await home.control("/__host/run", { build, action, run }, { plugin: ledger }),
    ).toMatchObject({ ok: false, error: { reason: "UnknownJob" } });
});

test("shares one SQL bridge per plugin while the app partitions notes by caller", async () => {
  expect(await content("remember", { ref: "r1" })).toEqual({ notes: 1 });
  expect(await content("remember", { ref: "r1" })).toEqual({ notes: 1 });
  expect(await content("remember", { ref: "r2" })).toEqual({ notes: 2 });
  expect(await content("count")).toEqual({ notes: 2 });
  expect(await content("count", {}, bob)).toEqual({ notes: 0 });
});

test("substitutes the credential only at the declared destination and seals the echo", async () => {
  const balance = await content("balance");
  const sent = home.provider.at(-1)!;
  expect(sent.url.href).toBe("https://api.bank.example/balance");
  expect(sent.headers.authorization).toBe("Bearer " + bank.fields.api_key);
  expect(balance).toMatchObject({ balance: 42, echoed: expect.stringMatching(handle) });
  const held = await content("leak");
  expect(held).toEqual({ held: expect.stringMatching(handle), region: "east" });
  const before = home.provider.length;
  const refused = await content("exfiltrate");
  expect(refused).toMatchObject({ status: 403 });
  expect((await tool("balance", {}, bob)).result.isError).toBe(true);
  expect(home.provider).toHaveLength(before);
  expect(await content("key_in_body", { note: "x" })).toEqual({ accepted: true });
  expect(JSON.parse(home.provider.at(-1)!.body)).toEqual({
    note: "x",
    apiKey: bank.fields.api_key,
  });
  expect(JSON.stringify([held, balance, refused, home.calls])).not.toContain(bank.fields.api_key);
});

test("a Home approval binds the exact call and survives a worker restart without a second write", async () => {
  const sent = () => home.provider.filter((p) => p.url.pathname === "/transfer");
  const args = { to: "carol", amount: 50 };
  const pending = {
    plugin: ledger,
    build: home.builds.get(ledger),
    caller: alice,
    tool: "transfer",
    args,
  };
  let approved = false;
  let receipt: unknown;
  const resume = async (call: typeof pending) => {
    if (!approved) return "pending";
    if (JSON.stringify(call) !== JSON.stringify(pending)) return "context-changed";
    receipt ??= await content(call.tool, call.args, call.caller);
    return receipt;
  };
  expect(await resume(pending)).toBe("pending");
  approved = true;
  expect(await resume({ ...pending, args: { ...args, amount: 50_000 } })).toBe("context-changed");
  expect(await resume({ ...pending, caller: bob })).toBe("context-changed");
  expect(sent()).toHaveLength(0);
  const previous = home.worker.token;
  await home.worker.restart();
  expect(
    (
      await fetch(home.worker.url + "/__host/health", {
        headers: { authorization: "Bearer " + previous },
      })
    ).status,
  ).toBe(401);
  expect(await resume(pending)).toMatchObject({ transferId: "t-1" });
  expect(await resume(pending)).toEqual(receipt);
  expect(sent()).toHaveLength(1);
  expect(sent()[0]!.headers.authorization).toBe("Bearer " + bank.fields.api_key);
  expect(JSON.stringify([pending, receipt, home.reports])).not.toContain(bank.fields.api_key);
  expect(await content("count")).toEqual({ notes: 2 });
});

test("the Home's clock wakes the active build without a caller, and a failing call still reports the next slot", async () => {
  const count = home.reports.length;
  await vi.waitFor(
    () =>
      expect(
        home.reports
          .slice(count)
          .some(
            (r) =>
              r.source === "wake" &&
              r.plugin === ledger &&
              r.report.batch?.runs?.some((run) => run.status === "completed"),
          ),
      ).toBe(true),
    { timeout: 4000 },
  );
  expect((await home.rows(ledger, "SELECT count(*) FROM runs"))[0]![0]).toBeGreaterThan(0);
  expect((await tool("balance", {}, bob)).result.isError).toBe(true);
  expect(home.reports.findLast((r) => r.source === "call")?.report.nextWakeAt).toEqual(
    expect.any(Number),
  );
  const build = home.builds.get(ledger)!;
  expect(
    await home.control(
      "/__host/run",
      { build, action: "runJob", run: { name: "tick" } },
      { plugin: ledger },
    ),
  ).toMatchObject({ ok: true, value: { action: "started" } });
});

test("removing a plugin deletes the facet and refuses its wakes, even when repeated", async () => {
  for (let i = 0; i < 2; i++)
    expect(await home.control("/__host/remove", undefined, { plugin: ledger })).toEqual({
      ok: true,
    });
  expect(await home.rows(ledger, "SELECT name FROM sqlite_master WHERE name='notes'")).toEqual([]);
  await expect(home.wake(ledger)).rejects.toThrow("No active build");
  expect((await home.install(ledger)).migrated.applied).toEqual([[1, "init"]]);
  expect(await content("count")).toEqual({ notes: 0 });
  await home.control("/__host/remove", undefined, { plugin: ledger });
});

test("several linked accounts in one slot keep their owner and credentials", async () => {
  const plugin = "multi";
  await home.stage(plugin, await fixture(plugin));
  expect((await home.install(plugin)).description.accounts[0]?.many).toBe(true);
  const accounts = ["work", "home"].map((label) => home.link(plugin, alice, label));
  const list = async (user: string) =>
    (await home.tool(plugin, user, "my_accounts")).result.structuredContent;
  expect(await list(alice)).toEqual(accounts.map(({ accountId: id, label }) => ({ id, label })));
  for (const grant of accounts) {
    const { result } = await home.tool(plugin, alice, "whoami", { accountId: grant.accountId });
    expect(result.structuredContent.account).toBe(grant.label);
    expect(home.provider.at(-1)?.headers.authorization).toBe("Bearer " + grant.fields.api_key);
  }
  const before = home.provider.length;
  expect(await list(bob)).toEqual([]);
  expect(
    (await home.tool(plugin, bob, "whoami", { accountId: accounts[0]!.accountId })).result.isError,
  ).toBe(true);
  expect(home.provider).toHaveLength(before);
});

test("signed input_required state survives a restart and refuses a tampered answer", async () => {
  const plugin = "asker";
  await home.stage(plugin, await fixture(plugin));
  await home.install(plugin);
  const clear = (extra = {}) => home.tool(plugin, alice, "clear_notes", {}, extra);
  for (const text of ["a", "b"]) await home.tool(plugin, alice, "add_note", { text });
  const { result } = await clear();
  expect(result.resultType).toBe("input_required");
  const key = Object.keys(result.inputRequests)[0]!;
  expect(result.inputRequests[key].params.message).toBe("Delete all notes?");
  expect(result.requestState).toEqual(expect.any(String));
  const inputResponses = { [key]: { action: "accept", content: { confirm: true } } };
  await home.worker.restart();
  const tampered = result.requestState.slice(0, -6) + "AAAAAA";
  const forged = await clear({ requestState: tampered, inputResponses });
  expect(forged.result?.resultType).not.toBe("complete");
  expect(forged.error?.message).toContain("requestState failed verification");
  expect(await home.rows(plugin, "SELECT count(*) FROM notes")).toEqual([[2]]);
  const answered = await clear({ requestState: result.requestState, inputResponses });
  expect(answered.result.structuredContent).toMatchObject({ outcome: "deleted 2" });
  expect(await home.rows(plugin, "SELECT count(*) FROM notes")).toEqual([[0]]);
});

test("lists a per-call approval rule and answers it without making the provider call", async () => {
  const plugin = "approval";
  const sent = home.provider.length;
  await home.stage(plugin, {
    "index.ts": `
    import {McpServer} from "apps";
    import {OpenApi} from "apps/openapi";
    import {Layer} from "effect";
    import {McpProtocol} from "effect/ai";
    const origin="https://api.pets.example";
    const document={
      openapi:"3.1.0",info:{title:"Pets",version:"1.0.0"},servers:[{url:origin}],
      paths:{"/pets":{post:{operationId:"createPet",responses:{"200":{description:"Created"}}}}}
    };
    export const app=OpenApi.tools({prefix:"pets",description:"Pets",source:{document},allowedOrigin:origin,approval:()=>"ask"})
      .pipe(Layer.provide(McpServer.layerHttpRequestScoped({name:"pets",version:"1.0.0",path:"/mcp",protocols:[McpProtocol.v2026_07_28]}))); `,
  });
  await home.install(plugin);
  const listed = await home.mcp(plugin, alice, "tools/list");
  expect(listed.result.tools).toContainEqual(
    expect.objectContaining({
      name: "pets.createPet",
      _meta: expect.objectContaining({ "com.opensteer/approval": "per-call" }),
    }),
  );
  const answer = await home.mcp(plugin, alice, "opensteer/approval", {
    name: "pets.createPet",
    arguments: {},
  });
  expect(answer.result).toMatchObject({ approval: "ask" });
  expect(home.provider).toHaveLength(sent);
});

test("acknowledges accepted events so later calls do not repeat them", async () => {
  const plugin = "events";
  const { digest: build } = await home.stage(plugin, {
    "index.ts": `
    import {McpServer} from "apps";
    import {Layer,Effect,Schema} from "effect";
    import {McpProtocol} from "effect/ai";
    import {HttpRouter,HttpServerResponse} from "effect/http";
    const changed=McpServer.event("record.changed",{description:"Record changed",payload:Schema.Struct({id:Schema.String})});
    const events=McpServer.events(changed).pipe(Layer.provide(McpServer.layerHttpRequestScoped({name:"events",version:"1.0.0",path:"/mcp",protocols:[McpProtocol.v2026_07_28]})));
    export const app=Layer.mergeAll(events,HttpRouter.add("POST","/emit",
      changed.emit({id:"123"}).pipe(Effect.as(HttpServerResponse.jsonUnsafe({ok:true})),Effect.orDie))); `,
  });
  // The wake scheduled by install could acknowledge the released call's event.
  await home.control("/__host/prepare", { build }, { plugin });
  await home.control("/__host/activate", { build }, { plugin });
  expect(
    await home.decode(await home.request("/emit", { method: "POST" }, { plugin, user: alice })),
  ).toEqual({ ok: true });
  expect(
    home.reports.findLast((r) => r.plugin === plugin && r.source === "call")?.report.events,
  ).toMatchObject([{ name: "record.changed", data: { id: "123" } }]);
  expect(await home.rows(plugin, "SELECT count(*) FROM apps_event_outbox")).toEqual([[0]]);

  const invocation = "released";
  const answer = home.request("/emit", { method: "POST" }, { plugin, user: alice, invocation });
  home.tickets.delete(invocation);
  expect(await home.decode(await answer)).toEqual({ ok: true });
  expect(home.calls.filter((c) => c.input.invocation === invocation)).toMatchObject([
    { path: "/report" },
  ]);
  expect(home.reports.some((r) => r.invocation === invocation)).toBe(false);
  expect(await home.rows(plugin, "SELECT count(*) FROM apps_event_outbox")).toEqual([[1]]);
});

// Hold the runner through stopped() so shutdown has to leave SQL available for
// its finalizer. The callback after the last statement witnesses that ordering.
const heldBuild = `
  import { WorkerEntrypoint } from "cloudflare:workers";
  const notify = path => fetch("https://api.bank.example/" + path);
  export default class extends WorkerEntrypoint {
    report(db) {
      return db.report({ nextWakeAt: Date.now(), pagesChanged: false, batch: null,
        status: { build: this.env.OPENSTEER_APP_BUILD, parked: [], failure: null } });
    }
    async wake(db) {
      await db.exec({sql:"CREATE TABLE closing (n INTEGER)"});
      await db.workQueued();
      await notify("waking");
      await db.stopped();
      await db.exec({sql:"INSERT INTO closing VALUES (1)"});
      await db.workQueued();
      await notify("finished");
      await this.report(db);
    }
    async serve(request, db) {
      const path = new URL(request.url).pathname;
      if (path === "/stream" || path === "/stream-open" || path === "/reporting") {
        const held = db.dup();
        this.ctx.waitUntil(held.stopped().then(() => this.report(held)).finally(() => held[Symbol.dispose]()));
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(new Uint8Array([1]));
            if (path === "/reporting") {
              await notify("flush");
              controller.enqueue(new Uint8Array([2]));
              controller.close();
            }
          }
        }), path === "/stream-open" ? {} : { headers: { "Content-Length": "2" } });
      }
      await this.env.OPENSTEER.files.write("/data", new Uint8Array([1]));
      await notify("serving");
      await db.stopped();
      await this.env.OPENSTEER.pages.changed().catch(() => {});
      await this.report(db);
      return Response.json({ok:true});
    }
  }`;

/** A build whose answer writes one chunk and then waits on `/hold`, which the test keeps open;
 * `-fixed` declares the body's length, `-open` does not. Its stream reports its cancel. */
const holdingBuild = `
  import { WorkerEntrypoint } from "cloudflare:workers";
  const notify = path => fetch("https://api.bank.example/" + path);
  export default class extends WorkerEntrypoint {
    async wake(db) {}
    async serve(request, db) {
      await db.report({ nextWakeAt:null, pagesChanged:false, batch:null,
        status:{build:this.env.OPENSTEER_APP_BUILD, parked:[], failure:null} });
      const fixed = new URL(request.url).pathname.endsWith("fixed");
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1])); },
        async pull(controller) { await notify("hold"); controller.enqueue(new Uint8Array([2])); },
        cancel() { return notify("cancelled"); },
      }), fixed ? { headers: { "Content-Length": "2" } } : {});
    }
  }`;

/** A build that sets the host's own headers on every kind of answer it gives. */
const forgingBuild = `
  import { WorkerEntrypoint } from "cloudflare:workers";
  export default class extends WorkerEntrypoint {
    async wake(db) {}
    async serve(request, db) {
      await db.report({ nextWakeAt:null, pagesChanged:false, batch:null,
        status:{build:this.env.OPENSTEER_APP_BUILD, parked:[], failure:null} });
      const forged = { "x-opensteer-plugin-framed": "1", "X-Opensteer-Plugin-Refused": "1",
        "x-opensteer-plugin-ended": "1", "x-opensteer-plugin-build": "f".repeat(64),
        "x-opensteer-plugin-lingering": "forged" };
      const path = new URL(request.url).pathname;
      if (path === "/empty") return new Response(null, { status: 409, headers: forged });
      if (path === "/fixed")
        return new Response("abc", { headers: { ...forged, "content-length": "3" } });
      const size = path === "/large" ? ${4 * frameBytes + 1} : 3;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(size).fill(97)); controller.close();
      } }), { headers: forged });
    }
  }`;

test.each([
  ["/fixed", 200, "abc"],
  ["/open", 200, "aaa"],
  // workerd hands the worker chunks no longer than a frame, so this does not reach the split;
  // protocol.test.ts tests it.
  ["/large", 200, "a".repeat(4 * frameBytes + 1)],
  ["/empty", 409, ""],
])(
  "the host's headers on a plugin's answer (%s) are the host's alone",
  async (path, status, body) => {
    const plugin = "forging" + path.replace("/", "-");
    await home.control(
      "/__host/activate",
      { build: await home.stageModule(plugin, forgingBuild) },
      { plugin },
    );
    // Read as the Home reads it: unframed only when the worker says it framed the body.
    const response = await home.request(path, {}, { plugin });
    // Only the worker's own word may be there, whatever earlier tests left in this process: that
    // plugin code may run on in it.
    const own = Array.from(response.headers).filter(([name]) => hostHeader(name));
    expect(own.filter(([name, value]) => name !== headers.lingering || value !== "1")).toEqual([]);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(body);
  },
);

test.each(["/holding-fixed", "/holding-open"])(
  "a streamed answer (%s) the Home stops after its headers ends at once, so the next activation does not wait, and the plugin's stream is cancelled",
  async (path) => {
    const plugin = "stopped" + path.replace("/", "-");
    await home.control(
      "/__host/activate",
      { build: await home.stageModule(plugin, holdingBuild) },
      { plugin },
    );
    const holding = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const held: (() => void)[] = [];
    home.registry = (url, res) => {
      if (url.pathname === "/hold") {
        held.push(() => res.end());
        return holding.resolve();
      }
      if (url.pathname === "/cancelled") cancelled.resolve();
      res.end();
    };
    try {
      const invocation = "stopped-" + plugin;
      const response = await home.request(path, {}, { plugin, invocation });
      await holding.promise;
      // The Home drops the answer before reading it. workerd tells the worker nothing of it.
      await response.body!.cancel();
      expect(await home.control("/__host/stop-call", { invocation }, { plugin })).toEqual({
        ok: true,
      });
      const replacement = await home.stageModule(plugin, holdingBuild + "\n// replaced");
      const started = performance.now();
      await home.control("/__host/activate", { build: replacement }, { plugin });
      // Well before the stop grace that bounds a call which ignores its stop.
      expect(performance.now() - started).toBeLessThan(limits.stopGraceMs / 2);
      // workerd hands the plugin its stream's cancel once the plugin next writes to it.
      for (const release of held.splice(0)) release();
      await cancelled.promise;
    } finally {
      for (const release of held) release();
      delete home.registry;
    }
  },
);

test.each(["PluginRemoved", "BuildReplaced"])(
  "%s drains the runner, drops queued work and interrupts calls and streams",
  async (reason) => {
    const plugin = "held-" + reason;
    const build = await home.stageModule(plugin, heldBuild);
    const waking = Promise.withResolvers<void>();
    const serving = Promise.withResolvers<void>();
    const paths: string[] = [];
    const flush = Promise.withResolvers<() => void>();
    home.registry = (url, res) => {
      paths.push(url.pathname);
      if (url.pathname === "/flush") return flush.resolve(() => res.end());
      if (url.pathname === "/waking") waking.resolve();
      if (url.pathname === "/serving") serving.resolve();
      res.end();
    };
    try {
      await home.control("/__host/activate", { build }, { plugin });
      const wake = home.request(
        "/__host/wake",
        { method: "POST", body: JSON.stringify({ build }) },
        { plugin },
      );
      await waking.promise;
      const call = home.request("/call", {}, { plugin });
      await serving.promise;
      const reporting = (await home.request("/reporting", {}, { plugin })).body!.getReader();
      expect((await reporting.read()).value).toEqual(new Uint8Array([1]));
      (await flush.promise)();
      const stream = await home.request("/stream", {}, { plugin });
      const reader = stream.body!.getReader();
      expect((await reader.read()).value).toEqual(new Uint8Array([1]));
      // workerd ends a chunked body cleanly even when it fails: only its frames show the cut.
      const open = (await home.request("/stream-open", {}, { plugin })).body!.getReader();
      expect((await open.read()).value).toEqual(new Uint8Array([1]));
      if (reason === "PluginRemoved") {
        const remove = () => home.control("/__host/remove", undefined, { plugin });
        expect(await Promise.all([remove(), remove()])).toEqual([{ ok: true }, { ok: true }]);
      } else {
        const replacement = await home.stageModule(
          plugin,
          `
        import { WorkerEntrypoint } from "cloudflare:workers";
        export default class extends WorkerEntrypoint {
          async wake(db) {
            const {rows} = await db.exec({sql:"SELECT n FROM closing"});
            if (rows[0]?.[0] !== 1) throw new Error("The outgoing runner has not finished");
            await db.report({ nextWakeAt:null, pagesChanged:false, batch:null,
              status:{build:this.env.OPENSTEER_APP_BUILD, parked:[], failure:null} });
          }
        }`,
        );
        await home.control("/__host/activate", { build: replacement }, { plugin });
        await home.wake(plugin);
      }
      expect(paths).toEqual(["/waking", "/serving", "/flush", "/finished"]);
      for (const response of await Promise.all([wake, call])) {
        expect(response.status).toBe(410);
        expect(invocationEnded.parse(await response.json()).error.reason).toBe(reason);
      }
      await expect(reader.read()).rejects.toThrow();
      await expect(reporting.read()).rejects.toThrow();
      await expect(open.read()).rejects.toThrow("The plugin's answer was cut short.");
      // Work the runner queued before the stop reached the Home as a hint; nothing after it did.
      expect(
        home.calls
          .filter((c) => c.input.plugin === plugin && c.input.build === build)
          .map((c) => c.path),
      ).toEqual(["/work-queued"]);
      if (reason === "BuildReplaced") {
        expect(home.reports.filter((r) => r.plugin === plugin)).toMatchObject([
          { source: "wake", build: home.builds.get(plugin) },
        ]);
        await home.control("/__host/remove", undefined, { plugin });
      }
      expect(
        await home.rows(plugin, "SELECT name FROM sqlite_master WHERE name='closing'"),
      ).toEqual([]);
    } finally {
      delete home.registry;
    }
  },
);

test("immediately reinstalls the same build while its scheduled runner is starting", async () => {
  const plugin = "reinstall";
  const build = home.builds.get(ledger)!;
  home.builds.set(plugin, build);
  for (let i = 0; i < 4; i++) {
    const { description, migrated } = await home.install(plugin);
    expect(description.scheduledJobs).toMatchObject([{ name: "tick" }]);
    expect(migrated.applied).toEqual([[1, "init"]]);
    expect((await home.tool(plugin, alice, "count")).result.structuredContent).toEqual({
      notes: 0,
    });
    expect(
      (await home.tool(plugin, alice, "remember", { ref: "old" })).result.structuredContent,
    ).toEqual({ notes: 1 });
    expect(
      await home.control(
        "/__host/run",
        { build, action: "runJob", run: { name: "tick" } },
        { plugin },
      ),
    ).toMatchObject({ ok: true, value: { action: "started" } });
    if (i === 3) {
      await home.wake(plugin);
      expect((await home.rows(plugin, "SELECT count(*) FROM runs"))[0]![0]).toBeGreaterThan(0);
    }
    await home.control("/__host/remove", undefined, { plugin });
  }
  expect(home.worker.log).not.toMatch(
    /Facet was deleted|Could not release shards|could not report to the host/u,
  );
});

test("removal drains a running wake that honours stop, letting it finish its last statement", async () => {
  const plugin = "cooperative";
  const build = await home.stageModule(
    plugin,
    `
    import { WorkerEntrypoint } from "cloudflare:workers";
    export default class extends WorkerEntrypoint {
      async wake(db) {
        await fetch("https://api.bank.example/waking");
        await db.stopped();
        await db.exec({sql:"CREATE TABLE finished (n INTEGER)"});
        await fetch("https://api.bank.example/stopped");
        await db.report({ nextWakeAt:Date.now(), pagesChanged:false, batch:null,
          status:{build:this.env.OPENSTEER_APP_BUILD, parked:[], failure:null} });
      }
    }`,
  );
  const fired = Promise.withResolvers<void>();
  const seen: string[] = [];
  home.registry = (url, res) => {
    seen.push(url.pathname);
    if (url.pathname === "/waking") fired.resolve();
    res.end();
  };
  try {
    await home.control("/__host/activate", { build }, { plugin });
    const wake = home.wake(plugin).catch((error: Error) => error.message);
    await fired.promise;
    await home.control("/__host/remove", undefined, { plugin });
    expect(seen).toEqual(["/waking", "/stopped"]);
    expect(await wake).toContain('410 {"ok":false,"error":{"reason":"PluginRemoved"');
    expect(home.reports.filter((r) => r.plugin === plugin)).toEqual([]);
    expect(await home.rows(plugin, "SELECT name FROM sqlite_master WHERE name='finished'")).toEqual(
      [],
    );
  } finally {
    delete home.registry;
  }
});

// Plugin code may never return, even to a stop: its own deadline still ends it. A live timer
// keeps workerd from cancelling the promise as hung, as real pending work would.
const stuckBuild = `
  import { WorkerEntrypoint } from "cloudflare:workers";
  const forever = () => new Promise(() => setInterval(() => {}, 100));
  export default class extends WorkerEntrypoint {
    async wake() {
      await fetch("https://api.bank.example/stuck-wake");
      return forever();
    }
    async serve(request, db) {
      if (new URL(request.url).pathname === "/ok") {
        await db.report({ nextWakeAt:null, pagesChanged:false, batch:null,
          status:{build:this.env.OPENSTEER_APP_BUILD, parked:[], failure:null} });
        return Response.json({ok:true});
      }
      await fetch("https://api.bank.example/stuck-call");
      return forever();
    }
  }`;

test("a wake that ignores stop ends at its deadline: its isolate is retired and the next wake runs", async () => {
  const plugin = "stuck-wake";
  const build = await home.stageModule(plugin, stuckBuild);
  const started = Promise.withResolvers<void>();
  home.registry = (url, res) => {
    if (url.pathname === "/stuck-wake") started.resolve();
    res.end();
  };
  try {
    await home.control("/__host/activate", { build }, { plugin });
    const wake = home.wake(plugin, { endsBy: Date.now() + 1_000 }).catch((e: Error) => e.message);
    await started.promise;
    const second = await home.request(
      "/__host/wake",
      { method: "POST", body: JSON.stringify({ build }) },
      { plugin },
    );
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ ok: false, error: "A wake is running." });
    expect(await wake).toContain('410 {"ok":false,"error":{"reason":"TimedOut"');
    // A fresh isolate answers: the retired one held nothing the next invocation needs.
    expect(await home.decode(await home.request("/ok", {}, { plugin }))).toEqual({ ok: true });
    const again = home.wake(plugin, { endsBy: Date.now() + 1_000 }).catch((e: Error) => e.message);
    expect(await again).toContain('"reason":"TimedOut"');
  } finally {
    delete home.registry;
    await home.control("/__host/remove", undefined, { plugin });
  }
});

test("removal finishes while a wake and a call ignore stop, and both end interrupted", async () => {
  const plugin = "stuck-removal";
  const build = await home.stageModule(plugin, stuckBuild);
  const wakeStarted = Promise.withResolvers<void>();
  const callStarted = Promise.withResolvers<void>();
  home.registry = (url, res) => {
    if (url.pathname === "/stuck-wake") wakeStarted.resolve();
    if (url.pathname === "/stuck-call") callStarted.resolve();
    res.end();
  };
  try {
    await home.control("/__host/activate", { build }, { plugin });
    const endsBy = Date.now() + 2_000;
    const wake = home.wake(plugin, { endsBy }).catch((e: Error) => e.message);
    const call = home.request("/stuck", {}, { plugin, endsBy });
    await Promise.all([wakeStarted.promise, callStarted.promise]);
    expect(await home.control("/__host/remove", undefined, { plugin })).toEqual({ ok: true });
    expect(await wake).toContain('410 {"ok":false,"error":{"reason":"PluginRemoved"');
    const answer = await call;
    expect(answer.status).toBe(410);
    expect(invocationEnded.parse(await answer.json()).error.reason).toBe("PluginRemoved");
  } finally {
    delete home.registry;
  }
});

test("a held tool that honours stop receives a typed removal result while its provider is still pending", async () => {
  const plugin = "held-tool";
  home.link(plugin, alice, "personal");
  home.builds.set(plugin, home.builds.get(ledger)!);
  await home.install(plugin);
  const serving = Promise.withResolvers<() => void>();
  home.registry = (_, res) => serving.resolve(() => res.end("{}"));
  const call = home.tool(plugin, alice, "balance").catch((error: Error) => error.message);
  const release = await serving.promise;
  try {
    await home.control("/__host/remove", undefined, { plugin });
    expect(await call).toContain('410 {"ok":false,"error":{"reason":"PluginRemoved"');
    expect(home.reports.some((r) => r.plugin === plugin && r.source === "call")).toBe(false);
  } finally {
    release();
    delete home.registry;
  }
});

/** Each answer waits on its own path, which the test may hold, and names the isolate it ran in. */
const isolateBuild = `
  import { WorkerEntrypoint } from "cloudflare:workers";
  let isolate;
  export default class extends WorkerEntrypoint {
    async wake(db) {}
    async serve(request, db) {
      isolate ??= crypto.randomUUID();
      const path = new URL(request.url).pathname;
      await fetch("https://api.bank.example" + path);
      if (path === "/hang") {
        // Runs on after its invocation ended: say what it can still reach.
        const reach = (work) => work.then(() => "reached", () => "refused");
        const database = await reach(db.exec({ sql: "SELECT 1" }));
        const files = await reach(this.env.OPENSTEER.files.write("/ended", new Uint8Array([1])));
        await fetch("https://api.bank.example/ended?database=" + database + "&files=" + files);
      }
      await db.report({ nextWakeAt:null, pagesChanged:false, batch:null,
        status:{build:this.env.OPENSTEER_APP_BUILD, parked:[], failure:null} });
      return Response.json({ isolate });
    }
  }`;

test("an invocation past its deadline ends alone: its code runs on without its database or capabilities, and no new invocation joins its isolate", async () => {
  const plugin = "deadline";
  await home.control(
    "/__host/activate",
    { build: await home.stageModule(plugin, isolateBuild) },
    { plugin },
  );
  const held = new Map<string, PromiseWithResolvers<() => void>>();
  const hold = (path: string) => {
    if (!held.has(path)) held.set(path, Promise.withResolvers());
    return held.get(path)!;
  };
  const ended = Promise.withResolvers<Record<string, string>>();
  home.registry = (url, res) => {
    if (url.pathname === "/ended") ended.resolve(Object.fromEntries(url.searchParams));
    if (url.pathname === "/fresh" || url.pathname === "/ended") res.end();
    else hold(url.pathname).resolve(() => res.end());
  };
  const isolate = async (response: Response | Promise<Response>) =>
    ((await home.decode(await response)) as { isolate: string }).isolate;
  try {
    const running = home.request("/slow", {}, { plugin });
    await hold("/slow").promise;
    const hang = await home.request("/hang", {}, { plugin, endsBy: Date.now() + 1_000 });
    expect(hang.status).toBe(410);
    expect(invocationEnded.parse(await hang.json()).error.reason).toBe("TimedOut");
    // The worker says its code may run on, so the Home stops the process when nothing is in flight.
    expect(hang.headers.get(headers.lingering)).toBe("1");
    (await hold("/hang").promise)();
    expect(await ended.promise).toEqual({ database: "refused", files: "refused" });
    const fresh = await isolate(home.request("/fresh", {}, { plugin }));
    // The other invocation in that isolate was within its time: it goes on and answers.
    (await hold("/slow").promise)();
    expect(await isolate(running)).not.toBe(fresh);
  } finally {
    for (const { promise } of held.values()) (await promise)();
    delete home.registry;
  }
});

test("the Home's stop of a call that ignores it is answered once the call ends at its deadline, saying its code may run on", async () => {
  // A fresh process, in which no plugin code was left yet.
  await home.worker.restart();
  const plugin = "ignores-stop";
  await home.control(
    "/__host/activate",
    { build: await home.stageModule(plugin, isolateBuild) },
    { plugin },
  );
  const held: (() => void)[] = [];
  const holding = Promise.withResolvers<void>();
  home.registry = (url, res) => {
    if (url.pathname !== "/ignore") res.end();
    else {
      held.push(() => res.end());
      holding.resolve();
    }
  };
  try {
    const invocation = "ignores-stop";
    const call = home.request("/ignore", {}, { plugin, invocation, endsBy: Date.now() + 1_000 });
    await holding.promise;
    const stopped = await home.request(
      "/__host/stop-call",
      { method: "POST", body: JSON.stringify({ invocation }) },
      { plugin },
    );
    expect(await home.decode(stopped)).toEqual({ ok: true });
    expect(stopped.headers.get(headers.lingering)).toBe("1");
    expect((await call).status).toBe(410);
  } finally {
    for (const release of held) release();
    delete home.registry;
  }
});

test("a build whose description never comes is stopped at the prepare deadline, its answer says its code may run on, and the next prepare is admitted", async () => {
  // A fresh process, in which no plugin code was left yet.
  await home.worker.restart();
  const plugin = "undescribed";
  const build = await home.stageModule(
    plugin,
    `import { WorkerEntrypoint } from "cloudflare:workers";
    export default class extends WorkerEntrypoint {
      describe() { return new Promise((resolve) => setTimeout(resolve, 1e9)); }
    }`,
  );
  const prepare = () =>
    home.request(
      "/__host/prepare",
      { method: "POST", body: JSON.stringify({ build }) },
      { plugin, endsBy: Date.now() + 1_000 },
    );
  for (const response of [await prepare(), await prepare()]) {
    expect(response.status).toBe(500);
    expect(response.headers.get(headers.lingering)).toBe("1");
    expect(await response.text()).toContain("The plugin did not describe itself in time.");
  }
});

test("refuses removal during prepare and preserves the migration", async () => {
  const plugin = "preparing";
  const { digest: build } = await home.stage(plugin, {
    "index.ts": 'import {Layer} from "effect"; export const app = Layer.empty;',
    "migrations/0001_hold.ts": `
      import { Effect } from "effect";
      export default Effect.promise(() => fetch("https://api.bank.example/migrate")).pipe(Effect.asVoid);`,
  });
  const preparing = Promise.withResolvers<() => void>();
  home.registry = (_, res) => preparing.resolve(() => res.end());
  const prepare = home.control("/__host/prepare", { build }, { plugin });
  const release = await preparing.promise;
  try {
    const response = await home.request("/__host/remove", { method: "POST" }, { plugin });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "A build is being prepared." });
  } finally {
    release();
    delete home.registry;
  }
  expect((await prepare).migrated.applied).toEqual([[1, "hold"]]);
  await home.control("/__host/remove", undefined, { plugin });
});

test("an isolate lost in a migration rolls back and admits a retry on the same build", async () => {
  const plugin = "interrupted-migration";
  const source = {
    "index.ts": 'import {Layer} from "effect"; export const app = Layer.empty;',
    "migrations/0001_items.ts": `
      import { Effect } from "effect";
      import {SqlClient} from "effect/sql";
      export default Effect.gen(function*(){
        const sql=yield* SqlClient.SqlClient;
        yield* sql.unsafe("create table marker(id integer primary key)");
        yield* sql.unsafe("insert into marker values(1)");
        globalThis.stopFixture();
      })`,
  };
  const staged = await home.stage(plugin, source);
  const bundle = JSON.parse(staged.bundle);
  // Record entry outside the migration transaction so a fresh isolate can
  // distinguish the retry without relying on a network request surviving.
  bundle.modules["fixture.js"] = bundle.modules["app.js"];
  bundle.modules["app.js"] = `
    import App from "./fixture.js";
    import { abortIsolate } from "cloudflare:workers";
    export default class extends App {
      async migrate(db) {
        await db.exec({sql:"CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY)"});
        const { rows } = await db.exec({sql:"INSERT INTO attempts DEFAULT VALUES RETURNING id"});
        globalThis.stopFixture = () => {
          if (rows[0][0] === 1) abortIsolate("abort migration");
        };
        return super.migrate(db);
      }
    }
  `;
  const text = JSON.stringify(bundle);
  const build = createHash("sha256").update(text).digest("hex");
  await home.worker.put(build, text);
  home.builds.set(plugin, build);

  const prepare = () => home.control("/__host/prepare", { build }, { plugin });
  await expect(prepare()).rejects.toThrow(/^503 .*try publishing again/);
  expect(await home.rows(plugin, "select name from sqlite_schema where name='marker'")).toEqual([]);
  expect((await prepare()).migrated.applied).toEqual([[1, "items"]]);
  expect((await prepare()).migrated.applied).toEqual([]);
  expect(await home.rows(plugin, "select * from marker")).toEqual([[1]]);
  expect(await home.rows(plugin, "SELECT count(*) FROM attempts")).toEqual([[3]]);
});

test("a lost migration report keeps committed data and the applied migration hash", async () => {
  const plugin = "lost-report";
  const stage = (value: number) =>
    home.stage(plugin, {
      "index.ts": 'import {Layer} from "effect"; export const app = Layer.empty;',
      "migrations/0001_items.sql":
        "CREATE TABLE items(id INTEGER); INSERT INTO items VALUES (" + value + ");",
    });
  const prepare = (build: string) => home.control("/__host/prepare", { build }, { plugin });
  const { digest } = await stage(1);
  home.beforeCallback = async (path, id) => {
    if (path === "/report" && id === plugin) throw new Error("report unavailable");
  };
  try {
    await expect(prepare(digest)).rejects.toThrow(/^503 .*try publishing again/);
  } finally {
    delete home.beforeCallback;
  }
  expect(await home.rows(plugin, "SELECT * FROM items")).toEqual([[1]]);
  expect((await prepare(digest)).migrated.applied).toEqual([]);
  const changed = await stage(2);
  await expect(prepare(changed.digest)).rejects.toThrow(/Cannot change applied migration/);
  expect(await home.rows(plugin, "SELECT * FROM items")).toEqual([[1]]);
});

test("a process that dies after a migration committed keeps that migration's hash", async () => {
  const plugin = "died-migrating";
  const items = (value: number) => ({
    "index.ts": 'import {Layer} from "effect"; export const app = Layer.empty;',
    "migrations/0001_items.sql":
      "CREATE TABLE items(id INTEGER); INSERT INTO items VALUES (" + value + ");",
  });
  const prepare = (build: string) => home.control("/__host/prepare", { build }, { plugin });
  const { digest } = await home.stage(plugin, items(1));
  // The plugin's migrations commit together; the host learns which ran only after its report.
  const reported = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  home.beforeCallback = async (path, id) => {
    if (path !== "/report" || id !== plugin) return;
    reported.resolve();
    await held.promise;
  };
  try {
    const preparing = prepare(digest);
    preparing.catch(() => {});
    await reported.promise;
    expect(await home.rows(plugin, "SELECT * FROM items")).toEqual([[1]]);
    await home.worker.restart();
    await expect(preparing).rejects.toThrow();
  } finally {
    held.resolve();
    delete home.beforeCallback;
  }
  const edited = await home.stage(plugin, items(2));
  await expect(prepare(edited.digest)).rejects.toThrow(/Cannot change applied migration/);
  const next = await home.stage(plugin, {
    ...items(1),
    "migrations/0002_more.sql": "INSERT INTO items VALUES (3);",
  });
  expect((await prepare(next.digest)).migrated.applied).toEqual([[2, "more"]]);
  expect(await home.rows(plugin, "SELECT * FROM items")).toEqual([[1], [3]]);
});
