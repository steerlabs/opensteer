import { createHash, randomUUID } from "node:crypto";
import { defaultPlugins, type DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import { PluginStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { PluginCallResultSchema } from "@opensteer/protocol";
import { expect, it, vi, type TestContext } from "vitest";
import { openRealtime } from "../runtime/machine-access-protocol.test-support.js";
import {
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { testResourceData, testRpcData } from "../server/test-host-api-request.js";
import { pluginFixture } from "./parts/server-runner.test-support.js";
import { PluginPublisher } from "./plugin-publisher.js";
import { PagePlugins, sandboxHome } from "./plugin-publish.test-support.js";
import { PluginUpdater } from "./plugin-updater.js";

const suggestions = defaultPlugins.find(({ entry }) => entry.id === "suggestions")!;
interface Document {
  readonly name: string;
  readonly files: readonly { readonly path: string; readonly content: string }[];
}

/** A Home whose catalog lists `documents`, which a test changes as a publisher would. */
async function startHome(test: TestContext, defaults: readonly DefaultPlugin[] = []) {
  const { pluginFixtureRegistry } = await pluginFixture();
  const documents = new Map<string, Document>();
  const packageOf = (id: string) => `@demo/${id}`;
  const bytes = (id: string) =>
    JSON.stringify({ package: packageOf(id), files: documents.get(id)!.files });
  const registry = await pluginFixtureRegistry(undefined, undefined, (request, response) => {
    const id = /^\/apps\/(.+)\.json$/u.exec(request.url ?? "")?.[1];
    if (id && documents.has(id)) response.end(bytes(id));
    else if (request.url === "/index.json")
      response.end(
        JSON.stringify({
          version: 1,
          epoch: 1,
          apps: [...documents].map(([id, { name }]) => ({
            id,
            package: packageOf(id),
            name,
            description: "",
            auth: [],
            icons: [],
            source: `apps/${id}.json`,
            sha256: createHash("sha256").update(bytes(id)).digest("hex"),
          })),
          local: [],
        }),
      );
    else return false;
    return true;
  });
  test.onTestFinished(() => registry.close());
  const database = await cloneTestDatabase("host");
  test.onTestFinished(() => database.drop());
  const checks = vi.spyOn(PluginUpdater.prototype, "check");
  test.onTestFinished(() => checks.mockRestore());
  const host = await startPrivateMachineHost(database.url, {
    logger: false,
    pluginCatalog: { url: `${registry.origin}/index.json`, defaults },
    pluginEngine: { npmRegistry: registry.origin, idleMs: 0 },
  });
  test.onTestFinished(() => host.close());
  const updater = checks.mock.contexts[0] as PluginUpdater;
  // The Host reads the catalog as it starts, and whoever asks meanwhile shares that read: a test
  // that lists a plugin after this must not be answered from before.
  await updater.idle();
  const plugins = new PluginStore(host.store.database);
  return {
    host,
    plugins,
    documents,
    packageOf,
    requests: registry.requests,
    /** Asks the catalog now and does what that brings, as a check every few hours does. */
    check: async () => {
      updater.check();
      await updater.idle();
    },
    defaults: async () => (await plugins.defaultPluginSettings())?.defaultPlugins,
  };
}

async function waitForDefault(
  defaults: () => Promise<Record<string, string | null> | undefined>,
  id = "suggestions",
) {
  return vi.waitFor(
    async () => {
      const pluginId = (await defaults())?.[id];
      if (!pluginId) throw new Error(`${id} is not installed yet`);
      return pluginId;
    },
    { timeout: 90_000 },
  );
}

function suggestionsCall(host: PrivateMachineHost, pluginId: string) {
  return async (
    tool: string,
    input: Parameters<PrivateMachineHost["api"]["plugins.call"]>[0]["input"] = {},
    idempotencyKey: string = randomUUID(),
  ) => {
    const { result } = await testRpcData(
      host.origin,
      "plugins.call",
      { pluginId, tool, input, idempotencyKey },
      { headers: host.ownerHeaders },
    );
    const call = PluginCallResultSchema.parse(result);
    if (call.status !== "completed") throw new Error(`${tool}: ${JSON.stringify(call)}`);
    return call.value;
  };
}

it("boots through a cleanup failure and retries interrupted default provisioning", async (test) => {
  // Both can fail before the first owner or Runner arrives. Logging those
  // failures must never read the server before it exists.
  const cleanup = vi
    .spyOn(PluginPublisher.prototype, "collectGarbage")
    .mockRejectedValueOnce(new Error("temporary cleanup failure"));
  const settings = vi
    .spyOn(PluginStore.prototype, "defaultPluginSettings")
    .mockRejectedValueOnce(new Error("temporary settings failure"));
  test.onTestFinished(() => {
    cleanup.mockRestore();
    settings.mockRestore();
  });
  const { defaults } = await startHome(test, [suggestions]);
  expect(cleanup).toHaveBeenCalled();
  expect(settings).toHaveBeenCalled();
  await waitForDefault(defaults);
  expect(settings.mock.calls.length).toBeGreaterThan(1);
});

it("installs Suggestions once, keeps a removal, and installs it again from the catalog", async (test) => {
  const { host, plugins, defaults, check } = await startHome(test, [suggestions]);
  const { ownerId, origin, ownerHeaders } = host;
  const auth = { headers: ownerHeaders };
  const list = (pluginId?: string) =>
    testRpcData(origin, "plugins.installed.list", pluginId ? { pluginId } : {}, auth);
  const pluginId = await waitForDefault(defaults);
  // Clients find it by the ID the Home recorded, in the Personal settings they already read.
  expect((await testResourceData(origin, "settings", auth)).settings?.defaultPlugins).toEqual({
    suggestions: pluginId,
  });
  expect((await list(pluginId)).plugins).toMatchObject([
    { id: pluginId, name: "Suggestions", version: 1, author: "catalog", update: "current" },
  ]);
  const source = {
    origin: "catalog",
    id: "suggestions",
    installed: { version: 1, digest: suggestions.entry.sha256 },
  };
  expect((await plugins.get(ownerId, pluginId))?.source).toEqual(source);
  // Agents find these tools by what they say (discover, plugin_search), so each says what it does
  // rather than the framework's "Query get" or "Mutate upsert".
  const tools = await host.runtime.plugins.search(
    { namespace: "suggestions" },
    { caller: "personal", mode: "automatic" },
  );
  expect(tools.items.map(({ path }) => path.split(".").at(-1)).sort()).toEqual([
    "dismiss",
    "get",
    "remove",
    "setSetup",
    "upsert",
  ]);
  for (const { path, description } of tools.items)
    expect(description, path).not.toMatch(/^(?:Query|Mutate) \S+$/u);
  const call = suggestionsCall(host, pluginId);
  expect(await call("get")).toEqual({ setup: "offered", items: [] });
  // A caller that asks for a read only (a phone layout's sidebar) gets a read, never a write.
  const readOnly = (tool: string, input = {}) =>
    testRpcData(
      origin,
      "plugins.call",
      { pluginId, tool, input, idempotencyKey: randomUUID(), readOnly: true },
      auth,
    ).then(({ result }) => PluginCallResultSchema.parse(result));
  expect(await readOnly("get")).toEqual({
    status: "completed",
    value: { setup: "offered", items: [] },
  });
  expect(await readOnly("setSetup", { state: "dismissed" })).toMatchObject({
    status: "refused",
    code: "not_read_only",
  });
  // An Off plugin's read says so: nothing of it runs.
  const decide = (rule: "refuse" | null) =>
    testRpcData(
      origin,
      "commands.dispatch",
      {
        type: "access.set",
        change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule },
        idempotencyKey: randomUUID(),
      },
      auth,
    );
  await decide("refuse");
  expect(await readOnly("get")).toMatchObject({ status: "refused", code: "plugin_off" });
  await decide(null);
  expect(await call("get")).toEqual({ setup: "offered", items: [] });

  const realtime = await openRealtime(host, ownerHeaders, []);
  test.onTestFinished(() => realtime.close());
  const notice = { type: "host.plugins-changed", dataPluginIds: [pluginId] };
  const changed = async (work: Promise<unknown>) => {
    const from = realtime.messages.length;
    const answer = await work;
    await vi.waitFor(() => expect(realtime.messages.slice(from)).toContainEqual(notice));
    return answer;
  };
  const saved = {
    id: "plan",
    title: "Plan the week",
    detail: "Use this week's calendar",
    text: "Help me plan the week",
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  const extra = { ...saved, id: "extra" };
  const expired = { ...saved, id: "expired", expiresAt: "2000-01-01T00:00:00.000Z" };
  expect(await changed(call("upsert", { items: [saved, extra, expired] }))).toEqual({
    saved: ["plan", "extra", "expired"],
    skipped: [],
  });
  expect(await call("get")).toEqual({ setup: "offered", items: [extra, saved] });
  expect(await changed(call("dismiss", { id: saved.id }))).toEqual({ dismissed: "plan" });
  expect(await call("upsert", { items: [saved] })).toEqual({ saved: [], skipped: ["plan"] });
  expect(await changed(call("remove", { ids: [extra.id, "missing"] }))).toEqual({
    removed: ["extra"],
  });
  expect(await changed(call("setSetup", { state: "started" }))).toEqual({ setup: "started" });
  expect(await call("get")).toEqual({ setup: "started", items: [] });

  const { appId: other } = await new PagePlugins(host.store.database).commit({
    scope: { userId: ownerId, threadId: null, runId: null },
    name: "Other plugin",
    publishKey: randomUUID(),
    html: { sha256: "a".repeat(64), sizeBytes: 1 },
  });
  const engine = host.runtime.plugins;
  await vi.waitFor(async () => expect(await engine.stopIfIdle()).toBe(true));
  expect(engine.state().status).toBe("idle");
  const generation = engine.state().generation;
  expect((await list()).plugins?.map(({ id }) => id)).toEqual([other, pluginId]);
  expect((await list(pluginId)).plugins?.map(({ id }) => id)).toEqual([pluginId]);
  const { catalogue } = sandboxHome({
    database: host.store.database,
    agentHome: async () => host.agentHome,
    service: engine,
  });
  const { cursor } = await catalogue.list(ownerId, {}, undefined, 1);
  expect(cursor).toBeTruthy();
  const stale = await host.api["plugins.installed.page"]({ pluginId, cursor: cursor! });
  expect(stale.ok).toBe(false);
  if (!stale.ok) expect(stale.error).toMatchObject({ code: "bad_request" });
  expect(engine.state()).toMatchObject({ status: "idle", generation });
  expect(engine.currentEngine()).toBeNull();

  await testRpcData(
    origin,
    "commands.dispatch",
    { type: "plugins.remove", pluginId, idempotencyKey: randomUUID() },
    auth,
  );
  // A removal stays: nothing this Home does by itself brings it back.
  expect(await defaults()).toEqual({ suggestions: null });
  await check();
  expect(await defaults()).toEqual({ suggestions: null });
  expect((await list(pluginId)).plugins).toEqual([]);
  expect((await testResourceData(origin, "settings", auth)).settings?.defaultPlugins).toEqual({});

  // The way back: the catalog lists it as any other, first.
  const entry = {
    id: "suggestions",
    name: "Suggestions",
    description: suggestions.entry.description,
    iconRef: null,
    auth: [],
    runsOn: null,
  };
  const listed = async () => (await testRpcData(origin, "plugins.catalog.list", {}, auth)).items[0];
  expect(await listed()).toEqual({ ...entry, pluginId: null });
  expect(await testRpcData(origin, "plugins.catalog.get", { catalogId: entry.id }, auth)).toEqual({
    ...entry,
    pluginId: null,
  });
  const install = () =>
    host.api["commands.dispatch"]({
      type: "plugins.install",
      source: { kind: "catalog", catalogId: entry.id },
      idempotencyKey: randomUUID(),
    });
  const installed = await install();
  if (!installed.ok) throw new Error(installed.error.message);
  const reinstalled = await waitForDefault(defaults);
  expect(reinstalled).not.toBe(pluginId);
  expect(installed.data).toMatchObject({
    type: "plugins.install",
    result: { status: "installed", pluginId: reinstalled },
  });
  expect((await plugins.get(ownerId, reinstalled))?.source).toEqual(source);
  expect((await testResourceData(origin, "settings", auth)).settings?.defaultPlugins).toEqual({
    suggestions: reinstalled,
  });
  expect(await suggestionsCall(host, reinstalled)("get")).toEqual({
    setup: "offered",
    items: [],
  });
  expect(await listed()).toEqual({ ...entry, pluginId: reinstalled });
  const again = await install();
  expect(again.ok).toBe(false);
  if (!again.ok) expect(again.error).toMatchObject({ code: "conflict" });
  expect((await list()).plugins?.map(({ id }) => id)).toEqual([other, reinstalled]);
}, 180_000);

it("opens the app again without starting the engine, and never shows what was dismissed", async (test) => {
  const { host, defaults } = await startHome(test, [suggestions]);
  const { origin, ownerHeaders } = host;
  const auth = { headers: ownerHeaders };
  const pluginId = await waitForDefault(defaults);
  const call = suggestionsCall(host, pluginId);
  const engine = host.runtime.plugins;
  const engineStops = () =>
    vi.waitFor(async () => expect(await engine.stopIfIdle()).toBe(true), { timeout: 30_000 });
  const item = (id: string) => ({ id, title: id, detail: "", text: id });
  await call("upsert", { items: [item("a"), item("b")] });
  await call("setSetup", { state: "done" });

  // The first visit asks the plugin. The second is answered by the Home, to a surface that reads
  // by itself (a phone layout's sidebar) too.
  const first = await call("get");
  expect(first).toEqual({ setup: "done", items: [item("a"), item("b")] });
  await engineStops();
  const { generation } = engine.state();
  expect(await call("get")).toEqual(first);
  const read = async () => {
    const { result } = await testRpcData(
      origin,
      "plugins.call",
      { pluginId, tool: "get", input: {}, idempotencyKey: randomUUID(), readOnly: true },
      auth,
    );
    return PluginCallResultSchema.parse(result);
  };
  expect(await read()).toEqual({ status: "completed", value: first });
  expect(engine.state()).toMatchObject({ status: "idle", generation });

  // What the person dismisses is gone from the next read, whoever reads, though the engine had to
  // start to record it.
  await call("dismiss", { id: "a" });
  expect(await call("get")).toEqual({ setup: "done", items: [item("b")] });

  // What an agent saves is there on the next visit.
  await call("upsert", { items: [item("c")] });
  expect(await call("get")).toEqual({ setup: "done", items: [item("c"), item("b")] });

  // The same command sent again changes nothing: neither what is kept, nor what was done since.
  const key = randomUUID();
  await call("setSetup", { state: "dismissed" }, key);
  await call("setSetup", { state: "started" });
  const started = { setup: "started", items: [item("c"), item("b")] };
  expect(await call("get")).toEqual(started);
  expect(await call("setSetup", { state: "dismissed" }, key)).toEqual({ setup: "dismissed" });
  expect(await call("get")).toEqual(started);
  await engineStops();

  // A plugin the person switched off answers nothing that was kept, and one removed nothing at all.
  const command = (body: Record<string, unknown> & { readonly type: string }) =>
    testRpcData(
      origin,
      "commands.dispatch",
      { idempotencyKey: randomUUID(), ...body } as never,
      auth,
    );
  await command({
    type: "access.set",
    change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" },
  });
  expect(await read()).toMatchObject({ status: "refused", code: "plugin_off" });
  await expect(call("get")).rejects.toThrow();
  await command({
    type: "access.set",
    change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: null },
  });
  expect(await call("get")).toEqual(started);
  await command({ type: "plugins.remove", pluginId });
  await expect(call("get")).rejects.toThrow();
}, 180_000);

it("keeps a plugin from the catalog at its newest release, on its own app, until somebody changes it", async (test) => {
  const { host, plugins, documents, packageOf, requests, check } = await startHome(test, []);
  const auth = { headers: host.ownerHeaders };
  /** A release that answers `value` and signs in as `account` says. */
  const release = (value: number, account?: { host: string; help: string }, name = "Mail") =>
    documents.set("mail", {
      name,
      files: [
        {
          path: "index.ts",
          content: `import { defineApp, defineProvider, object, query, router, secrets, string } from "apps";
${account ? `const service = defineProvider({ name: "Mail", hosts: ["${account.host}"], auth: { key: secrets({ label: "API key", guide: "${account.help}", fields: object({ token: string() }) }) } });` : ""}
export default defineApp(${account ? "{ user: { accounts: { service } } }" : "{}"}, { tools: router({
  value: query({ input: object({}) }, async () => ${value}),
}) });`,
        },
        {
          path: "package.json",
          content: JSON.stringify({
            name: packageOf("mail"),
            type: "module",
            dependencies: { apps: "*" },
          }),
        },
      ],
    });
  const dispatch = async (
    command: Record<string, unknown> & { readonly type: string },
  ): Promise<any> =>
    // The command's own result, read by each step below.
    testRpcData(
      host.origin,
      "commands.dispatch",
      { idempotencyKey: randomUUID(), ...command } as never,
      auth,
    );

  release(1);
  const { result } = await dispatch({
    type: "plugins.install",
    source: { kind: "catalog", catalogId: "mail" },
  });
  const pluginId = result.pluginId as string;
  const row = async () =>
    (await testRpcData(host.origin, "plugins.installed.list", { pluginId }, auth)).plugins![0]!;
  const value = async () => {
    const { result } = await testRpcData(
      host.origin,
      "plugins.call",
      { pluginId, tool: "value", input: {}, idempotencyKey: randomUUID() },
      auth,
    );
    return PluginCallResultSchema.parse(result);
  };
  expect(await row()).toMatchObject({ name: "Mail", version: 1, author: "catalog" });
  await dispatch({ type: "plugins.rename", pluginId, name: "Work mail" });

  // Nothing new is one question to the catalog, and starts no engine.
  const engine = host.runtime.plugins;
  await vi.waitFor(async () => expect(await engine.stopIfIdle()).toBe(true));
  const { generation } = engine.state();
  requests.length = 0;
  await check();
  expect(requests).toEqual([expect.stringMatching(/\/index\.json$/u)]);
  expect(engine.state()).toMatchObject({ status: "idle", generation });

  // A newer document becomes the next version of the same plugin, under the person's name for it.
  release(2);
  await check();
  expect(await row()).toMatchObject({ id: pluginId, version: 2, update: "current" });
  expect((await plugins.get(host.ownerId, pluginId))?.name).toBe("Work mail");
  expect(await value()).toEqual({ status: "completed", value: 2 });
  expect(await plugins.fromCatalog(host.ownerId)).toHaveLength(1);

  // A rollback stays, and says there is an update; taking it goes on from there.
  await dispatch({ type: "plugins.version.activate", pluginId, version: 1 });
  release(3);
  await check();
  expect(await row()).toMatchObject({ version: 1, update: "available" });
  expect(await dispatch({ type: "plugins.update", pluginId })).toMatchObject({
    type: "plugins.update",
    version: 3,
  });
  expect(await value()).toEqual({ status: "completed", value: 3 });

  // A document that does not build leaves the version that works, and is built once.
  const installs = vi.spyOn(engine, "install");
  documents.set("mail", {
    name: "Mail",
    files: [
      { path: "index.ts", content: "export const broken = ;" },
      documents.get("mail")!.files[1]!,
    ],
  });
  await check();
  await check();
  expect(installs).toHaveBeenCalledTimes(1);
  expect(await row()).toMatchObject({ version: 3, update: "failed" });
  expect(await plugins.drafts(host.ownerId)).toEqual([]);

  // An account it did without before is the person's to link: until then it keeps what works.
  release(4, { host: "mail.example.com", help: "Open Settings." });
  await check();
  expect(await row()).toMatchObject({ version: 3, update: "sign-in" });
  await dispatch({ type: "plugins.update", pluginId });
  const target = { pluginId, requirement: "service", scope: "user" } as const;
  const review = await testRpcData(host.origin, "plugins.account.review", target, auth);
  await dispatch({
    type: "plugins.account.create",
    provider: review.requirement.provider,
    method: "key",
    fields: { token: "secret" },
    link: { ...target, consent: review.consent },
  });
  const readiness = async () =>
    (await testRpcData(host.origin, "plugins.get", { pluginId }, auth)).requirements[0]?.readiness;
  expect(await readiness()).toBe("usable");

  // Other words about the same sign-in keep it; another place its key may go does not.
  release(5, { host: "mail.example.com", help: "Open Settings, then Keys." });
  await check();
  expect(await row()).toMatchObject({ version: 5, update: "current" });
  expect(await readiness()).toBe("usable");
  release(6, { host: "elsewhere.example.com", help: "Open Settings, then Keys." });
  await check();
  expect(await row()).toMatchObject({ version: 5, update: "sign-in" });
  expect(await readiness()).toBe("usable");
  expect(await value()).toEqual({ status: "completed", value: 5 });
  await dispatch({ type: "plugins.update", pluginId });
  expect(await row()).toMatchObject({ version: 6, update: "current" });
  expect(await readiness()).toBe("consent-needs-review");
}, 300_000);
