import { workOwnerKey } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { BrowserProfileIdSchema, type Tab } from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
import type { BrowserHistoryPage } from "./browser-history.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { BrowserPreferences } from "./browser-preferences.js";
import { placeList, placeOf } from "./places.js";
import { unwrapRpcResult } from "./host-session-client.js";
import {
  canPin,
  chosenStartPagePlace,
  computerPlaceKey,
  ownAppsPlaceKey,
  phonesPlaceKey,
  siteItemKey,
  siteItemOf,
  startPageLibrary,
  startPagePinLimit,
  startPagePlaceCount,
  startPagePlaceNotice,
  startPageRecentLimit,
  togglePinnedItem,
  type StartPageLibrary,
  type StartPageLibraryInput,
  type StartPagePlace,
} from "./start-page-library.js";
import { computerNotReadyStatus, type ComputerNotReady } from "../integrations/computer-reasons.js";
import {
  approvedAppItemKey,
  pluginItemKey,
  sameIdentity,
  startPageIndex,
  startPageResults,
} from "./start-page-model.js";

const now = () => new Date("2026-10-19T12:00:00.000Z");
// The mock world's profiles: Personal and Work on the main Mac, Travel on a Mac that is asleep.
const personal = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000001");
const work = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000002");
const travel = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000005");
const visit = (
  url: string,
  lastVisitAt: string,
  profileId: BrowserHistoryPage["profileId"] = personal,
): BrowserHistoryPage => ({
  profileId,
  url,
  title: "",
  typedCount: 0,
  visitCount: 1,
  lastVisitAt,
});

async function world() {
  const client = new MockHostClient({ latencyMs: 0, now });
  await client.load();
  const approvedApps = await client.listApprovedComputerApps();
  const plugins = unwrapRpcResult(await client.rpc["plugins.installed.list"]({ hasPage: true }))
    .plugins as readonly PluginSummaryView[];
  const mini = client.getSnapshot().machines.find((machine) => machine.name === "Mac mini")!;
  const input = (overrides: Partial<StartPageLibraryInput> = {}): StartPageLibraryInput => {
    const snapshot = client.getSnapshot();
    return {
      index: startPageIndex({ snapshot, approvedApps, plugins, localMachineId: mini.id }),
      machines: snapshot.machines,
      places: placeList(snapshot),
      plugins,
      history: [],
      choice: { kind: "guest" },
      localMachineId: mini.id,
      ...overrides,
    };
  };
  return { client, approvedApps, plugins, mini, input };
}

/** Everything the library's places hold, every place's in turn. */
const everyPlaced = (library: StartPageLibrary) => library.places.flatMap((place) => place.items);
const placeOfKey = (library: StartPageLibrary, key: string) =>
  library.places.find((place) => place.key === key);

describe("New tab's library", () => {
  it("draws sites, the person's apps, Mac apps and phones as one kind of item, each saying where it lives when that is not here", async () => {
    const { client, plugins, input } = await world();
    try {
      const library = startPageLibrary(input());
      const own = placeOfKey(library, ownAppsPlaceKey)!;
      expect(own.items.map((item) => [item.kind, item.name, item.provenance])).toEqual(
        plugins.map((plugin) => ["opensteer-app", plugin.name, null]),
      );
      expect(own.items[0]?.result.action).toEqual({
        kind: "open-tab",
        target: { kind: "plugin", pluginId: plugins[0]!.id },
      });
      const mini = placeOfKey(library, library.places[1]!.key)!;
      const notes = mini.items.find((item) => item.name === "Notes")!;
      expect(notes).toMatchObject({ kind: "app", provenance: "Mac mini" });
      expect(notes.result.action).toMatchObject({ kind: "open-tab", target: { kind: "window" } });
      expect(
        placeOfKey(library, phonesPlaceKey)!.items.map((item) => [
          item.kind,
          item.name,
          item.provenance,
        ]),
      ).toEqual([
        ["phone", "Pixel 7", "Phone"],
        ["phone", "Work iPhone", "Phone"],
      ]);
      const site = startPageLibrary(
        input({ history: [visit("https://www.example.com/a?b", now().toISOString())] }),
      ).recent.find((item) => item.kind === "site")!;
      // Typing opens with Guest here; the site opens in the profile it was visited in, and says
      // which, as the person has more than one.
      expect(site).toMatchObject({
        key: `site:${personal}:https://www.example.com`,
        name: "example.com",
        provenance: "Personal",
        art: { kind: "site", origin: "https://www.example.com", profileId: personal },
      });
      expect(site.result.action).toEqual({
        kind: "open-url",
        target: { identity: { kind: "profile", profileId: personal } },
        url: "https://www.example.com/",
      });
    } finally {
      client.dispose();
    }
  });

  it("orders Recent by the person's own use: a site's last visit, an app's newest tab they opened", async () => {
    const { client, input } = await world();
    try {
      const snapshot = client.getSnapshot();
      const listed = placeList(snapshot);
      const task = listed.find((place) => place.tab.openedBy !== "person")!.tab.openedBy;
      // Every app, window and phone tab, opened by `openedBy` at `createdAt` and, as a tab with
      // a task in it is, changed just now: a new title, a fresh picture, a page bound again.
      const opened = (openedBy: Tab["openedBy"], createdAt: string) =>
        listed.map((place) =>
          place.kind === "page"
            ? place
            : placeOf(
                { ...place.tab, openedBy, createdAt, updatedAt: now().toISOString() },
                snapshot.browserProfiles,
              ),
        );
      const history = [
        visit("https://news.example/one", "2026-10-19T11:00:00.000Z"),
        visit("https://news.example/two", "2026-10-19T10:00:00.000Z"),
        visit("https://old.example/", "2000-01-01T00:00:00.000Z"),
      ];
      const news = siteItemKey("https://news.example", personal);
      const old = siteItemKey("https://old.example", personal);

      // What the person opened this morning sits between the site they visited an hour ago and
      // the one they visited long ago, at the time they opened it.
      const theirs = startPageLibrary(
        input({ history, places: opened("person", "2026-10-19T09:00:00.000Z") }),
      );
      const keys = theirs.recent.map((item) => item.key);
      // One tile a site, however many of its pages were visited.
      expect(keys.filter((key) => key === news)).toHaveLength(1);
      const apps = theirs.recent.filter((item) => item.kind !== "site");
      expect(apps.length).toBeGreaterThan(0);
      for (const item of apps) {
        expect(item.tabs).toBeGreaterThan(0);
        expect(item.usedAt).toBe("2026-10-19T09:00:00.000Z");
        expect(keys.indexOf(item.key)).toBeGreaterThan(keys.indexOf(news));
        expect(keys.indexOf(item.key)).toBeLessThan(keys.indexOf(old));
      }

      // Tabs only tasks opened are the tasks' work, however lately they changed or a task
      // worked in them: they never push out the sites the person visited.
      const tasks = startPageLibrary(
        input({ history, places: opened(task, "2026-10-19T11:59:00.000Z") }),
      );
      expect(tasks.recent.map((item) => item.key)).toEqual([news, old]);
      for (const item of everyPlaced(tasks)) expect(item.usedAt).toBeNull();

      // An app that isn't open has no known use, so it is found only in its place.
      const closed = everyPlaced(theirs).filter((item) => item.tabs === 0);
      expect(closed.length).toBeGreaterThan(0);
      for (const item of closed) expect(keys).not.toContain(item.key);
      const many = startPageLibrary(
        input({
          history: Array.from({ length: 30 }, (_, n) =>
            visit(`https://site${n}.example/`, now().toISOString()),
          ),
        }),
      );
      expect(many.recent).toHaveLength(startPageRecentLimit);
    } finally {
      client.dispose();
    }
  });

  it("counts an item's open tabs and the tasks in them", async () => {
    const { client, input } = await world();
    try {
      const everything = everyPlaced(startPageLibrary(input()));
      const places = placeList(client.getSnapshot());
      for (const item of everything) {
        const held = places.filter((place) =>
          item.art.kind === "opensteer-app"
            ? place.tab.pluginId === item.art.plugin.id
            : item.art.kind === "phone"
              ? place.kind === "phone" && place.device.machineId === item.art.app.machineId
              : item.art.kind === "app" &&
                item.art.app.target.kind === "app" &&
                place.kind === "window" &&
                place.device.machineId === item.art.app.machineId &&
                place.tab.bundleId?.toLowerCase() ===
                  item.art.app.target.app.bundleId.toLowerCase(),
        );
        expect(item.tabs).toBe(held.length);
        expect(new Set(item.occupants.map(({ owner }) => workOwnerKey(owner)))).toEqual(
          new Set(held.flatMap((place) => place.occupants.map(({ owner }) => workOwnerKey(owner)))),
        );
      }
    } finally {
      client.dispose();
    }
  });

  it("keeps pins in the person's order, leaves them out of Recent, and skips what isn't known yet", async () => {
    const { client, input, plugins } = await world();
    try {
      const site = siteItemKey("https://pinned.example", personal);
      const app = pluginItemKey(plugins[0]!.id);
      const library = startPageLibrary(
        input({
          history: [visit("https://pinned.example/", now().toISOString())],
          pinned: [app, "app:gone:nothing", site],
        }),
      );
      expect(library.pinned.map((item) => item.key)).toEqual([app, site]);
      expect(library.recent.map((item) => item.key)).not.toContain(site);
      expect(togglePinnedItem([app], site)).toEqual([app, site]);
      expect(togglePinnedItem([app, site], app)).toEqual([site]);
      expect(siteItemOf(site)).toEqual({ origin: "https://pinned.example", profileId: personal });
      // A pin from before sites named their profile still opens, with the chosen profile.
      expect(siteItemOf("site:https://pinned.example")).toEqual({
        origin: "https://pinned.example",
        profileId: null,
      });
      expect(siteItemOf("site:javascript:alert(1)")).toBeNull();
      expect(siteItemOf("site:https://pinned.example/path")).toBeNull();
      expect(siteItemOf(`site:${personal}:https://pinned.example/path`)).toBeNull();
      expect(siteItemOf("site:bpr_nope:https://pinned.example")).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("shows each profile's visits in Recent, each opening in its own profile whatever typing uses", async () => {
    const { client, input } = await world();
    try {
      const unlisted = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-00000000000f");
      const history = [
        visit("https://mail.example/inbox", "2026-10-19T11:00:00.000Z", work),
        visit("https://mail.example/", "2026-10-19T10:00:00.000Z", personal),
        visit("https://mail.example/old", "2026-10-19T09:30:00.000Z", work),
        visit("https://trip.example/", "2026-10-19T09:00:00.000Z", travel),
        visit("https://hidden.example/", "2026-10-19T08:00:00.000Z", unlisted),
      ];
      const sites = (choice: StartPageLibraryInput["choice"]) =>
        startPageLibrary(input({ history, choice }))
          .recent.filter((item) => item.kind === "site")
          .map((item) => [
            item.key,
            item.provenance,
            item.result.available,
            item.result.action.kind === "open-url" ? item.result.action.target.identity : null,
          ]);
      const expected = [
        [
          siteItemKey("https://mail.example", work),
          "Work",
          true,
          { kind: "profile", profileId: work },
        ],
        [
          siteItemKey("https://mail.example", personal),
          "Personal",
          true,
          { kind: "profile", profileId: personal },
        ],
        // Its computer is asleep: the tile is there, and can't open until it wakes.
        [
          siteItemKey("https://trip.example", travel),
          "Travel",
          false,
          { kind: "profile", profileId: travel },
        ],
      ];
      // Guest keeps no history and changes nothing here; nor does any other choice.
      expect(sites({ kind: "guest" })).toEqual(expected);
      expect(sites({ kind: "profile", profileId: personal })).toEqual(expected);
    } finally {
      client.dispose();
    }
  });

  it("names no profile under a site while the person has only one", async () => {
    const { client, approvedApps, plugins, mini, input } = await world();
    try {
      const snapshot = client.getSnapshot();
      const one = { ...snapshot, browserProfiles: snapshot.browserProfiles.slice(0, 1) };
      const index = startPageIndex({
        snapshot: one,
        approvedApps,
        plugins,
        localMachineId: mini.id,
      });
      const [site] = startPageLibrary(
        input({ index, history: [visit("https://news.example/", now().toISOString())] }),
      ).recent;
      expect(site).toMatchObject({ kind: "site", provenance: null });
    } finally {
      client.dispose();
    }
  });

  it("counts a site's open tabs in its own profile only", async () => {
    const { client, input } = await world();
    try {
      const pages = placeList(client.getSnapshot()).filter(
        (place) => place.kind === "page" && place.identity?.kind === "profile",
      );
      const opened = pages[0]!;
      const origin = new URL(opened.tab.url!).origin;
      const inProfile = (profileId: string) =>
        pages.filter(
          (place) =>
            place.identity?.kind === "profile" &&
            place.identity.profileId === profileId &&
            new URL(place.tab.url!).origin === origin,
        ).length;
      const own = opened.identity?.kind === "profile" ? opened.identity.profileId : "";
      const other = own === personal ? work : personal;
      const recent = startPageLibrary(
        input({
          history: [
            visit(`${origin}/`, now().toISOString(), BrowserProfileIdSchema.parse(own)),
            visit(`${origin}/`, now().toISOString(), other),
          ],
        }),
      ).recent;
      const tabs = (profileId: string) =>
        recent.find((item) => item.key === siteItemKey(origin, profileId))!.tabs;
      expect(tabs(own)).toBe(inProfile(own));
      expect(tabs(own)).toBeGreaterThan(0);
      expect(tabs(other)).toBe(inProfile(other));
    } finally {
      client.dispose();
    }
  });

  it("opens an old pin with the chosen profile, and lets a pin in a deleted profile go once that is known", async () => {
    const { client, input } = await world();
    try {
      const legacy = siteItemKey("https://legacy.example");
      const deleted = siteItemKey(
        "https://deleted.example",
        BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-00000000000e"),
      );
      const choice = { kind: "profile", profileId: work } as const;
      const library = (profiles: boolean) =>
        startPageLibrary(
          input({
            choice,
            pinned: [legacy, deleted],
            fresh: { plugins: false, approvedApps: false, removedDevices: false, profiles },
          }),
        );
      const [old, gone] = library(false).pinned;
      expect(old!.result.action).toEqual({
        kind: "open-url",
        target: { identity: choice },
        url: "https://legacy.example/",
      });
      expect(old!.provenance).toBeNull();
      // Until the profiles are read for this opening, a pin is never called gone.
      expect(gone!.result.available).toBe(false);
      expect(library(false).gone).toEqual([]);
      expect(library(true).gone).toEqual([deleted]);
    } finally {
      client.dispose();
    }
  });

  it("lists an old pin's site in Recent only from a profile other than the chosen one", async () => {
    const { client, input } = await world();
    try {
      const legacy = siteItemKey("https://legacy.example");
      const at = now().toISOString();
      const recent = (choice: StartPageLibraryInput["choice"]) =>
        startPageLibrary(
          input({
            choice,
            pinned: [legacy],
            history: [
              visit("https://legacy.example/a", at, work),
              visit("https://legacy.example/b", at, personal),
            ],
          }),
        ).recent.flatMap((item) => (item.kind === "site" ? [item.key] : []));
      // With Work chosen the old pin is Work's visit, so only Personal's is listed.
      expect(recent({ kind: "profile", profileId: work })).toEqual([
        siteItemKey("https://legacy.example", personal),
      ]);
      // With Guest chosen the pin is no profile's, and both visits are their own.
      expect(recent({ kind: "guest" })).toEqual([
        siteItemKey("https://legacy.example", work),
        siteItemKey("https://legacy.example", personal),
      ]);
    } finally {
      client.dispose();
    }
  });

  it("lets a pin in a deleted profile go even while that profile is still the one chosen", async () => {
    const { client, input } = await world();
    try {
      const deletedId = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-00000000000e");
      const deleted = siteItemKey("https://deleted.example", deletedId);
      const choice = { kind: "profile", profileId: deletedId } as const;
      const base = input();
      const index = startPageIndex({ snapshot: client.getSnapshot() });
      // A missing profile is not listed in index.profiles, and resolves as unavailable via startPageProfile.
      expect(index.profiles.some((profile) => sameIdentity(profile.identity, choice))).toBe(false);
      const library = startPageLibrary({
        ...base,
        index,
        choice,
        pinned: [deleted],
        history: [visit("https://deleted.example/", now().toISOString(), deletedId)],
        fresh: { plugins: false, approvedApps: false, removedDevices: false, profiles: true },
      });
      expect(library.gone).toEqual([deleted]);
      expect(library.recent.map((item) => item.key)).not.toContain(deleted);
    } finally {
      client.dispose();
    }
  });

  it("takes no pin past the limit, and always lets one go", () => {
    const full = Array.from({ length: startPagePinLimit }, (_, n) => `plugin:${n}`);
    expect(canPin(full.slice(1), "plugin:new")).toBe(true);
    expect(canPin(full, "plugin:new")).toBe(false);
    expect(canPin(full, "plugin:0")).toBe(true);
    expect(togglePinnedItem(full, "plugin:new")).toBe(full);
    expect(togglePinnedItem(full, "plugin:0")).toEqual(full.slice(1));
  });

  it("calls a pin gone only once what it names comes from a fresh read and is certainly not there", async () => {
    const { client, input, approvedApps, mini } = await world();
    try {
      const machines = client.getSnapshot().machines;
      const offline = machines.find((machine) => machine.name === "Studio iMac")!;
      const lent = approvedAppItemKey(approvedApps.find((app) => app.machineId === mini.id)!);
      const uninstalled = pluginItemKey("plugin-removed");
      const unlent = `app:${mini.id}:com.example.unlent`;
      const onOffline = `app:${offline.id}:com.example.away`;
      const removedPhone = "phone:dev_removed:0";
      const unknownPhone = "phone:dev_unknown:0";
      const malformed = "site:javascript:alert(1)";
      const later = "future-kind:anything";
      const pinned = [
        lent,
        uninstalled,
        unlent,
        onOffline,
        removedPhone,
        unknownPhone,
        malformed,
        later,
      ];
      const removedDevices = [{ id: "dev_removed" }];
      // Cached lists may still draw what they hold, but nothing is pruned without a fresh read.
      const cached = startPageLibrary(
        input({
          pinned,
          removedDevices,
          fresh: { plugins: false, approvedApps: false, removedDevices: false },
        }),
      );
      expect(cached.pinned.map((item) => item.key)).toEqual([lent]);
      expect(cached.gone).toEqual([malformed]);
      // Each kind is pruned only when its own list comes from a fresh read.
      expect(
        startPageLibrary(
          input({
            pinned,
            removedDevices,
            fresh: { plugins: true, approvedApps: false, removedDevices: false },
          }),
        ).gone,
      ).toEqual([uninstalled, malformed]);
      expect(
        startPageLibrary(
          input({
            pinned,
            removedDevices,
            fresh: { plugins: false, approvedApps: true, removedDevices: false },
          }),
        ).gone,
      ).toEqual([unlent, malformed]);
      expect(
        startPageLibrary(
          input({
            pinned,
            removedDevices,
            fresh: { plugins: false, approvedApps: false, removedDevices: true },
          }),
        ).gone,
      ).toEqual([removedPhone, malformed]);
      expect(
        startPageLibrary(
          input({
            pinned,
            removedDevices,
            fresh: { plugins: true, approvedApps: true, removedDevices: true },
          }),
        ).gone,
      ).toEqual([uninstalled, unlent, removedPhone, malformed]);
    } finally {
      client.dispose();
    }
  });

  it("lists the places in order: the person's apps, each ready computer, the phones, then each away computer", async () => {
    const { client, input, mini } = await world();
    try {
      const library = startPageLibrary(input());
      expect(
        library.places.map((place) => [place.kind, place.name, place.readiness, place.glyph]),
      ).toEqual([
        ["own-apps", "Your apps", null, "own-apps"],
        // The one at hand first, then by name.
        ["computer", "Mac mini", null, "compact"],
        ["computer", "Studio Mac", null, "compact"],
        ["phones", "Phones", null, "phone"],
        // Computers that lend apps but can't show them now, after everything that can.
        ["computer", "Alex's MacBook Pro", "accessibility-required", "laptop"],
        ["computer", "Studio iMac", "offline", "desktop"],
      ]);
      expect(library.places[1]).toMatchObject({
        key: computerPlaceKey(mini.id),
        machineId: mini.id,
        local: true,
      });
      for (const place of library.places.filter((each) => each.kind === "computer"))
        for (const item of place.items) expect(item.provenance).toBe(place.name);
      expect(startPagePlaceCount(library.places[0]!)).toMatch(/^\d+ apps?$/u);
      expect(startPagePlaceCount(placeOfKey(library, phonesPlaceKey)!)).toBe("2 phones");
    } finally {
      client.dispose();
    }
  });

  it("keeps a computer that lends apps but has none yet as a place, and moves one gone away to the end", async () => {
    const { client, input, mini } = await world();
    try {
      const empty = startPageLibrary(
        input({ index: startPageIndex({ snapshot: client.getSnapshot() }) }),
      );
      const bare = placeOfKey(empty, computerPlaceKey(mini.id))!;
      expect(bare).toMatchObject({ name: "Mac mini", items: [], readiness: null });
      expect(startPagePlaceCount(bare)).toBe("No apps yet");
      const studio = client
        .getSnapshot()
        .machines.find((machine) => machine.name === "Studio Mac")!;
      client.setMachineStatus(studio.id, "offline");
      const away = startPageLibrary(input());
      // Its apps stay with it, to be seen while it is away.
      expect(away.places.at(-1)).toMatchObject({ name: "Studio Mac", readiness: "offline" });
      expect(away.places.at(-1)!.items.length).toBeGreaterThan(0);
      expect(startPagePlaceNotice(bare)).toBeNull();
      expect(startPagePlaceNotice(away.places.at(-1)!)).toEqual({
        tone: "away",
        sign: "offline",
        title: "Offline",
        detail: "You can open its apps once it’s back online.",
      });
    } finally {
      client.dispose();
    }
  });

  it("says why a computer can't show its apps in a title and a sentence that never repeats it", () => {
    const place = (readiness: ComputerNotReady): StartPagePlace => ({
      key: computerPlaceKey("m1"),
      kind: "computer",
      name: "Alex's MacBook Pro",
      glyph: "laptop",
      machineId: "m1",
      local: false,
      readiness,
      items: [],
    });
    expect(startPagePlaceNotice(place("accessibility-required"))).toEqual({
      tone: "attention",
      sign: "permission",
      title: "Needs permission",
      detail: "Allow Accessibility on Alex's MacBook Pro to see its apps.",
    });
    expect(startPagePlaceNotice(place("needs-update"))).toMatchObject({
      tone: "attention",
      sign: "update",
      detail: "Update Opensteer on Alex's MacBook Pro to see its apps.",
    });
    expect(startPagePlaceNotice(place("connecting"))).toMatchObject({
      tone: "away",
      sign: "waiting",
      title: "Connecting…",
    });
    expect(startPagePlaceNotice(place("updating"))).toMatchObject({
      tone: "away",
      sign: "waiting",
    });
    const every: readonly ComputerNotReady[] = [
      "not-connected",
      "driver-offline",
      "driver-asleep",
      "driver-stopped",
      "locked",
      "protected",
      "setup-required",
      "access-off",
      "approval-required",
      "runtime-failed",
      "needs-update",
      "updating",
      "update-pending",
      "offline",
      "connecting",
      "unsupported",
      "screen-recording-required",
      "accessibility-required",
      "permission-required",
      "native-unavailable",
      "paused",
    ];
    for (const reason of every) {
      const notice = startPagePlaceNotice(place(reason))!;
      // The title is the place's own status in the list; the sentence adds to it.
      expect(notice.title).toBe(computerNotReadyStatus(reason).label);
      expect(notice.tone).toBe(computerNotReadyStatus(reason).tone);
      expect(notice.detail).toMatch(/[.…]$/u);
      expect(notice.detail.toLowerCase()).not.toContain(
        notice.title.toLowerCase().replace("…", ""),
      );
    }
  });

  it("lists a place only where there is something on it, but always every computer", async () => {
    const { client, input } = await world();
    try {
      const bare = startPageLibrary(
        input({
          index: startPageIndex({ snapshot: client.getSnapshot() }),
          places: [],
          plugins: [],
        }),
      );
      expect(bare.places.map((place) => place.kind)).toEqual([
        "computer",
        "computer",
        "computer",
        "computer",
      ]);
    } finally {
      client.dispose();
    }
  });

  it("opens on the place last chosen while it is listed, else the first with something to open", async () => {
    const { client, input, mini } = await world();
    try {
      const { places } = startPageLibrary(input());
      expect(chosenStartPagePlace(places, computerPlaceKey(mini.id))?.name).toBe("Mac mini");
      expect(chosenStartPagePlace(places, "computer:removed")?.key).toBe(ownAppsPlaceKey);
      expect(chosenStartPagePlace(places, null)?.key).toBe(ownAppsPlaceKey);
      // An away computer the person chose stays chosen: it says why it shows nothing.
      const away = places.at(-1)!;
      expect(chosenStartPagePlace(places, away.key)).toBe(away);
      // Nothing to open anywhere yet: the first place still is where to start.
      const bare = startPageLibrary(
        input({
          index: startPageIndex({ snapshot: client.getSnapshot() }),
          places: [],
          plugins: [],
        }),
      ).places;
      expect(chosenStartPagePlace(bare, null)).toBe(bare[0]);
      expect(chosenStartPagePlace([], "anything")).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("finds the person's own apps by name when typing, and switches to one already open", async () => {
    const { client, plugins, mini, approvedApps } = await world();
    try {
      const snapshot = client.getSnapshot();
      const plugin = plugins[0]!;
      const index = startPageIndex({ snapshot, approvedApps, plugins, localMachineId: mini.id });
      const rows = startPageResults(index, {
        query: plugin.name,
        choice: { kind: "guest" },
        includeApps: true,
      });
      const open = placeList(snapshot).some((place) => place.tab.pluginId === plugin.id);
      if (open) expect(rows.some((row) => row.place?.tab.pluginId === plugin.id)).toBe(true);
      expect(rows.filter((row) => row.plugin?.id === plugin.id)).toHaveLength(open ? 0 : 1);
      if (!open)
        expect(rows.find((row) => row.plugin)).toMatchObject({
          kind: "app",
          detail: "Opensteer app",
          label: `Open ${plugin.name}`,
          action: { kind: "open-tab", target: { kind: "plugin", pluginId: plugin.id } },
        });
      // The phone's sheet lists no plugins, so it finds none.
      expect(
        startPageResults(startPageIndex({ snapshot, approvedApps }), {
          query: plugin.name,
          choice: { kind: "guest" },
          includeApps: true,
        }).some((row) => row.plugin),
      ).toBe(false);
    } finally {
      client.dispose();
    }
  });
});

describe("pinned items", () => {
  const memory = () => {
    const held = new Map<string, string>();
    return {
      held,
      storage: {
        keys: () => [...held.keys()],
        getItem: (key: string) => held.get(key) ?? null,
        setItem: (key: string, value: string) => void held.set(key, value),
        removeItem: (key: string) => void held.delete(key),
      },
    };
  };

  it("are kept per person and Opensteer, in order, one small entry each, and tell who listens", () => {
    const { held, storage } = memory();
    const preferences = new BrowserPreferences(storage);
    let heard = 0;
    preferences.subscribe(() => heard++);
    preferences.setScope({ deploymentId: "dep", userId: "ada" });
    expect(preferences.pinnedItems).toEqual([]);
    preferences.pinnedItems = ["site:https://a.example", "plugin:p1", "site:https://a.example"];
    expect(preferences.pinnedItems).toEqual(["site:https://a.example", "plugin:p1"]);
    expect([...held.values()]).toEqual(["site:https://a.example", "plugin:p1"]);
    expect(heard).toBe(2);
    const again = new BrowserPreferences(storage);
    again.setScope({ deploymentId: "dep", userId: "ada" });
    expect(again.pinnedItems).toEqual(["site:https://a.example", "plugin:p1"]);
    again.setScope({ deploymentId: "dep", userId: "grace" });
    expect(again.pinnedItems).toEqual([]);
    again.pinnedItems = Array.from({ length: 20 }, (_, n) => `plugin:${n}`);
    expect(again.pinnedItems).toHaveLength(startPagePinLimit);
  });

  /** One storage shared by windows, telling each of what the others write, as the browser does. */
  const shared = () => {
    const held = new Map<string, string>();
    const listeners = new Map<number, Set<(key: string | null) => void>>();
    const told = (from: number, key: string) => {
      for (const [window, heard] of listeners)
        if (window !== from) for (const listener of heard) listener(key);
    };
    return (window: number) => ({
      keys: () => [...held.keys()],
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => {
        held.set(key, value);
        told(window, key);
      },
      removeItem: (key: string) => {
        held.delete(key);
        told(window, key);
      },
      subscribe: (listener: (key: string | null) => void) => {
        const heard = listeners.get(window) ?? new Set();
        heard.add(listener);
        listeners.set(window, heard);
        return () => heard.delete(listener);
      },
    });
  };

  it("build on what another window pinned since, and hear it as it lands", () => {
    const storage = shared();
    const first = new BrowserPreferences(storage(1));
    const second = new BrowserPreferences(storage(2));
    for (const preferences of [first, second])
      preferences.setScope({ deploymentId: "dep", userId: "ada" });
    let heard = 0;
    const stop = first.subscribe(() => heard++);
    // Both windows read the pins before either changed them.
    expect(first.pinnedItems).toEqual([]);
    expect(second.pinnedItems).toEqual([]);

    first.togglePinnedItem("plugin:a");
    expect(heard).toBe(1);
    second.togglePinnedItem("plugin:b");
    expect(second.pinnedItems).toEqual(["plugin:a", "plugin:b"]);
    expect(heard).toBeGreaterThan(1);
    expect(first.pinnedItems).toEqual(["plugin:a", "plugin:b"]);

    second.forgetPinnedItems(["plugin:a"]);
    expect(first.pinnedItems).toEqual(["plugin:b"]);
    stop();
    // Another person's pins, or none listening: nothing more is heard.
    const before = heard;
    second.togglePinnedItem("plugin:c");
    expect(heard).toBe(before);
    expect(first.pinnedItems).toEqual(["plugin:b", "plugin:c"]);
  });

  it("keeps the saved Favorites when storage refuses an addition", () => {
    const { storage } = memory();
    const scope = { deploymentId: "dep", userId: "ada" };
    const first = new BrowserPreferences(storage);
    first.setScope(scope);
    first.pinnedItems = ["plugin:a", "plugin:b"];
    storage.setItem = () => {
      throw new Error("storage full");
    };
    first.togglePinnedItem("plugin:c");
    expect(first.pinnedItems).toEqual(["plugin:a", "plugin:b", "plugin:c"]);
    const next = new BrowserPreferences(storage);
    next.setScope(scope);
    expect(next.pinnedItems).toEqual(["plugin:a", "plugin:b"]);
  });

  it("lets another window add to the list when it hears a new Favorite", () => {
    const storage = shared();
    const first = new BrowserPreferences(storage(1));
    const second = new BrowserPreferences(storage(2));
    const scope = { deploymentId: "dep", userId: "ada" };
    first.setScope(scope);
    second.setScope(scope);
    first.pinnedItems = ["plugin:a"];
    const stop = second.subscribe(() => {
      stop();
      second.togglePinnedItem("plugin:c");
    });
    first.togglePinnedItem("plugin:b");
    const next = new BrowserPreferences(storage(3));
    next.setScope(scope);
    expect(next.pinnedItems).toEqual(["plugin:a", "plugin:b", "plugin:c"]);
  });

  it("take no more once full", () => {
    const { storage } = memory();
    const preferences = new BrowserPreferences(storage);
    preferences.setScope({ deploymentId: "dep", userId: "ada" });
    for (let n = 0; n < startPagePinLimit + 1; n++) preferences.togglePinnedItem(`plugin:${n}`);
    expect(preferences.pinnedItems).toHaveLength(startPagePinLimit);
    expect(preferences.pinnedItems).not.toContain(`plugin:${startPagePinLimit}`);
  });

  it("last the session when storage refuses them", () => {
    const preferences = new BrowserPreferences({
      keys: () => {
        throw new Error("blocked");
      },
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    preferences.setScope({ deploymentId: "dep", userId: "ada" });
    const stop = preferences.subscribe(() => undefined);
    preferences.pinnedItems = ["plugin:p1"];
    expect(preferences.pinnedItems).toEqual(["plugin:p1"]);
    preferences.togglePinnedItem("plugin:p2");
    expect(preferences.pinnedItems).toEqual(["plugin:p1", "plugin:p2"]);
    stop();
    expect(preferences.pinnedItems).toEqual(["plugin:p1", "plugin:p2"]);
  });
});
