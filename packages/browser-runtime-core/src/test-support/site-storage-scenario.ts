import {
  BrowserSessionIdSchema,
  LocalProfileBindingSchema,
  type BrowserClientMessage,
  type BrowserRuntimeServerMessage,
} from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { BrowserLauncher, LaunchedBrowser } from "../browser/backend.js";
import { BrowserRuntime } from "../runtime.js";
import type { SiteStorage } from "../browser/site-storage.js";
import { FakeSink, FakeTicketVerifier, testSessionFilesRoot, validClaims } from "./fakes.js";

/** One end of a copy, and the person's tab in it. */
export interface StorageProfile extends Pick<SiteStorage, "read" | "write" | "close"> {
  /** The site's own page does this, in a tab that is somewhere else afterwards. */
  at(origin: string, expression: string): Promise<unknown>;
  go(url: string): Promise<void>;
}

export interface SiteStorageReport {
  readonly big: { readonly parts: number; readonly readMs: number; readonly writeMs: number };
  readonly many: { readonly sites: number; readonly ms: number };
}

type Result = Extract<BrowserRuntimeServerMessage, { type: "state.storage.result" }>;

/** What a site's own page would do; `seen` is what it finds later. */
const signIn = `(async () => {
  localStorage.setItem("token", "ünï “quoted” \\ud83d"); localStorage.setItem("getItem", "odd name");
  const opening = indexedDB.open("auth", 3);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore("user", { keyPath: "id" }).createIndex("by", ["a", "at"], { unique: true });
    opening.result.createObjectStore("log", { autoIncrement: true });
  };
  const db = await new Promise((ok) => (opening.onsuccess = () => ok(opening.result)));
  const t = db.transaction(["user", "log"], "readwrite");
  t.objectStore("user").put({ id: "me", a: 1, at: new Date(1e12), none: undefined, list: [1, [2]], ["__proto__x"]: 1, bytes: new Uint8Array([1, 255]), raw: new Uint8Array([9]).buffer });
  t.objectStore("log").put("one"); t.objectStore("log").put("two", 7);
  await new Promise((ok) => (t.oncomplete = ok)); db.close();
})()`;
const seen = `(async () => {
  const opening = indexedDB.open("auth"); const db = await new Promise((ok) => (opening.onsuccess = () => ok(opening.result)));
  if (!db.objectStoreNames.length) return "nothing";
  const get = (q) => new Promise((ok, no) => { q.onsuccess = () => ok(q.result); q.onerror = no; });
  const t = db.transaction(["user", "log"], "readwrite"), user = t.objectStore("user"), log = t.objectStore("log");
  const u = await get(user.index("by").get([1, new Date(1e12)]));
  const said = [JSON.stringify(localStorage.token), localStorage.getItem("getItem"), db.version, user.index("by").unique, u.at instanceof Date && +u.at, "none" in u, u.list[1][0], u.bytes instanceof Uint8Array && u.bytes[1], new Uint8Array(u.raw)[0], (await get(log.getAllKeys())).join(), await get(log.put("next"))];
  db.close(); return said.join("|") + "|" + (await indexedDB.databases()).map((d) => d.name).sort().join();
})()`;
const expected = '"ünï “quoted” \\ud83d"|odd name|3|true|1000000000000|true|2|255|9|1,7|8|auth';
/** A key no page can read out, as chat apps keep it. */
const lockedKey = `(async () => {
  const opening = indexedDB.open("locked", 1); opening.onupgradeneeded = () => opening.result.createObjectStore("k");
  const db = await new Promise((ok) => (opening.onsuccess = () => ok(opening.result)));
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const t = db.transaction("k", "readwrite"); t.objectStore("k").put(key, 1); await new Promise((ok) => (t.oncomplete = ok)); db.close();
})()`;
const fill = (megabytes: number) => `(async () => {
  localStorage.setItem("token", location.host + "x".repeat(20000));
  const opening = indexedDB.open("big", 1); opening.onupgradeneeded = () => opening.result.createObjectStore("m");
  const db = await new Promise((ok) => (opening.onsuccess = () => ok(opening.result)));
  for (let i = 0; i < ${megabytes}; i++) { const b = new Uint8Array(1 << 20); for (let o = 0; o < b.length; o += 65536) crypto.getRandomValues(b.subarray(o, o + 65536));
    const t = db.transaction("m", "readwrite"); t.objectStore("m").put(b, i); await new Promise((ok) => (t.oncomplete = ok)); }
  db.close();
})()`;
const big = `(async () => {
  const opening = indexedDB.open("big"); const db = await new Promise((ok) => (opening.onsuccess = () => ok(opening.result)));
  const q = db.transaction("m").objectStore("m").getAll(); const all = await new Promise((ok) => (q.onsuccess = () => ok(q.result)));
  let sum = 0; for (const each of all) for (const byte of each) sum = (Math.imul(sum, 31) + byte) | 0; db.close();
  return all.length + ":" + sum;
})()`;

/** One profile of the runtime, asked as the Home asks it. */
async function profile(
  runtime: BrowserRuntime,
  verifier: FakeTicketVerifier,
  launched: readonly LaunchedBrowser[],
  number: number,
): Promise<StorageProfile> {
  const name = `profile-${number}`;
  const id = `00000000-0000-4000-8000-00000000000${number}`;
  const claims = validClaims({
    sessionId: BrowserSessionIdSchema.parse(`bsn_${id}`),
    identity: {
      kind: "profile-local",
      binding: LocalProfileBindingSchema.parse({
        version: 1,
        deploymentId: "dep_00000000-0000-4000-8000-000000000001",
        runnerId: "rnr_00000000-0000-4000-8000-000000000001",
        profileId: `bpr_${id}`,
        bindingId: id,
        ...runtime.localProfileStorage!,
      }),
      initialized: false,
      readyUrl: "https://host.test/ready",
    },
  });
  verifier.setClaims(name, claims);
  const sink = new FakeSink();
  const attachment = await runtime.attach(name, sink, {});
  const cdp = await launched.at(-1)!.context.pages()[0]!.cdp();
  const go = async (url: string) => {
    await cdp.send("Page.navigate", { url });
    const here = "location.href + ' ' + document.readyState";
    let seen: unknown;
    for (let i = 0; i < 1_000 && seen !== `${url} complete`; i++) {
      await sleep(10);
      seen = await run(here).catch(() => undefined);
    }
    if (seen !== `${url} complete`)
      throw new Error(`${name}: ${url} did not load: ${String(seen)}`);
  };
  const run = async (expression: string) => {
    const answer = z
      .object({
        exceptionDetails: z.unknown().optional(),
        result: z.object({ value: z.unknown().optional() }),
      })
      .parse(
        await cdp.send("Runtime.evaluate", { awaitPromise: true, expression, returnByValue: true }),
      );
    if (answer.exceptionDetails) throw new Error(JSON.stringify(answer.exceptionDetails));
    return answer.result.value;
  };
  const ask = async (frame: Pick<Frame, "origin" | "offset" | "write">): Promise<Result> => {
    const operationId = randomUUID();
    await attachment.handle(JSON.stringify({ ...frame, operationId, type: "state.storage" }));
    const found = sink.messages.find(
      (message): message is Result =>
        message.type === "state.storage.result" && message.operationId === operationId,
    );
    if (!found) throw new Error(`${name} gave no answer.`);
    if (found.error) throw new Error(found.error.message);
    return found;
  };
  return {
    read: async (origin, offset) => (await ask({ origin, offset })).read!,
    write: async (origin, { offset, ...write }) => (await ask({ origin, offset, write })).written!,
    close: async () => void (await ask({ origin: null, offset: 0 })),
    at: async (origin, expression) => {
      await go(`${origin}/`);
      const value = await run(expression);
      await go("about:blank");
      return value;
    },
    go,
  };
}
type Frame = Extract<BrowserClientMessage, { type: "state.storage" }>;

async function carry(from: StorageProfile, to: StorageProfile, origin: string) {
  const times = { parts: 0, readMs: 0, writeMs: 0 };
  for (let offset = 0; ;) {
    const start = performance.now();
    const { partial, ...write } = await from.read(origin, offset);
    const between = performance.now();
    const written = await to.write(origin, { ...write, offset });
    times.parts += 1;
    times.readMs += between - start;
    times.writeMs += performance.now() - between;
    if (written !== "more") return { ...times, partial, written };
    offset += write.part.length;
  }
}

function check(what: string, actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted))
    throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
}

/**
 * What sites keep beside cookies, from one real browser into another. Sites sign in and look by
 * their own pages. Both must resolve `*.example.test` to 127.0.0.1, keeping the port.
 */
export async function checkSiteStorage(
  from: StorageProfile,
  to: StorageProfile,
  options: { readonly bigMegabytes?: number; readonly sites?: number } = {},
): Promise<SiteStorageReport> {
  const asked: string[] = [];
  const fixture = createServer((request, response) => {
    asked.push(`${request.headers.host}${request.url}`);
    // Without an icon of its own Chromium asks for one some time later, by itself.
    response
      .writeHead(200, { "content-type": "text/html" })
      .end('<!doctype html><link rel="icon" href="data:,">');
  });
  fixture.on("connection", () => asked.push("a connection"));
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const address = fixture.address();
  if (!address || typeof address === "string") throw new Error("Fixture address missing.");
  const site = (name: string) => `http://${name}.example.test:${address.port}`;
  try {
    // Every kind of plain data arrives, and the target keeps nothing of its own at that address.
    const app = site("app");
    await from.at(app, signIn);
    await to.at(app, `localStorage.setItem("mine", "1"); indexedDB.open("mine"); 1`);
    await to.at(site("other"), `localStorage.setItem("mine", "1")`);
    asked.length = 0;
    const first = await carry(from, to, app);
    check("carried", [first.written, first.partial], ["written", false]);
    check("the site was asked", asked, []);
    check("what arrived", await to.at(app, seen), expected);
    check("the target's own", await to.at(app, "localStorage.mine ?? null"), null);
    check("another site", await to.at(site("other"), "localStorage.mine"), "1");
    check("the source", await from.at(app, "localStorage.length"), 2);

    // The person has a tab there, at another host of the site.
    await from.at(app, `localStorage.setItem("token", "newer")`);
    await to.go(`${site("www")}/inbox`);
    check("while a tab is there", (await carry(from, to, app)).written, "open");
    check("left alone", (await to.at(app, "localStorage.token")) === "newer", false);

    // A key no page can read stays; what is beside it comes. Only a trustworthy address has keys.
    const locked = `http://localhost:${address.port}`;
    await from.at(locked, `localStorage.setItem("beside", "1"); ${lockedKey}`);
    const second = await carry(from, to, locked);
    check("a locked key", [second.written, second.partial], ["written", true]);
    const left = `(async () => [localStorage.beside, (await indexedDB.databases()).length])()`;
    check("beside a locked key", await to.at(locked, left), ["1", 0]);

    // The link breaks after the first part: nothing was emptied.
    const large = site("large");
    await from.at(large, fill(options.bigMegabytes ?? 3));
    await to.at(large, `localStorage.setItem("mine", "1")`);
    const { part, size } = await from.read(large, 0);
    check("more than one part", size > part.length, true);
    check("a part", await to.write(large, { offset: 0, part, size }), "more");
    await to.close();
    check("after a break", await to.at(large, "localStorage.mine"), "1");
    const late = to.write(large, { offset: part.length, part, size });
    check("a late part", await late.catch(() => "refused"), "refused");
    // A source that lies: a small text that would unpack to far more than any site may bring.
    const bomb = gzipSync(Buffer.alloc(300_000_000, " ")).toString("base64");
    const lie = to.write(large, { offset: 0, part: bomb, size: bomb.length });
    check("a text that explodes", await lie.catch(() => "refused"), "refused");
    check("after it", await to.at(large, "localStorage.mine"), "1");

    const { partial, written, ...times } = await carry(from, to, large);
    check("large", [written, partial], ["written", false]);
    check("large, byte for byte", await to.at(large, big), await from.at(large, big));

    const names = Array.from({ length: options.sites ?? 5 }, (_, at) => site(`s${at}`));
    for (const origin of names) await from.at(origin, fill(0));
    asked.length = 0;
    const start = performance.now();
    for (const origin of names) check(origin, (await carry(from, to, origin)).written, "written");
    check("the sites were asked", asked.length, 0);
    const many = { sites: names.length, ms: Math.round(performance.now() - start) };
    for (const origin of names)
      check(origin, await to.at(origin, "localStorage.token.startsWith(location.host)"), true);
    return { big: times, many };
  } finally {
    fixture.close();
    fixture.closeAllConnections();
  }
}

/** The same through real BrowserRuntimes and their `state.storage` frames. */
export async function runSiteStorageScenario(options: {
  readonly launcher: BrowserLauncher;
  readonly nativeRoot?: string;
  readonly bigMegabytes?: number;
  readonly sites?: number;
}): Promise<SiteStorageReport> {
  const root = options.nativeRoot ?? (await mkdtemp(path.join(tmpdir(), "site-storage-")));
  const launched: LaunchedBrowser[] = [];
  const verifier = new FakeTicketVerifier();
  const runtime = new BrowserRuntime({
    launcher: {
      ...(options.launcher.localProfiles ? { localProfiles: options.launcher.localProfiles } : {}),
      launch: async (request, signal) => {
        const browser = await options.launcher.launch(request, signal);
        launched.push(browser);
        return browser;
      },
    },
    runtimeId: "runtime_test",
    localProfiles: { root },
    sessionFilesRoot: testSessionFilesRoot(),
    ticketVerifier: verifier,
  });
  await runtime.prepare();
  try {
    const from = await profile(runtime, verifier, launched, 1);
    const to = await profile(runtime, verifier, launched, 2);
    return await checkSiteStorage(from, to, options);
  } finally {
    await runtime.shutdown().catch(() => undefined);
    if (!options.nativeRoot) await rm(root, { recursive: true, force: true });
  }
}
