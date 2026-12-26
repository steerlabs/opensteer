import { hiddenTargetMessage } from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AgentConnectionStore, PluginHostingStore, PluginStore } from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { RunnerRegistry } from "@opensteer/orchestration";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { CommandTools } from "../mcp/handlers/commands.js";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  allowPlugin,
  fileFixtures,
  pluginFixture,
  runnerHome,
  startRunner,
  stdio,
  type FixtureOwner,
} from "./parts/server-runner.test-support.js";

/** A sandbox whose one tool answers, so a call proves the version that is active. */
const sandboxSource = (answer: number) => `
import { defineApp, object, query, router } from "apps";
const count = query({ input: object({}) }, async () => ${answer});
export default defineApp({}, { tools: router({ count }) });`;

/** The server part's `ping`, a read answered on the real Runner: the tool's own result, no receipt. */
/** The server's `ping`: a server tool with no structuredContent answers with its content. */
const pinged = {
  result: { status: "completed", value: [{ type: "text", text: "from the real Runner" }] },
};
/** The sandbox's `count`, answered by the engine. */
const counted = (value: number) => ({ result: { status: "completed", value } });

type Home = Awaited<ReturnType<typeof publishingHome>>;
type Parts = {
  sandbox?: "plain" | "paged" | "unbuildable";
  pages?: true;
  server?: "start" | "paged" | "launch";
};
type PageSource = "sandbox" | "pages" | "server";

/** A Home with a real Runner, the plugin engine, and one folder in Agent home for each part. */
async function publishingHome(owner: FixtureOwner) {
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  owner.onTestFinished(() => registry.close());
  const home = await runnerHome(owner, {
    pluginCatalog: { url: `${registry.origin}/catalog` },
    pluginEngine: {
      npmRegistry: registry.origin,
      selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
    },
  });
  const write = async (folder: string, files: readonly { path: string; content: string }[]) => {
    for (const { path, content } of files) {
      const file = join(home.host.agentHome.path, folder, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  };
  const base = pluginFixtureFiles(1).filter((file) => file.path !== "index.ts");
  await write("plain", [...base, { path: "index.ts", content: sandboxSource(7) }]);
  await write("paged", [
    ...base,
    { path: "index.ts", content: sandboxSource(8) },
    { path: "ui/index.html", content: "<h1>The sandbox's own page</h1>" },
  ]);
  await write("site", [{ path: "index.html", content: "<h1>Static page</h1>" }]);
  // A sandbox the engine refuses to build.
  await write("unbuildable", [...base, { path: "index.ts", content: "invalid TypeScript [" }]);
  const { host, device, db } = home;
  /** The parts a publish names; a server runs on `target`, the Home's Runner unless said. */
  const parts = (chosen: Parts, target: { readonly id: string } = device) => ({
    ...(chosen.sandbox ? { sandbox: { path: chosen.sandbox } } : {}),
    ...(chosen.pages ? { pages: { path: "site" } } : {}),
    ...(chosen.server === "launch"
      ? {
          server: {
            kind: "launch" as const,
            targetDeviceId: target.id,
            launch: { command: "node", args: ["-e", stdio] },
          },
        }
      : chosen.server
        ? {
            server: {
              kind: "start" as const,
              source: "source",
              start: "node plugin.cjs",
              page: chosen.server === "paged",
              mcpPath: "/mcp",
              targetDeviceId: target.id,
            },
          }
        : {}),
  });
  const publish = (
    name: string,
    chosen: Parts,
    {
      target,
      ...more
    }: {
      pluginId?: string;
      expectedVersion?: number;
      pageSource?: PageSource;
      target?: { readonly id: string };
    } = {},
  ) =>
    host.api["commands.dispatch"]({
      type: "plugins.publish",
      name,
      idempotencyKey: randomUUID(),
      parts: parts(chosen, target),
      ...more,
    });
  const published = async (...args: Parameters<typeof publish>) => {
    const result = await publish(...args);
    if (!result.ok) throw new Error(result.error.message);
    return z.object({ pluginId: z.string(), version: z.number() }).parse(result.data);
  };
  const rows = (name: string) =>
    db.selectFrom("plugins").select(["id", "activeVersion"]).where("name", "=", name).execute();
  const versions = async (pluginId: string) =>
    (
      await db
        .selectFrom("pluginVersions")
        .select(["version", "sandbox", "pages", "server", "pageSource"])
        .where("pluginId", "=", pluginId)
        .orderBy("version")
        .execute()
    ).map(({ version, sandbox, pages, server, pageSource }) => ({
      version,
      sandbox: sandbox !== null,
      pages: pages !== null,
      server: server?.kind ?? null,
      pageSource,
    }));
  const call = async (pluginId: string, tool: string) => {
    const result = await host.api["plugins.call"]({
      pluginId,
      tool,
      input: {},
      idempotencyKey: randomUUID(),
    });
    return result.ok ? result.data : result.error;
  };
  const page = async (pluginId: string) => {
    const view = await host.api["plugins.page.view"]({ pluginId, theme: "dark" });
    if (!view.ok) return view.error.code;
    const response = await fetch(new URL(view.data.path, host.origin), {
      headers: host.ownerHeaders,
    });
    return `${response.status} ${await response.text()}`;
  };
  return { ...home, parts, publish, published, rows, versions, call, page };
}

// One Home for the file: each case works on plugins of its own names, and a Home, its Runner and
// its engine cost several CPU-seconds to start, which starved the files running beside this one
// when every case started its own. A case that takes a computer away starts one of its own.
const file = fileFixtures();
let home: Home;
beforeAll(async () => {
  home = await publishingHome(file);
});
afterAll(() => file.close());
// A Home has one copy of a catalog plugin: the next case that installs the fixture finds none.
afterEach(async () => {
  const { host, db } = home;
  for (const { id: pluginId } of await new PluginStore(db).fromCatalog(host.ownerId))
    expect(
      await host.api["commands.dispatch"]({
        type: "plugins.remove",
        pluginId,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });
});

/** While `work` runs, how many `plugins` rows of that name any moment showed. */
async function mostRows<T>(home: Home, name: string, work: () => Promise<T>) {
  let most = 0;
  let done = false;
  // Samples until the work is over: each look counts the rows, and the last one ends the wait.
  const watching = vi.waitUntil(
    async () => {
      most = Math.max(most, (await home.rows(name)).length);
      return done;
    },
    { interval: 20, timeout: 480_000 },
  );
  try {
    return { result: await work(), most: () => most };
  } finally {
    done = true;
    await watching;
  }
}

it("publishes each of the seven part combinations onto a new plugin, one row and one version each", async () => {
  const combinations: readonly {
    name: string;
    parts: Parts;
    choose?: PageSource;
    pageSource: PageSource | null;
    page?: string;
  }[] = [
    { name: "Sandbox", parts: { sandbox: "paged" }, pageSource: "sandbox" },
    { name: "Pages", parts: { pages: true }, pageSource: "pages", page: "Static page" },
    {
      name: "Server",
      parts: { server: "paged" },
      pageSource: "server",
      page: "From the Runner page",
    },
    {
      name: "Sandbox pages",
      parts: { sandbox: "plain", pages: true },
      pageSource: "pages",
      page: "Static page",
    },
    { name: "Sandbox server", parts: { sandbox: "plain", server: "start" }, pageSource: null },
    {
      name: "Pages server",
      parts: { pages: true, server: "paged" },
      choose: "pages",
      pageSource: "pages",
      page: "Static page",
    },
    {
      name: "All three",
      parts: { sandbox: "paged", pages: true, server: "paged" },
      choose: "server",
      pageSource: "server",
      page: "From the Runner page",
    },
  ];
  for (const entry of combinations) {
    const { result, most } = await mostRows(home, entry.name, () =>
      home.published(entry.name, entry.parts, entry.choose ? { pageSource: entry.choose } : {}),
    );
    expect(result.version, entry.name).toBe(1);
    expect(most(), entry.name).toBe(1);
    expect(await home.rows(entry.name), entry.name).toEqual([
      { id: result.pluginId, activeVersion: 1 },
    ]);
    expect(await home.versions(result.pluginId), entry.name).toEqual([
      {
        version: 1,
        sandbox: entry.parts.sandbox !== undefined,
        pages: entry.parts.pages === true,
        server: entry.parts.server ? "start" : null,
        pageSource: entry.pageSource,
      },
    ]);
    // Each part answers: the sandbox's tool, the server's tool, and the page its source serves.
    if (entry.parts.sandbox)
      expect(await home.call(result.pluginId, "count"), entry.name).toMatchObject(
        counted(entry.parts.sandbox === "paged" ? 8 : 7),
      );
    if (entry.parts.server) {
      expect(await home.call(result.pluginId, "ping"), entry.name).toMatchObject(pinged);
      expect(
        await home.db
          .selectFrom("pluginServers")
          .select(["computerId", "staged", "desiredState"])
          .where("pluginId", "=", result.pluginId)
          .execute(),
        entry.name,
      ).toEqual([{ computerId: home.device.runnerId, staged: null, desiredState: "running" }]);
    }
    if (entry.page) expect(await home.page(result.pluginId), entry.name).toContain(entry.page);
  }

  // Two parts that each serve a page need the choice said: refused before anything is kept.
  const before = await home.db.selectFrom("plugins").select("id").execute();
  const unchosen = await home.publish("Unchosen", { pages: true, server: "paged" });
  expect(unchosen).toMatchObject({
    ok: false,
    error: { message: "Choose pageSource when more than one part serves a page." },
  });
  expect(await home.rows("Unchosen")).toEqual([]);
  expect(await home.db.selectFrom("plugins").select("id").execute()).toEqual(before);
}, 480_000);

it.each(["pages", "sandbox"] as const)(
  "keeps the version the person went back to while a %s publish made from the later one runs",
  async (part) => {
    const name = `Goes back during ${part}`;
    const chosen: Parts = part === "pages" ? { pages: true } : { sandbox: "plain" };
    const { pluginId } = await home.published(name, chosen);
    await home.published(name, chosen, { pluginId });
    const real = PluginStore.prototype.reserve;
    const reserve = vi
      .spyOn(PluginStore.prototype, "reserve")
      .mockImplementationOnce(async function (this: PluginStore, input) {
        const reserved = await real.call(this, input);
        await commitPersonalMutation(home.db, (tx) =>
          this.activateVersion(tx, {
            pluginId,
            ownerId: home.host.ownerId,
            version: 1,
            expectedVersion: 2,
          }),
        );
        return reserved;
      });
    try {
      expect(await home.publish(name, chosen, { pluginId, expectedVersion: 2 })).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("Version 1 is active now, not 2") },
      });
    } finally {
      reserve.mockRestore();
    }
    expect(await home.rows(name)).toEqual([{ id: pluginId, activeVersion: 1 }]);
  },
  240_000,
);

it("publishes new parts onto an existing plugin: the same ID, its data and share kept, versions in order", async () => {
  const { host, db } = home;
  const kv = new PluginHostingStore(db);
  const kept = async (pluginId: string) => (await kv.kvGet(host.ownerId, pluginId, "kept"))?.value;
  /** Publishes the next version onto `pluginId`, watching that no second row ever appears. */
  const next = async (
    name: string,
    pluginId: string,
    parts: Parts,
    more: { pageSource?: PageSource; expectedVersion?: number } = {},
  ) => {
    const { result, most } = await mostRows(home, name, () =>
      home.published(name, parts, { pluginId, ...more }),
    );
    expect(result.pluginId, name).toBe(pluginId);
    expect(most(), name).toBe(1);
    return result;
  };

  // Pages, then a sandbox beside them: the page, its data and its share entry stay.
  const pages = await home.published("Grows a sandbox", { pages: true });
  await kv.kvSet(host.ownerId, pages.pluginId, "kept", { from: "version 1" });
  const shared = await host.api["commands.dispatch"]({
    type: "plugins.share.grant",
    pluginId: pages.pluginId,
    kind: "link",
    idempotencyKey: randomUUID(),
  });
  const access = () =>
    db
      .selectFrom("pluginAccess")
      .select(["id", "revokedAt"])
      .where("pluginId", "=", pages.pluginId)
      .execute();
  const shares = shared.ok ? await access() : [];
  expect(
    (
      await next(
        "Grows a sandbox",
        pages.pluginId,
        { sandbox: "plain", pages: true },
        { expectedVersion: 1 },
      )
    ).version,
  ).toBe(2);
  expect(await home.versions(pages.pluginId)).toEqual([
    { version: 1, sandbox: false, pages: true, server: null, pageSource: "pages" },
    { version: 2, sandbox: true, pages: true, server: null, pageSource: "pages" },
  ]);
  // One made from the version before, by a task that did not see this one, replaces nothing.
  expect(
    await home.publish(
      "Grows a sandbox",
      { sandbox: "plain", pages: true },
      { pluginId: pages.pluginId, expectedVersion: 1 },
    ),
  ).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Version 2 is active now, not 1") },
  });
  expect(await home.versions(pages.pluginId)).toHaveLength(2);
  expect(await home.call(pages.pluginId, "count")).toMatchObject(counted(7));
  expect(await home.page(pages.pluginId)).toContain("Static page");
  expect(await kept(pages.pluginId)).toEqual({ from: "version 1" });
  if (shared.ok) expect(await access()).toEqual(shares);

  // A sandbox, then a start server beside it.
  const sandbox = await home.published("Grows a server", { sandbox: "plain" });
  await kv.kvSet(host.ownerId, sandbox.pluginId, "kept", { from: "version 1" });
  expect(
    (await next("Grows a server", sandbox.pluginId, { sandbox: "plain", server: "start" })).version,
  ).toBe(2);
  expect(await home.versions(sandbox.pluginId)).toEqual([
    { version: 1, sandbox: true, pages: false, server: null, pageSource: null },
    { version: 2, sandbox: true, pages: false, server: "start", pageSource: null },
  ]);
  expect(await home.call(sandbox.pluginId, "count")).toMatchObject(counted(7));
  expect(await home.call(sandbox.pluginId, "ping")).toMatchObject(pinged);
  expect(await kept(sandbox.pluginId)).toEqual({ from: "version 1" });

  // A plugin with a sandbox keeps one: dropping it is refused, and nothing changes.
  const dropped = await home.publish(
    "Grows a server",
    { pages: true },
    { pluginId: sandbox.pluginId },
  );
  expect(dropped).toMatchObject({
    ok: false,
    error: {
      message:
        "This plugin has a sandbox. Publish it with one, or remove the plugin and publish a new one.",
    },
  });
  expect(await home.rows("Grows a server")).toEqual([{ id: sandbox.pluginId, activeVersion: 2 }]);
  expect(await home.versions(sandbox.pluginId)).toHaveLength(2);
  expect(await home.call(sandbox.pluginId, "ping")).toMatchObject(pinged);

  // A start server, then a launch server in its place: one server row, the new kind.
  const server = await home.published("Changes its server", { server: "paged" });
  await kv.kvSet(host.ownerId, server.pluginId, "kept", { from: "version 1" });
  expect((await next("Changes its server", server.pluginId, { server: "launch" })).version).toBe(2);
  expect(await home.versions(server.pluginId)).toEqual([
    { version: 1, sandbox: false, pages: false, server: "start", pageSource: "server" },
    { version: 2, sandbox: false, pages: false, server: "launch", pageSource: null },
  ]);
  expect(await home.call(server.pluginId, "ping")).toMatchObject(pinged);
  expect(
    await db
      .selectFrom("pluginServers")
      .select(["staged", "desiredState"])
      .where("pluginId", "=", server.pluginId)
      .execute(),
  ).toEqual([{ staged: null, desiredState: "running" }]);
  expect(await kept(server.pluginId)).toEqual({ from: "version 1" });
}, 480_000);

it("makes a new plugin for a name another plugin has, and never refuses by a plugin the caller cannot see", async (test) => {
  const { host, db, device } = home;
  // The person's own plugin, which a connection granted nothing of it cannot see.
  const hidden = await home.published("Notes", { sandbox: "plain" });
  const named = (ids: readonly string[]) =>
    db
      .selectFrom("plugins")
      .select(["id", "name", "namespace", "originConnectionId"])
      .where("id", "in", ids)
      .orderBy("createdAt")
      .execute();
  const [theirs] = await named([hidden.pluginId]);
  expect(theirs).toMatchObject({ name: "Notes", namespace: "notes", originConnectionId: null });
  const publishAs = (
    agent: Awaited<ReturnType<typeof connectAgent>>,
    name: string,
    chosen: Parts,
    idempotencyKey: string,
  ) =>
    agent.call("opensteer_command", {
      command: { type: "plugins.publish", name, idempotencyKey, parts: home.parts(chosen) },
    });
  const made = (result: Awaited<ReturnType<typeof publishAs>>) => {
    expect(result.structuredContent, JSON.stringify(result.structuredContent)).toMatchObject({
      status: "done",
    });
    return z
      .object({ pluginId: z.string(), version: z.literal(1) })
      .parse(result.structuredContent?.result);
  };

  // A connection granted one computer and no plugin publishes the part it can: a server there.
  const agent = await connectAgent(host, {
    scope: "selected",
    tasks: true,
    resources: [{ kind: "device", deviceId: device.id }],
  });
  test.onTestFinished(() => agent.close());
  const answered = await publishAs(agent, "Notes", { server: "launch" }, "namesake");
  const mine = made(answered);
  expect(mine.pluginId).not.toBe(hidden.pluginId);
  // The answer names its own plugin only: nothing of the hidden one.
  expect(JSON.stringify(answered)).not.toContain(hidden.pluginId);
  expect((await named([mine.pluginId]))[0]).toMatchObject({
    name: "Notes",
    namespace: null,
    originConnectionId: agent.id,
  });
  // A sandbox is read from Agent home on the Home's own computer, which no selected grant holds.
  // Its refusal is the one not found, the same whether or not the name is another plugin's.
  const taken = await publishAs(agent, "Notes", { sandbox: "plain" }, "taken");
  const free = await publishAs(agent, "A name nothing has", { sandbox: "plain" }, "free");
  expect(taken.structuredContent).toEqual({
    error: { code: "not_found", message: hiddenTargetMessage, next: null },
  });
  expect(free).toEqual(taken);

  // An agent with the whole Home publishing the name again gets a new plugin under the next free
  // name and address, never a refusal.
  const whole = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => whole.close());
  const again = made(await publishAs(whole, "Notes", { sandbox: "plain" }, "again"));
  expect((await named([again.pluginId]))[0]).toMatchObject({
    name: "Notes 2",
    namespace: "notes-2",
    originConnectionId: whole.id,
  });
  expect(new Set([hidden.pluginId, mine.pluginId, again.pluginId]).size).toBe(3);
  // The first plugin is as it was.
  expect(await named([hidden.pluginId])).toEqual([theirs]);
  expect(await home.versions(hidden.pluginId)).toHaveLength(1);
  expect(await home.call(hidden.pluginId, "count")).toMatchObject(counted(7));
}, 240_000);

it("keeps the earlier version when the sandbox does not build after the server staged, and reads unknown when the staged server cannot be stopped", async (test) => {
  const { host, db, work } = home;
  // Its own computer: this case takes it away, and the other cases keep the Home's.
  const device = await startRunner(test, host, join(work, "atomic"), "Atomic Runner");
  const first = await home.published(
    "Atomic",
    { sandbox: "plain", server: "start" },
    { target: device },
  );
  const { pluginId } = first;
  const placed = async () => {
    const row = await db
      .selectFrom("pluginServers")
      .select(["version", "generation", "staged", "desiredState"])
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    return { ...row, generation: Number(row.generation) };
  };
  const attempts = (generation: number) =>
    db
      .selectFrom("pluginServerAttempts")
      .select(["backend", "terminalEvidenceAt", "contactLostAt"])
      .where("resourceId", "=", pluginId)
      .where("generation", "=", generation)
      .where("backend", "=", "http")
      .execute();
  const open = { backend: "http", terminalEvidenceAt: null, contactLostAt: null };
  const original = await placed();
  expect(original).toMatchObject({ version: 1, staged: null, desiredState: "running" });
  const unchanged = async () => {
    expect(await home.rows("Atomic")).toEqual([{ id: pluginId, activeVersion: 1 }]);
    expect(await home.versions(pluginId)).toEqual([
      { version: 1, sandbox: true, pages: false, server: "start", pageSource: null },
    ]);
  };
  const unbuildable = () =>
    home.publish(
      "Atomic",
      { sandbox: "unbuildable", server: "start" },
      { pluginId, target: device },
    );

  // The server stages, then the engine refuses the sandbox: no version, the staged generation
  // stopped with evidence, and version 1's server running again at the generation after it.
  expect(await unbuildable()).toEqual({
    ok: false,
    error: {
      code: "bad_request",
      message: expect.stringContaining("App build failed at the compile stage"),
      retryable: false,
    },
  });
  await unchanged();
  const staged = original.generation + 1;
  expect(await attempts(staged)).toEqual([
    { backend: "http", terminalEvidenceAt: expect.any(Date), contactLostAt: null },
  ]);
  expect(await placed()).toEqual({
    version: 1,
    generation: staged + 1,
    staged: null,
    desiredState: "running",
  });
  expect(await attempts(staged + 1)).toEqual([open]);
  expect(await home.call(pluginId, "ping")).toMatchObject(pinged);
  expect(await home.call(pluginId, "count")).toMatchObject(counted(7));

  // The same publish again, and the computer goes away while the engine has the sandbox: the
  // server is staged, and nothing can stop it when the build is refused.
  const building = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const install = host.runtime.plugins.install.bind(host.runtime.plugins);
  vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async (...input) => {
    building.resolve();
    await release.promise;
    return install(...input);
  });
  const losing = unbuildable();
  await building.promise;
  expect(await placed()).toMatchObject({
    version: 1,
    generation: staged + 1,
    staged: { generation: staged + 2, version: 2 },
  });
  expect(await attempts(staged + 2)).toEqual([open]);
  await device.close();
  await vi.waitFor(() =>
    expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
  );
  release.resolve();

  // Not failed: the staged server may still run. Its stage stays, fenced, with no stop evidence.
  expect(await losing).toEqual({
    ok: false,
    error: {
      code: "conflict",
      reason: "outcome-unknown",
      message: "The computer did not confirm the plugin server stopped.",
      retryable: false,
    },
  });
  await unchanged();
  expect(await placed()).toMatchObject({
    version: 1,
    generation: staged + 1,
    staged: { generation: staged + 2, version: 2, fenced: true },
  });
  await vi.waitFor(
    async () =>
      expect(await attempts(staged + 2)).toEqual([
        { backend: "http", terminalEvidenceAt: null, contactLostAt: expect.any(Date) },
      ]),
    { timeout: 30_000 },
  );
}, 480_000);

it.for([
  // The refusal anything outside a grant gets.
  ["lost its grant", { code: "not_found", message: hiddenTargetMessage, next: null }],
  // What an agent is told when its own access changed under a change it asked for.
  [
    "was moved off full access",
    {
      code: "access_changed",
      message: "This agent's access changed before the change was made.",
      next: null,
    },
  ],
] as const)(
  "refuses a sandbox publish whose connection %s while the engine built it, and keeps nothing of it",
  { timeout: 240_000 },
  async ([change, refusal], test) => {
    const { host, db } = home;
    const agent = await connectAgent(host, { scope: "everything" });
    test.onTestFinished(() => agent.close());
    const name = `Standing ${change}`;
    // The Host admits the connection one last time as it hands the sandbox to the engine. The
    // person narrows the connection right after: the build and its commit come later.
    const install = host.runtime.plugins.install.bind(host.runtime.plugins);
    vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(
      async (input, caller, signal, readmit) =>
        install(input, caller, signal, async (...engine) => {
          await readmit?.(...engine);
          const { narrowed } = await new AgentConnectionStore(db).update(host.ownerId, {
            connectionId: agent.id,
            expectedRevision: 1,
            ...(change === "lost its grant"
              ? { grant: { scope: "selected", tasks: false, resources: [] } }
              : { accessMode: "auto" }),
          });
          expect(narrowed).toBe(true);
        }),
    );
    const answered = await agent.call("opensteer_command", {
      command: {
        type: "plugins.publish",
        name,
        idempotencyKey: randomUUID(),
        parts: home.parts({ sandbox: "plain" }),
      },
    });
    // No version of it is active, in the Home's registry or in the engine's own catalogue.
    expect(await home.rows(name)).toEqual([]);
    expect(
      (
        await sql<{ name: string }>`select name from plugin_engine.plugin_engine_apps
          where name = ${name}`.execute(db)
      ).rows,
    ).toEqual([]);
    expect(answered.structuredContent).toEqual({ error: refusal });
  },
);

it("sends a published plugin's skill package to the connected Runner before any Run needs it", async () => {
  // origin/main (#816) queued a plugin sync for every connected Runner on each plugin change, so
  // a Run started after a publish finds the package in the Runner's cache. A Run resolves its
  // plugins from that cache alone and goes on without the ones that are missing.
  const { host, device } = home;
  const { pluginId } = await home.published("Skilled", { sandbox: "plain" });
  // The Host's own sync inventory names the package.
  const digest = await vi.waitFor(
    async () => {
      const versions = await host.runtime.plugins.skillCache.versions(
        await host.runtime.pluginAgentSettings.settings(host.ownerId),
      );
      const version = versions.find((entry) => entry.pluginId === pluginId);
      if (!version) throw new Error("The Host has not recorded the plugin's skills");
      return version.digest;
    },
    { timeout: 15_000 },
  );
  const cached = join(device.dataDirectory, "private", "harness-state", "plugins", digest);
  await vi.waitFor(async () => expect((await stat(cached)).isDirectory()).toBe(true), {
    timeout: 15_000,
  });
});

it.for(["remove", "disable"] as const)(
  "drops a plugin from the connected Runner's inventory after %s",
  async (action, test) => {
    const { host, work } = home;
    const { pluginId } = await home.published(`Skilled before ${action}`, { sandbox: "plain" });
    const sync = vi.spyOn(RunnerRegistry.prototype, "sendPluginsSync");
    test.onTestFinished(() => {
      sync.mockRestore();
    });
    // Enrollment sync already works. Start with a Runner that holds the published inventory,
    // so either mutation is exercised independently of publishing's push.
    const device = await startRunner(test, host, join(work, action), `Inventory Runner ${action}`);
    const manifests = () =>
      sync.mock.calls
        .filter(([runnerId]) => runnerId === device.runnerId)
        .map(([, manifest]) => manifest);
    await vi.waitFor(
      () => {
        expect(manifests().at(-1)?.versions).toEqual(
          expect.arrayContaining([expect.objectContaining({ pluginId })]),
        );
      },
      { timeout: 5_000 },
    );
    const prior = manifests().length;
    const result = await host.api["commands.dispatch"](
      action === "remove"
        ? { type: "plugins.remove", pluginId, idempotencyKey: randomUUID() }
        : {
            type: "access.set",
            idempotencyKey: randomUUID(),
            change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" },
          },
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    await vi.waitFor(
      () => {
        const sent = manifests().slice(prior).at(-1);
        expect(sent).toBeDefined();
        expect(sent?.versions.some((entry) => entry.pluginId === pluginId)).toBe(false);
      },
      { timeout: 5_000 },
    );
  },
);

it("lets a Full-access connection install a catalog plugin and roll back its version", async (test) => {
  const agent = await connectAgent(home.host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const call = async (command: object) =>
    (
      await agent.call("opensteer_command", {
        command: { idempotencyKey: randomUUID(), ...command },
      })
    ).structuredContent;
  const installed = await call({
    type: "plugins.install",
    source: { kind: "catalog", catalogId: "fixture" },
  });
  const { pluginId } = z
    .object({
      status: z.literal("done"),
      result: z.object({
        type: z.literal("plugins.install"),
        result: z.object({ status: z.literal("installed"), pluginId: z.string() }),
      }),
    })
    .parse(installed).result.result;
  const plugin = () =>
    home.db
      .selectFrom("plugins")
      .select(["originConnectionId", "activeVersion"])
      .where("id", "=", pluginId)
      .executeTakeFirstOrThrow();
  expect(await plugin()).toEqual({ originConnectionId: agent.id, activeVersion: 1 });
  expect(
    await call({
      type: "plugins.publish",
      pluginId,
      name: "Catalog fixture",
      parts: home.parts({ sandbox: "plain" }),
    }),
  ).toMatchObject({ status: "done", result: { pluginId, version: 2 } });
  expect(await plugin()).toEqual({ originConnectionId: agent.id, activeVersion: 2 });
  expect(await call({ type: "plugins.version.activate", pluginId, version: 1 })).toMatchObject({
    status: "done",
    result: { type: "plugins.version.activate" },
  });
  expect(await plugin()).toEqual({ originConnectionId: agent.id, activeVersion: 1 });
}, 240_000);

it("refuses an agent's switch of its own sandbox when the person gives the plugin a connection on the way to the engine", async (test) => {
  const { host, db } = home;
  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const call = async (command: object) =>
    (
      await agent.call("opensteer_command", {
        command: { idempotencyKey: randomUUID(), ...command },
      })
    ).structuredContent;
  const name = "Switched on the way";
  const publish = (pluginId?: string) =>
    call({
      type: "plugins.publish",
      name,
      parts: home.parts({ sandbox: "plain" }),
      ...(pluginId ? { pluginId } : {}),
    });
  expect(await publish()).toMatchObject({ status: "done", result: { version: 1 } });
  const pluginId = (await home.rows(name))[0]!.id;
  expect(await publish(pluginId)).toMatchObject({ status: "done", result: { version: 2 } });

  // Admitted while the plugin is the agent's alone. Before the engine commits the switch, the
  // person gives the plugin a connection of its own, which its maker may not run new code with.
  const activate = host.runtime.plugins.activate.bind(host.runtime.plugins);
  const given = vi.fn();
  const switching = vi
    .spyOn(host.runtime.plugins, "activate")
    .mockImplementationOnce(async (...input) => {
      given(
        // Straight to the store: this Home's queue holds the person's command until the switch ends.
        await new AgentConnectionStore(db).bindPlugin({
          userId: host.ownerId,
          pluginId,
          subject: { kind: "person" },
          connection: { grant: { scope: "everything" }, accessMode: "full-access" },
          widening: "person",
        }),
      );
      // The Host's own second look is let through: the engine's transaction decides.
      const [command, context, signal] = input;
      return activate(command, context, signal);
    });
  test.onTestFinished(() => switching.mockRestore());
  const refused = await call({ type: "plugins.version.activate", pluginId, version: 1 });
  expect(given).toHaveBeenCalledOnce();
  expect(refused, JSON.stringify(refused)).toHaveProperty("error");
  expect(await home.rows(name)).toEqual([{ id: pluginId, activeVersion: 2 }]);
  expect(
    await db
      .selectFrom("agentConnections")
      .select(["parentConnectionId", "pluginVersion"])
      .where("pluginId", "=", pluginId)
      .where("revokedAt", "is", null)
      .execute(),
  ).toEqual([{ parentConnectionId: null, pluginVersion: 2 }]);
}, 240_000);

it("holds a yes to a sandbox and its connection to what the card compared, until the engine commits", async (test) => {
  const { host, db } = home;
  const agent = await connectAgent(host, { scope: "everything" }, "approval-required");
  test.onTestFinished(() => agent.close());
  const name = "Held to the card";
  const connection = {
    grant: { scope: "selected" as const, tasks: true, resources: [] },
    accessMode: "approval-required" as const,
  };
  const more = { ...connection, grant: { scope: "everything" as const } };
  /** The agent asks to publish it with `asked`, and the person says yes to the card as it is. */
  const allowed = async (asked: typeof connection | typeof more, pluginId?: string) => {
    void agent
      .call("opensteer_command", {
        command: {
          type: "plugins.publish",
          idempotencyKey: randomUUID(),
          name,
          parts: home.parts({ sandbox: "plain" }),
          connection: asked,
          ...(pluginId ? { pluginId } : {}),
        },
      })
      .catch(() => undefined);
    const request = await vi.waitFor(
      () =>
        db
          .selectFrom("requests")
          .select("id")
          .where("status", "=", "pending")
          .where(sql<boolean>`command->>'type' = 'plugins.publish'`)
          .executeTakeFirstOrThrow(),
      { timeout: 30_000 },
    );
    return host.api["commands.dispatch"]({
      type: "request.command.approve",
      requestId: request.id,
      expectedRevision: (await host.store.requests.revision(request.id))!,
      idempotencyKey: randomUUID(),
    });
  };
  const held = (pluginId: string) =>
    db
      .selectFrom("agentConnections")
      .select(["grant", "pluginVersion", "parentConnectionId"])
      .where("pluginId", "=", pluginId)
      .where("revokedAt", "is", null)
      .execute();

  // Nothing changes in between: a new plugin, then one that has a connection already.
  expect(await allowed(connection)).toMatchObject({
    ok: true,
    data: { outcome: { status: "done" } },
  });
  const pluginId = (await home.rows(name))[0]!.id;
  const first = { grant: connection.grant, pluginVersion: 1, parentConnectionId: agent.id };
  expect(await held(pluginId)).toEqual([first]);
  expect(await allowed(connection, pluginId)).toMatchObject({
    ok: true,
    data: { outcome: { status: "done" } },
  });
  const second = { ...first, pluginVersion: 2 };
  expect(await held(pluginId)).toEqual([second]);

  // While the sandbox builds, something the card compared changes; each is put back after it.
  const install = host.runtime.plugins.install.bind(host.runtime.plugins);
  const changes = [
    async () => {
      await db
        .updateTable("agentConnections")
        .set({ accessMode: "auto" })
        .where("id", "=", agent.id)
        .execute();
      return async () => {
        await db
          .updateTable("agentConnections")
          .set({ accessMode: "approval-required" })
          .where("id", "=", agent.id)
          .execute();
      };
    },
    async () => {
      const own = { ...connection.grant, tasks: false };
      const set = (grant: object) =>
        db
          .updateTable("agentConnections")
          .set({ grant: sql`${JSON.stringify(grant)}::jsonb` })
          .where("pluginId", "=", pluginId)
          .where("revokedAt", "is", null)
          .execute();
      await set(own);
      return async () => void (await set(connection.grant));
    },
    async () => {
      const move = (by: number) =>
        sql`update plugins set activation_generation = activation_generation + ${by} where id = ${pluginId}`.execute(
          db,
        );
      await move(1);
      return async () => void (await move(-1));
    },
  ];
  for (const change of changes) {
    let undo: (() => Promise<void>) | undefined;
    const building = vi
      .spyOn(host.runtime.plugins, "install")
      .mockImplementationOnce(async (...input) => {
        undo = await change();
        return install(...input);
      });
    const refused = await allowed(more, pluginId).finally(() => building.mockRestore());
    expect(undo, change.toString()).toBeDefined();
    await undo!();
    expect(refused, change.toString()).toMatchObject({
      data: { outcome: { status: "failed", code: "forbidden" } },
    });
    expect(await home.rows(name)).toEqual([{ id: pluginId, activeVersion: 2 }]);
    expect(await held(pluginId)).toEqual([second]);
  }
  // And with nothing changed, the same ask goes through.
  expect(await allowed(more, pluginId)).toMatchObject({
    ok: true,
    data: { outcome: { status: "done" } },
  });
  expect(await held(pluginId)).toEqual([
    { grant: more.grant, pluginVersion: 3, parentConnectionId: agent.id },
  ]);
}, 480_000);

it("takes a folder inside Agent home by its full path, and refuses one outside before anything happens", async () => {
  const { host } = home;
  const publish = (path: string) =>
    host.api["commands.dispatch"]({
      type: "plugins.publish",
      name: "Full path",
      idempotencyKey: randomUUID(),
      parts: { pages: { path } },
    });
  expect(await publish(join(host.agentHome.path, "site"))).toMatchObject({ ok: true });
  for (const path of ["/srv/site", `${host.agentHome.path}/site/../site`])
    expect(await publish(path)).toMatchObject({ ok: false, error: { code: "bad_request" } });
  for (const path of [".", host.agentHome.path])
    expect(await publish(path)).toMatchObject({
      ok: false,
      error: { code: "bad_request", message: expect.stringContaining("Agent home itself") },
    });
  // A refused publish leaves no plugin behind.
  expect(await home.rows("Full path")).toHaveLength(1);
}, 240_000);

it("gives a key to one command: a publish under the key of an install in flight is refused, and neither is answered as the other", async () => {
  const { host } = home;
  const idempotencyKey = randomUUID();
  const install = () =>
    host.api["commands.dispatch"]({
      type: "plugins.install",
      source: { kind: "catalog", catalogId: "fixture" },
      idempotencyKey,
    });
  const publish = () =>
    host.api["commands.dispatch"]({
      type: "plugins.publish",
      name: "Same key",
      idempotencyKey,
      parts: home.parts({ pages: true }),
    });
  const reused = {
    ok: false,
    error: {
      code: "conflict",
      message: "The idempotency key was already used for a different command",
      retryable: false,
    },
  };
  // The install has reserved its plugin and the engine has not built it yet.
  const reserved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const engine = host.runtime.plugins.install.bind(host.runtime.plugins);
  vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async (...input) => {
    reserved.resolve();
    await release.promise;
    return engine(...input);
  });
  const installing = install();
  await reserved.promise;

  // Static pages under the same key would commit first, onto the plugin the install reserved.
  expect(await publish()).toEqual(reused);
  release.resolve();
  const installed = await installing;
  if (!installed.ok) throw new Error(installed.error.message);
  const { pluginId } = z
    .object({ result: z.object({ status: z.literal("installed"), pluginId: z.string() }) })
    .parse(installed.data).result;
  // The one version is the sandbox the engine deployed, not pages it never built.
  expect(await home.versions(pluginId)).toEqual([
    { version: 1, sandbox: true, pages: false, server: null, pageSource: null },
  ]);
  expect(await home.rows("Same key")).toEqual([]);

  // Afterwards the key still answers its own command with what it made, and no other.
  expect(await publish()).toEqual(reused);
  expect(await install()).toMatchObject({ ok: true, data: { result: { pluginId } } });
  expect(await home.versions(pluginId)).toHaveLength(1);
}, 240_000);

it.for(["available", "unavailable"] as const)(
  "settles a committed publish when access changes and its receipt is %s",
  { timeout: 240_000 },
  async (receipt, test) => {
    const { host } = home;
    const agent = await connectAgent(host, { scope: "everything" });
    test.onTestFinished(() => agent.close());
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const install = host.runtime.plugins.install.bind(host.runtime.plugins);
    vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async (...input) => {
      const installed = await install(...input);
      committed.resolve();
      await release.promise;
      return installed;
    });
    const publishing = agent.call("opensteer_command", {
      command: {
        type: "plugins.publish",
        name: "Landed",
        idempotencyKey: randomUUID(),
        parts: home.parts({ sandbox: "plain" }),
      },
    });
    try {
      await Promise.race([committed.promise, publishing]);
      const [row] = await home.rows("Landed");
      expect(row).toEqual({ id: expect.any(String), activeVersion: 1 });
      if (receipt === "unavailable")
        vi.spyOn(PluginStore.prototype, "published").mockRejectedValueOnce(
          new Error("Receipt read failed"),
        );

      // The change retires the MCP call while the engine's reply is held at the commit boundary.
      const narrowed = await host.api["commands.dispatch"]({
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: { scope: "selected", tasks: false, resources: [] },
        idempotencyKey: randomUUID(),
      });
      expect(narrowed).toMatchObject({ ok: true });
      const answered = await publishing;
      expect(answered.isError).not.toBe(true);
      expect(answered.structuredContent).toEqual(
        receipt === "available"
          ? { status: "done", result: { type: "plugins.publish" } }
          : { status: "unknown", next: "Opensteer could not confirm whether the command ran." },
      );
      expect(await home.rows("Landed")).toEqual([row]);
      expect(await home.call(row!.id, "count")).toMatchObject(counted(7));
    } finally {
      release.resolve();
    }
  },
);

it.for(["revoked", "narrowed"] as const)(
  "refuses a waiting plugin publish and writes nothing when its grant is %s before commit",
  { timeout: 240_000 },
  async (change, test) => {
    const { host, db } = home;
    const agent = await connectAgent(host, { scope: "everything" });
    test.onTestFinished(() => agent.close());
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const install = host.runtime.plugins.install.bind(host.runtime.plugins);
    vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async (...input) => {
      waiting.resolve();
      await release.promise;
      return install(...input);
    });
    const name = `Waiting ${change}`;
    const publishing = agent.call("opensteer_command", {
      command: {
        type: "plugins.publish",
        name,
        idempotencyKey: randomUUID(),
        parts: home.parts({ sandbox: "plain" }),
      },
    });
    try {
      await Promise.race([waiting.promise, publishing]);
      if (change === "revoked") {
        expect(
          await host.api["commands.dispatch"]({
            type: "connection.revoke",
            connectionId: agent.id,
            idempotencyKey: randomUUID(),
          }),
        ).toMatchObject({ ok: true });
      } else {
        expect(
          await host.api["commands.dispatch"]({
            type: "connection.update",
            connectionId: agent.id,
            expectedRevision: 1,
            grant: { scope: "selected", tasks: false, resources: [] },
            idempotencyKey: randomUUID(),
          }),
        ).toMatchObject({ ok: true });
      }
      release.resolve();
      const settled = await publishing.catch((error: unknown) => ({ transportError: error }));
      if (!("transportError" in settled)) {
        expect(settled.structuredContent).not.toMatchObject({ status: "done" });
      }
      // Wait for the engine commit refusal and draft abandonment to settle.
      await expect.poll(() => home.rows(name), { timeout: 10_000 }).toEqual([]);
      expect(
        await db
          .selectFrom("pluginVersions")
          .innerJoin("plugins", "plugins.id", "pluginVersions.pluginId")
          .select("pluginVersions.version")
          .where("plugins.name", "=", name)
          .execute(),
      ).toEqual([]);
    } finally {
      release.resolve();
    }
  },
);

it("closes and refuses a waiting plugin publish approval when the proposer's grant is revoked", async (test) => {
  const { host, db } = home;
  const agent = await connectAgent(host, { scope: "everything" }, "approval-required");
  test.onTestFinished(() => agent.close());
  const name = "Waiting approval revoked";
  const asked = await agent.call("opensteer_command", {
    command: {
      type: "plugins.publish",
      name,
      idempotencyKey: randomUUID(),
      parts: home.parts({ pages: true }),
    },
  });
  const { requestId } = z
    .object({ status: z.literal("pending"), requestId: z.string() })
    .parse(asked.structuredContent);
  const revision = (await host.store.requests.revision(requestId as never))!;
  expect(
    await host.api["commands.dispatch"]({
      type: "connection.revoke",
      connectionId: agent.id,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ ok: true });
  const approved = await host.api["commands.dispatch"]({
    type: "request.command.approve",
    requestId: requestId as never,
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
  });
  expect(approved).toMatchObject({ ok: false });
  expect(await home.rows(name)).toEqual([]);
  expect(
    await db
      .selectFrom("pluginVersions")
      .innerJoin("plugins", "plugins.id", "pluginVersions.pluginId")
      .select("pluginVersions.version")
      .where("plugins.name", "=", name)
      .execute(),
  ).toEqual([]);
});

it("lets a connection granted only the computer use a plugin's server tools, and nothing else of the plugin", async (test) => {
  const { host, device } = home;
  const { pluginId } = await home.published("Composite", { sandbox: "plain", server: "start" });
  expect(await home.call(pluginId, "ping")).toMatchObject(pinged);
  expect(await home.call(pluginId, "count")).toMatchObject(counted(7));
  await allowPlugin(host, pluginId, device.id);

  // Its computer asks first, so the person allows the plugin there.
  expect(
    await host.api["commands.dispatch"]({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: {
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: device.id },
        rule: "allow",
      },
    }),
  ).toMatchObject({ ok: true });

  const whole = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => whole.close());
  const onDevice = await connectAgent(host, {
    scope: "selected",
    tasks: true,
    resources: [{ kind: "device", deviceId: device.id }],
  });
  test.onTestFinished(() => onDevice.close());
  type Agent = Awaited<ReturnType<typeof connectAgent>>;
  /** What the agent finds inside the plugin, by kind. */
  const inside = async (agent: Agent) =>
    z
      .object({ items: z.array(z.object({ id: z.string(), kind: z.string() })) })
      .parse((await agent.call("discover", { id: "tools.composite" })).structuredContent)
      .items.map(({ id, kind }) => (kind === "tool" ? id : kind))
      .sort();
  const call = async (agent: Agent, tool: string) =>
    (
      await agent.call("plugin_call", {
        calls: { path: `tools.composite.${tool}`, input: {} },
        operationKey: randomUUID(),
      })
    ).structuredContent;
  const answered = (value: unknown) => ({
    status: "completed",
    result: { execution: { ok: true, value: { ok: true, value } } },
  });
  const notFound = {
    error: { code: "not_found", message: hiddenTargetMessage, next: null },
  };

  // The whole Home: the sandbox's tool and its document beside the server's tools.
  expect(await inside(whole)).toEqual([
    "document",
    "tools.composite.count",
    "tools.composite.ping",
    "tools.composite.write_without_reply",
  ]);
  expect(await call(whole, "count")).toMatchObject(answered(7));
  expect(await call(whole, "ping")).toMatchObject(answered("from the real Runner"));

  // The computer alone: the server that runs there, and nothing of the sandbox. The sandbox's
  // tool reads like a tool the plugin never had, and the plugin is not the connection's to change.
  expect(await inside(onDevice)).toEqual([
    "tools.composite.ping",
    "tools.composite.write_without_reply",
  ]);
  expect(await call(onDevice, "ping")).toMatchObject(answered("from the real Runner"));
  expect(await call(onDevice, "count")).toEqual(notFound);
  expect(await call(onDevice, "a-tool-it-never-had")).toEqual(notFound);
  // This caller has no plugin grant. The rename command is unavailable for every plugin ID.
  for (const id of [pluginId, `app_${randomUUID()}`])
    expect(
      (
        await onDevice.call("opensteer_command", {
          command: {
            type: "plugins.rename",
            pluginId: id,
            name: "Renamed from the computer",
            idempotencyKey: randomUUID(),
          },
        })
      ).structuredContent,
    ).toEqual({
      error: {
        code: "access_denied",
        message: "This connection doesn't have access to that command.",
        next: null,
      },
    });
  expect(await home.rows("Composite")).toEqual([{ id: pluginId, activeVersion: 1 }]);
}, 240_000);

it(
  "never answers a committed catalog install as a failure when access changes before its answer",
  { timeout: 240_000 },
  async (test) => {
    const { host } = home;
    const agent = await connectAgent(host, { scope: "everything" });
    test.onTestFinished(() => agent.close());
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const install = host.runtime.plugins.install.bind(host.runtime.plugins);
    vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async (...input) => {
      const installed = await install(...input);
      committed.resolve();
      await release.promise;
      return installed;
    });
    const installing = agent.call("opensteer_command", {
      command: {
        type: "plugins.install",
        source: { kind: "catalog", catalogId: "fixture" },
        idempotencyKey: randomUUID(),
      },
    });
    try {
      await Promise.race([committed.promise, installing]);
      const installed = () =>
        host.store.database
          .selectFrom("plugins")
          .select("activeVersion")
          .where("originConnectionId", "=", agent.id)
          .execute();
      expect(await installed()).toEqual([{ activeVersion: 1 }]);

      // The change retires the MCP call while the engine's reply is held after its commit.
      const narrowed = await host.api["commands.dispatch"]({
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: { scope: "selected", tasks: false, resources: [] },
        idempotencyKey: randomUUID(),
      });
      expect(narrowed).toMatchObject({ ok: true });
      const answered = await installing;
      expect(await installed()).toEqual([{ activeVersion: 1 }]);
      expect(answered.isError, JSON.stringify(answered.structuredContent)).not.toBe(true);
      expect(answered.structuredContent).toEqual({
        status: "unknown",
        next: "Opensteer could not confirm whether the command ran.",
      });
    } finally {
      release.resolve();
    }
  },
);

it.for(["done", "failed"] as const)(
  "redacts a catalog install that the command door settled as %s before access changed",
  { timeout: 240_000 },
  async (status, test) => {
    const { host } = home;
    const agent = await connectAgent(host, { scope: "everything" });
    test.onTestFinished(() => agent.close());
    if (status === "failed")
      vi.spyOn(host.runtime.plugins, "install").mockResolvedValueOnce({
        status: "build-error",
        error: { message: "Private build diagnostic" },
      });
    const settled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const command = CommandTools.prototype.opensteer_command;
    vi.spyOn(CommandTools.prototype, "opensteer_command").mockImplementationOnce(async function (
      this: CommandTools,
      call,
    ) {
      try {
        return await command.call(this, call);
      } finally {
        settled.resolve();
        await release.promise;
      }
    });
    const installing = agent.call("opensteer_command", {
      command: {
        type: "plugins.install",
        source: { kind: "catalog", catalogId: "fixture" },
        idempotencyKey: randomUUID(),
      },
    });
    try {
      await Promise.race([settled.promise, installing]);
      expect(
        await host.store.database
          .selectFrom("commandAttempts")
          .select("state")
          .where("connectionId", "=", agent.id)
          .where("type", "=", "plugins.install")
          .execute(),
      ).toEqual([{ state: status }]);
      const narrowed = await host.api["commands.dispatch"]({
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: { scope: "selected", tasks: false, resources: [] },
        idempotencyKey: randomUUID(),
      });
      expect(narrowed).toMatchObject({ ok: true });
      const answered = await installing;
      if (status === "done") {
        expect(answered.isError).not.toBe(true);
        expect(answered.structuredContent).toEqual({
          status: "done",
          result: { type: "plugins.install" },
        });
      } else {
        expect(answered.isError).toBe(true);
        expect(answered.structuredContent).toEqual({
          error: {
            code: "access_changed",
            message: "The person changed this agent's access.",
            next: "Call again; it now answers under the changed access.",
          },
        });
      }
    } finally {
      release.resolve();
    }
  },
);
