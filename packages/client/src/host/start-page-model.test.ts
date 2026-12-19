import { describe, expect, it } from "vitest";
import { BrowserProfileIdSchema } from "@opensteer/core";
import type { BrowserHistoryPage } from "./browser-history.js";
import {
  computerNotReadyStatus,
  ownerViewComputerReadiness,
} from "../integrations/computer-reasons.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import type { TranscriptFixtureSnapshot } from "./client.js";
import { placeList, samePlaceListSource } from "./places.js";
import {
  startPageEnterRow,
  startPageIndex,
  startPageModel,
  startPageResults,
  detectStartPageInput,
  profileTint,
  profileBadgesVisible,
  profileAwayWords,
  startPageResultProfile,
} from "./start-page-model.js";
const now = () => new Date("2026-10-19T12:00:00.000Z");
// The mock world's profiles: Personal and Work on the main Mac, Travel on a Mac that is asleep.
const personal = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000001");
const work = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000002");
const travel = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000005");
const page = (
  profileId: BrowserHistoryPage["profileId"],
  url: string,
  typedCount = 0,
): BrowserHistoryPage => ({
  profileId,
  url,
  title: "",
  typedCount,
  visitCount: 1,
  lastVisitAt: now().toISOString(),
});
describe("start page projection", () => {
  it("joins authorized profile and computer metadata and invalidates when metadata changes", () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      const snapshot = client.getSnapshot();
      const places = placeList(snapshot);
      const web = places.filter((place) => place.kind === "page");
      expect(web.every((place) => place.identity && place.device)).toBe(true);
      expect(web.some((place) => place.identity?.kind === "guest")).toBe(true);
      expect(
        samePlaceListSource(snapshot, {
          ...snapshot,
          browserProfiles: [...snapshot.browserProfiles],
        }),
      ).toBe(false);
      const missing = placeList({ ...snapshot, browserProfiles: [] }).find(
        (place) => place.identity?.kind === "profile",
      );
      expect(missing?.identity).toMatchObject({
        kind: "profile",
        name: missing?.tab.kind === "page" ? missing.tab.profile?.name : undefined,
        initial:
          missing?.tab.kind === "page" && missing.tab.profile?.name
            ? Array.from(missing.tab.profile.name.trim())[0]?.toLocaleUpperCase()
            : undefined,
        available: missing?.tab.state !== "unavailable",
      });
      expect(profileTint("immutable")).toBe(profileTint("immutable"));
      expect(profileBadgesVisible(web)).toBe(true);
      expect(profileBadgesVisible(web.filter((place) => place.identity?.kind === "guest"))).toBe(
        false,
      );
    } finally {
      client.dispose();
    }
  });
  it("says where each profile lives from its home, and refuses one whose home is away by name", () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      const snapshot: TranscriptFixtureSnapshot = {
        ...client.getSnapshot(),
        connection: "connected",
      };
      const id = (name: string) => snapshot.machines.find((machine) => machine.name === name)!.id;
      const rows = (localMachineId: string | null, source: TranscriptFixtureSnapshot = snapshot) =>
        Object.fromEntries(
          startPageIndex({ snapshot: source, localMachineId }).profiles.map((profile) => [
            profile.presentation.name,
            {
              device: profile.device?.name ?? null,
              available: profile.available,
              refusal: profileAwayWords(profile),
            },
          ]),
        );
      const here = rows(id("Mac mini"));
      expect(here.Work).toEqual({ device: null, available: true, refusal: null });
      expect(here.Shopping).toEqual({ device: "Alex's iPhone", available: true, refusal: null });
      expect(here.Travel).toEqual({
        device: "Studio iMac",
        available: false,
        refusal: "Travel is on Studio iMac, which is offline.",
      });
      expect(here.Guest).toEqual({ device: null, available: true, refusal: null });
      const runnerId = snapshot.browserProfiles.find((p) => p.id === travel)!.homeRunnerId!;
      const placement = {
        kind: "runner" as const,
        runnerId,
        environmentIds: [],
        runtimeId: null,
        label: "Cloud",
        available: true,
        hosted: { browserId: "e1", computerId: id("Studio iMac"), profileId: travel },
      };
      const hosted = { ...snapshot, browserPlacements: [placement] };
      expect(rows(null, hosted).Travel).toEqual({
        device: "Studio iMac",
        available: true,
        refusal: null,
      });
      expect(
        rows(null, { ...hosted, browserPlacements: [{ ...placement, available: false }] }).Travel
          ?.available,
      ).toBe(false);
      // A browser tab is at no device, so it names every one.
      expect(rows(null).Work?.device).toBe("Mac mini");
      // A profile from before homes names nothing until its first open chooses.
      const old = {
        ...snapshot,
        browserProfiles: snapshot.browserProfiles.map((profile) =>
          profile.name === "Travel" ? { ...profile, homeRunnerId: null } : profile,
        ),
      };
      expect(rows(id("Mac mini"), old).Travel).toEqual({
        device: null,
        available: true,
        refusal: null,
      });
      // Its own device being away refuses a profile too, named, though no label shows it.
      const asleep = {
        ...snapshot,
        machines: snapshot.machines.map((machine) =>
          machine.name === "Mac mini" ? { ...machine, status: "offline" as const } : machine,
        ),
      };
      expect(rows(id("Mac mini"), asleep).Work).toEqual({
        device: null,
        available: false,
        refusal: "Work is on Mac mini, which is offline.",
      });
    } finally {
      client.dispose();
    }
  });
  it("uses device default (explicit preference then availability); ranks explicit actions and groups local apps first", async () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      const snapshot = client.getSnapshot();
      const approved = await client.listApprovedComputerApps();
      const source = placeList(snapshot).find(
        (place) => place.kind === "page" && place.tab.openedBy !== "person" && place.tab.profile,
      )!;
      const profileId = source.tab.profile!.profileId;
      const model = startPageModel({
        snapshot,
        approvedApps: approved,
        preference: { kind: "guest" },
        query: "calendar",
        localMachineId: approved[0]!.machineId,
      });
      // Rule 1: New tab uses this device's preference, never inheriting from an open tab.
      expect(model.choice).toEqual({ kind: "guest" });
      expect(
        model.results.some(
          (row) => row.action.kind === "open-tab" && row.label.startsWith("Open "),
        ),
      ).toBe(true);
      // A task holding the app gives no task view to switch to: the row opens the person's own
      // window tab in an independent row.
      const notes = startPageModel({ snapshot, approvedApps: approved, query: "notes" }).results;
      expect(notes).toContainEqual(
        expect.objectContaining({
          kind: "app",
          action: expect.objectContaining({ kind: "open-tab" }),
        }),
      );
      expect(notes.filter((row) => row.title === "Notes")).toHaveLength(1);
      expect(model.groups[0]?.machineId).toBe(approved[0]!.machineId);
      // Missing preference falls back via availability rather than staying stuck on the missing ID.
      expect(
        startPageModel({
          snapshot,
          query: "",
          preference: { kind: "profile", profileId: "bpr_missing" },
        }).choice,
      ).not.toEqual({ kind: "profile", profileId: "bpr_missing" });
      const explicit = { kind: "profile" as const, profileId };
      expect(startPageModel({ snapshot, query: "", preference: explicit }).choice).toEqual(
        explicit,
      );
      // Word prefixes, not substrings: "otes" is inside "Notes" but begins no word.
      expect(
        startPageModel({ snapshot, approvedApps: approved, query: "otes" }).results.some(
          (row) => row.action.kind === "open-tab",
        ),
      ).toBe(false);
      // At most eight rows, including the default search.
      expect(
        startPageModel({ snapshot, approvedApps: approved, query: "a" }).results.length,
      ).toBeLessThanOrEqual(8);
      const title = source.title;
      expect(startPageModel({ snapshot, query: title }).results[0]?.action.kind).toBe("search-web");
    } finally {
      client.dispose();
    }
  });
  it("lists a computer that can't show its apps after every one that can, says why, and finds its apps last", async () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      await client.load();
      const approvedApps = await client.listApprovedComputerApps();
      const machine = (name: string) =>
        client.getSnapshot().machines.find((candidate) => candidate.name === name)!;
      const studio = machine("Studio Mac");
      const mini = machine("Mac mini");
      const pixel = machine("Pixel 7");
      const index = (snapshot = client.getSnapshot()) =>
        startPageIndex({ snapshot, approvedApps, localMachineId: mini.id });
      const groups = (snapshot?: TranscriptFixtureSnapshot) =>
        index(snapshot).groups.map((group) => [group.label, group.readiness]);

      expect(groups()).toEqual([
        ["Mac mini", null],
        ["Studio Mac", null],
        ["Pixel 7", null],
        ["Work iPhone", null],
      ]);

      // The view's own answer, before any view is asked for; the rows that open come first.
      client.setMachineStatus(studio.id, "offline");
      expect(groups()).toEqual([
        ["Mac mini", null],
        ["Pixel 7", null],
        ["Work iPhone", null],
        ["Studio Mac", "offline"],
      ]);
      expect(
        index()
          .apps.filter((entry) => entry.group.machineId === studio.id)
          .every((entry) => !entry.available),
      ).toBe(true);
      expect(
        index()
          .apps.filter((entry) => entry.group.machineId !== studio.id)
          .every((entry) => entry.available),
      ).toBe(true);

      // Typing still finds the app, says why in place of what Enter does, and ranks it after
      // anything that opens — here a recent site — though never after the search.
      const keynote = startPageResults(index(), {
        query: "keynote",
        choice: { kind: "guest" },
        history: [
          {
            profileId: personal,
            url: "https://keynote.example/",
            title: "",
            typedCount: 0,
            visitCount: 1,
            lastVisitAt: now().toISOString(),
          },
        ],
      });
      expect(keynote.map((row) => [row.kind, row.title, row.label, row.available])).toEqual([
        ["search", "keynote", "Search the web · Guest", true],
        // A page opens in the profile it was visited in, whatever typing opens with.
        ["recent", "keynote.example", "Go to site · Personal", true],
        ["app", "Keynote", "Offline", false],
      ]);
      expect(keynote[2]).toMatchObject({
        notReady: "offline",
        action: { kind: "open-tab", target: { computerId: studio.id } },
      });

      // Every reason a Mac or phone gives its views, in a word or two its owner can act on.
      client.setMachineStatus(studio.id, "online");
      client.setComputerUseReadiness(studio.id, "permission-required");
      client.setMachineStatus(pixel.id, "update-pending");
      expect(groups()).toEqual([
        ["Mac mini", null],
        ["Work iPhone", null],
        ["Studio Mac", "screen-recording-required"],
        ["Pixel 7", "update-pending"],
      ]);
      expect(computerNotReadyStatus("screen-recording-required")).toEqual({
        label: "Needs permission",
        tone: "attention",
      });
      expect(computerNotReadyStatus("update-pending")).toEqual({
        label: "Needs update",
        tone: "attention",
      });
      expect(computerNotReadyStatus("offline")).toEqual({ label: "Offline", tone: "away" });
      client.setComputerUseReadiness(studio.id, "unavailable");
      expect(index().groups.find((group) => group.machineId === studio.id)?.readiness).toBe(
        "native-unavailable",
      );

      // Back, each in its own place again.
      client.setComputerUseReadiness(studio.id, "ready");
      client.setMachineStatus(pixel.id, "online");
      expect(groups()).toEqual([
        ["Mac mini", null],
        ["Studio Mac", null],
        ["Pixel 7", null],
        ["Work iPhone", null],
      ]);

      // Back but not yet saying what it can show — the Host's word for a computer the moment it
      // reattaches — is on its way, not out of date. Apps nobody may see are not that.
      const live = client.getSnapshot();
      const reattached = (machineId: string, apps: [] | null) => ({
        ...live,
        machines: live.machines.map((machine) =>
          machine.id === machineId
            ? {
                ...machine,
                apps,
                phoneDisplay:
                  machine.phoneDisplay && apps?.length === 0
                    ? {
                        ...machine.phoneDisplay,
                        view: {
                          state: "unavailable" as const,
                          reason: { kind: "connecting" as const },
                        },
                      }
                    : machine.phoneDisplay,
                computerUse: machine.computerUse && {
                  ...machine.computerUse,
                  displayStreamSupported: false,
                  ownerViewVersion: undefined,
                  state: "unavailable" as const,
                },
              }
            : machine,
        ),
      });
      const readinessOf = (snapshot: TranscriptFixtureSnapshot, machineId: string) =>
        index(snapshot).groups.find((group) => group.machineId === machineId)?.readiness;
      expect(readinessOf(reattached(studio.id, []), studio.id)).toBe("connecting");
      expect(readinessOf(reattached(pixel.id, []), pixel.id)).toBe("connecting");
      expect(readinessOf(reattached(studio.id, null), studio.id)).toBe("unsupported");
      expect(computerNotReadyStatus("connecting")).toEqual({ label: "Connecting…", tone: "away" });

      // A phone its owner paused can show nothing new, though a view already open sits it out.
      const paused = {
        ...live,
        machines: live.machines.map((machine) =>
          machine.id === pixel.id && machine.computerUse
            ? {
                ...machine,
                phoneDisplay: machine.phoneDisplay && {
                  ...machine.phoneDisplay,
                  view: { state: "unavailable" as const, reason: { kind: "paused" as const } },
                },
                computerUse: {
                  ...machine.computerUse,
                  detail: "Paused on the phone",
                  state: "unavailable" as const,
                },
              }
            : machine,
        ),
      };
      expect(readinessOf(paused, pixel.id)).toBe("paused");
      expect(
        ownerViewComputerReadiness(
          paused.machines.find((machine) => machine.id === pixel.id),
          true,
        ),
      ).toBeNull();
      expect(computerNotReadyStatus("paused")).toEqual({ label: "Paused", tone: "away" });

      // Losing the Host is not the computers' doing: none folds, though none opens until it's back.
      const reconnecting = { ...client.getSnapshot(), connection: "connecting" as const };
      expect(groups(reconnecting)).toEqual([
        ["Mac mini", null],
        ["Studio Mac", null],
        ["Pixel 7", null],
        ["Work iPhone", null],
      ]);
      expect(index(reconnecting).apps.some((entry) => entry.available)).toBe(false);
    } finally {
      client.dispose();
    }
  });
  it("finds recent sites by their host's start and open tabs by any word, as the sidebar does", async () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      await client.load();
      const index = startPageIndex({ snapshot: client.getSnapshot() });
      const history = [
        {
          profileId: personal,
          url: "https://www.notion.so/",
          title: "",
          typedCount: 0,
          visitCount: 1,
          lastVisitAt: now().toISOString(),
        },
      ];
      const recent = (query: string) =>
        startPageResults(index, { query, choice: { kind: "guest" }, history }).some(
          (row) => row.kind === "recent",
        );
      expect(recent("notion")).toBe(true);
      expect(recent("notion.s")).toBe(true);
      expect(recent("www.notion")).toBe(true);
      // A host is found by a word's start, never from inside one.
      expect(recent("otion")).toBe(false);
      const tab = index.places.find(
        (entry) => entry.place.kind === "page" && entry.place.title.trim().includes(" "),
      )!.place;
      const words = tab.title.trim().split(/\s+/u);
      const switches = startPageResults(index, {
        query: [...words].reverse().join(" "),
        choice: { kind: "guest" },
      });
      expect(switches.some((row) => row.kind === "tab" && row.place?.key === tab.key)).toBe(true);
    } finally {
      client.dispose();
    }
  });

  it("finds a tab by its group's name, and folds again only the tabs a change touched", async () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      await client.load();
      const before = client.getSnapshot();
      const places = placeList(before);
      const group = before.tabs.layout.items.flatMap((item) =>
        item.kind === "group" ? [item.group] : [],
      )[0]!;
      const grouped = new Set<string>(group.tabIds);
      const switchesFor = (snapshot: typeof before, query: string) =>
        startPageResults(startPageIndex({ snapshot, places }), {
          query,
          choice: { kind: "guest" },
        }).flatMap((row) => (row.kind === "tab" && row.place ? [row.place.key] : []));
      expect(switchesFor(before, "Zanzibar")).toEqual([]);

      // Nothing changed: every tab's words are the ones folded last time.
      const first = startPageIndex({ snapshot: before, places });
      const again = startPageIndex({ snapshot: before, places });
      again.places.forEach((entry, at) => expect(entry).toBe(first.places[at]));

      // The group is renamed: its tabs are found by the new name, and only they fold again.
      await client.updateTabGroup({ groupId: group.groupId, name: "Zanzibar" });
      const after = client.getSnapshot();
      expect(new Set(switchesFor(after, "Zanzibar"))).toEqual(grouped);
      startPageIndex({ snapshot: after, places }).places.forEach((entry, at) =>
        grouped.has(entry.place.tab.tabId)
          ? expect(entry).not.toBe(first.places[at])
          : expect(entry).toBe(first.places[at]),
      );
    } finally {
      client.dispose();
    }
  });

  it("distinguishes addresses from search without opening unsafe schemes", () => {
    expect(detectStartPageInput("example.com/path?q=x")).toEqual({
      kind: "url",
      url: "https://example.com/path?q=x",
    });
    expect(detectStartPageInput("localhost:3000/test")).toEqual({
      kind: "url",
      url: "http://localhost:3000/test",
    });
    expect(detectStartPageInput("two words")).toEqual({ kind: "search", query: "two words" });
    expect(detectStartPageInput("javascript:alert(1)").kind).toBe("invalid");
    expect(detectStartPageInput("https://me:secret@example.com").kind).toBe("invalid");
    expect(detectStartPageInput(" ")).toEqual({ kind: "empty" });
  });

  it("opens each page from history in the profile it was visited in, apart from what is typed", async () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      await client.load();
      const index = startPageIndex({ snapshot: client.getSnapshot() });
      const unlisted = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-00000000000f");
      const history = [
        page(work, "https://mail.example/", 1),
        page(personal, "https://mail.example/", 1),
        page(travel, "https://mail.example/inbox"),
        page(unlisted, "https://mail.example/secret"),
      ];
      const rows = startPageResults(index, {
        query: "mail.example",
        choice: { kind: "guest" },
        history,
      });
      expect(
        rows.map((row) => [
          row.kind,
          row.title,
          row.label,
          row.available,
          row.action.kind === "open-url" ? row.action.target.identity : null,
        ]),
      ).toEqual([
        // What is typed opens with the chosen profile, here Guest.
        ["address", "mail.example", "Go to site · Guest", true, { kind: "guest" }],
        // The same address in two profiles is two rows: each signs in as someone else.
        ["recent", "mail.example", "Go to site · Work", true, { kind: "profile", profileId: work }],
        [
          "recent",
          "mail.example",
          "Go to site · Personal",
          true,
          { kind: "profile", profileId: personal },
        ],
        // A profile whose computer is away says so: its page can't open now.
        [
          "recent",
          "mail.example/inbox",
          "Go to site · Travel",
          false,
          { kind: "profile", profileId: travel },
        ],
      ]);
      // A profile not listed now is left out; each row remembers whose history keeps it.
      expect(rows.some((row) => row.historyProfileId === unlisted)).toBe(false);
      expect(rows[1]).toMatchObject({
        historyUrl: "https://mail.example/",
        historyProfileId: work,
      });
      // Only the chosen profile's own page is the typed row's: Guest keeps none.
      expect(rows[0]!.historyUrl).toBeUndefined();
      const chosen = startPageResults(index, {
        query: "mail.example",
        choice: { kind: "profile", profileId: personal },
        history,
      });
      expect(chosen[0]).toMatchObject({
        kind: "address",
        historyUrl: "https://mail.example/",
        historyProfileId: personal,
      });
      // Typed with Personal, its own page is the same row; Work's stays apart.
      expect(chosen.filter((row) => row.title === "mail.example").map((row) => row.label)).toEqual([
        "Go to site · Personal",
        "Go to site · Work",
      ]);
      // Whose profile each row opens with, for its refusals: a page its own, a search the chosen.
      expect(startPageResultProfile(index, rows[1]!, { kind: "guest" }).presentation.name).toBe(
        "Work",
      );
      expect(startPageResultProfile(index, rows[0]!, { kind: "guest" }).presentation.name).toBe(
        "Guest",
      );
      expect(
        startPageResultProfile(
          index,
          {
            action: {
              kind: "open-url",
              target: { identity: { kind: "profile", profileId: unlisted } },
              url: "https://x.example/",
            },
          },
          { kind: "guest" },
        ),
      ).toMatchObject({ available: false, presentation: { name: "Profile unavailable" } });
    } finally {
      client.dispose();
    }
  });

  it("ranks best open tab or starting app first under lead: open-tab, with web row second", async () => {
    const client = new MockHostClient({ latencyMs: 0, now });
    try {
      await client.load();
      const snapshot = client.getSnapshot();
      const approvedApps = await client.listApprovedComputerApps();
      const pluginsResult = await client.rpc["plugins.installed.list"]({ hasPage: true });
      const plugins = pluginsResult.ok ? (pluginsResult.data.plugins ?? []) : [];
      const index = startPageIndex({ snapshot, approvedApps, plugins });

      // Words matching a tab put that tab first, then Search the web, then remaining matches.
      const launch = startPageResults(index, {
        query: "launch",
        choice: { kind: "guest" },
        lead: "open-tab",
        limit: 12,
        history: [
          {
            profileId: work,
            url: "https://launch.example/",
            title: "Launch guide",
            typedCount: 1,
            visitCount: 1,
            lastVisitAt: now().toISOString(),
          },
        ],
      });
      expect(launch[0]?.kind).toBe("tab");
      expect(launch[1]?.kind).toBe("search");
      // Remaining open tabs come before Recent under lead: "open-tab".
      const firstRecent = launch.findIndex((row) => row.kind === "recent");
      const lastTab = launch.findLastIndex((row) => row.kind === "tab");
      expect(firstRecent).toBeGreaterThan(lastTab);
      expect(startPageEnterRow(launch)).toBe(launch[0]);

      // An exact-address open tab wins over Go; a partial host match does not.
      const exactPage = index.places.find(
        (entry) =>
          entry.place.kind === "page" &&
          entry.place.availability !== "unavailable" &&
          typeof entry.place.tab.url === "string" &&
          entry.place.tab.url.startsWith("https://"),
      )!.place;
      const exactUrl = exactPage.tab.url!;
      const exactHost = new URL(exactUrl).host;
      const exactRows = startPageResults(index, {
        query: exactUrl,
        choice: { kind: "guest" },
        lead: "open-tab",
      });
      expect(exactRows[0]).toMatchObject({ kind: "tab", key: exactPage.key });
      expect(exactRows[1]).toMatchObject({ kind: "address", action: { kind: "open-url" } });

      // Under lead: "exact-tab" (New tab), exact address also switches to the open tab,
      // while plain words still lead with Search the web.
      const exactNewTab = startPageResults(index, {
        query: exactUrl,
        choice: { kind: "guest" },
        lead: "exact-tab",
      });
      expect(exactNewTab[0]).toMatchObject({ kind: "tab", key: exactPage.key });
      expect(exactNewTab[1]).toMatchObject({ kind: "address", action: { kind: "open-url" } });
      expect(
        startPageResults(index, {
          query: "coffee",
          choice: { kind: "guest" },
          lead: "exact-tab",
        })[0]?.kind,
      ).toBe("search");
      // Default lead: "web" keeps navigate first for desktop address bars.
      expect(startPageResults(index, { query: exactUrl, choice: { kind: "guest" } })[0]?.kind).toBe(
        "address",
      );

      // A different path/host (partial match) keeps Go first even under lead: "open-tab".
      const subHost = `sub.${exactHost}`;
      const partialRows = startPageResults(index, {
        query: subHost,
        choice: { kind: "guest" },
        lead: "open-tab",
      });
      expect(partialRows[0]).toMatchObject({
        kind: "address",
        action: { kind: "open-url", url: `https://${subHost}/` },
      });

      // No matching tab: an app whose name starts with the phrase leads; inside-word matches do not.
      const calendar = startPageResults(index, {
        query: "calendar",
        choice: { kind: "guest" },
        lead: "open-tab",
      });
      expect(calendar[0]).toMatchObject({ kind: "app", title: "Calendar" });
      expect(calendar[1]?.kind).toBe("search");

      const budget = startPageResults(index, {
        query: "budget",
        choice: { kind: "guest" },
        lead: "open-tab",
      });
      expect(budget[0]?.kind).toBe("search");
      expect(budget.some((row) => row.title === "Trip budget")).toBe(true);

      const trip = startPageResults(index, {
        query: "trip",
        choice: { kind: "guest" },
        lead: "open-tab",
      });
      expect(trip[0]).toMatchObject({ kind: "app", title: "Trip budget" });
      expect(trip[1]?.kind).toBe("search");

      // Unavailable tabs are never the best match ahead of Search the web.
      const unavailable = startPageResults(index, {
        query: "old draft",
        choice: { kind: "guest" },
        lead: "open-tab",
      });
      expect(unavailable[0]?.kind).toBe("search");
      expect(unavailable[1]).toMatchObject({ kind: "tab", title: "Old draft", available: false });

      // includeWeb: false omits web, suggestion and recent rows; unavailable-only yields null enter row.
      const noWebUnavailable = startPageResults(index, {
        query: "old draft",
        choice: { kind: "guest" },
        lead: "open-tab",
        includeWeb: false,
      });
      expect(noWebUnavailable).toHaveLength(1);
      expect(noWebUnavailable[0]).toMatchObject({ title: "Old draft", available: false });
      expect(startPageEnterRow(noWebUnavailable)).toBeNull();

      const noWebApps = startPageResults(index, {
        query: "budget",
        choice: { kind: "guest" },
        lead: "open-tab",
        includeWeb: false,
        history: [
          {
            profileId: work,
            url: "https://budget.example/",
            title: "Budget",
            typedCount: 1,
            visitCount: 1,
            lastVisitAt: now().toISOString(),
          },
        ],
      });
      expect(noWebApps.some((row) => row.kind === "search" || row.kind === "recent")).toBe(false);
      expect(startPageEnterRow(noWebApps)).toMatchObject({ title: "Trip budget" });

      // preferredPlaceKeys stable-partitions equal-scoring tab matches (e.g. tabs in the same group).
      const group = snapshot.tabs.layout.items.flatMap((item) =>
        item.kind === "group" ? [item.group] : [],
      )[0]!;
      const lastInGroup = group.tabIds.at(-1)!;
      const byGroup = startPageResults(index, {
        query: "prep",
        choice: { kind: "guest" },
        lead: "open-tab",
        preferredPlaceKeys: new Set([lastInGroup]),
      });
      expect(byGroup[0]).toMatchObject({ kind: "tab", key: lastInGroup });

      // limit is honoured (Tabs passes 12; default caps at 8).
      const manyHistory: BrowserHistoryPage[] = Array.from({ length: 15 }, (_, at) => ({
        profileId: work,
        url: `https://alpha-${at}.example/`,
        title: `Alpha ${at}`,
        typedCount: 1,
        visitCount: 1,
        lastVisitAt: now().toISOString(),
      }));
      expect(
        startPageResults(index, {
          query: "alpha",
          choice: { kind: "guest" },
          lead: "open-tab",
          history: manyHistory,
        }),
      ).toHaveLength(8);
      expect(
        startPageResults(index, {
          query: "alpha",
          choice: { kind: "guest" },
          lead: "open-tab",
          limit: 12,
          history: manyHistory,
        }),
      ).toHaveLength(12);

      // Non-page tabs (windows/plugins/phones) whose title resembles a URL never win as exact URL.
      const places = placeList(snapshot);
      const pagePlace = places.find((each) => each.kind === "page" && each.tab.url)!;
      const tabKey = (id: string) => id as (typeof places)[number]["key"];
      const windowNamedLikeUrl = {
        ...places[0]!,
        kind: "window" as const,
        key: tabKey("window:example"),
        title: "example.com",
        site: null,
        tab: { ...places[0]!.tab, tabId: tabKey("window:example"), url: undefined },
      };
      const mixedIndex = startPageIndex({
        snapshot,
        places: [windowNamedLikeUrl, ...places],
        approvedApps,
      });
      for (const lead of ["exact-tab", "open-tab"] as const) {
        const rows = startPageResults(mixedIndex, {
          query: "example.com",
          choice: { kind: "guest" },
          lead,
        });
        expect(rows[0]).toMatchObject({
          kind: "address",
          action: { kind: "open-url", url: "https://example.com/" },
        });
      }

      // Explicit typed URL preserves host and case-sensitive path instead of silently snapping to a
      // historical www./lowercased entry; accepted autocomplete completion still resolves history.
      const wwwDocsPlace = {
        ...pagePlace,
        key: tabKey("tab:www-docs"),
        title: "Example Docs",
        site: "example.com",
        tab: {
          ...pagePlace.tab,
          tabId: tabKey("tab:www-docs"),
          url: "https://www.example.com/docs",
          title: "Example Docs",
        },
      };
      const docsIndex = startPageIndex({ snapshot, places: [wwwDocsPlace, ...places] });
      const typedHistory: BrowserHistoryPage[] = [
        {
          profileId: work,
          url: "https://www.example.com/docs",
          title: "Example Docs",
          typedCount: 3,
          visitCount: 5,
          lastVisitAt: now().toISOString(),
        },
      ];
      const explicitCase = startPageResults(docsIndex, {
        query: "example.com/Docs",
        choice: { kind: "guest" },
        history: typedHistory,
        lead: "exact-tab",
      });
      expect(explicitCase[0]).toMatchObject({
        kind: "address",
        action: { kind: "open-url", url: "https://example.com/Docs" },
      });
      const explicitScheme = startPageResults(docsIndex, {
        query: "https://example.com/docs",
        choice: { kind: "guest" },
        history: typedHistory,
        lead: "web",
      });
      expect(explicitScheme[0]).toMatchObject({
        kind: "address",
        action: { kind: "open-url", url: "https://example.com/docs" },
      });
      const acceptedCompletion = startPageResults(docsIndex, {
        query: "example.com/do",
        completion: "example.com/docs",
        choice: { kind: "guest" },
        history: typedHistory,
        lead: "web",
      });
      expect(acceptedCompletion[0]).toMatchObject({
        kind: "address",
        action: { kind: "open-url", url: "https://www.example.com/docs" },
      });
      // After ArrowRight/End accepts the completion (raw = completion, completion = null), the
      // historical www. URL is still preserved until the user edits it.
      const committedCompletion = startPageResults(docsIndex, {
        query: "example.com/docs",
        completion: null,
        choice: { kind: "guest" },
        history: typedHistory,
        lead: "web",
      });
      expect(committedCompletion[0]).toMatchObject({
        kind: "address",
        action: { kind: "open-url", url: "https://www.example.com/docs" },
      });

      // Colliding page tabs across profiles/devices include provenance in `detail`.
      const workProfile = snapshot.browserProfiles.find((profile) => profile.name === "Work")!;
      const tabWork = {
        ...pagePlace,
        key: tabKey("tab:collide-work"),
        title: "Billing",
        site: "billing.example",
        identity: {
          kind: "profile" as const,
          profileId: workProfile.id,
          name: "Work",
          initial: "W",
          tint: "#6e77c7",
          available: true,
        },
        device: { machineId: "dev_1", name: "Mac mini" },
        tab: {
          ...pagePlace.tab,
          tabId: tabKey("tab:collide-work"),
          url: "https://billing.example/",
        },
      };
      const tabGuestA = {
        ...tabWork,
        key: tabKey("tab:collide-guest-a"),
        identity: { kind: "guest" as const, name: "Guest" as const },
        tab: { ...tabWork.tab, tabId: tabKey("tab:collide-guest-a") },
      };
      const tabGuestB = {
        ...tabGuestA,
        key: tabKey("tab:collide-guest-b"),
        device: { machineId: "dev_2", name: "Alex's iPhone" },
        tab: { ...tabGuestA.tab, tabId: tabKey("tab:collide-guest-b") },
      };
      const collidingIndex = startPageIndex({
        snapshot,
        places: [tabWork, tabGuestA, tabGuestB],
      });
      const collidingRows = startPageResults(collidingIndex, {
        query: "billing",
        choice: { kind: "guest" },
        lead: "open-tab",
      }).filter((row) => row.kind === "tab");
      expect(collidingRows.map((row) => row.detail)).toEqual([
        "https://billing.example/ · Work",
        "https://billing.example/ · Guest · Mac mini",
        "https://billing.example/ · Guest · Alex's iPhone",
      ]);

      // Exact URL with Guest selected still switches to an existing Work tab at that exact URL.
      const guestExactWork = startPageResults(startPageIndex({ snapshot, places: [tabWork] }), {
        query: "billing.example",
        choice: { kind: "guest" },
        lead: "open-tab",
      });
      expect(guestExactWork[0]).toMatchObject({ kind: "tab", key: tabKey("tab:collide-work") });

      // preferredPlaceKeys wins equal-score ties, but loses to a genuinely stronger outside match.
      const scopedWeak = {
        ...pagePlace,
        key: tabKey("tab:scoped-weak"),
        title: "Quarterly report notes",
        tab: {
          ...pagePlace.tab,
          tabId: tabKey("tab:scoped-weak"),
          url: "https://docs.example/notes",
        },
      };
      const outsideStrong = {
        ...pagePlace,
        key: tabKey("tab:outside-strong"),
        title: "Notes",
        tab: {
          ...pagePlace.tab,
          tabId: tabKey("tab:outside-strong"),
          url: "https://notes.example/",
        },
      };
      const strengthIndex = startPageIndex({ snapshot, places: [scopedWeak, outsideStrong] });
      const strengthRows = startPageResults(strengthIndex, {
        query: "notes",
        choice: { kind: "guest" },
        lead: "open-tab",
        preferredPlaceKeys: new Set([tabKey("tab:scoped-weak")]),
      });
      expect(strengthRows[0]).toMatchObject({ kind: "tab", key: tabKey("tab:outside-strong") });
    } finally {
      client.dispose();
    }
  });

  it("handles an empty profile list and an unlisted profile choice without crashing or mislabeling as Guest", () => {
    const emptyIndex = {
      profiles: [],
      groups: [],
      places: [],
      apps: [],
      plugins: [],
      connected: true,
    };
    const rows = startPageResults(emptyIndex, {
      query: "example.com",
      choice: { kind: "profile", profileId: "bpr_deleted" },
    });
    expect(rows[0]?.label).not.toContain("Guest");
    expect(rows[0]?.available).toBe(false);

    const guestOnly = {
      ...emptyIndex,
      profiles: [
        {
          identity: { kind: "guest" as const },
          presentation: { kind: "guest" as const, name: "Guest" as const },
          device: null,
          away: null,
          available: true,
        },
      ],
    };
    const deletedRows = startPageResults(guestOnly, {
      query: "example.com",
      choice: { kind: "profile", profileId: "bpr_deleted" },
    });
    expect(deletedRows[0]?.label).not.toContain("Guest");
    expect(deletedRows[0]?.available).toBe(false);
  });
});
