import {
  BrowserProfileIdSchema,
  DeviceIdSchema,
  RunnerIdSchema,
  TabSchema,
  createId,
  type Tab,
  type TabId,
} from "@opensteer/core";
import { afterEach, expect, test, vi } from "vitest";
import { MockHostClient, MockPersonalHost } from "../mock/index.js";
import { memoryCheckpointStorage } from "../test-support/memory-checkpoint-storage.js";
import { HttpHostClient, type HttpHostClientOptions } from "./host-session-client.js";
import {
  createPersonalStreamCache,
  personalCheckpointMaxBytes,
  type CheckpointQuietGate,
  type PersonalStreamCache,
} from "./personal-stream-cache.js";
import type { DeviceTabs, SavedDeviceTabs } from "./device-tabs.js";

/*
 * This device's own copy of the open tabs, over the mock Home and storage two launches share.
 *
 * What can go wrong:
 * - the list is not there with the viewer, or whatever waits for one finds none;
 * - what was done with no Home dies with the app;
 * - a copy outlives the sign-in it belongs to, or a write lands after a sign-out;
 * - a record this app cannot read stops the launch;
 * - one it cannot read yet, or a write that failed, is taken for done, and what it held is lost;
 * - every title change is a write.
 */

const runnerId = createId("runner");
const at = "2026-12-20T12:00:00.000Z";
const open: { dispose(): void }[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const each of open.splice(0)) each.dispose();
});

type Storage = ReturnType<typeof memoryCheckpointStorage>;

function phone(storage: Storage = memoryCheckpointStorage()) {
  const home = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  open.push(home);
  const { deploymentId } = home.client.getSnapshot();
  const launch = (
    reached: boolean,
    options: Partial<HttpHostClientOptions> = {},
    cache: PersonalStreamCache = createPersonalStreamCache(storage),
  ) => {
    const client = new HttpHostClient({
      baseUrl: "http://home",
      streamCache: cache,
      cacheDeploymentId: deploymentId!,
      savedStart: "immediate",
      savedTabs: { localRunnerId: () => runnerId },
      capabilities: [],
      fetch: reached
        ? home.fetch
        : async () => {
            throw new TypeError("Network request failed");
          },
      webSocketFactory: () => {
        if (!reached) throw new Error("Offline");
        return home.connect();
      },
      ...options,
    });
    open.push(client);
    return { cache, client, tabs: client.getSnapshot().tabs };
  };
  const record = () => {
    const entry = [...storage.values].find(([key]) => (JSON.parse(key) as string[])[4] === "tabs");
    return entry && (JSON.parse(entry[1].value) as { state: SavedDeviceTabs }).state;
  };
  /** A first launch that reached the Home, and was then killed. */
  const used = async (options?: Partial<HttpHostClientOptions>) => {
    const first = launch(true, options);
    await first.client.load();
    void [first.client.getSnapshot().browserProfiles, first.client.getSnapshot().machines];
    await vi.waitFor(() => {
      expect(first.tabs.complete).toBe(true);
      expect(first.client.getSnapshot().loadedResources).toContain("browser-profile");
      expect(first.client.getSnapshot().loadedResources).toContain("machine");
    });
    first.client.flushSavedState();
    await vi.waitFor(() => {
      expect(record()?.tabs.length).toBeGreaterThan(0);
      expect(storage.values.size).toBeGreaterThan(1);
    });
    const { ordered } = first.tabs.strip;
    first.client.dispose();
    return ordered.filter((id) => !guest(home.client.getSnapshot().tabs.get(id)!));
  };
  return { deploymentId: deploymentId!, home, launch, record, storage, used };
}

/** Everything under way that waits on no clock: the storage and the mock Home answer in turns. */
async function settle() {
  for (let turn = 0; turn < 10; turn++)
    await new Promise<void>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        resolve();
      };
      port2.postMessage(null);
    });
}

const states = (record: SavedDeviceTabs | undefined) =>
  record?.records.map(({ closed }) => (closed ? "closed" : "open"));
const guest = (tab: Tab) => tab.kind === "page" && !tab.profile;
const page = (tabId: string, extra: Partial<Tab> = {}): Tab =>
  TabSchema.parse({
    tabId,
    kind: "page",
    title: tabId,
    url: `https://${tabId}.example/`,
    computer: { computerId: runnerId, name: "Phone" },
    profile: { profileId: createId("browserProfile"), name: "Personal" },
    groupId: null,
    state: "open",
    openedBy: "person",
    usedBy: [],
    createdAt: at,
    updatedAt: at,
    ...extra,
  });

/** A page opened here, as `openOnPhone` notes it. */
const opened = (tabs: DeviceTabs, tab: Tab, afterTabId?: TabId) =>
  tabs.note(tab, {
    url: tab.url,
    title: tab.title,
    generation: 1,
    afterTabId,
  });

test("lists the last known tabs with the viewer, with no Home and before any socket", async () => {
  const f = phone();
  const ordered = await f.used();
  expect(ordered.length).toBeGreaterThan(3);
  const { client, tabs } = f.launch(false);
  let withViewer: readonly TabId[] | undefined;
  client.subscribe(() => {
    if (client.getSnapshot().user) withViewer ??= tabs.strip.ordered;
  });
  await client.initialSavedState;
  // Whatever waits for a viewer, as this phone's own browser does, finds their tabs at once.
  expect(withViewer).toEqual(ordered);
  expect(client.getSnapshot()).toMatchObject({ session: "authenticated", loadedResources: [] });
  expect(client.getSnapshot().connection).not.toBe("connected");
  expect(tabs.syncing).toBe(true);
  expect([...tabs.rows.values()].some(guest)).toBe(false);
  expect(tabs.deviceTabs!.records.size).toBe(0);
});

test("gives way to a Home that answers with another list", async () => {
  const f = phone();
  const [closed, first, ...rest] = await f.used();
  await f.home.client.closeTabs([closed!]);
  const added = await f.home.client.openTab({
    kind: "page",
    url: "https://added.example/",
    profileId: BrowserProfileIdSchema.parse(f.home.client.getSnapshot().browserProfiles[0]!.id),
  });
  const { client, tabs } = f.launch(true);
  const lists: string[] = [];
  tabs.subscribe(() => {
    const list = tabs.strip.ordered.join();
    if (list && lists.at(-1) !== list) lists.push(list);
  });
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  const answer = f.home.client.getSnapshot().tabs.strip.ordered;
  await vi.waitFor(() => expect(tabs.strip.ordered).toEqual(answer));
  expect(answer).toContain(added.tabId);
  expect(answer).not.toContain(closed);
  expect(lists[0]).toBe([closed, first, ...rest].join());
  // The saved list, what is left of it, and the Home's: no tab leaves and comes back.
  for (const id of new Set(lists.join().split(","))) {
    const shown = lists.map((list) => list.split(",").includes(id)).join();
    expect(shown).not.toMatch(/true.*false.*true/u);
  }
  // And the next launch shows that.
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.tabs.map(({ tabId }) => tabId)).toContain(added.tabId));
  expect(f.record()?.tabs.map(({ tabId }) => tabId)).not.toContain(closed);
});

test("keeps what is closed and opened with no Home, though the app never reached one", async () => {
  const f = phone();
  const [closed, ...rest] = await f.used();
  const away = f.launch(false);
  await away.client.initialSavedState;
  away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(closed!)!));
  const added = page("added");
  away.tabs.updateDeviceTabs((d) => opened(d, added));
  away.client.flushSavedState();
  await vi.waitFor(() => expect(states(f.record())).toEqual(["closed", "open"]));
  away.client.dispose();

  const again = f.launch(false);
  await again.client.initialSavedState;
  expect(again.tabs.strip.ordered).toEqual([...rest, added.tabId]);
  expect(again.tabs.get(added.tabId)).toEqual({ ...added, generation: 1 });
  again.client.dispose();

  // A Home that has heard of neither still lists the one and not the other: what was done holds.
  const reached = f.launch(true);
  await reached.client.load();
  await vi.waitFor(() => expect(reached.tabs.complete).toBe(true));
  expect(reached.tabs.get(closed!)).toBeUndefined();
  expect(reached.tabs.strip.ordered).toContain(added.tabId);
  expect([...reached.tabs.deviceTabs!.records.keys()]).toEqual([closed, added.tabId]);
});

test("a Home that answers before the disk keeps its list, and nothing done here is written over", async () => {
  const f = phone();
  const [closed] = await f.used();
  const away = f.launch(false);
  await away.client.initialSavedState;
  away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(closed!)!));
  const added = page("added");
  away.tabs.updateDeviceTabs((d) => opened(d, added));
  away.client.flushSavedState();
  await vi.waitFor(() => expect(states(f.record())).toEqual(["closed", "open"]));
  away.client.dispose();

  const cache = createPersonalStreamCache(f.storage);
  const disk = Promise.withResolvers<void>();
  const load = vi.fn<PersonalStreamCache["load"]>(async (scope) => {
    await disk.promise;
    return cache.load(scope);
  });
  const { client, tabs } = f.launch(true, {}, { ...cache, load });
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  expect(tabs.get(closed!)).toBeDefined();
  client.flushSavedState();
  await settle();
  expect(states(f.record())).toEqual(["closed", "open"]);
  disk.resolve();
  await vi.waitFor(() => expect(tabs.get(added.tabId)).toEqual({ ...added, generation: 1 }));
  expect(tabs.get(closed!)).toBeUndefined();
  expect(tabs.complete).toBe(true);
  client.flushSavedState();
  await settle();
  expect(f.record()?.records).toMatchObject([
    { closed: true, tab: { tabId: closed } },
    { closed: false, tab: added },
  ]);
});

test.each(["rows", "layout"] as const)(
  "keeps twelve tabs across a delayed disk read, flush and offline restart (%s first)",
  async (first) => {
    const f = phone();
    await f.used();
    const old = f.launch(false);
    await old.client.initialSavedState;
    const mac = { computerId: DeviceIdSchema.parse(createId("device")), name: "Mac" };
    const rows = Array.from({ length: 12 }, (_, i) => page("tab" + i, { computer: mac }));
    const ordered = rows.map(({ tabId }) => tabId);
    const revision = old.tabs.layout.revision + 1;
    old.tabs.replaceCurrent({
      tabs: rows,
      layout: { revision, items: ordered.map((tabId) => ({ kind: "tab", tabId })) },
      complete: true,
    });
    old.client.flushSavedState();
    await vi.waitFor(() => expect(f.record()?.tabs.map((tab) => tab.tabId)).toEqual(ordered));
    old.client.dispose();

    const disk = Promise.withResolvers<void>();
    const cache = createPersonalStreamCache(f.storage);
    const { client, tabs } = f.launch(
      false,
      {},
      {
        ...cache,
        load: async (scope) => {
          if (scope.scopeKey === "tabs") await disk.promise;
          return cache.load(scope);
        },
      },
    );
    const half = {
      rows: () => tabs.replaceRows([], true),
      layout: () => tabs.replaceLayout({ revision: revision + 1, items: [] }),
    };
    half[first]();
    disk.resolve();
    await client.initialSavedState;
    client.flushSavedState();
    await settle();
    expect(f.record()?.tabs.map((tab) => tab.tabId)).toEqual(ordered);
    client.dispose();
    const next = f.launch(false);
    await next.client.initialSavedState;
    expect(next.tabs.strip.ordered).toEqual(ordered);
  },
);

/** What was closed and opened with no Home, saved, and the app killed. */
async function changedAway(f: ReturnType<typeof phone>) {
  const [closed] = await f.used();
  const away = f.launch(false);
  await away.client.initialSavedState;
  away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(closed!)!));
  const added = page("added");
  away.tabs.updateDeviceTabs((d) => opened(d, added));
  away.client.flushSavedState();
  await vi.waitFor(() => expect(states(f.record())).toEqual(["closed", "open"]));
  return { ...away, added, closed: closed! };
}
/** As a migration does when the Home is updated. */
async function renewHistory({ home }: ReturnType<typeof phone>) {
  const epoch = crypto.randomUUID();
  const shell = home.client.scopedShell.bind(home.client);
  vi.spyOn(home.client, "scopedShell").mockImplementation((through) => ({
    ...shell(through)!,
    epoch,
  }));
  await home.client.openTab({
    kind: "page",
    url: "https://more.example/",
    profileId: BrowserProfileIdSchema.parse(home.client.getSnapshot().browserProfiles[0]!.id),
  });
}

test.each(["before the app starts", "while it runs"] as const)(
  "what was done with no Home outlives an update of the Home %s",
  async (when) => {
    const f = phone();
    const away = await changedAway(f);
    away.client.dispose();
    if (when === "before the app starts") await renewHistory(f);
    const { client, tabs } = f.launch(true);
    await client.load();
    if (when === "while it runs") {
      await vi.waitFor(() => expect(tabs.complete).toBe(true));
      for (const socket of f.home.sockets) socket.close();
      await renewHistory(f);
    }
    await vi.waitFor(() => {
      expect(tabs.complete).toBe(true);
      expect([...tabs.rows.values()].map(({ url }) => url)).toContain("https://more.example/");
    });
    expect(tabs.get(away.added.tabId)?.url).toBe(away.added.url);
    expect(tabs.get(away.closed)).toBeUndefined();
    // Without waiting for the next change or a quiet moment.
    await vi.waitFor(() => expect(states(f.record())).toEqual(["closed", "open"]));
    // Where the earlier history's count stood says nothing in this one.
    expect(JSON.stringify(f.record()!.records)).not.toContain('"at":');
  },
);

test("a kill just as the Home begins another history leaves what was done with no Home", async () => {
  const f = phone();
  const away = await changedAway(f);
  away.client.dispose();
  const { client, tabs } = f.launch(true);
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  const { write } = f.storage;
  f.storage.write = () => new Promise<never>(() => {});
  for (const socket of f.home.sockets) socket.close();
  await renewHistory(f);
  await vi.waitFor(() =>
    expect([...tabs.rows.values()].map(({ url }) => url)).toContain("https://more.example/"),
  );
  expect(states(f.record())).toEqual(["closed", "open"]);
  client.dispose();
  f.storage.write = write;
  const again = f.launch(true);
  await again.client.load();
  await vi.waitFor(() => expect(again.tabs.get(away.added.tabId)?.url).toBe(away.added.url));
  await vi.waitFor(() => expect(again.tabs.complete).toBe(true));
  expect(again.tabs.get(away.closed)).toBeUndefined();
});

test("what could not be read before the Home began another history is there once it can be", async () => {
  const f = phone();
  const away = await changedAway(f);
  away.client.dispose();
  await renewHistory(f);
  const { read } = f.storage;
  f.storage.read = async (key) => {
    if (key.includes('"tabs"')) throw new Error("The phone is locked.");
    return read(key);
  };
  const { client, tabs } = f.launch(true);
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  await settle();
  expect(states(f.record())).toEqual(["closed", "open"]);
  f.storage.read = read;
  client.flushSavedState();
  await vi.waitFor(() => expect(tabs.get(away.added.tabId)?.url).toBe(away.added.url));
  expect(tabs.get(away.closed)).toBeUndefined();
});

test("takes in tabs saved under an earlier history without that history's list and count", async () => {
  const f = phone();
  const away = await changedAway(f);
  away.client.dispose();
  const [key, entry] = [...f.storage.values].find(([key]) => key.includes('"tabs"'))!;
  const saved = JSON.parse(entry.value) as { scope: { epoch: string }; state: SavedDeviceTabs };
  saved.scope.epoch = crypto.randomUUID();
  const { records } = saved.state;
  const heard = records.map((record) => (record.closed ? record : { ...record, at: 3 }));
  saved.state = { ...saved.state, records: heard };
  f.storage.values.set(key, { ...entry, value: JSON.stringify(saved) });
  const { client, tabs } = f.launch(false);
  await client.initialSavedState;
  expect(tabs.strip.ordered).toEqual([away.added.tabId]);
  expect(JSON.stringify([...tabs.deviceTabs!.records.values()])).not.toContain('"at":');
});

test("keeps what was done last though the client is replaced before it was saved", async () => {
  const f = phone();
  const [closed, ...rest] = await f.used();
  const away = f.launch(false);
  await away.client.initialSavedState;
  away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(closed!)!));
  away.client.dispose();
  const again = f.launch(false, {}, away.cache);
  await again.client.initialSavedState;
  expect(again.tabs.strip.ordered).toEqual(rest);
});

test("a kill between a change and its save leaves the last saved list whole", async () => {
  const f = phone();
  const ordered = await f.used();
  const away = f.launch(false);
  await away.client.initialSavedState;
  const entered = Promise.withResolvers<void>();
  const { write } = f.storage;
  f.storage.write = async () => {
    entered.resolve();
    return new Promise<never>(() => {});
  };
  away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(ordered[0]!)!));
  away.client.flushSavedState();
  await entered.promise;
  away.client.dispose();
  f.storage.write = write;
  const again = f.launch(false);
  await again.client.initialSavedState;
  expect(again.tabs.strip.ordered).toEqual(ordered);
  expect(again.tabs.deviceTabs!.records.size).toBe(0);
});

test.each(["this app", "the account", "every Opensteer"] as const)(
  "a write racing a sign-out from %s never comes back",
  async (from) => {
    const f = phone();
    const ordered = await f.used();
    const away = f.launch(false);
    await away.client.initialSavedState;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { write } = f.storage;
    f.storage.write = async (...args) => {
      entered.resolve();
      await release.promise;
      return write(...args);
    };
    away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(ordered[0]!)!));
    away.client.flushSavedState();
    await entered.promise;
    if (from === "this app") away.client.dispose();
    // As the phone erases: the storage is another process's as far as this client knows.
    const eraser = createPersonalStreamCache(f.storage);
    await (from === "every Opensteer" ? eraser.clear() : eraser.removeDeployment(f.deploymentId));
    release.resolve();
    // And one that only begins now.
    away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(ordered[1]!)!));
    away.client.flushSavedState();
    await settle();
    expect(f.record()).toBeUndefined();
    expect(f.storage.values.size).toBe(0);
  },
);

test("writes nothing after a sign-out this client was not told of, even as its first write", async () => {
  const f = phone();
  const ordered = await f.used();
  const { client, tabs } = f.launch(false);
  await client.initialSavedState;
  await createPersonalStreamCache(f.storage).removeDeployment(f.deploymentId);
  tabs.updateDeviceTabs((d) => d.close(tabs.get(ordered[0]!)!));
  expect(tabs.get(ordered[0]!)).toBeUndefined();
  client.flushSavedState();
  await settle();
  expect(f.storage.values.size).toBe(0);
});

test("a Home that names someone else before the disk answers never shows them the first one's tabs", async () => {
  const f = phone();
  await f.used();
  const other = createId("user");
  const shell = f.home.client.scopedShell.bind(f.home.client);
  vi.spyOn(f.home.client, "scopedShell").mockImplementation((through) => {
    const cut = shell(through)!;
    const user = { ...cut.session!.user, id: other };
    return { ...cut, viewerId: other, session: { ...cut.session!, user } };
  });
  const cache = createPersonalStreamCache(f.storage);
  const disk = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const { client, tabs } = f.launch(
    true,
    // The Home's own list never comes: what is shown came from the disk.
    {
      webSocketFactory: () => {
        const socket = f.home.connect();
        const deliver = socket.deliver.bind(socket);
        socket.deliver = (frame) => void answer.promise.then(() => deliver(frame));
        return socket;
      },
      fetch: async (input, init) =>
        String(input).includes("resources.detail")
          ? new Promise(() => {})
          : f.home.fetch(input, init),
    },
    {
      ...cache,
      load: async (scope) => {
        if (scope.viewerId !== other) await disk.promise;
        return cache.load(scope);
      },
    },
  );
  void client.load();
  // Past the short wait for the disk the socket attaches, and the disk still comes first.
  await vi.waitFor(() =>
    expect([...f.home.sockets].flatMap(({ sent }) => sent).join()).toContain("client.attach"),
  );
  disk.resolve();
  await settle();
  answer.resolve();
  await vi.waitFor(() => expect(client.getSnapshot().user?.id).toBe(other));
  await settle();
  expect(tabs.rows.size).toBe(0);
  client.flushSavedState();
  await settle();
  for (const [key, { value }] of f.storage.values)
    if (key.includes(other)) expect(value).not.toContain('"tabId"');
});

test("goes with the rest when the Home refuses the login", async () => {
  const f = phone();
  await f.used();
  const { client, tabs } = f.launch(false, {
    fetch: async () => new Response(null, { status: 401 }),
  });
  await client.initialSavedState;
  expect(tabs.rows.size).toBeGreaterThan(0);
  await client.rpc["machines.list"]({}).catch(() => undefined);
  expect(client.getSnapshot().session).toBe("authentication-required");
  expect(tabs.rows.size).toBe(0);
  await vi.waitFor(() => expect(f.storage.values.size).toBe(0));
});

test("only a device that asks keeps a copy", async () => {
  const f = phone();
  const { client, tabs } = f.launch(true);
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  client.dispose();
  await settle();
  f.storage.values.clear();
  const browser = new HttpHostClient({
    baseUrl: "http://home",
    streamCache: createPersonalStreamCache(f.storage),
    cacheDeploymentId: f.deploymentId,
    capabilities: [],
    fetch: f.home.fetch,
    webSocketFactory: f.home.connect,
  });
  open.push(browser);
  await browser.load();
  await vi.waitFor(() => expect(browser.getSnapshot().tabs.complete).toBe(true));
  browser.flushSavedState();
  await vi.waitFor(() => expect(f.storage.values.size).toBe(1));
  expect(f.record()).toBeUndefined();
});

test("saves a device learned after the first save even with no tab edits", async () => {
  const f = phone();
  const machine = f.home.client.getSnapshot().machines.find((m) => m.selfRunnerId)!;
  const own = RunnerIdSchema.parse(machine.selfRunnerId);
  const { client, tabs } = f.launch(true, { savedTabs: { localRunnerId: () => own } });
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.deviceId).toBeNull());
  void client.getSnapshot().machines;
  await vi.waitFor(() => expect(client.getSnapshot().machines.length).toBeGreaterThan(0));
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.deviceId).toBe(machine.id));
  client.dispose();
  const away = f.launch(false, { savedTabs: { localRunnerId: () => own } });
  await away.client.initialSavedState;
  expect(away.tabs.deviceTabs!.deviceId).toBe(machine.id);
});

test("saves deviceId and full phone URLs when runnerId is learned late", async () => {
  const f = phone();
  const machine = f.home.client.getSnapshot().machines.find((m) => m.selfRunnerId)!;
  const own = RunnerIdSchema.parse(machine.selfRunnerId);
  let knownRunner: string | null = null;
  const subs = new Set<() => void>();
  const { client, tabs } = f.launch(true, {
    savedTabs: {
      localRunnerId: () => knownRunner,
      subscribe: (listener) => {
        subs.add(listener);
        return () => subs.delete(listener);
      },
    },
  });
  await client.load();
  void [client.getSnapshot().browserProfiles, client.getSnapshot().machines];
  await vi.waitFor(() => {
    expect(tabs.complete).toBe(true);
    expect(client.getSnapshot().machines.length).toBeGreaterThan(0);
  });
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.deviceId).toBeNull());
  // Runner id arrives asynchronously later; subscribe fires and triggers a save.
  knownRunner = own;
  for (const listener of subs) listener();
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.deviceId).toBe(machine.id));
});

test("keeps this phone’s own profiles and device ID without rewriting the tab", async () => {
  const f = phone();
  const snapshot = f.home.client.getSnapshot();
  const machine = snapshot.machines.find(({ selfRunnerId }) => selfRunnerId)!;
  const own = RunnerIdSchema.parse(machine.selfRunnerId);
  const { client, tabs } = f.launch(true, { savedTabs: { localRunnerId: () => own } });
  await client.load();
  void [client.getSnapshot().browserProfiles, client.getSnapshot().machines];
  await vi.waitFor(() => {
    expect(tabs.complete).toBe(true);
    expect(client.getSnapshot().machines.length).toBeGreaterThan(0);
    expect(client.getSnapshot().loadedResources).toContain("browser-profile");
  });
  const mine = { id: createId("browserProfile"), name: "Phone", homeRunnerId: own };
  // The Home's own list has whichever; what matters is which of them is written.
  const listed = client.getSnapshot().browserProfiles;
  client.getSnapshot().browserProfiles.splice(0, listed.length, ...listed, mine);
  const tab = page("own", {
    computer: { computerId: DeviceIdSchema.parse(machine.id), name: "x" },
  });
  tabs.updateDeviceTabs((d) => opened(d, tab));
  client.flushSavedState();
  await vi.waitFor(() =>
    expect(f.record()?.records.find((r) => r.tab.tabId === tab.tabId)).toMatchObject({
      tab: { computer: { computerId: machine.id, name: "x" } },
    }),
  );
  expect(f.record()!.deviceId).toBe(machine.id);
  expect(f.record()!.profiles.every(({ homeRunnerId }) => homeRunnerId === own)).toBe(true);
  expect(f.record()!.profiles).toContainEqual(mine);
  client.dispose();

  const away = f.launch(false, { savedTabs: { localRunnerId: () => own } });
  await away.client.initialSavedState;
  expect(away.client.getSnapshot().browserProfiles).toEqual(f.record()!.profiles);
  expect(away.client.getSnapshot().loadedResources).toEqual([]);
  const { profiles } = f.record()!;
  away.client.dispose();
  // A save before this phone knows its Runner again keeps them.
  const early = f.launch(false, { savedTabs: { localRunnerId: () => null } });
  await early.client.initialSavedState;
  early.tabs.updateDeviceTabs((d) => opened(d, page("early")));
  early.client.flushSavedState();
  await vi.waitFor(() =>
    expect(f.record()?.records.some((r) => r.tab.tabId === "early")).toBe(true),
  );
  expect(f.record()!.profiles).toEqual(profiles);
});

test.each([
  ["cut short", (value: string) => value.slice(0, -40)],
  ["empty", () => "null"],
  ["without its order", (value: string) => value.replace('"layout"', '"arrangement"')],
  ["with rows it cannot read", (value: string) => value.replaceAll('"page"', '"site"')],
  [
    "from another version",
    (value: string) => value.replace('"records":[', '"closed":[],"records":['),
  ],
  ["with an address no tab opens", (value: string) => value.replaceAll('"https:', '"file:')],
  [
    "with a Guest's page",
    (value: string) => value.replace(/"profile":\{[^}]*\}/u, '"profile":null'),
  ],
])("ignores a record %s, and the next save replaces it", async (_, damage) => {
  const f = phone();
  await f.used();
  const [key, entry] = [...f.storage.values].find(([key]) => key.includes('"tabs"'))!;
  f.storage.values.set(key, { ...entry, value: damage(entry.value) });
  const { client, tabs } = f.launch(false);
  await client.initialSavedState;
  // The rest of the saved start is untouched.
  expect(client.getSnapshot().user).not.toBeNull();
  expect(tabs.rows.size).toBe(0);
  tabs.updateDeviceTabs((d) => opened(d, page("fresh")));
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.records).toHaveLength(1));
});

test("never writes over a record it could not read, and has it once it can", async () => {
  const f = phone();
  const [closed, ...rest] = await f.used();
  const away = f.launch(false);
  await away.client.initialSavedState;
  away.tabs.updateDeviceTabs((d) => d.close(away.tabs.get(closed!)!));
  away.client.flushSavedState();
  await vi.waitFor(() => expect(states(f.record())).toEqual(["closed"]));
  away.client.dispose();

  const { read } = f.storage;
  f.storage.read = async (key) => {
    if (key.includes('"tabs"')) throw new Error("The phone is locked.");
    return read(key);
  };
  const { client, tabs } = f.launch(false);
  await client.initialSavedState;
  expect(client.getSnapshot().user).not.toBeNull();
  const added = page("added");
  tabs.updateDeviceTabs((d) => opened(d, added));
  client.flushSavedState();
  await settle();
  expect(states(f.record())).toEqual(["closed"]);
  f.storage.read = read;
  client.flushSavedState();
  await settle();
  expect(states(f.record())?.toSorted()).toEqual(["closed", "open"]);
  expect(tabs.strip.ordered).toEqual([...rest, added.tabId]);
});

test.each([
  ["refuses it", async () => false],
  ["fails", () => Promise.reject(new Error("The phone ran out of space."))],
])("keeps a save for the next flush when the storage %s", async (_, fails) => {
  const f = phone();
  const [closed] = await f.used();
  const { client, tabs } = f.launch(false);
  await client.initialSavedState;
  const { write } = f.storage;
  const failing = vi.fn(fails);
  f.storage.write = failing;
  tabs.updateDeviceTabs((d) => d.close(tabs.get(closed!)!));
  client.flushSavedState();
  await settle();
  expect(failing).toHaveBeenCalledOnce();
  expect(states(f.record())).toEqual([]);
  // Nothing has changed since.
  f.storage.write = write;
  client.flushSavedState();
  await settle();
  expect(states(f.record())).toEqual(["closed"]);
});

test("keeps of another computer's address only what names the page", async () => {
  const f = phone();
  const { client, tabs } = f.launch(true);
  await client.load();
  void [client.getSnapshot().browserProfiles, client.getSnapshot().machines];
  await vi.waitFor(() => {
    expect(tabs.complete).toBe(true);
    expect(client.getSnapshot().loadedResources).toContain("browser-profile");
  });
  const mine = { id: createId("browserProfile"), name: "Phone", homeRunnerId: runnerId };
  client.getSnapshot().browserProfiles.push(mine);
  const url = "https://bank.example/statement?token=secret#row";
  const own = page("own", {
    url,
    profile: { profileId: BrowserProfileIdSchema.parse(mine.id), name: "Phone" },
  });
  const mac = page("mac", {
    url,
    computer: { computerId: DeviceIdSchema.parse(createId("device")), name: "Mac" },
  });
  tabs.replaceCurrent({
    tabs: [own, mac],
    layout: {
      revision: tabs.layout.revision + 1,
      items: [own, mac].map(({ tabId }) => ({ kind: "tab", tabId })),
    },
    complete: true,
  });
  client.flushSavedState();
  await settle();
  expect(f.record()?.records).toMatchObject([{ tab: { tabId: "own", url } }]);
  expect(f.record()?.tabs.map((tab) => [tab.tabId, tab.url])).toEqual([
    ["mac", "https://bank.example/statement"],
  ]);
});

test("never installs a saved login cleared while reading its tabs", async () => {
  const f = phone();
  await f.used();
  const cache = createPersonalStreamCache(f.storage);
  const waiting = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const { client, tabs } = f.launch(
    false,
    {},
    {
      ...cache,
      load: async (scope) => {
        if (scope.scopeKey === "tabs") {
          waiting.resolve();
          await resume.promise;
        }
        return cache.load(scope);
      },
    },
  );
  await waiting.promise;
  await cache.removeDeployment(f.deploymentId);
  resume.resolve();
  await client.initialSavedState;
  expect(client.getSnapshot().user).toBeNull();
  expect(tabs.rows.size).toBe(0);
});

test("retries an unreadable list on flush without any edits", async () => {
  const f = phone();
  const ordered = await f.used();
  const read = f.storage.read;
  f.storage.read = async (key) => {
    if (key.includes('"tabs"')) throw new Error("locked");
    return read(key);
  };
  const { client, tabs } = f.launch(false);
  await client.initialSavedState;
  client.flushSavedState();
  await settle();
  expect(tabs.rows.size).toBe(0);
  f.storage.read = read;
  client.flushSavedState();
  await settle();
  expect(tabs.strip.ordered).toEqual(ordered);
});

test("a fence that could not be read is never read again until the next confirmed connection", async () => {
  const f = phone();
  const cache = createPersonalStreamCache(f.storage);
  const fence = vi
    .fn<PersonalStreamCache["fence"]>(cache.fence)
    .mockRejectedValueOnce(new Error("temporarily unreadable"));
  const { client, tabs } = f.launch(true, {}, { ...cache, fence });
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  expect(fence).toHaveBeenCalledOnce();
  // One read now would already be past this sign-out.
  await createPersonalStreamCache(f.storage).removeDeployment(f.deploymentId);
  tabs.updateDeviceTabs((d) => opened(d, page("added")));
  client.flushSavedState();
  await settle();
  expect(fence).toHaveBeenCalledOnce();
  expect(f.storage.values.size).toBe(0);
});

test("a slow fence rejection from connection 1 never poisons connection 2", async () => {
  const f = phone();
  const cache = createPersonalStreamCache(f.storage);
  const slowFail = Promise.withResolvers<number>();
  const fence = vi
    .fn<PersonalStreamCache["fence"]>(cache.fence)
    .mockImplementationOnce(() => slowFail.promise);
  const { client, tabs } = f.launch(true, {}, { ...cache, fence });
  await client.load();
  await vi.waitFor(() => expect(tabs.complete).toBe(true));
  expect(fence).toHaveBeenCalledTimes(1);
  // Drop and reconnect before connection 1's fence call rejects.
  for (const socket of f.home.sockets) socket.close();
  await vi.waitFor(() => expect(fence).toHaveBeenCalledTimes(2));
  // Connection 1's stale fence now rejects; connection 2 still saves cleanly.
  slowFail.reject(new Error("late failure from connection 1"));
  await settle();
  tabs.updateDeviceTabs((d) => opened(d, page("after-reconnect")));
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.records).toHaveLength(1));
});

test("hundreds of tabs fit, and a list that does not fit is not written", async () => {
  const f = phone();
  await f.used();
  const { client, tabs } = f.launch(false);
  await client.initialSavedState;
  const long = "x".repeat(400);
  for (let index = 0; index < 500; index++)
    tabs.updateDeviceTabs((d) =>
      opened(d, page(`tab-${index}`, { title: long, url: `https://x.example/${long}` })),
    );
  client.flushSavedState();
  await vi.waitFor(() => expect(f.record()?.records).toHaveLength(500));
  const bytes = () => Math.max(...[...f.storage.values.values()].map(({ value }) => value.length));
  expect(bytes()).toBeLessThan(personalCheckpointMaxBytes);
  for (let index = 0; index < 200; index++)
    tabs.updateDeviceTabs((d) =>
      opened(d, page(`big-${index}`, { url: `https://x.example/${"y".repeat(8_000)}` })),
    );
  client.flushSavedState();
  await settle();
  expect(f.record()?.records).toHaveLength(500);
});

test("writes when quiet, once for many changes, and only when what is saved would differ", async () => {
  const f = phone();
  const [tabId] = await f.used();
  let quiet: (() => void) | undefined;
  const whenQuiet = vi.fn<CheckpointQuietGate>((callback) => {
    quiet = callback;
  });
  const write = vi.spyOn(f.storage, "write");
  vi.useFakeTimers();
  const { client, tabs } = f.launch(false, {}, createPersonalStreamCache(f.storage, { whenQuiet }));
  await client.initialSavedState;
  // A launch that changes nothing writes nothing.
  await vi.advanceTimersByTimeAsync(3_000);
  quiet?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(write).not.toHaveBeenCalled();
  for (let index = 0; index < 50; index++) {
    client.patchLocalTab(tabId!, { loading: index % 2 === 0 });
    tabs.updateDeviceTabs((d) =>
      d.note(tabs.get(tabId!)!, {
        url: `https://moved.example/${index}`,
        title: `Loading ${index}`,
        generation: 1,
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3_000);
  // Typing or scrolling: it waits.
  expect(write).not.toHaveBeenCalled();
  quiet!();
  await vi.advanceTimersByTimeAsync(0);
  expect(write).toHaveBeenCalledTimes(1);
  expect(f.record()?.records).toMatchObject([
    { closed: false, tab: { url: "https://moved.example/49" } },
  ]);
  // Progress, loading and a title that comes back to what it was are nothing new.
  client.patchLocalTab(tabId!, { loading: true, progress: 0.4 });
  tabs.updateDeviceTabs((d) =>
    d.note(tabs.get(tabId!)!, { url: "https://moved.example/49", title: "Another", generation: 1 }),
  );
  tabs.updateDeviceTabs((d) =>
    d.note(tabs.get(tabId!)!, {
      url: "https://moved.example/49",
      title: "Loading 49",
      generation: 1,
    }),
  );
  await vi.advanceTimersByTimeAsync(3_000);
  quiet!();
  await vi.advanceTimersByTimeAsync(0);
  expect(write).toHaveBeenCalledTimes(1);
});
