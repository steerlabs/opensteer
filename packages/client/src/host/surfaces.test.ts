import { DeviceIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  BrowserSessionIdSchema,
  createId,
  SequenceSchema,
  TabIdSchema,
  ThreadIdSchema,
  type Tab,
  type ThreadStatus,
} from "@opensteer/core";
import { lastTabIcon } from "@opensteer/protocol";
import { MockHostClient } from "../mock/mock-host-client.js";
import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import type { HostSnapshot, PlaceEntry, TaskEntry } from "./client.js";
import {
  conversationSurfaces,
  currentPlaces,
  liveWork,
  messagePages,
  placeDetail,
  placeEnding,
  placesCount,
  placesHeading,
  recordedPlace,
  replyPlaces,
  sameConversationSurfaceSource,
} from "./surfaces.js";
import { placeList } from "./places.js";
import { ThreadStateProjection } from "./thread-state.js";

const base = new MockHostClient({ latencyMs: 0 }).getSnapshot();
const template = base.threads[0]!;
const threadId = (index: number) =>
  ThreadIdSchema.parse(`thr_00000000-0000-4000-8000-${String(900 + index).padStart(12, "0")}`);
const tabId = (name: string) => TabIdSchema.parse(name);

function task(index: number, title: string, status: ThreadStatus): TaskEntry {
  return {
    failure: null,
    lastReply: null,
    thread: { ...template, id: threadId(index), status, title },
  };
}

/** A page tab at `site`, used by the given conversations. */
function page(name: string, site: string, usedBy: readonly string[] = []): Tab {
  return tabFixture({
    tabId: tabId(name),
    title: site,
    url: `https://${site}/`,
    usedBy: usedBy.map((taskId) => ({ taskId: ThreadIdSchema.parse(taskId) })),
  });
}

function snapshot(entries: readonly TaskEntry[], tabs: readonly Tab[]): HostSnapshot {
  return {
    ...base,
    activeTasks: [],
    assignments: {},
    tabs: tabStoreFixture(tabs),
    tasks: { entries, window: base.tasks!.window },
    waitingRequests: [],
  };
}

it("names a message page from its listed tab, and as it was sent once that tab closes", () => {
  const pages = [
    {
      type: "browser-page" as const,
      sessionId: BrowserSessionIdSchema.parse(
        `bsn_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
      ),
      tabId: tabId("tab-1"),
      documentId: "document",
      title: "Recorded title",
      url: "https://recorded.example/path",
    },
  ];
  expect(messagePages(pages, snapshot([], [page("tab-1", "current.example")]))[0]).toMatchObject({
    destination: { kind: "tab", tabId: "tab-1" },
    icon: { kind: "site", tabId: "tab-1" },
    title: "current.example",
    site: "current.example",
  });
  // Closed, it opens nothing and is still drawn with the icon that tab last showed.
  expect(messagePages(pages, snapshot([], []))[0]).toEqual({
    destination: null,
    icon: {
      kind: "site",
      ref: lastTabIcon,
      tabId: "tab-1",
      url: "https://recorded.example/path",
    },
    key: "tab-1",
    title: "Recorded title",
    site: "recorded.example",
  });
});

describe("liveWork", () => {
  it("preserves idle surface ordering after a maintenance state revision", () => {
    const projection = new ThreadStateProjection();
    const older = {
      ...task(1, "Older", "idle"),
      thread: { ...task(1, "Older", "idle").thread, updatedAt: "2026-01-01T00:00:00.000Z" },
    };
    const newer = {
      ...task(2, "Newer", "idle"),
      thread: { ...task(2, "Newer", "idle").thread, updatedAt: "2026-01-02T00:00:00.000Z" },
    };
    projection.reconcile({ ...older.thread, returnHint: null }, SequenceSchema.parse("2"));
    const projected = projection.reconcile(older.thread, SequenceSchema.parse("1"));
    expect(projected.updatedAt).toBe(older.thread.updatedAt);
    expect(
      liveWork(
        snapshot(
          [{ ...older, thread: projected }, newer],
          [page("a", "old.com", [threadId(1)]), page("b", "new.com", [threadId(2)])],
        ),
      ).map((group) => group.title),
    ).toEqual(["Newer", "Older"]);
  });

  it("keeps a finished task's open tab beside the work under way", () => {
    const groups = liveWork(
      snapshot(
        [task(1, "Flight award alerts", "running"), task(2, "Blue loveseat shortlist", "idle")],
        [page("a", "united.com", [threadId(1)]), page("b", "amazon.com", [threadId(2)])],
      ),
    );
    expect(groups.map(({ state, threadId, title }) => ({ state, threadId, title }))).toEqual([
      { state: "working", threadId: threadId(1), title: "Flight award alerts" },
      { state: "idle", threadId: threadId(2), title: "Blue loveseat shortlist" },
    ]);
  });

  it("lists a tab in use by a conversation this client has not read, and no unused tab", () => {
    const groups = liveWork(
      snapshot([], [page("a", "hyatt.com", [threadId(7)]), page("b", "example.com")]),
    );
    expect(
      groups.map(({ state, surfaces, threadId, title }) => ({
        sites: surfaces.map((item) => item.site),
        state,
        threadId,
        title,
      })),
    ).toEqual([{ sites: ["hyatt.com"], state: "idle", threadId: threadId(7), title: "hyatt.com" }]);
  });

  it("drops a conversation with nothing open once it is done", () => {
    expect(liveWork(snapshot([task(1, "Finished", "idle")], []))).toEqual([]);
  });
});

describe("a conversation's tabs", () => {
  it("visits the layout once for all working tasks and again only when it changes", () => {
    const tabs = Array.from({ length: 150 }, (_, i) =>
      page(`tab-${i}`, "example.com", i === 1 ? [threadId(1), threadId(2)] : []),
    );
    const source = snapshot([], tabs);
    const places = placeList(source);
    let visits = 0;
    places.forEach((place, index) => {
      Object.defineProperty(places, index, {
        get() {
          visits++;
          return place;
        },
      });
    });
    for (let i = 1; i <= 60; i++) {
      const keys = conversationSurfaces(source, threadId(i)).map((item) => item.key);
      expect(keys).toEqual(i <= 2 ? ["tab-1"] : []);
    }
    expect(visits).toBeLessThanOrEqual(tabs.length + 2);
    visits = 0;
    expect(conversationSurfaces({ ...source }, threadId(3))).toEqual([]);
    expect(visits).toBe(0);

    const changed = snapshot([], [page("tab-1", "example.com", [threadId(3)])]);
    expect(conversationSurfaces(changed, threadId(1))).toEqual([]);
    expect(conversationSurfaces(changed, threadId(3)).map((item) => item.key)).toEqual(["tab-1"]);
  });

  it("lists every kind of tab its work uses in the person's order, a worker's included", () => {
    const worker = threadId(2);
    const source = {
      ...snapshot(
        [],
        [
          tabFixture({ tabId: tabId("phone"), kind: "phone", usedBy: [{ taskId: worker }] }),
          page("unused", "example.com"),
          page("page", "amazon.com", [threadId(1), worker]),
          tabFixture({ tabId: tabId("window"), kind: "window", usedBy: [{ taskId: threadId(1) }] }),
        ],
      ),
      assignments: {
        assignment: {
          status: "open",
          parentThreadId: threadId(1),
          workerThread: { id: worker },
        },
      } as unknown as HostSnapshot["assignments"],
    };
    expect(conversationSurfaces(source, threadId(1)).map((item) => item.key)).toEqual([
      "phone",
      "page",
      "window",
    ]);
    expect(conversationSurfaces(source, worker).map((item) => item.key)).toEqual(["phone", "page"]);
    expect(
      conversationSurfaces({ ...source, assignments: {} }, threadId(1)).map((item) => item.key),
    ).toEqual(["page", "window"]);
    expect(sameConversationSurfaceSource(source, { ...source, browserProfiles: [] })).toBe(false);
    expect(sameConversationSurfaceSource(source, { ...source })).toBe(true);
  });
});

describe("a Run's pages", () => {
  const run = "run_00000000-0000-4000-8000-000000000001";
  const use = (tab: string, firstUsedAt: string, pageTitle: string | null = null) => ({
    sessionId: "bsn_session",
    threadId: threadId(1),
    runId: run,
    tabId: tab,
    firstUsedAt,
    lastUsedAt: firstUsedAt,
    pageTitle,
    pageSite: "https://recorded.example",
  });
  const stop = (overrides: Partial<PlaceEntry> = {}): PlaceEntry => ({
    kind: "place",
    id: "stop",
    createdAt: "2026-10-15T10:00:00Z",
    runId: run,
    tabId: tabId("tab-b"),
    title: "Recorded title",
    site: "https://recorded.example/path",
    ...overrides,
  });

  it("names a stop by its listed tab, and as recorded once that tab closes", () => {
    const listed = snapshot([], [page("tab-b", "www.wayfair.com")]);
    expect(recordedPlace(stop(), listed)).toMatchObject({
      site: "wayfair.com",
      destination: { kind: "tab", tabId: "tab-b" },
    });
    const closed = snapshot([], []);
    expect(recordedPlace(stop(), closed)).toMatchObject({
      title: "Recorded title",
      site: "recorded.example",
      destination: null,
    });
    expect(recordedPlace(stop({ title: "  " }), closed).title).toBe("recorded.example");
    expect(recordedPlace(stop({ title: "", site: null }), closed).title).toBe("Page");
  });

  it("lists each tab its Runs used once, by first use, keeping a closed one as recorded", () => {
    const uses = [
      use("tab-b", "2026-10-15T10:02:00.000Z"),
      use("tab-a", "2026-10-15T10:00:00.000Z"),
      use("tab-b", "2026-10-15T10:01:00.000Z"),
      use("tab-gone", "2026-10-15T10:03:00.000Z", "Recorded page"),
      { ...use("tab-other", "2026-10-15T10:04:00.000Z"), runId: "run-other" },
    ];
    const source = snapshot([], [page("tab-a", "amazon.com"), page("tab-b", "wayfair.com")]);
    const places = replyPlaces({ runId: run, work: [] }, uses, source);
    expect(places.map(({ key, title, destination }) => [key, title, destination !== null])).toEqual(
      [
        ["tab-a", "amazon.com", true],
        ["tab-b", "wayfair.com", true],
        ["tab-gone", "Recorded page", false],
      ],
    );
    // A reply that a message joined counts every one of its Runs; one with no Run used nothing.
    const joined = { runId: run, responseRuns: [{ runId: run }, { runId: "run-other" }], work: [] };
    expect(replyPlaces(joined as never, uses, source).map(({ key }) => key)).toContain("tab-other");
    expect(replyPlaces({ runId: null, work: [] }, uses, source)).toEqual([]);
  });

  it("stops opening a listed place once its tab closes, and keeps how it was named", () => {
    const before = snapshot([], [page("tab-a", "amazon.com"), page("tab-b", "wayfair.com")]);
    const places = messagePages(
      [stop({ tabId: tabId("tab-a") }), stop()].map(({ tabId, title }) => ({
        documentId: "document",
        sessionId: BrowserSessionIdSchema.parse(
          `bsn_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
        ),
        tabId,
        title,
        type: "browser-page" as const,
        url: "https://recorded.example/",
      })),
      before,
    );
    const after = currentPlaces(places, snapshot([], [page("tab-b", "wayfair.com")]));
    expect(after.map(({ title, destination }) => [title, destination !== null])).toEqual([
      ["amazon.com", false],
      ["wayfair.com", true],
    ]);
  });
});

it("lists one place per tab, of its kind, from place entries, steps and page usage together", () => {
  const runId = "run-example";
  const machineId = DeviceIdSchema.parse(createId("runner"));
  const source = snapshot(
    [],
    [
      page("page", "example.com"),
      tabFixture({
        tabId: tabId("window"),
        kind: "window",
        appName: "Notes",
        bundleId: "com.apple.Notes",
        computer: { computerId: machineId, name: "Mac" },
      }),
      tabFixture({
        tabId: tabId("phone"),
        kind: "phone",
        computer: { computerId: machineId, name: "Pixel" },
      }),
    ],
  );
  const entry = (id: string, at: string): PlaceEntry => ({
    kind: "place",
    id,
    runId,
    createdAt: at,
    tabId: tabId(id),
    title: id,
    site: null,
  });
  const step = (integration: object, at: string) =>
    ({ kind: "tool", id: at, runId, createdAt: at, integration }) as never;
  const computerApp = { app: "Notes", bundleId: "com.apple.Notes", runnerId: machineId };
  const turn = {
    runId,
    work: [
      entry("page", "2026-11-02T13:00:00.000Z"),
      entry("window", "2026-11-02T13:00:01.000Z"),
      entry("phone", "2026-11-02T13:00:02.000Z"),
      entry("closed", "2026-11-02T13:00:03.000Z"),
      // The same window, named by a step in it; and an app with no window listed.
      step({ computerApp }, "2026-11-02T13:00:04.000Z"),
      step(
        { computerApp: { ...computerApp, app: "Slack", bundleId: "com.slack" } },
        "2026-11-02T13:00:05.000Z",
      ),
    ],
  };
  const pageUse = {
    sessionId: "bsn_session",
    threadId: "thread-example",
    runId,
    tabId: "page",
    firstUsedAt: "2026-11-02T12:59:00.000Z",
    lastUsedAt: "2026-11-02T13:00:00.000Z",
  };
  const places = replyPlaces(turn, [pageUse], source);
  expect(places.map(({ icon, destination }) => [icon.kind, destination !== null])).toEqual([
    ["site", true],
    ["app", true],
    ["phone", true],
    ["site", false],
    ["app", false],
  ]);
  expect(places.map(placeDetail)).toEqual([null, "App", "Phone", null, "App"]);
  expect(places.map(placeEnding)).toEqual([null, null, null, "Closed", "Finished"]);
  expect(placesCount(places)).toBe("2 pages, 2 apps, 1 phone");
  expect(placesHeading(places)).toBe("Pages, apps and phones");
  expect([placesCount(places.slice(0, 1)), placesHeading(places.slice(0, 1))]).toEqual([
    "1 page",
    "Pages",
  ]);
  expect(placesHeading(places.slice(0, 2))).toBe("Pages and apps");
});
