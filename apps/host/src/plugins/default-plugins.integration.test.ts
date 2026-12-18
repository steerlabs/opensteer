import { randomUUID } from "node:crypto";
import { OpensteerError } from "@opensteer/core";
import { HomeWorkWaiting, PluginStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { PluginCallResultSchema } from "@opensteer/protocol";
import { expect, it, vi, type TestContext } from "vitest";
import { openRealtime } from "../runtime/machine-access-protocol.test-support.js";
import {
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { testResourceData, testRpcData } from "../server/test-host-api-request.js";
import { DefaultPluginSeeder, shippedPlugin, type DefaultPlugin } from "./default-plugins.js";
import { suggestionsDefaultPlugin } from "./default-plugins/suggestions.js";
import { invalidPublication } from "./parts/sandbox-part.js";
import { pluginFixture } from "./parts/server-runner.test-support.js";
import { PluginPublisher } from "./plugin-publisher.js";
import { PagePlugins, sandboxHome } from "./plugin-publish.test-support.js";

async function startHome(test: TestContext, defaultPlugins: readonly DefaultPlugin[] = []) {
  const { pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry();
  test.onTestFinished(() => registry.close());
  const database = await cloneTestDatabase("host");
  test.onTestFinished(() => database.drop());
  const host = await startPrivateMachineHost(database.url, {
    logger: false,
    defaultPlugins,
    pluginEngine: {
      npmRegistry: registry.origin,
      catalogUrl: `${registry.origin}/catalog`,
      idleMs: 0,
    },
  });
  test.onTestFinished(() => host.close());
  const plugins = new PluginStore(host.store.database);
  return {
    host,
    plugins,
    ledger: async () => (await plugins.defaultPluginSettings())?.defaultPlugins,
    /** The Home's own publisher over its engine, as the seeder uses it. */
    publisher: () =>
      sandboxHome({
        database: host.store.database,
        agentHome: async () => host.agentHome,
        service: host.runtime.plugins,
      }).publisher,
  };
}

/** Suggestions as a later Host might ship it: the same plugin from other source. */
function shippedAgain(mark: string, source = `\n// ${mark}\n`) {
  return shippedPlugin(
    suggestionsDefaultPlugin,
    suggestionsDefaultPlugin.files.map((file) =>
      file.path === "index.ts" && "content" in file
        ? { ...file, content: `${file.content}${source}` }
        : file,
    ),
  );
}

function seeder(
  test: TestContext,
  plugin: DefaultPlugin,
  options: {
    readonly plugins: PluginStore;
    readonly publisher: Pick<PluginPublisher, "publish">;
    readonly onError?: (error: unknown) => void;
  },
) {
  const seeding = new DefaultPluginSeeder({
    defaultPlugins: [plugin],
    plugins: options.plugins,
    publisher: options.publisher,
    onError: options.onError ?? vi.fn(),
  });
  test.onTestFinished(() => seeding.close());
  return seeding;
}

async function waitForLedger(
  ledger: () => Promise<Record<string, { pluginId: string }> | undefined>,
) {
  return vi.waitFor(
    async () => {
      const id = (await ledger())?.suggestions?.pluginId;
      if (!id) throw new Error("Suggestions has no ledger entry");
      return id;
    },
    { timeout: 90_000 },
  );
}

function suggestionsCall(host: PrivateMachineHost, pluginId: string) {
  return async (
    tool: string,
    input: Parameters<PrivateMachineHost["api"]["plugins.call"]>[0]["input"] = {},
  ) => {
    const { result } = await testRpcData(
      host.origin,
      "plugins.call",
      { pluginId, tool, input, idempotencyKey: randomUUID() },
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
  const { ledger } = await startHome(test, [suggestionsDefaultPlugin]);
  expect(cleanup).toHaveBeenCalled();
  expect(settings).toHaveBeenCalled();
  await waitForLedger(ledger);
  expect(settings.mock.calls.length).toBeGreaterThan(1);
});

it("seeds Suggestions once, keeps a removal through a newer source, and installs it again from the catalog", async (test) => {
  const { host, plugins, ledger } = await startHome(test, [suggestionsDefaultPlugin]);
  const { ownerId, origin, ownerHeaders } = host;
  const auth = { headers: ownerHeaders };
  const list = (pluginId?: string) =>
    testRpcData(origin, "plugins.installed.list", pluginId ? { pluginId } : {}, auth);
  const pluginId = await waitForLedger(ledger);
  expect(await ledger()).toEqual({
    suggestions: { pluginId, version: 1, digest: suggestionsDefaultPlugin.digest },
  });
  // Clients find it by the ID the Home recorded, in the Personal settings they already read.
  expect((await testResourceData(origin, "settings", auth)).settings?.defaultPlugins).toEqual({
    suggestions: pluginId,
  });
  expect((await list(pluginId)).plugins).toMatchObject([
    { id: pluginId, name: "Suggestions", version: 1 },
  ]);
  expect((await plugins.get(ownerId, pluginId))?.source).toEqual({
    origin: "default",
    key: "suggestions",
  });
  // Agents find these tools by what they say (discover, plugin_search), so each says what it does
  // rather than the framework's "Query get" or "Mutate upsert".
  const { tools } = await testRpcData(origin, "plugins.tools.list", { pluginId }, auth);
  expect(
    Object.fromEntries(
      tools.map(({ name, readOnly }) => [name.replace(/^tools\./u, ""), readOnly]),
    ),
  ).toEqual({ get: true, upsert: false, remove: false, dismiss: false, setSetup: false });
  for (const { name, description } of tools)
    expect(description, name).not.toMatch(/^(?:Query|Mutate) \S+$/u);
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
  const access = (value: "off" | "all") =>
    testRpcData(
      origin,
      "commands.dispatch",
      { type: "plugins.access.set", pluginId, access: value, idempotencyKey: randomUUID() },
      auth,
    );
  await access("off");
  expect(await readOnly("get")).toMatchObject({ status: "refused", code: "plugin_off" });
  await access("all");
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
  const recorded = await ledger();
  // A removal stays, even when the Home ships a newer source.
  const publish = vi.fn<PluginPublisher["publish"]>();
  const seeding = seeder(test, shippedAgain("newer"), { plugins, publisher: { publish } });
  expect(await seeding.reconcile()).toBe("settled");
  expect(await seeding.reconcile()).toBe("settled");
  expect(publish).not.toHaveBeenCalled();
  expect((await list(pluginId)).plugins).toEqual([]);
  expect(await ledger()).toEqual(recorded);

  // The way back: the catalog lists the default the person does not have, first.
  const entry = {
    id: suggestionsDefaultPlugin.catalogId,
    name: "Suggestions",
    description: suggestionsDefaultPlugin.description,
    icon: null,
    iconRef: null,
    auth: [],
    installed: false,
  };
  expect((await testRpcData(origin, "plugins.catalog.list", {}, auth)).items[0]).toEqual(entry);
  expect(await testRpcData(origin, "plugins.catalog.get", { catalogId: entry.id }, auth)).toEqual(
    entry,
  );
  const install = () =>
    host.api["commands.dispatch"]({
      type: "plugins.install",
      source: { kind: "catalog", catalogId: entry.id },
      idempotencyKey: randomUUID(),
    });
  const installed = await install();
  if (!installed.ok) throw new Error(installed.error.message);
  const reinstalled = await waitForLedger(async () => {
    const entries = await ledger();
    return entries?.suggestions?.pluginId === pluginId ? undefined : entries;
  });
  expect(installed.data).toMatchObject({
    type: "plugins.install",
    result: { status: "installed", pluginId: reinstalled },
  });
  expect(await ledger()).toEqual({
    suggestions: { pluginId: reinstalled, version: 1, digest: suggestionsDefaultPlugin.digest },
  });
  expect((await plugins.get(ownerId, reinstalled))?.source).toEqual({
    origin: "default",
    key: "suggestions",
  });
  expect((await testResourceData(origin, "settings", auth)).settings?.defaultPlugins).toEqual({
    suggestions: reinstalled,
  });
  expect(await suggestionsCall(host, reinstalled)("get")).toEqual({
    setup: "offered",
    items: [],
  });
  expect(
    (await testRpcData(origin, "plugins.catalog.list", {}, auth)).items.map(({ id }) => id),
  ).not.toContain(entry.id);
  const again = await install();
  expect(again.ok).toBe(false);
  if (!again.ok) expect(again.error).toMatchObject({ code: "conflict" });
  expect((await list()).plugins?.map(({ id }) => id)).toEqual([other, reinstalled]);
}, 180_000);

it("updates a default nobody changed and keeps a version the person published", async (test) => {
  const { host, plugins, ledger, publisher } = await startHome(test, [suggestionsDefaultPlugin]);
  const pluginId = await waitForLedger(ledger);
  const active = async () => (await plugins.get(host.ownerId, pluginId))?.activeVersion;

  const newer = shippedAgain("newer");
  expect(await seeder(test, newer, { plugins, publisher: publisher() }).reconcile()).toBe(
    "settled",
  );
  expect(await active()).toBe(2);
  expect(await ledger()).toEqual({ suggestions: { pluginId, version: 2, digest: newer.digest } });
  expect(await suggestionsCall(host, pluginId)("get")).toEqual({ setup: "offered", items: [] });

  // The person publishes their own version: the Home records nothing for it.
  await publisher().publish(
    { owner: host.ownerId },
    { type: "plugins.publish", pluginId, name: "Suggestions", parts: {}, idempotencyKey: "mine" },
    { files: shippedAgain("mine").files },
  );
  expect(await active()).toBe(3);
  const theirs = await ledger();
  expect(theirs).toEqual({ suggestions: { pluginId, version: 2, digest: newer.digest } });

  const publish = vi.fn<PluginPublisher["publish"]>();
  const later = shippedAgain("later");
  expect(await seeder(test, later, { plugins, publisher: { publish } }).reconcile()).toBe(
    "settled",
  );
  expect(publish).not.toHaveBeenCalled();
  // The commit holds the same rule for a publish that read before the person's version landed.
  await expect(
    publisher().publish(
      { owner: host.ownerId },
      {
        type: "plugins.publish",
        pluginId,
        name: "Suggestions",
        parts: {},
        idempotencyKey: "raced",
      },
      { files: later.files, defaultPlugin: { key: "suggestions", digest: later.digest } },
    ),
  ).rejects.toThrow();
  expect(await active()).toBe(3);
  expect(await ledger()).toEqual(theirs);
}, 240_000);

it("waits on an engine refusal or a build failure, leaving no draft, and backs off on other failures", async (test) => {
  const { host, plugins, ledger, publisher } = await startHome(test);
  const failure = new Error("Engine connection was interrupted");
  const publish = vi
    .fn<PluginPublisher["publish"]>()
    .mockRejectedValueOnce(
      new OpensteerError({
        code: "conflict",
        reason: "plugin-engine-unavailable",
        message: "Plugin engine is unavailable",
      }),
    )
    .mockRejectedValueOnce(new HomeWorkWaiting("waiting-to-confirm"))
    .mockRejectedValueOnce(invalidPublication("Invalid source"))
    .mockRejectedValueOnce(failure);
  const onError = vi.fn();
  const seeding = seeder(test, suggestionsDefaultPlugin, {
    plugins,
    publisher: { publish },
    onError,
  });
  for (const outcome of ["waiting", "waiting", "waiting", "retry"]) {
    expect(await seeding.reconcile()).toBe(outcome);
    expect(await ledger()).toEqual({});
  }
  expect(publish.mock.calls[0]?.[1]).toEqual({
    type: "plugins.publish",
    name: "Suggestions",
    parts: {},
    idempotencyKey: `default:suggestions:0:${suggestionsDefaultPlugin.digest}`,
  });
  expect(seeding.settled).toBe(false);
  expect(onError.mock.calls).toEqual([[expect.any(Error)], [failure]]);

  // A source that does not build leaves no draft behind.
  const broken = vi.fn();
  const brokenSource = shippedAgain("broken", "\nexport const broken = ;\n");
  expect(
    await seeder(test, brokenSource, {
      plugins,
      publisher: publisher(),
      onError: broken,
    }).reconcile(),
  ).toBe("waiting");
  expect(broken).toHaveBeenCalledWith(expect.any(Error));
  expect(await plugins.drafts(host.ownerId)).toEqual([]);
  expect(await ledger()).toEqual({});
}, 180_000);
