import { describe, expect, it } from "vitest";
import {
  AgentConnectionIdSchema,
  DeviceIdSchema,
  TabIdSchema,
  ThreadIdSchema,
  type WorkOwner,
} from "@opensteer/core";
import { agentWatchTab, requestPageTab, workPage } from "./agent-place-links.js";

const a = { tabId: TabIdSchema.parse("a") };
const b = { tabId: TabIdSchema.parse("b") };
const task = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001");
const agent = AgentConnectionIdSchema.parse("mcn_00000000-0000-4000-8000-000000000002");
const taskOwner: WorkOwner = { kind: "task", threadId: task };
const agentOwner: WorkOwner = { kind: "agent", connectionId: agent };
type Holder = ({ readonly taskId: string } | { readonly connectionId: string }) & {
  readonly since?: string;
};
const byTask = { taskId: task };
const byAgent = { connectionId: agent };

/** A tab row as the tab list holds it: a page unless told, held by whoever is named. */
function row(tabId: string, holders: readonly Holder[], fields: Record<string, unknown> = {}) {
  return {
    tabId: TabIdSchema.parse(tabId),
    kind: "page",
    state: "open",
    title: "",
    usedBy: holders,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...fields,
  };
}
function source(...tabs: ReturnType<typeof row>[]) {
  const rows = new Map(tabs.map((tab) => [tab.tabId, tab]));
  return { tabs: { rows, get: (id: string) => rows.get(TabIdSchema.parse(id)) } } as never;
}

describe("the page a Request is about", () => {
  const question = { originatingThreadId: task, payload: { kind: "person.question" } };
  const signIn = (tabId: string) => ({
    originatingThreadId: task,
    payload: { kind: "browser.sign-in", tabId },
  });

  it("opens the task's page while it holds exactly one, and nothing while it holds several", () => {
    expect(
      requestPageTab(source(row("a", [byTask]), row("w", [byTask], { kind: "window" })), question),
    ).toEqual(a);
    // Never the most recent of several: they may be different sites.
    expect(requestPageTab(source(row("a", [byTask]), row("b", [byTask])), question)).toBeNull();
    expect(requestPageTab(source(row("a", [{ taskId: "other" }])), question)).toBeNull();
  });

  it("opens the tab a Request names, and nothing once that tab is gone", () => {
    expect(requestPageTab(source(row("a", [byTask]), row("b", [byTask])), signIn("b"))).toEqual(b);
    // Its own tab closed: never another page the task still holds.
    expect(requestPageTab(source(row("a", [byTask])), signIn("b"))).toBeNull();
  });

  it("opens an agent's own page for its ask, never a task's, and none for the Home's", () => {
    const asked = {
      originatingThreadId: null,
      originatingConnectionId: agent,
      payload: { kind: "person.question" },
    };
    expect(requestPageTab(source(row("a", [byTask]), row("b", [byAgent])), asked)).toEqual(b);
    expect(requestPageTab(source(row("a", [byTask])), asked)).toBeNull();
    const home = { originatingThreadId: null, payload: { kind: "person.question" } };
    expect(requestPageTab(source(row("a", [byTask]), row("b", [byAgent])), home)).toBeNull();
  });
});

describe("the page a task or an agent works in", () => {
  it("is the page its work took up last among its pages, and no other kind", () => {
    const older = row("a", [{ ...byTask, since: "2026-01-01T00:00:01.000Z" }]);
    const newer = row("b", [{ ...byTask, since: "2026-01-01T00:00:02.000Z" }]);
    const app = row("w", [{ ...byTask, since: "2026-01-01T00:00:03.000Z" }], { kind: "window" });
    const others = row("c", [{ taskId: "other", since: "2026-01-01T00:00:04.000Z" }]);
    expect(workPage(source(older, newer, app, others), taskOwner)).toEqual(b);
    expect(workPage(source(app, others), taskOwner)).toBeNull();
    // A page that cannot be shown now is no place to land.
    const closed = { ...newer, state: "unavailable" };
    expect(workPage(source(older, closed), taskOwner)).toEqual(a);
  });

  it("is the page taken up last, not the row that changed last; one with no time comes after", () => {
    // Tester run 15, trials 2, 4, 6 and 7: two pages held; the call works in the second (taken up
    // last), while the first's row changed later (its title, its picture).
    const first = row("a", [{ ...byTask, since: "2026-01-01T00:00:01.000Z" }], {
      updatedAt: "2026-01-01T00:00:09.000Z",
    });
    const second = row("b", [{ ...byTask, since: "2026-01-01T00:00:05.000Z" }], {
      updatedAt: "2026-01-01T00:00:06.000Z",
    });
    expect(workPage(source(first, second), taskOwner)).toEqual(b);
    const untimed = row("c", [byTask], { updatedAt: "2026-01-01T00:00:10.000Z" });
    expect(workPage(source(untimed, second), taskOwner)).toEqual(b);
  });

  it("tells a task's page from an agent's in the same list", () => {
    const tabs = source(row("a", [byTask]), row("b", [byAgent]));
    expect(workPage(tabs, taskOwner)).toEqual(a);
    expect(workPage(tabs, agentOwner)).toEqual(b);
  });
});

describe("where Watch opens for an agent", () => {
  const computerId = DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-0000000000c1");
  const target = { grant: { kind: "device" as const }, name: "Pixel", device: null };

  it("opens the tab the Home says it works in, while that is a page this app can show", () => {
    const tabs = source(row("a", [byAgent]), row("b", []));
    expect(agentWatchTab(tabs, agent, { kind: "tab", tabId: b.tabId })).toEqual(b);
    // Gone, or no page: the page its work took up last.
    expect(agentWatchTab(tabs, agent, { kind: "tab", tabId: TabIdSchema.parse("gone") })).toEqual(
      a,
    );
    expect(
      agentWatchTab(source(row("a", [byAgent]), row("b", [], { state: "unavailable" })), agent, {
        kind: "tab",
        tabId: b.tabId,
      }),
    ).toEqual(a);
  });

  it("opens the page it holds when it names no place, and nothing when it holds none", () => {
    expect(agentWatchTab(source(row("a", [byAgent])), agent, null)).toEqual(a);
    expect(agentWatchTab(source(row("a", [byTask])), agent, null)).toBeNull();
  });

  it("opens a phone it works on by that phone's tab, and leaves a Mac to its app view", () => {
    const place = { kind: "computer" as const, computerId, target };
    const phone = row("p", [], { kind: "phone", computer: { computerId } });
    expect(agentWatchTab(source(row("a", [byAgent]), phone), agent, place)).toEqual({
      tabId: TabIdSchema.parse("p"),
    });
    // A Mac has no tab: Watch shows the app the agent holds there.
    expect(agentWatchTab(source(row("a", [byAgent])), agent, place)).toBeNull();
    expect(agentWatchTab(source({ ...phone, state: "unavailable" }), agent, place)).toBeNull();
  });
});
