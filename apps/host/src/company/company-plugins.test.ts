import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  companyPluginKey,
  OpensteerError,
  parseCompanyRules,
  type DeviceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  type Company,
  companyInForce,
  homeMovingRefusal,
  type InstalledSource,
  wholeCompanyOf,
} from "@opensteer/database";
import { quietDatabase } from "@opensteer/database/test-support/quiet-database";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { expect, it, vi, type TestContext } from "vitest";
import { companyRelease } from "../plugins/company-release.js";
import { installFailure } from "../plugins/parts/sandbox-part.js";
import type { CatalogRelease } from "../plugins/plugin-catalog.js";
import type { PluginComputer } from "../plugins/plugin-computers.js";
import { PluginUpdater, type PluginUpdaterOptions } from "../plugins/plugin-updater.js";
import { CompanyPlugins, type CompanyPluginsOptions } from "./company-plugins.js";

const owner = "usr_owner" as UserId;
type Rest<All> = All extends [unknown, ...infer Others] ? Others : never;
const hour = 60 * 60_000;
const release = (id: string, digest: string, more: Partial<CatalogRelease> = {}) =>
  ({
    id,
    name: id,
    description: "",
    digest,
    default: false,
    iconRef: null,
    document: vi.fn(),
    ...more,
  }) satisfies CatalogRelease;

interface Installed {
  id: string;
  name?: string;
  activeVersion: number;
  source: InstalledSource;
}
const installed = (id: string, digest = "one", version = 1): Installed => ({
  id: `app_${id}`,
  activeVersion: version,
  source: { origin: "catalog", id, installed: { version, digest } },
});

/** Both over a Home in memory, whose publisher does what a real one's commit does. */
async function setup(test: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "company-plugins-"));
  test.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  let now = 1_000_000;
  let timer: { at: number; run: () => void } | undefined;
  const home = {
    plugins: [] as Installed[],
    defaults: {} as Record<string, string | null>,
    releases: new Map<string, CatalogRelease>(),
    /** Whether this Home has read the catalog's list at all. */
    listed: true,
    computers: [] as (PluginComputer & { had: string[] })[],
    working: new Set<string>(),
    /** What a plugin for a computer runs there, by plugin. */
    placed: new Map<string, object>(),
    /** The computers that are not connected. */
    offline: new Set<string>(),
    /** One change of a plugin at a time, the person's and the agents' included. */
    changes: new KeyedMutationQueue(),
    errors: [] as unknown[],
  };
  const publisher = {
    install: vi.fn<CompanyPluginsOptions["publisher"]["install"]>(
      async (_context, command, taken) => {
        const { id, digest } = taken!;
        const pluginId = `app_${id}`;
        if (!home.plugins.some((plugin) => plugin.id === pluginId))
          home.plugins.push({
            ...installed(id, digest),
            ...(taken!.company
              ? {
                  name: taken!.name,
                  source: home.releases.has(id)
                    ? { ...installed(id, digest).source, company: { key: taken!.company.key } }
                    : { origin: "company", id, installed: { version: 1, digest } },
                }
              : {}),
          } as Installed);
        if (!taken!.company) home.defaults[id] = pluginId;
        home.computers.find(({ deviceId }) => deviceId === command.deviceId)?.had.push(id);
        return { pluginId, version: 1, status: "installed" };
      },
    ),
    update: vi.fn<CompanyPluginsOptions["publisher"]["update"]>(
      async (_context, command, { digest, company }) => {
        const plugin = home.plugins.find(({ id }) => id === command.pluginId)!;
        const version = plugin.activeVersion + 1;
        plugin.activeVersion = version;
        plugin.source = {
          ...plugin.source,
          installed: { version, digest },
          ...(company && !companyPluginKey(plugin.source)
            ? { company: { key: company.key, own: true } }
            : {}),
        } as InstalledSource;
        return { version };
      },
    ),
    remove: vi.fn<CompanyPluginsOptions["publisher"]["remove"]>(async (_context, { pluginId }) => {
      home.plugins = home.plugins.filter(({ id }) => id !== pluginId);
    }),
  };
  const database = quietDatabase();
  // What the rule asks the database for is the plugins of this Home in memory.
  const asked = vi.fn();
  const rows = {
    select: () => rows,
    where: () => rows,
    execute: async () => (asked(), structuredClone(home.plugins)),
  };
  vi.spyOn(database, "selectFrom").mockReturnValue(rows as never);
  /** What a change of the company did, in order. */
  const steps: string[] = [];
  const company = {
    company: wholeCompanyOf(database),
    ended: vi.fn(async (_owner: UserId, id: string) => void steps.push(`ended ${id}`)),
    engineChanged: vi.fn(async () => {}),
    leadsHere: (url: string) => new URL(url).hostname === "127.0.0.1",
    digest: (value: string) => createHash("sha256").update(value).digest("hex"),
    provideAccounts: vi.fn<CompanyPluginsOptions["provideAccounts"]>(async () => ({})),
    report: vi.fn<CompanyPluginsOptions["report"]>(),
  };
  const refresh = vi.fn(async () => {});
  const changed = vi.fn<CompanyPluginsOptions["changed"]>((_owner, { viewPluginIds }) => {
    if (viewPluginIds) steps.push(`changed ${viewPluginIds.join(" ")}`);
  });
  const reconcile = vi.fn<PluginUpdaterOptions["server"]["reconcile"]>(async () => true);
  const reads = {
    followCompany: vi.fn(async () => []),
    fromCatalog: vi.fn(
      async () =>
        structuredClone(home.plugins.filter(({ source }) => source.origin === "catalog")) as never,
    ),
    get: vi.fn(async (_owner: UserId, id: string) => {
      const plugin = home.plugins.find((candidate) => candidate.id === id);
      return (plugin && {
        ...structuredClone(plugin),
        installations: [],
        ...home.placed.get(id),
      }) as never;
    }),
    ofCompany: vi.fn(async () =>
      structuredClone(home.plugins).flatMap((plugin) => {
        const key = companyPluginKey(plugin.source);
        return key === null ? [] : [{ name: plugin.id, ...plugin, key }];
      }),
    ),
  };
  let given: CompanyPlugins;
  /** The updater, in whose passes the company's plugins come; `plugins()` is what brings them. */
  const open = () => {
    const shared = {
      catalog: {
        refresh,
        newest: async () => (id) => home.releases.get(id),
        newestOf: async () => () => undefined,
        company: async () => (key, plugin) =>
          companyRelease(key, plugin, (id) => home.releases.get(id)) ??
          (home.listed ? "unlisted" : "unknown"),
        release: async (id) => {
          const key = id.slice("company:".length);
          const plugin = company.company.current!.rules!.plugins.get(key)!;
          return companyRelease(key, plugin, (listed) => home.releases.get(listed))!;
        },
        defaults: () => [...home.releases.values()].filter((entry) => entry.default),
      },
      plugins: {
        defaultPluginSettings: async () => ({
          ownerId: owner,
          defaultPlugins: { ...home.defaults },
        }),
        database,
        ...reads,
        rename: async (_owner, id, name) =>
          void (home.plugins.find((plugin) => plugin.id === id)!.name = name),
        setProvided: async (_owner, id, provided) => {
          const plugin = home.plugins.find((plugin) => plugin.id === id)!;
          const { provided: _earlier, ...source } = plugin.source;
          plugin.source = provided === null ? source : { ...source, provided };
        },
      },
      publisher,
      server: {
        reconcile,
        online: (runnerId) => !home.offline.has(runnerId),
        reconcileAll: async () => void steps.push("reconcile"),
      },
      computers: async () => home.computers,
      working: async (id) => home.working.has(id),
      serialize: (id, work) => home.changes.run(id, work),
      onError: (error) => home.errors.push(error),
    } satisfies Pick<
      PluginUpdaterOptions & CompanyPluginsOptions,
      | "catalog"
      | "computers"
      | "onError"
      | "plugins"
      | "publisher"
      | "serialize"
      | "server"
      | "working"
    >;
    const updater = new PluginUpdater({
      ...shared,
      company: { begin: (context) => given.begin(context) },
      changed: () => {},
      directory,
      releaseVersion: "1.0.0",
      clock: {
        now: () => now,
        schedule: (run, delay) => {
          timer = { at: now + delay, run };
          return () => (timer = undefined);
        },
      },
    });
    given = new CompanyPlugins({ ...shared, ...company, updater, changed });
    test.onTestFinished(() => updater.close());
    return updater;
  };
  /** Runs what is due within `ms`, and says how long the updater waits after that. */
  const pass = async (updater: PluginUpdater, ms: number) => {
    now += ms;
    if (timer && timer.at <= now) timer.run();
    await updater.idle();
    return timer ? timer.at - now : null;
  };
  const wake = async (updater: PluginUpdater) => {
    updater.wake();
    await updater.idle();
    return timer ? timer.at - now : null;
  };
  /** Puts a change of the company in force, as the Host does. */
  const change = async (updater: PluginUpdater, ...to: Rest<Parameters<typeof give>>) => {
    give(company.company, ...to);
    given.changed();
    await updater.idle();
    return steps.splice(0);
  };
  const told = { asked, steps, change, reads };
  return {
    home,
    publisher,
    company,
    refresh,
    plugins: () => given,
    open,
    pass,
    wake,
    ...told,
  };
}

const mac = (name: string) => ({
  deviceId: `dev_${name}` as DeviceId,
  runnerId: `run_${name}` as RunnerId,
  name,
  had: [] as string[],
});

/** Puts rules in force as the Host does: `files` by plugin key, `secrets` by name. */
function give(
  company: Company,
  settings: object | null,
  files: Record<string, string> = {},
  secrets: Record<string, string> = {},
  suspended = false,
  closed: string | null = null,
) {
  const parsed =
    settings &&
    parseCompanyRules({
      revision: JSON.stringify([settings, files, secrets]),
      files: {
        "settings.json": JSON.stringify({ name: "Acme", ...settings }),
        ...Object.fromEntries(
          Object.entries(files).map(([key, source]) => [`plugins/${key}/index.ts`, source]),
        ),
      },
    });
  if (parsed && !parsed.ok) throw new Error(parsed.problem);
  company.set(
    companyInForce({
      rules: parsed ? parsed.rules : null,
      secrets: new Map(Object.entries(secrets)),
      suspended,
      held: closed,
      closed: closed !== null,
    }),
  );
}

it("never looks for a company's plugins without a company", async (test) => {
  const { home, company, open, wake, asked, reads, plugins } = await setup(test);
  home.plugins.push(installed("mail"));
  const updater = open();
  await wake(updater);
  plugins().changed();
  await updater.idle();
  expect(company.engineChanged).not.toHaveBeenCalled();
  expect(company.report).not.toHaveBeenCalled();
  for (const read of [asked, reads.followCompany, reads.ofCompany])
    expect(read).not.toHaveBeenCalled();
});

it("ends what a change does not allow before the computers stop it, and says so once", async (test) => {
  const { home, company, open, change, wake, steps, plugins } = await setup(test);
  home.plugins.push({
    ...installed("own"),
    source: { origin: "agent" } as unknown as InstalledSource,
  });
  const crm = { plugins: { crm: { required: true } } };
  const files = { crm: "one" };
  const only = { ...crm, limits: { companyOnly: ["plugins"] } };
  const updater = open();
  expect(await change(updater, crm, files)).toEqual([]);
  expect(await change(updater, only, files)).toEqual([
    "ended app_own",
    "reconcile",
    "changed app_own",
  ]);
  // The same limit in newer rules stops nothing again.
  const newer = { ...only, supportUrl: "https://help.acme.com" };
  expect(await change(updater, newer, files)).toEqual([]);
  // The engine reads what each change lets it reach, and a pass without one asks nothing.
  expect(company.engineChanged).toHaveBeenCalledTimes(3);
  await wake(updater);
  expect(company.engineChanged).toHaveBeenCalledTimes(3);
  // Lifted: the computers start what the person had running, and nothing else is ended.
  expect(await change(updater, crm, files)).toEqual(["reconcile", "changed app_own"]);

  // Its folder is unusable, and then right again.
  expect(await change(updater, crm, files, {}, true)).toEqual([
    "ended app_crm",
    "reconcile",
    "changed app_crm",
  ]);
  expect(await change(updater, crm, files)).toEqual(["reconcile", "changed app_crm"]);
  // It ended: what it gave stops, and is removed.
  expect(await change(updater, null)).toEqual(["ended app_crm", "reconcile", "changed app_crm"]);
  expect(home.plugins.map(({ id }) => id)).toEqual(["app_own"]);
  company.company.set(null);
  plugins().changed();
  await updater.idle();
  expect(steps).toEqual(["reconcile", "changed app_crm"]);
});

it("stops what is not allowed while the engine does not answer, and lets no plugin change hands", async (test) => {
  const { home, company, open, pass, steps, reads, plugins } = await setup(test);
  home.plugins.push({
    ...installed("own"),
    source: { origin: "agent" } as unknown as InstalledSource,
  });
  const updater = open();
  company.engineChanged.mockImplementation(() => new Promise(() => {}));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  test.onTestFinished(() => void vi.useRealTimers());
  give(company.company, { limits: { companyOnly: ["plugins"] } });
  plugins().changed();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(steps).toEqual(["ended app_own", "reconcile", "changed app_own"]);
  // The pass that follows tells it once more, and then waits a little.
  await vi.advanceTimersByTimeAsync(5_000);
  await updater.idle();
  expect(company.engineChanged).toHaveBeenCalledTimes(2);
  expect(reads.followCompany).not.toHaveBeenCalled();
  company.engineChanged.mockImplementation(async () => {});
  await pass(updater, 5_000);
  expect(company.engineChanged).toHaveBeenCalledTimes(3);
  expect(reads.followCompany).toHaveBeenCalledTimes(1);
  // What had ended is not ended again.
  expect(steps).toHaveLength(3);
});

it("stops what is not allowed while a plugin is still being installed", async (test) => {
  const { home, publisher, company, open, steps, reads, plugins } = await setup(test);
  home.plugins.push({
    ...installed("own"),
    source: { origin: "agent" } as unknown as InstalledSource,
  });
  const crm = { plugins: { crm: { required: true }, wiki: { required: true } } };
  const files = { crm: "one", wiki: "one" };
  const install = publisher.install.getMockImplementation()!;
  let finish = () => {};
  publisher.install.mockImplementationOnce(async (...input) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return install(...input);
  });
  const updater = open();
  give(company.company, crm, files);
  plugins().changed();
  await vi.waitFor(() => expect(publisher.install).toHaveBeenCalledTimes(1));
  give(company.company, { ...crm, limits: { companyOnly: ["plugins"] } }, files);
  plugins().changed();
  await vi.waitFor(() => expect(steps).toEqual(["ended app_own", "reconcile", "changed app_own"]));
  expect(publisher.install).toHaveBeenCalledTimes(1);
  finish();
  await updater.idle();
  expect(home.plugins.map(({ id }) => id)).toEqual(["app_own", "app_crm", "app_wiki"]);
  // Once for each change, however many passes there were.
  expect(reads.followCompany).toHaveBeenCalledTimes(2);
});

it("tells the engine of a change before a plugin changes hands, and of a new one's private origins before its accounts", async (test) => {
  const { company, open, change, reads } = await setup(test);
  const order: string[] = [];
  reads.followCompany.mockImplementation(async () => (order.push("follow"), []));
  company.engineChanged.mockImplementation(async () => void order.push("engine"));
  company.provideAccounts.mockImplementation(async (id) => (order.push(id), {}));
  const accounts = { api: { token: "key" } };
  const plugins = {
    crm: { required: true, accounts },
    wiki: { required: true, accounts, privateOrigins: ["https://wiki.acme.com"] },
  };
  await change(open(), { plugins }, { crm: "one", wiki: "one" }, { key: "s3cret" });
  // First for the change itself, then for the one that has any.
  expect(order).toEqual(["engine", "follow", "app_crm", "engine", "app_wiki"]);
});

it("reads what is here once for all the company gives, and lets others have a turn", async (test) => {
  const { home, publisher, open, change, reads } = await setup(test);
  const keys = Array.from({ length: 20 }, (_, index) => `p${index}`);
  const plugins = Object.fromEntries(keys.map((key) => [key, { required: true }]));
  const files = (source: string) => Object.fromEntries(keys.map((key) => [key, source]));
  const updater = open();
  for (const source of ["one", "two", "two"]) {
    for (const read of Object.values(reads)) read.mockClear();
    await change(updater, { plugins }, files(source));
    expect(reads.ofCompany).toHaveBeenCalledTimes(1);
    // The company's part of a pass once, the person's own once, and once for the computers when
    // the catalog was looked at too.
    expect(reads.fromCatalog.mock.calls.length).toBeLessThanOrEqual(3);
  }
  expect(publisher.install).toHaveBeenCalledTimes(20);
  expect(publisher.update).toHaveBeenCalledTimes(20);
  // With nothing new too, one plugin a turn.
  let turns = 0;
  let updating = true;
  const count = () => {
    turns++;
    if (updating) setImmediate(count);
  };
  setImmediate(count);
  await change(updater, { plugins }, files("two"));
  updating = false;
  expect(turns).toBeGreaterThanOrEqual(20);
  expect(home.plugins.every(({ activeVersion }) => activeVersion === 2)).toBe(true);
});

it("keeps nothing of the company's own waiting for the catalog, and one of the catalog's for it", async (test) => {
  const { home, publisher, company, refresh, open, plugins } = await setup(test);
  const updater = open();
  await updater.idle();
  const installedAt = () => publisher.install.mock.invocationCallOrder.at(-1)!;
  refresh.mockClear();
  give(company.company, { plugins: { crm: { required: true } } }, { crm: "one" });
  plugins().changed();
  await updater.idle();
  expect(installedAt()).toBeLessThan(refresh.mock.invocationCallOrder[0]!);
  // The catalog may have only now what the rules name.
  refresh.mockClear();
  home.listed = false;
  refresh.mockImplementationOnce(async () => {
    home.releases.set("mail", release("mail", "one"));
    home.listed = true;
  });
  give(company.company, { plugins: { mail: { catalog: "mail", required: true } } });
  plugins().changed();
  await updater.idle();
  expect(installedAt()).toBeGreaterThan(refresh.mock.invocationCallOrder[0]!);
  expect(company.report.mock.lastCall![1]).toMatchObject([{ key: "mail", state: "installed" }]);
});

it("installs what the company requires once, offers the rest, and does nothing with nothing new", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("google-calendar", release("google-calendar", "cal-1", { name: "Calendar" }));
  give(
    company.company,
    {
      plugins: {
        crm: { required: true, name: "CRM", accounts: { crm: { token: "crm-key" } } },
        cal: { catalog: "google-calendar", required: true },
        wiki: { mcp: "https://wiki.acme.com" },
      },
    },
    { crm: "one" },
    { "crm-key": "s3cret" },
  );
  const updater = open();
  await wake(updater);
  expect(
    publisher.install.mock.calls.map(([context, command, taken]) => [
      context,
      command,
      taken?.company,
    ]),
  ).toEqual([
    [
      { owner, signal: expect.any(AbortSignal), company: true },
      {
        type: "plugins.install",
        source: { kind: "catalog", catalogId: "company:crm" },
        idempotencyKey: expect.any(String),
      },
      { key: "crm", required: true },
    ],
    [
      expect.anything(),
      expect.objectContaining({ source: { kind: "catalog", catalogId: "company:cal" } }),
      { key: "cal", required: true },
    ],
  ]);
  expect(company.provideAccounts.mock.calls).toEqual([["app_crm", { crm: { token: "s3cret" } }]]);
  expect(company.report).toHaveBeenLastCalledWith(company.company.current, [
    { key: "crm", id: "app_crm", name: "CRM", required: true, state: "installed" },
    { key: "cal", id: "app_google-calendar", name: "Calendar", required: true, state: "installed" },
    // Nothing here is it yet, so there is nothing to link to.
    { key: "wiki", name: "wiki", required: false, state: "offered" },
  ]);
  // Nothing of a secret is kept in a plugin's record.
  expect(JSON.stringify(home.plugins)).not.toContain("s3cret");

  // A restart with the same rules asks the publisher and the engine nothing.
  await updater.close();
  const again = open();
  await wake(again);
  expect(publisher.install).toHaveBeenCalledTimes(2);
  expect(company.provideAccounts).toHaveBeenCalledTimes(1);
});

it("says at once that one it only offered is here, once the person installed it", async (test) => {
  const { company, open, wake, plugins } = await setup(test);
  give(company.company, { plugins: { crm: {} } }, { crm: "one" });
  const updater = open();
  await wake(updater);
  const states = () => company.report.mock.lastCall![1];
  expect(states()).toMatchObject([{ key: "crm", state: "offered" }]);
  const source = { kind: "catalog", catalogId: "company:crm" } as const;
  await plugins().install({ owner }, { type: "plugins.install", source, idempotencyKey: "k" });
  await updater.idle();
  expect(states()).toMatchObject([{ key: "crm", id: "app_crm", state: "installed" }]);
});

it("replaces a secret in place, and brings a new version like any update once work has ended", async (test) => {
  const { home, publisher, company, open, pass, wake } = await setup(test);
  const plugins = { crm: { required: true, accounts: { crm: { token: "crm-key" } } } };
  const put = (source: string, secret: string) =>
    give(company.company, { plugins }, { crm: source }, { "crm-key": secret });
  put("one", "first");
  const updater = open();
  await wake(updater);
  put("one", "second");
  await wake(updater);
  expect(publisher.update).not.toHaveBeenCalled();
  expect(company.provideAccounts.mock.lastCall).toEqual(["app_crm", { crm: { token: "second" } }]);

  home.working.add("app_crm");
  put("two", "second");
  await wake(updater);
  home.working.clear();
  await pass(updater, hour / 4 - 1);
  expect(publisher.update).not.toHaveBeenCalled();
  await pass(updater, 1);
  expect(publisher.update).toHaveBeenCalledTimes(1);
  expect(publisher.update.mock.lastCall).toEqual([
    { owner, signal: expect.any(AbortSignal), company: true },
    { type: "plugins.update", pluginId: "app_crm", idempotencyKey: expect.any(String) },
    expect.objectContaining({ company: { key: "crm", required: true } }),
    true,
  ]);
  // The new version may ask for the account in another way: it is given again.
  expect(company.provideAccounts).toHaveBeenCalledTimes(3);
});

it("keeps the last good version of one that does not build, and says so until it changes", async (test) => {
  const { publisher, company, open, wake } = await setup(test);
  const plugins = { crm: { required: true }, bad: { required: true } };
  const put = (crm: string, bad: string) => give(company.company, { plugins }, { crm, bad });
  const broken = {
    status: "build-error",
    error: { stage: "compile", message: "Unexpected token\nat index.ts:1" },
  } as const;
  const install = publisher.install.getMockImplementation()!;
  publisher.install.mockImplementation(async (context, command, taken) =>
    taken!.id === "bad" ? { pluginId: "app_draft", ...broken } : install(context, command, taken),
  );
  put("one", "broken");
  const updater = open();
  await wake(updater);
  const states = () => company.report.mock.lastCall![1];
  const crm = { key: "crm", id: "app_crm", name: "crm", required: true };
  const bad = { key: "bad", name: "bad", required: true };
  expect(states()).toEqual([
    { ...crm, state: "installed" },
    {
      ...bad,
      state: "error",
      code: "plugin-invalid",
      problem: "bad has a problem. Your company's IT can see it.",
      detail: "Unexpected token\nat index.ts:1",
    },
  ]);
  publisher.update.mockResolvedValueOnce(broken);
  put("broken", "broken");
  await wake(updater);
  await wake(updater);
  expect(publisher.update).toHaveBeenCalledTimes(1);
  expect(states()[0]).toEqual({
    ...crm,
    state: "installed",
    code: "plugin-invalid",
    problem: "crm has a problem. Your company's IT can see it.",
    detail: "Unexpected token\nat index.ts:1",
  });
  expect(publisher.install).toHaveBeenCalledTimes(2);
  publisher.install.mockImplementation(install);
  put("good", "good");
  await wake(updater);
  expect(states()).toEqual([
    { ...crm, state: "installed" },
    { ...bad, id: "app_bad", state: "installed" },
  ]);
});

const forIT = (name: string) => `${name} has a problem. Your company's IT can see it.`;

it("takes nothing of a plugin that names this computer, and tells IT which address it is", async (test) => {
  const { home, publisher, company, open, change } = await setup(test);
  const updater = open();
  const states = () =>
    company.report.mock.lastCall![1].map(({ key, state, code, problem, detail }) => [
      key,
      state,
      code,
      problem,
      detail,
    ]);
  const said = (address: string) =>
    `A company's plugin never goes to the person's own computer, and this one names ${address}.`;
  const crm = { required: true, privateOrigins: ["https://crm.acme.com"] };
  await change(updater, { plugins: { crm } }, { crm: "one" });
  expect(home.plugins.map(({ id }) => id)).toEqual(["app_crm"]);
  const plugins = {
    crm: { ...crm, privateOrigins: [...crm.privateOrigins, "http://127.0.0.1:5432"] },
    wiki: { required: true, mcp: "http://127.0.0.1:8080/mcp" },
    docs: { mcp: "https://127.0.0.1/mcp" },
    jira: { required: true, mcp: "https://mcp.acme.com" },
  };
  await change(updater, { plugins }, { crm: "two" });
  const problem = ["plugin-invalid"] as const;
  expect(states()).toEqual([
    // The version that is here stays, and the other plugins come as always.
    ["crm", "installed", ...problem, forIT("crm"), said("http://127.0.0.1:5432")],
    ["wiki", "error", ...problem, forIT("wiki"), said("http://127.0.0.1:8080/mcp")],
    ["docs", "error", ...problem, forIT("docs"), said("https://127.0.0.1/mcp")],
    ["jira", "installed", undefined, undefined, undefined],
  ]);
  expect(publisher.update).not.toHaveBeenCalled();
  expect(home.plugins.map(({ id }) => id)).toEqual(["app_crm", "app_jira"]);
});

it("leaves alone what only a later version can get, and says so", async (test) => {
  const { home, publisher, company, open, change } = await setup(test);
  const updater = open();
  const crm = { required: true, accounts: { crm: { token: "crm-key" } } };
  await change(updater, { plugins: { crm } }, { crm: "one" }, { "crm-key": "s3cret" });
  expect(company.provideAccounts).toHaveBeenLastCalledWith("app_crm", { crm: { token: "s3cret" } });
  const later = { required: true, name: "Archive", archive: "https://plugins.acme.com/2.tar" };
  await change(updater, { plugins: { crm: { ...later, name: "CRM" }, wiki: later } });
  // Its rules name no secret any more that this version could read, so it holds none.
  expect(company.provideAccounts).toHaveBeenLastCalledWith("app_crm", {});
  expect(home.plugins[0]!.source).not.toHaveProperty("provided");
  const said = (name: string) => ({
    code: "opensteer-outdated",
    problem: `${name} needs a newer Opensteer on this computer.`,
  });
  expect(company.report.mock.lastCall![1]).toMatchObject([
    // The version that is here stays the company's, with all the person did in it.
    { key: "crm", id: "app_crm", state: "installed", ...said("CRM") },
    { key: "wiki", state: "error", ...said("Archive") },
  ]);
  expect(home.plugins.map(({ id, source }) => [id, companyPluginKey(source)])).toEqual([
    ["app_crm", "crm"],
  ]);
  expect(publisher.remove).not.toHaveBeenCalled();
  // It goes as any other does once the company takes it back.
  await change(updater, { plugins: {} });
  expect(home.plugins).toEqual([]);
});

it("tells whoever installs or updates the company's own by hand a sentence, and IT what is wrong", async (test) => {
  const { home, publisher, company, open, wake, plugins } = await setup(test);
  home.releases.set("mail", release("mail", "one"));
  const broken = (error: Record<string, unknown>) => ({ status: "build-error", error }) as const;
  const where = join(homedir(), "Library/Application Support/Opensteer/engine/worker.ts");
  const wrong = `No matching export in "src/crm.ts"\nat ${where}:3 (file:///opt/opensteer/a/b.js) ${"x".repeat(600)}`;
  publisher.install.mockResolvedValue({
    pluginId: "app_draft",
    ...broken({ stage: "compile", message: wrong }),
  });
  give(company.company, { plugins: { crm: {} } }, { crm: "one" });
  const updater = open();
  const states = () => company.report.mock.lastCall![1];
  await wake(updater);
  expect(states()).toMatchObject([{ key: "crm", state: "offered" }]);
  // By hand both go through `PluginOwnerApi`, which asks whether it is the company's first.
  const install = async (catalogId: string) => {
    const source = { kind: "catalog", catalogId } as const;
    const command = { type: "plugins.install", source, idempotencyKey: "k" } as const;
    const result =
      (await plugins().install({ owner }, command)) ??
      (await publisher.install({ owner }, command, home.releases.get(catalogId)));
    return "error" in result
      ? { status: result.status, message: installFailure(result.error) }
      : result;
  };
  expect(await install("company:crm")).toEqual({ status: "build-error", message: forIT("crm") });
  await updater.idle();
  const [told] = states();
  expect(told).toMatchObject({ state: "error", code: "plugin-invalid", problem: forIT("crm") });
  expect(told!.detail).toHaveLength(500);
  expect(told!.detail).toMatch(
    /^No matching export in "src\/crm\.ts"\nat .*worker\.ts:3 \(b\.js\) x+$/u,
  );
  expect(told!.detail).not.toContain(homedir());
  // Nobody asked for it again, so it is not tried again.
  await wake(updater);
  expect(publisher.install).toHaveBeenCalledTimes(1);

  // A package that could not be fetched just now is no mistake of theirs, and nobody says so.
  company.report.mockClear();
  give(company.company, { plugins: { crm: {} } }, { crm: "two" });
  publisher.install.mockResolvedValue({
    pluginId: "app_draft",
    ...broken({ stage: "dependencies", message: "registry.npmjs.org did not answer" }),
  });
  expect(await install("company:crm")).toMatchObject({ message: "The plugin did not build." });
  await wake(updater);
  expect(states()).toEqual([{ key: "crm", name: "crm", required: false, state: "offered" }]);

  // By the person's own hand an update says the same, and their own plugins say what they did.
  home.plugins.push({
    ...installed("crm"),
    source: { origin: "company", id: "crm", installed: { version: 1, digest: "one" } },
  });
  const compile = broken({ stage: "compile", message: "Unexpected token" });
  publisher.update.mockResolvedValue(compile);
  const update = async (pluginId: string) => {
    const command = { type: "plugins.update", pluginId, idempotencyKey: "k" } as const;
    return (
      (await plugins().update({ owner }, command)) ?? (await updater.update({ owner }, command))
    );
  };
  await expect(update("app_crm")).rejects.toThrow(forIT("crm"));
  await updater.idle();
  expect(states()).toMatchObject([{ state: "installed", detail: "Unexpected token" }]);
  home.plugins.push({ ...installed("mail", "older") });
  await expect(update("app_mail")).rejects.toThrow("Unexpected token");
  publisher.install.mockResolvedValue({ pluginId: "app_draft", ...compile });
  expect(await install("mail")).toMatchObject({ message: "Unexpected token" });
});

it("says what a plugin waits for, in the company's words and codes", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.listed = false;
  const plugins = {
    crm: { required: true, accounts: { crm: { token: "crm-key" }, mail: { token: "mail-key" } } },
    cal: { catalog: "google-calendar", required: true },
    wiki: { mcp: "https://wiki.acme.com", required: true },
    docs: { mcp: "https://docs.acme.com", required: true },
  };
  const answers: Record<string, { reason: string; message: string }> = {
    wiki: { reason: "plugin-unreachable", message: "Could not reach this MCP server." },
    docs: { reason: "plugin-engine", message: "This MCP server needs an API key." },
  };
  const install = publisher.install.getMockImplementation()!;
  publisher.install.mockImplementation(async (context, command, taken) => {
    const answer = answers[taken!.id];
    if (answer) throw new OpensteerError({ code: "conflict", ...answer });
    return install(context, command, taken);
  });
  give(company.company, { plugins }, { crm: "one" }, { "mail-key": "m" });
  const updater = open();
  // It is tried again by itself.
  expect(await wake(updater)).toBeLessThanOrEqual(5_000);
  const states = () =>
    Object.fromEntries(
      company.report.mock.lastCall![1].map(({ key, state, code, problem, detail }) => [
        key,
        [state, code, problem, ...(detail ? [detail] : [])],
      ]),
    );
  expect(states()).toEqual({
    crm: [
      "waiting",
      "plugin-secret-missing",
      "Acme hasn't sent the secret it signs in with: crm-key.",
    ],
    cal: [
      "waiting",
      "plugin-catalog-unavailable",
      "Opensteer can't reach its plugin catalog right now. It tries again by itself.",
    ],
    wiki: [
      "waiting",
      "plugin-unreachable",
      "Opensteer can't reach its server right now. It tries again by itself.",
    ],
    docs: ["waiting", "plugin-invalid", forIT("docs"), "This MCP server needs an API key."],
  });
  // What has come is given meanwhile.
  expect(company.provideAccounts.mock.lastCall).toEqual(["app_crm", { mail: { token: "m" } }]);

  home.listed = true;
  company.provideAccounts.mockResolvedValue({ problem: "crm" });
  publisher.install.mockImplementation(install);
  give(company.company, { plugins }, { crm: "one" }, { "mail-key": "m", "crm-key": "c" });
  await wake(updater);
  await wake(updater);
  expect(states()).toEqual({
    crm: [
      "error",
      "plugin-invalid",
      forIT("crm"),
      "It asks for no account “crm” with these fields.",
    ],
    cal: [
      "error",
      "plugin-not-in-catalog",
      "Opensteer's catalog has no plugin called “google-calendar”.",
    ],
    wiki: ["installed", undefined, undefined],
    docs: ["installed", undefined, undefined],
  });
  // Asked once: it would answer the same until the plugin or the rules change.
  expect(company.provideAccounts).toHaveBeenCalledTimes(2);
});

it("removes what the company gives no more, and only empties what was the person's before", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("mail", release("mail", "one"));
  home.plugins.push({
    ...installed("mail"),
    source: {
      ...(installed("mail").source as Extract<InstalledSource, { origin: "catalog" }>),
      company: { key: "mail", own: true },
      provided: "digest",
    },
  });
  give(company.company, { plugins: { crm: { required: true } } }, { crm: "one" });
  const updater = open();
  await wake(updater);
  expect(company.provideAccounts.mock.calls).toEqual([["app_mail", {}]]);
  expect(home.plugins.map(({ id }) => id)).toEqual(["app_mail", "app_crm"]);
  expect(home.plugins[0]!.source).not.toHaveProperty("provided");

  give(company.company, null);
  await wake(updater);
  expect(publisher.remove.mock.calls).toEqual([
    [
      {
        owner,
        signal: expect.any(AbortSignal),
        company: true,
        readmit: expect.any(Function),
      },
      { type: "plugins.remove", pluginId: "app_crm", idempotencyKey: expect.any(String) },
    ],
  ]);
  expect(company.report).toHaveBeenLastCalledWith(company.company.current, []);
  expect(home.plugins.map(({ id }) => id)).toEqual(["app_mail"]);
});

it("leaves its plugins as they are while the Home is copied for a move, and goes on after", async (test) => {
  const { home, company, reads, open, wake } = await setup(test);
  const moving = homeMovingRefusal(undefined);
  const crm = { required: true, accounts: { crm: { token: "crm-key" } } };
  give(company.company, { plugins: { crm } }, { crm: "one" }, { "crm-key": "a" });
  const updater = open();
  await wake(updater);
  const before = structuredClone(home.plugins);
  expect(before[0]!.source).toHaveProperty("provided");

  // The change of hands is refused, or the accounts are: neither is a mistake to tell of.
  give(company.company, { plugins: { crm } }, { crm: "one" }, { "crm-key": "b" });
  reads.followCompany.mockRejectedValueOnce(moving);
  await wake(updater);
  expect(company.provideAccounts).toHaveBeenCalledOnce();
  company.provideAccounts.mockRejectedValueOnce(moving);
  await wake(updater);
  expect(home.plugins).toEqual(before);
  expect(home.errors).toEqual([]);

  await wake(updater);
  expect(company.provideAccounts.mock.lastCall).toEqual(["app_crm", { crm: { token: "b" } }]);
  expect(home.plugins).not.toEqual(before);
});

it.for([
  ["gives it again", false],
  ["is suspended", true],
] as const)(
  "takes back no plugin that waited behind other work while the company %s",
  async ([, suspended], test) => {
    const { home, publisher, company, open, change, plugins } = await setup(test);
    home.releases.set("mail", release("mail", "one"));
    home.plugins.push({
      ...installed("mail"),
      source: {
        ...(installed("mail").source as Extract<InstalledSource, { origin: "catalog" }>),
        company: { key: "mail", own: true },
      },
    });
    const crm = { required: true };
    const mail = { catalog: "mail", accounts: { mail: { token: "mail-key" } } };
    const files = { crm: "one" };
    const secrets = { "mail-key": "s3cret" };
    const updater = open();
    await change(updater, { plugins: { crm, mail } }, files, secrets);
    const before = structuredClone(home.plugins);
    expect(before.map(({ id }) => id)).toEqual(["app_mail", "app_crm"]);
    company.provideAccounts.mockClear();
    const turns = vi.spyOn(home.changes, "run");
    for (const [id, rest] of [
      ["app_crm", { mail }],
      ["app_mail", { crm }],
    ] as const) {
      const other = Promise.withResolvers<void>();
      const work = home.changes.run(id, () => other.promise);
      turns.mockClear();
      give(company.company, { plugins: rest }, id === "app_crm" ? {} : files, secrets);
      plugins().changed();
      await vi.waitFor(() => expect(turns).toHaveBeenCalledWith(id, expect.any(Function)));
      give(company.company, { plugins: { crm, mail } }, files, secrets, suspended);
      plugins().changed();
      other.resolve();
      await work;
      await updater.idle();
      expect(home.plugins).toEqual(before);
    }
    expect(publisher.remove).not.toHaveBeenCalled();
    expect(company.provideAccounts).not.toHaveBeenCalled();
    expect(home.errors).toEqual([]);
  },
);

it("brings nothing over a plugin that became the person's again while that waited", async (test) => {
  const { home, publisher, company, open, plugins } = await setup(test);
  home.releases.set("mail", release("mail", "two"));
  home.plugins.push(installed("mail"));
  const other = Promise.withResolvers<void>();
  const work = home.changes.run("app_mail", () => other.promise);
  const turns = vi.spyOn(home.changes, "run");
  const updater = open();
  give(company.company, { plugins: { mail: { catalog: "mail" } } });
  plugins().changed();
  await vi.waitFor(() => expect(turns).toHaveBeenCalled());
  // The person keeps the version they have here, so only the company would bring another.
  home.plugins[0]!.activeVersion = 2;
  give(company.company, {});
  plugins().changed();
  other.resolve();
  await work;
  await updater.idle();
  expect(publisher.update).not.toHaveBeenCalled();
});

it("leaves everything as it is while the company is suspended, also from the start", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("suggestions", release("suggestions", "one", { default: true }));
  home.defaults.suggestions = "app_suggestions";
  const plugins = {
    crm: { required: true, name: "CRM", accounts: { crm: { token: "crm-key" } } },
    wiki: { mcp: "https://wiki.acme.com" },
  };
  const secrets = { "crm-key": "s3cret" };
  give(company.company, { plugins }, { crm: "one" }, secrets);
  const updater = open();
  await wake(updater);
  const before = structuredClone(home.plugins);
  const calls = () =>
    [publisher.install, publisher.update, publisher.remove, company.provideAccounts].map(
      ({ mock }) => mock.calls.length,
    );
  const done = calls();

  // The last good rules name less than is here, and more: neither is acted on.
  const { crm } = plugins;
  const more = { wiki: { ...plugins.wiki, required: true } };
  give(company.company, { plugins: { crm, ...more } }, { crm: "two" }, {}, true);
  await wake(updater);
  expect(company.ended).toHaveBeenLastCalledWith(owner, "app_crm");
  expect(company.report).toHaveBeenLastCalledWith(company.company.current, [
    { key: "crm", id: "app_crm", name: "CRM", required: true, state: "waiting" },
    { key: "wiki", name: "wiki", required: true, state: "waiting" },
  ]);
  // A Home that started like this knows no rules at all, so not whether a default is the company's.
  await updater.close();
  delete home.defaults.suggestions;
  give(company.company, null, {}, {}, true);
  const again = open();
  await wake(again);
  expect(company.report).toHaveBeenLastCalledWith(company.company.current, []);
  expect(calls()).toEqual(done);
  expect(home.plugins).toEqual(before);

  // Right again, all of it goes on with nothing to do.
  home.defaults.suggestions = "app_suggestions";
  give(company.company, { plugins }, { crm: "one" }, secrets);
  await wake(again);
  expect(calls()).toEqual(done);
  expect(home.plugins).toEqual(before);
});

it("still takes back what a company that ended gave, and installs nothing, while the gate is closed", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("suggestions", release("suggestions", "one", { default: true }));
  give(company.company, { plugins: { crm: { required: true } } }, { crm: "one" });
  const updater = open();
  await wake(updater);
  expect(home.plugins.map(({ id }) => id).sort()).toEqual(["app_crm", "app_suggestions"]);
  home.defaults = {};
  home.plugins = home.plugins.filter(({ id }) => id === "app_crm");
  publisher.install.mockClear();

  give(company.company, null, {}, {}, false, "Acme ended this computer's access.");
  // What could not be taken back is tried again, although nothing else is to be done here.
  company.report.mockClear();
  publisher.remove.mockRejectedValueOnce(new Error("offline"));
  expect(await wake(updater)).toBeLessThanOrEqual(5_000);
  // An empty report says that nothing is left, and with it the last trace of the company goes.
  expect(company.report).not.toHaveBeenCalled();
  await wake(updater);
  expect(home.plugins).toEqual([]);
  expect(publisher.install).not.toHaveBeenCalled();
  expect(company.report).toHaveBeenLastCalledWith(company.company.current, []);
});

it("makes one the person changed the company's with the company's version of it", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("mail", release("mail", "one"));
  home.plugins.push({ ...installed("mail"), activeVersion: 2 });
  give(company.company, { plugins: { post: { catalog: "mail" } } });
  await wake(open());
  expect(publisher.install).not.toHaveBeenCalled();
  expect(publisher.update).toHaveBeenCalledTimes(1);
  expect(home.plugins).toMatchObject([
    { id: "app_mail", activeVersion: 3, source: { company: { key: "post", own: true } } },
  ]);
});

it("installs and updates nothing of the person's where only the company's may be", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("suggestions", release("suggestions", "one", { default: true }));
  home.releases.set("mail", release("mail", "two"));
  home.plugins.push(installed("mail"));
  give(company.company, { limits: { companyOnly: ["plugins"] } });
  const updater = open();
  await wake(updater);
  expect(publisher.install).not.toHaveBeenCalled();
  expect(publisher.update).not.toHaveBeenCalled();
  // Lifted, everything goes on from where it was.
  give(company.company, {});
  await wake(updater);
  expect(home.defaults).toEqual({ suggestions: "app_suggestions" });
  expect(home.plugins[0]).toMatchObject({ activeVersion: 2 });
});

it("installs no second copy of a default the company gives", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("suggestions", release("suggestions", "one", { default: true }));
  give(company.company, { plugins: { tips: { catalog: "suggestions", required: true } } });
  await wake(open());
  expect(publisher.install).toHaveBeenCalledTimes(1);
  expect(publisher.install.mock.lastCall![2]?.company).toEqual({ key: "tips", required: true });
  expect(home.defaults).toEqual({});
});

it("puts a Mac app the company requires on every Mac, also one that joins later", async (test) => {
  const { home, publisher, company, open, wake } = await setup(test);
  home.releases.set("apple-calendar", release("apple-calendar", "one", { platforms: ["macos"] }));
  give(company.company, { plugins: { cal: { catalog: "apple-calendar", required: true } } });
  const updater = open();
  await wake(updater);
  const waiting = {
    key: "cal",
    state: "waiting",
    code: "plugin-needs-computer",
    problem: "It runs on a Mac, and none is connected to this Opensteer yet.",
  };
  expect(company.report.mock.lastCall![1]).toMatchObject([waiting]);
  home.computers.push(mac("studio"));
  await wake(updater);
  home.placed.set("app_apple-calendar", { installations: [{ deviceId: "dev_studio" }] });
  home.computers.push(mac("laptop"));
  await wake(updater);
  expect(publisher.install.mock.calls.map(([, { deviceId }]) => deviceId)).toEqual([
    "dev_studio",
    "dev_laptop",
  ]);
  expect(company.report.mock.lastCall![1]).toMatchObject([{ key: "cal", state: "installed" }]);
  // Both Macs gone again: it is still here, and waits for the next one.
  home.computers.length = 0;
  home.placed.set("app_apple-calendar", { installations: [] });
  await wake(updater);
  expect(company.report.mock.lastCall![1]).toMatchObject([
    { ...waiting, id: "app_apple-calendar" },
  ]);
});
