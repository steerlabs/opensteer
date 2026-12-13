import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { CALL_HEADER, IDENTITY_HEADER } from "@opensteer/plugin-framework/contract";
import { headers } from "../src/protocol.ts";
import { Home } from "./home.ts";

const home = new Home();
const plugin = "caller";
const alice = home.link(plugin, "alice", "personal");
const bob = home.link(plugin, "bob", "business");
const other = home.link("other", "alice", "separate");
const moduleSource = `
  import {WorkerEntrypoint} from "cloudflare:workers";
  let calls=0;
  export default class extends WorkerEntrypoint {
    async serve(request,db) {
      const {accounts,settings,pages,files,telemetry}=this.env.OPENSTEER;
      const report={nextWakeAt:null,pagesChanged:false,batch:null,
        status:{build:this.env.OPENSTEER_APP_BUILD,parked:[],failure:null}};
      const path=new URL(request.url).pathname;
      let output;
      if(path==="/accounts"){
        const forged={caller:"bob",invocation:"forged",plugin:"other",build:"0".repeat(64)};
        const ref={...await request.json(),...forged};
        const result=await accounts.token(ref,forged);
        const rejected=result.ok?await accounts.rejected(ref,result.value.token):null;
        const invalid=await accounts.rejected(ref,"not-a-handle");
        output={result,rejected,invalid,list:await accounts.list(ref.name,ref.owner),owners:await accounts.owners(ref.name)};
      }else if(path==="/headers"){
        const setting=await settings.read({invocation:"forged"});
        await pages.changed();
        await telemetry.export({spans:[],logs:[]});
        output={setting,headers:Object.fromEntries(request.headers),bindings:Object.keys(this.env)};
      }else if(path==="/write"){
        const dir=await files.makeDirectory("/a/b",{recursive:true});
        const stream=new ReadableStream({start(c){
          c.enqueue(new Uint8Array(1024*1024-1).fill(65));
          c.enqueue(new Uint8Array([66,67]));
          c.close();
        }});
        const write=await files.write("/a/b/data",stream);
        const exclusive=await files.write("/a/b/data",new Uint8Array([88]),{exclusive:true});
        const append=await files.write("/a/b/data",new Uint8Array([68]),{append:true});
        const copy=await files.copy("/a/b/data","/a/copy");
        const rename=await files.rename("/a/copy","/moved");
        const invalid=await files.write("/../bad",new Uint8Array([88]));
        output={dir,write,exclusive,append,copy,rename,invalid,list:await files.list("/a")};
      }else if(path==="/read"){
        const stream=await files.stream("/moved",{offset:1024*1024-2,length:4});
        const full=await files.read("/moved");
        const text=stream.ok?await new Response(stream.value).text():null;
        output={stat:await files.stat("/moved"),text,bytes:full.ok?[...full.value.slice(-4)]:null};
      }else if(path==="/delete"){
        output={nonempty:await files.remove("/a"),tree:await files.remove("/a",{recursive:true}),list:await files.list("/")};
      }else if(path==="/throw"){
        await db.report({...report,nextWakeAt:Date.now()+60_000});
        throw new Error("failed after scheduling");
      }else if(path==="/refuse"){
        output=[];
        for(const url of ["https://127.0.0.1/","http://localhost/","http://[::1]/"]){
          output.push((await fetch(url)).status);
        }
      }else output=++calls;
      await db.report(report);
      return Response.json(output);
    }
  }`;
beforeAll(async () => {
  await home.worker.start();
  await home.stageModule(plugin, moduleSource);
});
afterAll(() => home.worker.stop());

test("only the current invocation authorizes a capability, even on parallel calls of cached code", async () => {
  const request = async (user: string, owner: string, accountId: string, invocation: string) =>
    home.decode(
      await home.request(
        "/accounts",
        {
          method: "POST",
          body: JSON.stringify({ name: "bank", owner: { kind: "user", userId: owner }, accountId }),
        },
        { plugin, user, invocation },
      ),
    );
  const [one, two, anotherUser, anotherPlugin] = await Promise.all([
    request("alice", "alice", alice.accountId, "a"),
    request("bob", "bob", bob.accountId, "b"),
    request("alice", "bob", bob.accountId, "c"),
    request("alice", "alice", other.accountId, "d"),
  ]);
  for (const [result, grant] of [
    [one, alice],
    [two, bob],
  ] as const) {
    expect(result.result).toMatchObject({
      ok: true,
      value: { label: grant.label, token: expect.stringMatching(/^oscred_/u) },
    });
    expect(result.rejected).toEqual({ ok: true, value: { renewed: true } });
    expect(result.invalid.ok).toBe(false);
    expect(result.owners.value).toHaveLength(1);
    expect(result.owners.value[0].accountId).toBe(grant.accountId);
    expect(JSON.stringify(result)).not.toContain(grant.fields.api_key);
  }
  for (const denied of [anotherUser, anotherPlugin])
    expect(denied.result).toMatchObject({ ok: false, error: { reason: "NotLinked" } });
  expect(anotherUser.list.value.accounts).toEqual([]);
  const tokens = home.calls.filter((c) => c.path === "/capabilities/accounts/token");
  expect(tokens).toHaveLength(4);
  for (const { input } of tokens) {
    const { invocation } = input;
    expect(["a", "b", "c", "d"]).toContain(invocation);
    expect(input).toMatchObject({
      plugin,
      build: home.builds.get(plugin),
      use: { caller: invocation === "b" ? "bob" : "alice", invocation },
    });
    expect(JSON.stringify(input)).not.toContain("forged");
  }
  expect(home.calls.filter((c) => c.path === "/capabilities/accounts/rejected")).toHaveLength(2);
});

test("replaces identity headers and hides launch secrets before invoking plugin code", async () => {
  const start = home.calls.length;
  const response = await home.request(
    "/headers",
    { headers: { [IDENTITY_HEADER]: "bad", [CALL_HEADER]: "bad" } },
    { plugin, user: "alice", invocation: "headers" },
  );
  const result = await home.decode(response);
  expect(result.setting.value.version).toBe("1");
  expect(JSON.parse(result.headers[IDENTITY_HEADER])).toEqual({
    user: { id: "alice" },
    organization: { id: "local" },
  });
  expect(JSON.parse(result.headers[CALL_HEADER])).toMatchObject({
    name: "/headers",
    invocation: "headers",
  });
  for (const key of ["authorization", ...Object.values(headers)])
    expect(result.headers[key]).toBeUndefined();
  expect(result.bindings.sort()).toEqual([
    "OPENSTEER",
    "OPENSTEER_APP_BUILD",
    "OPENSTEER_APP_ID",
    "OPENSTEER_APP_URL",
    "OPENSTEER_CONTRACT_VERSION",
  ]);
  for (const name of [
    "HOME",
    "PUBLIC_FETCH",
    "CREDENTIAL_SECRET",
    "HOME_TOKEN",
    "HOST_TOKEN",
    "LOADER",
    "PLUGINS",
  ])
    expect(result.bindings).not.toContain(name);
  expect(home.calls.slice(start).map((c) => c.path)).toEqual([
    "/capabilities/settings/read",
    "/capabilities/pages/changed",
    "/capabilities/telemetry/export",
    "/report",
  ]);
  for (const { input } of home.calls.slice(start))
    expect(input).toMatchObject({ plugin, build: home.builds.get(plugin), invocation: "headers" });
});

const get = async (path: string, id = plugin) =>
  home.decode(await home.request(path, {}, { plugin: id }));

// The real host's public network also refuses these after name resolution; see hostConfig.
test("rejects local destinations before the public service", async () => {
  expect(await get("/refuse")).toEqual([403, 403, 403]);
  expect(home.provider).toEqual([]);
});

test("a rejected RPC still forwards the next wake", async () => {
  const start = Date.now();
  const response = await home.request("/throw", {}, { plugin, invocation: "throw" });
  expect(response.status).toBe(500);
  await vi.waitFor(() =>
    expect(
      home.reports.find((r) => r.invocation === "throw")?.report.nextWakeAt,
    ).toBeGreaterThanOrEqual(start + 60_000),
  );
});

test("streamed files stay outside plugin SQL, survive restarts and disappear on removal", async () => {
  const write = await get("/write");
  for (const key of ["dir", "write", "append", "copy", "rename"])
    expect(write[key]).toEqual({ ok: true, value: null });
  expect(write.exclusive.error.reason).toBe("AlreadyExists");
  expect(write.invalid.ok).toBe(false);
  expect(write.list.value).toEqual(["b"]);
  expect(
    await home.rows(plugin, "SELECT name FROM sqlite_master WHERE name IN ('files','chunks')"),
  ).toEqual([]);
  await home.stageModule("other", moduleSource);
  expect((await get("/read", "other")).stat.error.reason).toBe("NotFound");
  await home.worker.restart();
  expect(await get("/read")).toMatchObject({
    stat: { value: { type: "File", size: 1024 * 1024 + 2 } },
    text: "ABCD",
    bytes: [65, 66, 67, 68],
  });
  expect(await get("/delete")).toMatchObject({
    nonempty: { ok: false },
    tree: { ok: true },
    list: { value: ["moved"] },
  });
  await home.control("/__host/remove", undefined, { plugin });
  expect((await get("/read")).stat.error.reason).toBe("NotFound");
});

test("retiring idle code preserves recent workers, and removal discards module state", async () => {
  const request = async (i: number) => {
    const id = "cached-" + i;
    home.builds.set(id, home.builds.get(plugin)!);
    return get("/count", id);
  };
  for (let i = 0; i < 33; i++) expect(await request(i)).toBe(1);
  expect(await request(32)).toBe(2);
  expect(await request(0)).toBe(1);
  await home.control("/__host/remove", undefined, { plugin: "cached-32" });
  expect(await request(32)).toBe(1);
});

// Every handle this plugin obtains is kept in its database, where later invocations, later
// builds and background work find it, as a plugin that saved one would. Each case keeps its own
// plugin, linked here as the Home links accounts before any call.
const keepers = ["keeper-wake", "keeper-call", "keeper-stop", "keeper-build"] as const;
for (const keeper of keepers) {
  home.link(keeper, "alice", "personal");
  home.link(keeper, "app", "shared");
}
const keeperSource = (version: number) => `
  import {WorkerEntrypoint} from "cloudflare:workers";
  // Build ${version}.
  const use=async(token)=>(await fetch("https://api.bank.example/balance",
    {headers:{authorization:"Bearer "+token}})).status;
  export default class extends WorkerEntrypoint {
    async keep(db,owner){
      const {accounts,settings}=this.env.OPENSTEER;
      await db.exec({sql:"CREATE TABLE IF NOT EXISTS saved (token TEXT)"});
      const before=(await db.exec({sql:"SELECT token FROM saved"})).rows.map((row)=>row[0]);
      const {value}=await accounts.token({name:"bank",owner});
      const first=await use(value.token);
      await settings.read();
      await db.exec({sql:"INSERT INTO saved VALUES (?)",params:[value.token]});
      const output={own:[first,await use(value.token)],saved:await Promise.all(before.map(use))};
      return {output,token:value.token};
    }
    report(db){
      return db.report({nextWakeAt:null,pagesChanged:false,batch:null,
        status:{build:this.env.OPENSTEER_APP_BUILD,parked:[],failure:null}});
    }
    async serve(request,db){
      const {output,token}=await this.keep(db,{kind:"user",userId:"alice"});
      if(new URL(request.url).pathname==="/hold"){
        await this.env.OPENSTEER.pages.changed();
        await db.stopped();
        // The call still runs after its caller cancelled it: what does its own handle do now?
        await db.exec({sql:"CREATE TABLE IF NOT EXISTS stopped (status INTEGER)"});
        await db.exec({sql:"INSERT INTO stopped VALUES (?)",params:[await use(token)]});
        await this.report(db);
        // Nobody reads a cancelled call's response.
        return new Response(null,{status:204});
      }
      await this.report(db);
      return Response.json(output);
    }
    async wake(db){
      const {output}=await this.keep(db,{kind:"app"});
      await db.exec({sql:"CREATE TABLE IF NOT EXISTS wakes (output TEXT)"});
      await db.exec({sql:"INSERT INTO wakes VALUES (?)",params:[JSON.stringify(output)]});
      await this.report(db);
    }
  }`;

function keeping(keeper: (typeof keepers)[number]) {
  return {
    keep: async (path = "/keep", init: RequestInit = {}, invocation?: string) =>
      home.decode(
        await home.request(path, init, {
          plugin: keeper,
          user: "alice",
          ...(invocation ? { invocation } : {}),
        }),
      ),
    wakes: async () =>
      (await home.rows(keeper, "SELECT output FROM wakes")).map(([output]) =>
        JSON.parse(String(output)),
      ),
    // As the Home does: activate the build, then wake it.
    activate: async (version: number) => {
      await home.control(
        "/__host/activate",
        { build: await home.stageModule(keeper, keeperSource(version)) },
        { plugin: keeper },
      );
      await home.wake(keeper);
    },
    remove: () => home.control("/__host/remove", undefined, { plugin: keeper }),
  };
}

test("background work's credential handle works across its own awaits", async () => {
  const { activate, wakes, remove } = keeping("keeper-wake");
  try {
    await activate(1);
    expect(await wakes()).toEqual([{ own: [200, 200], saved: [] }]);
  } finally {
    await remove();
  }
});

test("a call's credential handle works across a Home callback and a database write, and is refused once the call ended", async () => {
  const { activate, keep, remove } = keeping("keeper-call");
  try {
    // The wake saved a handle, and ended.
    await activate(1);
    expect(await keep()).toEqual({ own: [200, 200], saved: [403] });
    expect(await keep()).toEqual({ own: [200, 200], saved: [403, 403] });
  } finally {
    await remove();
  }
});

test("a stopped call's credential handle is refused from the moment it is stopped, even in the call's own code", async () => {
  const keeper = "keeper-stop";
  const { activate, keep, remove } = keeping(keeper);
  const held = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  home.beforeCallback = async (path, id) => {
    if (id === keeper && path === "/capabilities/pages/changed") held.resolve();
  };
  home.answered = (path, input) => {
    if (path === "/report" && input.invocation === "cancelled") ended.resolve();
  };
  try {
    await activate(1);
    const cancel = new AbortController();
    const call = keep("/hold", { signal: cancel.signal }, "cancelled").catch(() => "cancelled");
    await held.promise;
    // As the Home cancels a call: it drops the answer, and says so, since workerd does not.
    cancel.abort();
    expect(await call).toBe("cancelled");
    expect(
      await home.control("/__host/stop-call", { invocation: "cancelled" }, { plugin: keeper }),
    ).toEqual({ ok: true });
    await ended.promise;
    expect(await home.rows(keeper, "SELECT status FROM stopped")).toEqual([[403]]);
    expect(await keep()).toEqual({ own: [200, 200], saved: [403, 403] });
  } finally {
    delete home.beforeCallback;
    delete home.answered;
    await remove();
  }
});

test("a new build ends every invocation of the old one, and refused handles never reach the provider", async () => {
  const { activate, keep, wakes, remove } = keeping("keeper-build");
  try {
    await activate(1);
    expect(await keep()).toEqual({ own: [200, 200], saved: [403] });
    // Neither the new build's background work nor a call under it can use what the old build
    // saved.
    const sent = home.provider.length;
    await activate(2);
    expect((await wakes()).at(-1)).toEqual({ own: [200, 200], saved: [403, 403] });
    expect(await keep()).toEqual({ own: [200, 200], saved: [403, 403, 403] });
    // Each refused handle stayed in the host: only the fresh handles reached the provider.
    expect(home.provider.length - sent).toBe(4);
  } finally {
    await remove();
  }
});

// A credential handle is checked with the plugin's own Durable Object, whose database holds an
// open transaction while the plugin feeds it commands.
const transactor = "transactor";
home.link(transactor, "alice", "personal");
const transactorSource = `
  import {RpcTarget,WorkerEntrypoint} from "cloudflare:workers";
  class Feeder extends RpcTarget {
    constructor(steps){super();this.steps=steps;this.outcomes=[];}
    async next(previous){this.outcomes.push(previous);return this.steps.shift()();}
  }
  export default class extends WorkerEntrypoint {
    async serve(request,db){
      const {value}=await this.env.OPENSTEER.accounts.token({name:"bank",owner:{kind:"user",userId:"alice"}});
      await db.exec({sql:"CREATE TABLE IF NOT EXISTS seen (status INTEGER)"});
      let status=null;
      const feeder=new Feeder([
        async()=>({op:"exec",statement:{sql:"INSERT INTO seen VALUES (0)"}}),
        async()=>{
          status=(await fetch("https://api.bank.example/balance",
            {headers:{authorization:"Bearer "+value.token}})).status;
          return {op:"exec",statement:{sql:"UPDATE seen SET status=?",params:[status]}};
        },
        async()=>({op:"commit"}),
      ]);
      const ended=await db.transact(feeder);
      await db.report({nextWakeAt:null,pagesChanged:false,batch:null,
        status:{build:this.env.OPENSTEER_APP_BUILD,parked:[],failure:null}});
      return Response.json({ended,status,outcomes:feeder.outcomes.map((o)=>o&&o.ok)});
    }
  }`;

test("a credential handle opens while its plugin's own transaction is open", async () => {
  await home.stageModule(transactor, transactorSource);
  try {
    const sent = home.provider.length;
    // The transaction would be rolled back after 10 s idle if the check waited on it.
    expect(
      await home.decode(
        await home.request("/", { method: "POST" }, { plugin: transactor, user: "alice" }),
      ),
    ).toEqual({
      ended: "committed",
      status: 200,
      outcomes: [null, true, true],
    });
    expect(home.provider.length - sent).toBe(1);
    expect(await home.rows(transactor, "SELECT status FROM seen")).toEqual([[200]]);
  } finally {
    await home.control("/__host/remove", undefined, { plugin: transactor });
  }
});
