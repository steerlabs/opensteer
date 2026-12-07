import { randomUUID } from "node:crypto";
import { OpensteerError } from "@opensteer/core";
import { PluginStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it, vi, type TestContext } from "vitest";
import { openRealtime } from "../runtime/machine-access-protocol.test-support.js";
import {
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { DefaultPluginSeeder, type DefaultPlugin } from "./default-plugins.js";
import { suggestionsDefaultPlugin } from "./default-plugins/suggestions.js";
import { SandboxPart } from "./parts/sandbox-part.js";
import { pluginFixture } from "./parts/server-runner.test-support.js";
import { EngineHome, PagePlugins, sandboxHome } from "./plugin-publish.test-support.js";

async function startHome(test: TestContext, defaultPlugins: readonly DefaultPlugin[] = []) {
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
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
  return {
    host,
    fixtureFiles: pluginFixtureFiles(1),
    plugins: new PluginStore(host.store.database),
  };
}

function suggestionsCall(host: PrivateMachineHost, pluginId: string) {
  return async (
    tool: string,
    input: Parameters<PrivateMachineHost["api"]["plugins.call"]>[0]["input"] = {},
  ) => {
    const { result } = await testRpcData(
      host.origin,
      "plugins.call",
      { pluginId, version: 1, tool, input, idempotencyKey: randomUUID() },
      { headers: host.ownerHeaders },
    );
    const envelope = result as {
      data?: { execution?: { value?: { value?: unknown } } };
      execution?: { value?: { value?: unknown } };
    };
    const value = (envelope.data ?? envelope).execution?.value?.value;
    if (value === undefined) throw new Error(`No value from ${tool}: ${JSON.stringify(result)}`);
    return value;
  };
}

it("seeds Suggestions once and serves its tools, data notices and idle inventory", async (test) => {
  const { host, plugins } = await startHome(test, [suggestionsDefaultPlugin]);
  const { ownerId, origin, ownerHeaders } = host;
  const auth = { headers: ownerHeaders };
  const list = (slug?: string) =>
    testRpcData(origin, "plugins.installed.list", slug === undefined ? {} : { slug }, auth);
  const pluginId = await vi.waitFor(
    async () => {
      const id = (await plugins.defaultPluginSettings())?.defaultPlugins.suggestions?.pluginId;
      if (!id) throw new Error("Suggestions has no ledger entry");
      return id;
    },
    { timeout: 90_000 },
  );
  expect((await list("suggestions")).plugins).toMatchObject([
    { id: pluginId, name: "Suggestions", version: 1 },
  ]);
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
  expect((await list("suggestions")).plugins?.map(({ id }) => id)).toEqual([pluginId]);
  expect((await list("Suggestions")).plugins).toEqual([]);
  const { catalogue } = sandboxHome({
    database: host.store.database,
    agentHome: async () => host.agentHome,
    service: engine,
  });
  const { cursor } = await catalogue.list(ownerId, {}, undefined, 1);
  expect(cursor).toBeTruthy();
  const stale = await host.api["plugins.installed.page"]({ slug: "suggestions", cursor: cursor! });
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
  const install = vi.fn<SandboxPart["install"]>();
  const seeder = new DefaultPluginSeeder({
    defaultPlugins: [suggestionsDefaultPlugin],
    plugins,
    sandbox: { install },
    changed: vi.fn(),
    onError: vi.fn(),
  });
  test.onTestFinished(() => seeder.close());
  expect(await seeder.reconcile()).toBe("settled");
  expect(await seeder.reconcile()).toBe("settled");
  expect(install).not.toHaveBeenCalled();
  expect((await list("suggestions")).plugins).toEqual([]);
  expect((await plugins.defaultPluginSettings())?.defaultPlugins).toEqual({
    suggestions: { pluginId },
  });
}, 120_000);

it("adopts the owner's Suggestions slug without replacing its version or source", async (test) => {
  const { host, plugins, fixtureFiles } = await startHome(test);
  const { ownerId, store } = host;
  const { commit, publisher } = await new EngineHome(store.database, ownerId).publication(
    "Suggestions",
  );
  const sandbox = new SandboxPart({ service: host.runtime.plugins });
  expect(
    await sandbox.install({
      source: { kind: "files", files: fixtureFiles },
      name: "Suggestions",
      key: randomUUID(),
      commit,
      publisher,
    }),
  ).toMatchObject({ status: "installed" });
  const original = await plugins.get(ownerId, commit.pluginId);
  expect(original).toMatchObject({ namespace: "suggestions", activeVersion: 1 });
  expect((await plugins.defaultPluginSettings())?.defaultPlugins).toEqual({});
  const install = vi.fn<SandboxPart["install"]>();
  const seeder = new DefaultPluginSeeder({
    defaultPlugins: [suggestionsDefaultPlugin],
    plugins,
    sandbox: { install },
    changed: vi.fn(),
    onError: vi.fn(),
  });
  test.onTestFinished(() => seeder.close());
  seeder.wake();
  await seeder.idle();
  expect(seeder.settled).toBe(true);
  expect(install).not.toHaveBeenCalled();
  expect((await plugins.defaultPluginSettings())?.defaultPlugins).toEqual({
    suggestions: { pluginId: commit.pluginId },
  });
  expect(await plugins.get(ownerId, commit.pluginId)).toEqual(original);
}, 120_000);

it("cleans up drafts on engine refusal and only backs off for retryable failures", async (test) => {
  const { host, plugins } = await startHome(test);
  const failure = new Error("Engine connection was interrupted");
  const install = vi
    .fn<SandboxPart["install"]>()
    .mockResolvedValueOnce({ status: "build-error", error: { message: "Invalid source" } })
    .mockRejectedValueOnce(
      new OpensteerError({
        code: "conflict",
        reason: "plugin-engine-unavailable",
        message: "Plugin engine is unavailable",
      }),
    )
    .mockRejectedValueOnce(failure);
  const onError = vi.fn();
  const seeder = new DefaultPluginSeeder({
    defaultPlugins: [suggestionsDefaultPlugin],
    plugins,
    sandbox: { install },
    changed: vi.fn(),
    onError,
  });
  test.onTestFinished(() => seeder.close());
  for (const outcome of ["waiting", "waiting", "retry"]) {
    expect(await seeder.reconcile()).toBe(outcome);
    expect(await plugins.drafts(host.ownerId)).toEqual([]);
    expect((await plugins.defaultPluginSettings())?.defaultPlugins).toEqual({});
  }
  expect(seeder.settled).toBe(false);
  expect(onError.mock.calls).toEqual([[expect.any(Error)], [failure]]);
});
