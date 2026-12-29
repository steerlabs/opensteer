import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpensteerError, type DeviceId, type RunnerId, type UserId } from "@opensteer/core";
import { pluginServersUpdateReason } from "@opensteer/protocol";
import { expect, it, vi, type TestContext } from "vitest";
import type { CatalogRelease } from "./plugin-catalog.js";
import type { PluginComputer } from "./plugin-computers.js";
import { PluginUpdater, type PluginUpdaterOptions } from "./plugin-updater.js";

const owner = "usr_owner" as UserId;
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
  activeVersion: number;
  source: { origin: "catalog"; id: string; installed: { version: number; digest: string } };
}
const installed = (id: string, digest = "one", version = 1): Installed => ({
  id: `app_${id}`,
  activeVersion: version,
  source: { origin: "catalog", id, installed: { version, digest } },
});

/** An updater over a Home in memory, whose publisher does what a real one's commit does. */
async function setup(test: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "plugin-updater-"));
  test.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  let now = 1_000_000;
  let timer: { at: number; run: () => void } | undefined;
  const home = {
    plugins: [] as Installed[],
    defaults: {} as Record<string, string | null>,
    releases: new Map<string, CatalogRelease>(),
    computers: [] as (PluginComputer & { had: string[] })[],
    working: new Set<string>(),
    /** What a plugin for a computer runs there, by plugin. */
    placed: new Map<string, object>(),
    /** The computers that are not connected. */
    offline: new Set<string>(),
    errors: [] as unknown[],
  };
  const publisher = {
    install: vi.fn<PluginUpdaterOptions["publisher"]["install"]>(
      async (_context, command, taken) => {
        const { id, digest } = taken!;
        const pluginId = `app_${id}`;
        if (!home.plugins.some((plugin) => plugin.id === pluginId))
          home.plugins.push(installed(id, digest));
        home.defaults[id] = pluginId;
        home.computers.find(({ deviceId }) => deviceId === command.deviceId)?.had.push(id);
        return { pluginId, version: 1, status: "installed" };
      },
    ),
    update: vi.fn<PluginUpdaterOptions["publisher"]["update"]>(
      async (_context, command, { digest }) => {
        const plugin = home.plugins.find(({ id }) => id === command.pluginId)!;
        const version = plugin.activeVersion + 1;
        plugin.activeVersion = version;
        plugin.source.installed = { version, digest };
        return { version };
      },
    ),
  };
  const refresh = vi.fn(async () => {});
  const stopping = new AbortController();
  const changed = vi.fn();
  const reconcile = vi.fn<PluginUpdaterOptions["server"]["reconcile"]>(async () => true);
  const fromCatalog = vi.fn(async () => structuredClone(home.plugins));
  const get = vi.fn(async (_owner: UserId, id: string) => {
    const plugin = home.plugins.find((candidate) => candidate.id === id);
    return plugin && { ...structuredClone(plugin), installations: [], ...home.placed.get(id) };
  });
  const open = (releaseVersion = "1.0.0") => {
    const updater = new PluginUpdater({
      stopping: stopping.signal,
      catalog: {
        refresh,
        newest: async () => (id) => home.releases.get(id),
        newestOf: async () => (source) => home.releases.get(source.id),
        defaults: () => [...home.releases.values()].filter((entry) => entry.default),
      },
      plugins: {
        defaultPluginSettings: async () => ({
          ownerId: owner,
          defaultPlugins: { ...home.defaults },
        }),
        fromCatalog,
        get: get as never,
      },
      publisher,
      server: {
        reconcile,
        online: (runnerId) => !home.offline.has(runnerId),
      },
      computers: async () => home.computers,
      working: async (id) => home.working.has(id),
      serialize: (_id, work) => work(),
      changed,
      directory,
      releaseVersion,
      clock: {
        now: () => now,
        schedule: (run, delay) => {
          timer = { at: now + delay, run };
          return () => (timer = undefined);
        },
      },
      onError: (error) => home.errors.push(error),
    });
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
  const state = async (updater: PluginUpdater, { id, activeVersion, source }: Installed) =>
    (await updater.standing())({ id, version: activeVersion, upstream: source })?.update;
  return {
    home,
    publisher,
    refresh,
    stopping,
    changed,
    reconcile,
    fromCatalog,
    get,
    open,
    pass,
    wake,
    state,
  };
}

const mac = (name: string) => ({
  deviceId: `dev_${name}` as DeviceId,
  runnerId: `run_${name}` as RunnerId,
  name,
  had: [] as string[],
});

it("does not install a cached update or report an outage when Home cancels its catalog check", async (test) => {
  const { home, publisher, refresh, open, wake, stopping } = await setup(test);
  home.releases.set("mail", release("mail", "new"));
  home.plugins.push(installed("mail"));
  refresh.mockImplementationOnce(async () => {
    stopping.abort();
    throw stopping.signal.reason;
  });
  await wake(open());
  expect(home.errors).toEqual([]);
  expect(publisher.update).not.toHaveBeenCalled();
});

it("asks the catalog at boot, when work may start and about every six hours, and touches nothing current", async (test) => {
  const { home, publisher, refresh, open, pass, wake } = await setup(test);
  home.releases.set("mail", release("mail", "one"));
  home.plugins.push(installed("mail"));
  const updater = open();
  await wake(updater);
  // A computer that connects meanwhile asks nothing.
  await wake(updater);
  await pass(updater, 4.5 * hour - 1);
  expect(refresh).toHaveBeenCalledTimes(1);
  await pass(updater, 3 * hour + 1);
  expect(refresh).toHaveBeenCalledTimes(2);
  updater.check();
  await updater.idle();
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(publisher.update).not.toHaveBeenCalled();
});

it("updates every plugin nobody changed, and leaves an edit and a rollback for the person", async (test) => {
  const { home, publisher, open, wake } = await setup(test);
  for (const id of ["edited", "mail", "rolled"]) home.releases.set(id, release(id, "two"));
  // One that runs on a Mac, and is on none now.
  home.releases.set("notes", release("notes", "two", { platforms: ["macos"] }));
  home.plugins.push(
    { ...installed("edited"), activeVersion: 2 },
    installed("mail"),
    { ...installed("rolled", "one", 3), activeVersion: 2 },
    installed("delisted"),
    installed("notes"),
  );
  const updater = open();
  await wake(updater);
  expect(publisher.update.mock.calls).toEqual([
    [
      { owner, signal: expect.any(AbortSignal) },
      { type: "plugins.update", pluginId: "app_mail", idempotencyKey: "update:app_mail:1:two" },
      home.releases.get("mail"),
      true,
    ],
  ]);
  const standing = await updater.standing();
  const states = () =>
    home.plugins.map(
      ({ id, activeVersion, source }) =>
        standing({ id, version: activeVersion, upstream: source })?.update,
    );
  expect(states()).toEqual(["available", "current", "available", undefined, "current"]);
  expect(standing({ id: "app_own", version: 1, upstream: null })).toBeUndefined();

  // An edit of the newest release has nothing to take; a step back from it does.
  home.plugins[0]!.source.installed.digest = "two";
  home.plugins[2]!.source.installed.digest = "two";
  expect(states()).toEqual(["current", "current", "available", undefined, "current"]);

  // The person takes it, through the same publisher, and updates go on from there.
  home.plugins[0]!.source.installed.digest = "one";
  const command = { type: "plugins.update", pluginId: "app_edited", idempotencyKey: "k" } as const;
  expect(await updater.update({ owner }, command)).toEqual({ version: 3 });
  expect(publisher.update).toHaveBeenLastCalledWith(
    { owner },
    command,
    home.releases.get("edited"),
    false,
  );
  home.releases.set("edited", release("edited", "three"));
  await wake(updater);
  expect(home.plugins[0]).toMatchObject({ activeVersion: 4 });
  // Nothing newer is no new version, and a plugin of nobody's catalog has no update.
  expect(await updater.update({ owner }, command)).toEqual({ version: 4 });
  await expect(updater.update({ owner }, { ...command, pluginId: "app_delisted" })).rejects.toThrow(
    "no longer lists",
  );
  await expect(updater.update({ owner }, { ...command, pluginId: "app_own" })).rejects.toThrow(
    "does not update",
  );
});

it("updates each of two copies a Home has from before, under a key of its own", async (test) => {
  const { home, publisher, open, wake } = await setup(test);
  home.releases.set("mail", release("mail", "two"));
  home.plugins.push(installed("mail"), { ...installed("mail"), id: "app_mail2" });
  // A key answers one command: a second plugin under it would be refused for good.
  const keys = new Map<string, string>();
  const update = publisher.update.getMockImplementation()!;
  publisher.update.mockImplementation(async (context, command, taken, automatic) => {
    if ((keys.get(command.idempotencyKey) ?? command.pluginId) !== command.pluginId)
      throw new OpensteerError({ code: "conflict", message: "Another command's key" });
    keys.set(command.idempotencyKey, command.pluginId);
    return update(context, command, taken, automatic);
  });
  await wake(open());
  expect(home.plugins.map(({ activeVersion }) => activeVersion)).toEqual([2, 2]);
  expect(home.errors).toEqual([]);
});

it("never puts a lower build of a Mac app in by itself, and still does when the person asks", async (test) => {
  const { home, publisher, open, wake } = await setup(test);
  const server = (build: number) => ({ server: { kind: "app", launch: { build } } });
  const offer = (digest: string, build: number) =>
    home.releases.set(
      "calendar",
      release("calendar", digest, {
        platforms: ["macos"],
        document: vi.fn(async () => server(build) as never),
      }),
    );
  home.plugins.push(installed("calendar"));
  home.placed.set("app_calendar", { installations: [{}], version: server(5) });
  const updater = open();
  offer("older", 4);
  await wake(updater);
  await wake(updater);
  expect(publisher.update).not.toHaveBeenCalled();
  // It is looked at once, and leaves nothing for the person to do.
  expect(home.releases.get("calendar")!.document).toHaveBeenCalledTimes(1);
  const state = (await updater.standing())({
    id: "app_calendar",
    version: 1,
    upstream: home.plugins[0]!.source,
  });
  expect(state?.update).toBe("current");

  // A bad version is withdrawn by the good code under a higher build.
  offer("corrected", 6);
  await wake(updater);
  expect(publisher.update).toHaveBeenCalledTimes(1);
  home.placed.set("app_calendar", { installations: [{}], version: server(6) });

  // The person may still take the one the catalog has.
  offer("older", 4);
  await wake(updater);
  expect(publisher.update).toHaveBeenCalledTimes(1);
  await updater.update(
    { owner },
    { type: "plugins.update", pluginId: "app_calendar", idempotencyKey: "k" },
  );
  expect(publisher.update).toHaveBeenCalledTimes(2);
});

it("reads the list once, and only a plugin that has a new release again before it updates it", async (test) => {
  const { home, publisher, reconcile, fromCatalog, get, open, wake } = await setup(test);
  for (const id of ["calendar", "contacts", "mail", "notes"]) {
    home.releases.set(id, release(id, "one"));
    home.plugins.push(installed(id));
  }
  home.computers.push(mac("studio"), mac("laptop"), mac("asleep"));
  home.offline.add("run_asleep");
  const changed = { notes: release("notes", "two"), mail: release("mail", "two") };
  for (const [id, next] of Object.entries(changed)) home.releases.set(id, next);
  // Somebody edits one of them after the list was read, and before its turn.
  publisher.update.mockImplementationOnce(async () => {
    home.plugins.find(({ id }) => id === "app_notes")!.activeVersion = 2;
    return { version: 2 };
  });
  await wake(open());
  expect(fromCatalog).toHaveBeenCalledTimes(1);
  expect(get.mock.calls.map(([, id]) => id)).toEqual(["app_mail", "app_notes"]);
  expect(publisher.update.mock.calls.map(([, { pluginId }]) => pluginId)).toEqual(["app_mail"]);
  // Four plugins on two connected Macs are two computers to ask, each once.
  expect(reconcile.mock.calls).toEqual([["run_studio"], ["run_laptop"]]);
});

it("waits while work of a plugin is open, and goes on with the others", async (test) => {
  const { home, publisher, open, pass, wake } = await setup(test);
  for (const id of ["busy", "mail"]) {
    home.releases.set(id, release(id, "two"));
    home.plugins.push(installed(id));
  }
  home.working.add("app_busy");
  const updater = open();
  await wake(updater);
  home.working.clear();
  await pass(updater, hour / 4 - 1);
  expect(home.plugins.map(({ activeVersion }) => activeVersion)).toEqual([1, 2]);
  await pass(updater, 1);
  expect(home.plugins.map(({ activeVersion }) => activeVersion)).toEqual([2, 2]);
  expect(publisher.update).toHaveBeenCalledTimes(2);
});

it("builds a document that does not build once for each Host release, across restarts", async (test) => {
  const { home, publisher, open, pass, wake } = await setup(test);
  home.releases.set("mail", release("mail", "bad"));
  home.plugins.push(installed("mail"));
  const broken = { status: "build-error", error: { stage: "compile", message: "no" } } as const;
  publisher.update.mockResolvedValue(broken);
  const first = open();
  await wake(first);
  await wake(first);
  await first.close();
  await wake(open());
  expect(publisher.update).toHaveBeenCalledTimes(1);
  expect(home.errors).toHaveLength(1);
  // It keeps working, and its page says that the newest one could not be installed.
  const state = (await first.standing())({
    id: "app_mail",
    version: 1,
    upstream: home.plugins[0]!.source,
  });
  expect(state?.update).toBe("failed");

  // A newer Host, or a newer document, is worth another try.
  await wake(open("1.0.1"));
  expect(publisher.update).toHaveBeenCalledTimes(2);
  home.releases.set("mail", release("mail", "good"));

  // A package that could not be fetched says nothing about the document.
  publisher.update.mockResolvedValueOnce({
    status: "build-error",
    error: { stage: "dependencies", message: "offline" },
  });
  const updater = open("1.0.1");
  const next = await wake(updater);
  expect(next).toBeLessThanOrEqual(5_000);
  publisher.update.mockResolvedValueOnce({ version: 2 });
  await pass(updater, next!);
  expect(publisher.update).toHaveBeenCalledTimes(4);

  // Nor is a default the Host carries, before it is a plugin.
  home.releases.set("suggestions", release("suggestions", "bad", { default: true }));
  publisher.install.mockResolvedValue({ pluginId: "app_draft", ...broken });
  await wake(updater);
  await wake(updater);
  expect(publisher.install).toHaveBeenCalledTimes(1);
});

it("has the computers look again as often as the catalog, and says a release failed until a later one is in", async (test) => {
  const { home, publisher, reconcile, open, pass, wake, state } = await setup(test);
  home.computers.push(mac("studio"));
  const calendar = installed("calendar", "one", 2);
  home.plugins.push(calendar);
  home.releases.set("calendar", release("calendar", "one"));
  const updater = open();
  await wake(updater);
  expect(await state(updater, calendar)).toBe("current");
  // The computers are asked again as often as the catalog, not by whatever wakes it between.
  expect(reconcile.mock.calls).toEqual([["run_studio"]]);
  await wake(updater);
  expect(reconcile).toHaveBeenCalledTimes(1);
  await pass(updater, 7.5 * hour);
  expect(reconcile).toHaveBeenCalledTimes(2);

  // The next release installs by itself.
  home.releases.set("calendar", release("calendar", "two"));
  await wake(updater);
  expect(calendar.activeVersion).toBe(3);
  expect(await state(updater, calendar)).toBe("current");

  const broken = { status: "build-error", error: { stage: "build", message: "no" } } as const;
  publisher.update.mockResolvedValueOnce(broken);
  home.releases.set("calendar", release("calendar", "three"));
  await wake(updater);
  expect(calendar.activeVersion).toBe(3);
  expect(await state(updater, calendar)).toBe("failed");
  home.releases.set("calendar", release("calendar", "four"));
  await wake(updater);
  expect(calendar.activeVersion).toBe(4);
  expect(await state(updater, calendar)).toBe("current");
  // Gone back to by the person, it waits for them.
  calendar.activeVersion = 2;
  expect(await state(updater, calendar)).toBe("available");
});

it("keeps the version whose account would need a new sign-in, until the person updates", async (test) => {
  const { home, publisher, changed, open, wake } = await setup(test);
  home.releases.set("mail", release("mail", "two"));
  home.plugins.push(installed("mail"));
  publisher.update.mockResolvedValueOnce({ status: "needs-sign-in" });
  await wake(open());
  expect(changed).toHaveBeenCalledWith(owner, "app_mail");
  const updater = open("1.0.1");
  await wake(updater);
  expect(publisher.update).toHaveBeenCalledTimes(1);
  const state = async () =>
    (await updater.standing())({
      id: "app_mail",
      version: home.plugins[0]!.activeVersion,
      upstream: home.plugins[0]!.source,
    })?.update;
  expect(await state()).toBe("sign-in");
  await updater.update(
    { owner },
    { type: "plugins.update", pluginId: "app_mail", idempotencyKey: "k" },
  );
  expect(await state()).toBe("current");
});

it("forgets what held each of two plugins that the person updates at once", async (test) => {
  const { home, publisher, open, wake, state } = await setup(test);
  for (const id of ["mail", "notes"]) {
    home.releases.set(id, release(id, "two"));
    home.plugins.push(installed(id));
  }
  const updater = open();
  publisher.update
    .mockResolvedValueOnce({ status: "needs-sign-in" })
    .mockResolvedValueOnce({ status: "needs-sign-in" });
  await wake(updater);
  const states = async (from: PluginUpdater) =>
    await Promise.all(home.plugins.map((plugin) => state(from, plugin)));
  expect(await states(updater)).toEqual(["sign-in", "sign-in"]);
  await Promise.all(
    home.plugins.map(({ id }) =>
      updater.update({ owner }, { type: "plugins.update", pluginId: id, idempotencyKey: id }),
    ),
  );
  expect(await states(updater)).toEqual(["current", "current"]);
  // After a restart too.
  expect(await states(open())).toEqual(["current", "current"]);
});

it("backs off while the catalog cannot be read, and still installs what the Host carries", async (test) => {
  const { home, publisher, refresh, open, wake } = await setup(test);
  refresh.mockRejectedValue(new Error("offline"));
  home.releases.set("suggestions", release("suggestions", "one", { default: true }));
  const updater = open();
  expect(await wake(updater)).toBeLessThanOrEqual(5_000);
  expect(home.defaults).toEqual({ suggestions: "app_suggestions" });
  // It does not wait for the catalog's answer either, which can take half a minute.
  expect(publisher.install.mock.invocationCallOrder[0]).toBeLessThan(
    refresh.mock.invocationCallOrder[0]!,
  );
  await wake(updater);
  expect(publisher.install).toHaveBeenCalledTimes(1);
  // An update the person asks for from a plugin the catalog lists says why it cannot.
  home.plugins.push(installed("mail"));
  await expect(
    updater.update(
      { owner },
      { type: "plugins.update", pluginId: "app_mail", idempotencyKey: "k" },
    ),
  ).rejects.toMatchObject({ reason: "plugin-catalog-unavailable" });
});

it("installs each default once for the Home and once for each Mac, never one the person removed", async (test) => {
  const { home, publisher, open, wake } = await setup(test);
  home.releases.set("suggestions", release("suggestions", "one", { default: true }));
  home.releases.set(
    "apple-calendar",
    release("apple-calendar", "one", { default: true, platforms: ["macos"] }),
  );
  const updater = open();
  await wake(updater);
  // No Mac yet: nothing to put it on.
  expect(home.defaults).toEqual({ suggestions: "app_suggestions" });
  home.computers.push(mac("studio"), mac("laptop"));
  await wake(updater);
  const devices = () =>
    publisher.install.mock.calls.flatMap(([, { deviceId }]) => (deviceId ? [deviceId] : []));
  expect(devices()).toEqual(["dev_studio", "dev_laptop"]);
  // Taken off one Mac, it stays off it; another that joins gets it.
  home.computers.push(mac("mini"));
  await wake(updater);
  expect(devices()).toEqual(["dev_studio", "dev_laptop", "dev_mini"]);
  // One the person had before every Home got it is that plugin.
  home.plugins.push(installed("notes"));
  home.releases.set("notes", release("notes", "one", { default: true }));
  await wake(updater);
  expect(publisher.install).toHaveBeenCalledTimes(4);
  home.releases.delete("notes");
  // Removed, neither comes back, on a new Mac or any other.
  home.plugins = [];
  home.defaults = { suggestions: null, "apple-calendar": null };
  home.computers.push(mac("new"));
  await wake(updater);
  expect(publisher.install).toHaveBeenCalledTimes(4);
});

it("tries again later when the engine or another change is in the way, and reports the rest", async (test) => {
  const { home, publisher, open, wake } = await setup(test);
  home.releases.set("mail", release("mail", "two"));
  home.plugins.push(installed("mail"));
  const refusal = (reason: string) =>
    new OpensteerError({ code: "conflict", reason, message: "Not now" });
  publisher.update
    .mockRejectedValueOnce(refusal("plugin-engine-unavailable"))
    .mockRejectedValueOnce(refusal("other"));
  const updater = open();
  expect(await wake(updater)).toBeLessThanOrEqual(5_000);
  expect(home.errors).toEqual([]);
  expect(await wake(updater)).toBeLessThanOrEqual(5_000);
  expect(home.errors).toEqual([expect.objectContaining({ cause: expect.any(OpensteerError) })]);
  await wake(updater);
  expect(home.plugins[0]!.activeVersion).toBe(2);
});

it("still installs standard plugins on later Macs when an older Mac refuses", async (test) => {
  const { home, publisher, open, pass, wake } = await setup(test);
  home.releases.set(
    "apple-calendar",
    release("apple-calendar", "one", { default: true, platforms: ["macos"] }),
  );
  const attic = mac("attic");
  const studio = mac("studio");
  home.computers.push(attic, studio);
  const install = publisher.install.getMockImplementation()!;
  publisher.install.mockImplementation(async (context, command, taken) => {
    if (command.deviceId === attic.deviceId)
      throw new OpensteerError({ code: "conflict", message: pluginServersUpdateReason });
    return install(context, command, taken);
  });
  const updater = open();
  const retryIn = await wake(updater);
  expect(studio.had).toEqual(["apple-calendar"]);
  expect(attic.had).toEqual([]);
  expect(home.errors).toHaveLength(1);
  expect(home.errors[0]).toMatchObject({
    cause: expect.objectContaining({ message: pluginServersUpdateReason }),
  });
  expect(retryIn).not.toBeNull();
  expect(retryIn!).toBeLessThanOrEqual(5_000);

  publisher.install.mockImplementation(install);
  await pass(updater, retryIn!);
  expect(attic.had).toEqual(["apple-calendar"]);
  expect(studio.had).toEqual(["apple-calendar"]);
  expect(home.errors).toHaveLength(1);
});
