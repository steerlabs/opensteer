/**
 * Plugins written for the plugin host, published as a person publishes any plugin: a real Home
 * with its plugin engine, a real Runner serving Agent home's folders, and the real plugin host.
 * The publish, activate, link and remove commands are the existing ones; nothing here reaches
 * past the Home's command route but to look at what each command left behind.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import { PluginHostStore } from "../packages/database/src/index.js";
import {
  fileFixtures,
  pluginFixture,
  runnerHome,
} from "../apps/host/src/plugins/parts/server-runner.test-support.js";
import { killedMessage } from "../apps/host/src/plugins/host/host-background.js";
import { PluginHostError } from "../apps/host/src/plugins/host/host-error.js";

type File = { readonly path: string; readonly content: string };
const personal = { caller: "personal", mode: "automatic" } as const;
const hostPending =
  "The version is published. It starts when the plugin host is available and its running calls finish.";

const packageJson = (name: string): File => ({
  path: "package.json",
  content: JSON.stringify({ name, private: true, dependencies: { apps: "^2.0.0" } }),
});
const notes = (): File => ({
  path: "migrations/0001_init.sql",
  content: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);",
});
const more = (statement = "CREATE TABLE more (id INTEGER PRIMARY KEY);"): File => ({
  path: "migrations/0003_more.sql",
  content: statement,
});
/** A plugin with no code of its own beyond what it declares; `declared` comes before its app. */
const plugin = (name: string, declared = "", files: readonly File[] = [notes()]): File[] => [
  packageJson(name),
  {
    path: "index.ts",
    content: `import { Access, Accounts, Provider, Settings } from "apps";
import { Layer } from "effect";
${declared}
export const app = Layer.empty;
`,
  },
  ...files,
];
const bankAccounts = (hosts = '["api.bank.example"]') =>
  `export const accounts = Accounts.declare({ user: { bank: Provider.apiKey({ name: "Bank", label: "API key", hosts: ${hosts}, fields: { api_key: { label: "Key" } } }) } });`;
const generatedSetting = `export const settings = Settings.declare({ SIGNING: Settings.generated() });`;

const file = fileFixtures();
let home: Awaited<ReturnType<typeof runnerHome>>;
let engineFiles: (answer: number) => File[];
beforeAll(async () => {
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  file.onTestFinished(() => registry.close());
  home = await runnerHome(file, {
    pluginEngine: {
      npmRegistry: registry.origin,
      catalogUrl: `${registry.origin}/catalog`,
      selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
    },
    // Each case decides when the host stops; one with nothing in flight may stop at any time.
    pluginHost: { idleMs: 0 },
  });
  // An old-format sandbox, built by the engine.
  const base = pluginFixtureFiles(1).filter(({ path }) => path !== "index.ts");
  engineFiles = (answer) => [
    ...base,
    {
      path: "index.ts",
      content: `import { defineApp, object, query, router } from "apps";
const count = query({ input: object({}) }, async () => ${answer});
export default defineApp({}, { tools: router({ count }) });`,
    },
  ];
});
afterAll(() => file.close());

const runtime = () => home.host.runtime;
const owner = () => home.host.ownerId;
const api = () => home.host.api;
const db = () => home.db;
const hostStore = () => new PluginHostStore(db());

/** Writes the folder afresh, so a file a later version drops is gone from it. */
async function write(folder: string, files: readonly File[]) {
  const root = join(home.host.agentHome.path, folder);
  await rm(root, { recursive: true, force: true });
  for (const { path, content } of files) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function publish(
  name: string,
  files: readonly File[],
  options: {
    readonly pluginId?: string;
    readonly idempotencyKey?: string;
    /** A retry names the same folder: the command must be the same one. */
    readonly folder?: string;
  } = {},
) {
  const folder = options.folder ?? `src-${randomUUID()}`;
  await write(folder, files);
  return api()["commands.dispatch"]({
    type: "plugins.publish",
    name,
    idempotencyKey: options.idempotencyKey ?? randomUUID(),
    parts: { sandbox: { path: folder } },
    ...(options.pluginId ? { pluginId: options.pluginId } : {}),
  });
}

const receipt = z.object({ pluginId: z.string(), version: z.number() });
async function published(...args: Parameters<typeof publish>) {
  const result = await publish(...args);
  if (!result.ok) throw new Error(result.error.message);
  return receipt.parse(result.data);
}

async function command(input: Record<string, unknown>) {
  return api()["commands.dispatch"]({ idempotencyKey: randomUUID(), ...input } as never);
}

const rows = (name: string) =>
  db().selectFrom("plugins").select(["id", "activeVersion"]).where("name", "=", name).execute();

async function version(pluginId: string, number: number) {
  return db()
    .selectFrom("pluginVersions")
    .select(["sandbox", "host"])
    .where("pluginId", "=", pluginId)
    .where("version", "=", number)
    .executeTakeFirst();
}

/** Observe a real wake the Home sends, including the end of its account grant. The clock is
 * stopped meanwhile, which ends a wake it may be sending, so this wake runs alone. */
async function background(pluginId: string, number: number) {
  const code = (await version(pluginId, number))?.host;
  if (!code) throw new Error("Not a host version");
  const { background, grants } = runtime().pluginHost;
  await background.agentWork(true);
  const issued = vi.spyOn(grants, "issue");
  try {
    await background.wake(pluginId, owner());
    const grant = issued.mock.results.find(
      ({ value }) => value?.invocation.plugin === pluginId && value.invocation.build === code.build,
    )?.value;
    if (!grant) return;
    expect(
      grants.resolve({ plugin: pluginId, build: code.build, invocation: grant.invocation.id }),
    ).toBeUndefined();
    return grant.invocation;
  } catch (error) {
    if (error instanceof PluginHostError && error.message === "No active build") return;
    throw error;
  } finally {
    issued.mockRestore();
    await background.agentWork(false);
  }
}

/** The plugin's own database, as the host holds it. */
async function tables(pluginId: string) {
  const result = await runtime().pluginHost.client.query(pluginId, {
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('notes', 'more', 'between') ORDER BY name",
    maxRows: 100,
    maxBytes: 100_000,
    maxCellChars: 100,
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.rows.map(([name]) => name);
}

/** Saves an API key and links it to the plugin's `bank` slot, as the person does. */
async function linkBank(pluginId: string) {
  const target = { pluginId, requirement: "bank", scope: "user" as const };
  const review = await api()["plugins.account.review"](target);
  if (!review.ok) throw new Error(review.error.message);
  const created = await command({
    type: "plugins.account.create",
    provider: review.data.requirement.provider,
    method: review.data.methods[0]!.method,
    fields: { api_key: "synthetic-key" },
    link: { ...target, consent: review.data.consent },
  });
  if (!created.ok) throw new Error(created.error.message);
  return z.object({ account: z.object({ id: z.string() }) }).parse(created.data).account.id;
}

async function engineLinks(pluginId: string) {
  const [installed] = await runtime().plugins.installed({ plugins: [pluginId] }, personal);
  return installed?.plugin.id === pluginId ? installed.links.map(({ account }) => account) : [];
}

test("a plugin without accounts publishes as one version and lists like any other", async () => {
  const name = "Host notes";
  const { pluginId, version: number } = await published(
    name,
    plugin("host-notes", generatedSetting),
  );
  expect(number).toBe(1);
  expect(await rows(name)).toEqual([{ id: pluginId, activeVersion: 1 }]);
  const stored = await version(pluginId, 1);
  expect(stored?.sandbox).toBeNull();
  expect(stored?.host).toMatchObject({ build: expect.stringMatching(/^[0-9a-f]{64}$/u) });

  const page = await api()["plugins.installed.list"]({ pluginId });
  if (!page.ok) throw new Error(page.error.message);
  expect(page.data.plugins).toMatchObject([{ id: pluginId, name }]);
  const detail = await api()["plugins.get"]({ pluginId });
  if (!detail.ok) throw new Error(detail.error.message);
  expect(detail.data).toMatchObject({
    plugin: { id: pluginId, name },
    requirements: [],
    tools: [],
    skills: [],
    webhooks: [],
  });
  expect(detail.data.versions.map(({ active }) => active)).toEqual([true]);
  const tools = await api()["plugins.tools.list"]({ pluginId });
  expect(tools.ok && tools.data).toEqual({ tools: [], cursor: null });
  const runs = await api()["plugins.schedule.runs"]({ pluginId });
  expect(runs.ok && runs.data).toEqual({ cursor: null, pending: [], runs: [] });
  const workflows = await api()["plugins.workflow.runs"]({ pluginId });
  expect(workflows.ok && workflows.data).toEqual({ runs: [], cursor: null });

  // The host ran its migration and holds its background work under the active build.
  expect(await tables(pluginId)).toEqual(["notes"]);
  expect(await background(pluginId, 1)).toMatchObject({ caller: null, links: [] });
  // Its generated setting was made once, and a later version keeps it.
  const [setting] = await hostStore().settings(pluginId);
  expect(setting).toMatchObject({ name: "SIGNING" });
  await published(name, plugin("host-notes", generatedSetting), { pluginId });
  expect(await hostStore().settings(pluginId)).toEqual([setting]);
});

test("a publication and its replay return the compiler warnings", async () => {
  const files = plugin("outside-range");
  files[0] = {
    path: "package.json",
    content: JSON.stringify({ name: "outside-range", dependencies: { apps: "^99.0.0" } }),
  };
  const options = { idempotencyKey: randomUUID(), folder: "outside-range" };
  const first = await publish("Outside range", files, options);
  expect(first).toMatchObject({
    ok: true,
    data: { warnings: [expect.stringContaining("outside the requested ^99.0.0")] },
  });
  expect(await publish("Outside range", files, options)).toEqual(first);
});

test("the plugin's list and detail reflect host availability and start failures", async () => {
  const { pluginId } = await published("Availability", plugin("availability"));
  // An unavailable host is its own optional field: an app released before it reads the status.
  const assertStatus = async (status: string, unavailable?: true) => {
    const list = await api()["plugins.installed.list"]({ pluginId });
    expect(list).toMatchObject({ ok: true, data: { plugins: [{ id: pluginId, status }] } });
    const detail = await api()["plugins.get"]({ pluginId });
    expect(detail).toMatchObject({ ok: true, data: { plugin: { id: pluginId, status } } });
    if (!list.ok || !detail.ok || !Array.isArray(list.data.plugins)) throw new Error("no plugin");
    expect(list.data.plugins[0]?.unavailable).toBe(unavailable);
    expect(detail.data.plugin.unavailable).toBe(unavailable);
  };
  const state = vi
    .spyOn(runtime().pluginHost.process, "state")
    .mockReturnValue({ status: "unavailable", generation: 1 });
  try {
    await assertStatus("ready", true);
  } finally {
    state.mockRestore();
  }
  // The activation recorded a first wake, whose own report would replace those written here.
  // Stopping the Home's clock ends that wake and waits for it, and sends no other.
  const { background } = runtime().pluginHost;
  await background.agentWork(true);
  onTestFinished(async () => {
    await background.agentWork(false);
  });
  const report = { nextWakeAt: null, parked: [] };
  await hostStore().report(pluginId, {
    ...report,
    failure: { reason: "start-failed", message: "could not start", settings: [], at: Date.now() },
  });
  await assertStatus("not-built");
  await hostStore().report(pluginId, { ...report, failure: null });
  await assertStatus("ready");
});

test("an API-key account links through the existing command and reaches both sides", async () => {
  const name = "Host bank";
  const { pluginId } = await published(name, plugin("host-bank", bankAccounts()));
  // The engine holds the accounts only, in the same version as the host build.
  const stored = await version(pluginId, 1);
  expect(stored?.sandbox).toMatchObject({ accountsOnly: true });
  expect(stored?.host).not.toBeNull();
  const detail = await api()["plugins.get"]({ pluginId });
  if (!detail.ok) throw new Error(detail.error.message);
  expect(detail.data.requirements).toMatchObject([
    { name: "bank", scope: "user", providerName: "Bank", links: [] },
  ]);
  expect(detail.data.tools).toEqual([]);

  const account = await linkBank(pluginId);
  expect(await engineLinks(pluginId)).toEqual([account]);
  expect((await background(pluginId, 1))?.links).toEqual([account]);

  // Unlinking reaches both sides too.
  const unlinked = await command({
    type: "plugins.account.unlink",
    pluginId,
    requirement: "bank",
    scope: "user",
    accountId: account,
  });
  expect(unlinked.ok, JSON.stringify(unlinked)).toBe(true);
  expect(await engineLinks(pluginId)).toEqual([]);
  expect((await background(pluginId, 1))?.links).toEqual([]);
});

test("a later version's migrations run forward only, and a rollback keeps the newer schema", async () => {
  const name = "Host ledger";
  const { pluginId } = await published(name, plugin("host-ledger"));
  const v2 = await published(name, plugin("host-ledger", "", [notes(), more()]), { pluginId });
  expect(v2.version).toBe(2);
  expect(await tables(pluginId)).toEqual(["more", "notes"]);
  expect(await background(pluginId, 2)).toBeDefined();

  // Back to version 1: it runs beside the schema its successor added.
  const back = await command({ type: "plugins.version.activate", pluginId, version: 1 });
  // The person and agent are told which of the data's migrations version 1 does not know.
  expect(back.ok ? back.data : back.error).toEqual({
    type: "plugins.version.activate",
    warnings: [
      'Version 1 does not know a migration the plugin\'s data already ran: 3 "more". It stays applied, and version 1 runs beside the schema it made.',
    ],
  });
  expect(await rows(name)).toEqual([{ id: pluginId, activeVersion: 1 }]);
  expect(await background(pluginId, 1)).toBeDefined();
  expect(await background(pluginId, 2)).toBeUndefined();
  expect(await tables(pluginId)).toEqual(["more", "notes"]);
  const forward = await command({ type: "plugins.version.activate", pluginId, version: 2 });
  expect(forward.ok ? forward.data : forward.error).toEqual({ type: "plugins.version.activate" });
  expect(await background(pluginId, 2)).toBeDefined();

  // A migration below one the database ran, or a changed one, is refused and leaves no version.
  const between = await publish(
    name,
    plugin("host-ledger", "", [
      notes(),
      { path: "migrations/0002_between.sql", content: "CREATE TABLE between (id INTEGER);" },
      more(),
    ]),
    { pluginId },
  );
  expect(between.ok ? between.data : between.error).toMatchObject({
    code: "bad_request",
    message:
      "This version cannot run on the plugin's data. Cannot insert a lower-numbered migration 0002_between.sql",
  });
  const changed = await publish(
    name,
    plugin("host-ledger", "", [notes(), more("CREATE TABLE more (id TEXT);")]),
    { pluginId },
  );
  expect(changed.ok ? changed.data : changed.error).toMatchObject({
    code: "bad_request",
    message:
      "This version cannot run on the plugin's data. Cannot change applied migration 0003_more.sql",
  });
  expect(await rows(name)).toEqual([{ id: pluginId, activeVersion: 2 }]);
  expect(await version(pluginId, 3)).toBeUndefined();
  expect(await tables(pluginId)).toEqual(["more", "notes"]);
  expect(await background(pluginId, 2)).toBeDefined();
});

test("a version from before the plugin declared accounts cannot be restored", async () => {
  const name = "Late accounts";
  const { pluginId } = await published(name, plugin("late-accounts"));
  await published("Another display name", plugin("late-accounts", bankAccounts()), { pluginId });
  const [installed] = await runtime().plugins.installed({ plugins: [pluginId] }, personal);
  expect(installed?.plugin.slug).toBe("late-accounts");
  expect(
    (
      await db()
        .selectFrom("plugins")
        .select("namespace")
        .where("id", "=", pluginId)
        .executeTakeFirstOrThrow()
    ).namespace,
  ).toBe("late-accounts");
  const back = await command({ type: "plugins.version.activate", pluginId, version: 1 });
  expect(back.ok ? back.data : back.error).toMatchObject({
    code: "bad_request",
    message:
      "That version was published before this plugin declared accounts, so it cannot be restored. Publish its source again as a new version.",
  });
  expect(await rows(name)).toEqual([{ id: pluginId, activeVersion: 2 }]);
  // A version that drops every account keeps the engine's declaration, now empty.
  const v3 = await published(name, plugin("late-accounts"), { pluginId });
  expect((await version(pluginId, v3.version))?.sandbox).toMatchObject({ accountsOnly: true });
});

test("activating the version already active starts background work the watchdog stopped", async () => {
  const { pluginId } = await published("resumed", plugin("resumed"));
  const { build } = z.object({ build: z.string() }).parse((await version(pluginId, 1))?.host);
  expect(await hostStore().stopBackground(pluginId, build, killedMessage)).toBe(owner());
  const again = await command({ type: "plugins.version.activate", pluginId, version: 1 });
  expect(again.ok ? again.data : again.error).toEqual({ type: "plugins.version.activate" });
  expect(await hostStore().state(pluginId)).toMatchObject({ backgroundStopped: null });
});

test("export gives each version's stored source back", async () => {
  const name = "Host export";
  const first = plugin("host-export");
  const { pluginId } = await published(name, first);
  const second = plugin("host-export", "", [notes(), more()]);
  await published(name, second, { pluginId });
  const sorted = (files: readonly File[]) =>
    [...files].sort((left, right) => (left.path < right.path ? -1 : 1));
  const source = (number?: number) => runtime().pluginHost.part.source(owner(), pluginId, number);
  expect(await source(1)).toEqual(sorted(first));
  expect(await source(2)).toEqual(sorted(second));
  expect(await source()).toEqual(sorted(second));
});

describe("what this plugin format cannot do yet is refused with what to do instead", () => {
  test.each([
    {
      feature: "a ui/ folder",
      files: [...plugin("refused-ui"), { path: "ui/index.html", content: "<h1>Page</h1>" }],
      message:
        "A ui/ folder is not supported in this plugin format yet. Publish the page as a pages part beside the plugin.",
    },
    {
      feature: "a provider without hosts",
      files: plugin("refused-hosts", bankAccounts("[]")),
      message: /hosts/u,
    },
    {
      feature: "a required setting without a default",
      files: plugin(
        "refused-setting",
        `export const settings = Settings.declare({ KEY: Settings.secret("Secret") });`,
      ),
      message:
        'Setting "KEY" needs a default: setting values cannot be entered for this plugin format yet.',
    },
    {
      feature: "inbound webhooks",
      files: plugin(
        "refused-webhooks",
        `export const access = Access.declare({ public: ["/hook"] });`,
      ),
      message:
        'Public paths ("/hook") are not supported in this plugin format yet, so it cannot receive inbound webhooks. Remove them from Access.declare.',
    },
  ])("$feature", async ({ feature, files, message }) => {
    const name = `Refused ${feature}`;
    const result = await publish(name, files);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("bad_request");
    if (typeof message === "string") expect(result.error.message).toBe(message);
    else expect(result.error.message).toMatch(message);
    expect(await rows(name)).toEqual([]);
  });
});

test("a plugin keeps its format: neither format publishes over the other", async () => {
  const sentence =
    "This plugin is written for the other plugin format, and a plugin keeps its format: its data does not move between them. Publish this source as a new plugin.";
  const old = await published("Engine kept", engineFiles(1));
  const toHost = await publish("Engine kept", plugin("engine-kept"), { pluginId: old.pluginId });
  expect(toHost.ok ? toHost.data : toHost.error).toMatchObject({ message: sentence });
  const hosted = await published("Host kept", plugin("host-kept"));
  const toEngine = await publish("Host kept", engineFiles(2), { pluginId: hosted.pluginId });
  expect(toEngine.ok ? toEngine.data : toEngine.error).toMatchObject({ message: sentence });
  expect(await rows("Engine kept")).toEqual([{ id: old.pluginId, activeVersion: 1 }]);
  expect(await rows("Host kept")).toEqual([{ id: hosted.pluginId, activeVersion: 1 }]);
  // The engine path is untouched: its version has its sandbox and no host build.
  expect(await version(old.pluginId, 1)).toMatchObject({ host: null });
});

test("removing a plugin deletes its data, links and state, and is safe to repeat", async () => {
  const name = "Host doomed";
  const { pluginId } = await published(
    name,
    plugin("host-doomed", bankAccounts() + generatedSetting),
  );
  const account = await linkBank(pluginId);
  expect(await engineLinks(pluginId)).toEqual([account]);
  expect(await tables(pluginId)).toEqual(["notes"]);
  const { build } = (await version(pluginId, 1))!.host!;
  const grant = await background(pluginId, 1);
  expect(grant).toBeDefined();
  const idempotencyKey = randomUUID();
  const remove = () =>
    api()["commands.dispatch"]({ type: "plugins.remove", idempotencyKey, pluginId });
  const removed = await remove();
  expect(removed.ok, JSON.stringify(removed)).toBe(true);
  expect(await rows(name)).toEqual([]);
  expect(await engineLinks(pluginId)).toEqual([]);
  expect(await hostStore().settings(pluginId)).toEqual([]);
  expect(
    runtime().pluginHost.grants.resolve({
      plugin: pluginId,
      build,
      invocation: grant!.id,
    }),
  ).toBeUndefined();
  expect(await tables(pluginId)).toEqual([]);
  // The same command again answers as it did, and changes nothing.
  const again = await remove();
  expect(again.ok, JSON.stringify(again)).toBe(true);
  expect(await rows(name)).toEqual([]);
});

test("a removal cut short finishes when the host next starts", async () => {
  const name = "Host interrupted removal";
  const { pluginId } = await published(name, plugin("host-interrupted"));
  // The version's first wake is due at once: stop the clock, which ends that wake, so that the
  // host may go idle.
  const { background } = runtime().pluginHost;
  expect(await background.agentWork(true)).toBe(true);
  onTestFinished(async () => {
    await background.agentWork(false);
  });
  const part = runtime().pluginHost.part;
  vi.spyOn(part, "remove").mockRejectedValueOnce(new Error("The Home stopped"));
  const removed = await command({ type: "plugins.remove", pluginId });
  expect(removed.ok).toBe(false);
  // Hidden, not gone: the row names the data the host still holds.
  const hidden = await db()
    .selectFrom("plugins")
    .select("deleting")
    .where("id", "=", pluginId)
    .executeTakeFirst();
  expect(hidden).toEqual({ deleting: true });
  expect(await runtime().pluginHost.process.stopIfIdle()).toBe(true);
  // Any request starts the host; its start finishes the removal.
  await runtime().pluginHost.client.health();
  await vi.waitFor(async () => expect(await rows(name)).toEqual([]), { timeout: 30_000 });
  expect(await tables(pluginId)).toEqual([]);
});

describe("a publish cut short at any step leaves nothing, or a state its retry completes", () => {
  test("after the build, before the plugin's database is prepared", async () => {
    const name = "Crash before prepare";
    const part = runtime().pluginHost.part;
    vi.spyOn(part, "prepare").mockRejectedValueOnce(new Error("The Home stopped"));
    expect((await publish(name, plugin("crash-before-prepare"))).ok).toBe(false);
    expect(await rows(name)).toEqual([]);
    expect((await published(name, plugin("crash-before-prepare"))).version).toBe(1);
  });

  test("after the database is prepared, before the version is committed", async () => {
    const name = "Crash before commit";
    const part = runtime().pluginHost.part;
    const prepare = part.prepare.bind(part);
    const spy = vi.spyOn(part, "prepare").mockImplementationOnce(async (...args) => {
      await prepare(...args);
      throw new Error("The Home stopped");
    });
    expect((await publish(name, plugin("crash-before-commit"))).ok).toBe(false);
    // A new plugin that never got a version leaves no row and no data on the host.
    expect(await rows(name)).toEqual([]);
    const [attempted] = spy.mock.calls[0]!;
    expect(attempted).toBe(owner());
    const { pluginId } = await published(name, plugin("crash-before-commit"));
    expect(await tables(pluginId)).toEqual(["notes"]);

    // An existing plugin keeps its active version; its next publish applies the same migration.
    vi.spyOn(part, "prepare").mockImplementationOnce(async (...args) => {
      await prepare(...args);
      throw new Error("The Home stopped");
    });
    const next = plugin("crash-before-commit", "", [notes(), more()]);
    expect((await publish(name, next, { pluginId })).ok).toBe(false);
    expect(await rows(name)).toEqual([{ id: pluginId, activeVersion: 1 }]);
    expect(await version(pluginId, 2)).toBeUndefined();
    expect(await background(pluginId, 1)).toBeDefined();
    expect((await published(name, next, { pluginId })).version).toBe(2);
    expect(await tables(pluginId)).toEqual(["more", "notes"]);
  });

  test("after the version is committed, before the host runs it", async () => {
    const name = "Crash before activation";
    const { client } = runtime().pluginHost;
    vi.spyOn(client, "activate").mockRejectedValueOnce(new Error("The host is unavailable"));
    const attempt = { idempotencyKey: randomUUID(), folder: `src-${randomUUID()}` };
    // The version committed whole, so the publish succeeded; only the host's side of it waits.
    const first = await publish(name, plugin("crash-before-activation"), attempt);
    expect(first.ok ? first.data : first.error).toMatchObject({
      version: 1,
      warnings: expect.arrayContaining([hostPending]),
    });
    const [row] = await rows(name);
    expect(row).toMatchObject({ activeVersion: 1 });
    const pluginId = row!.id;
    // A wake of the version first brings the host to it.
    expect(await background(pluginId, 1)).toBeDefined();
    // The same command again answers as it did, and makes no other version.
    expect(await publish(name, plugin("crash-before-activation"), attempt)).toEqual(first);
    expect(await rows(name)).toEqual([{ id: pluginId, activeVersion: 1 }]);
  });

  test("after an earlier version is activated, the Home's clock brings the host to it", async () => {
    const name = "Activation before the host";
    const { pluginId } = await published(name, plugin("activation-before-host"));
    await published(name, plugin("activation-before-host", "", [notes(), more()]), { pluginId });
    const build = (await version(pluginId, 1))?.host?.build;
    const { client } = runtime().pluginHost;
    // The first wake the host answers for version 1's build, which only a host running it can.
    const wake = client.wake.bind(client);
    const woken = Promise.withResolvers<void>();
    vi.spyOn(client, "wake").mockImplementation(async (...args) => {
      const answer = await wake(...args);
      if (args[0] === pluginId && args[1] === build) woken.resolve();
      return answer;
    });
    vi.spyOn(client, "activate").mockRejectedValueOnce(new Error("The host is busy"));
    const back = await command({ type: "plugins.version.activate", pluginId, version: 1 });
    expect(back.ok ? back.data : back.error).toMatchObject({
      type: "plugins.version.activate",
      warnings: expect.arrayContaining([hostPending]),
    });
    expect(await rows(name)).toEqual([{ id: pluginId, activeVersion: 1 }]);
    // The activation recorded a wake due at once; the clock sends it, and it takes the build up.
    await woken.promise;
  });
});
