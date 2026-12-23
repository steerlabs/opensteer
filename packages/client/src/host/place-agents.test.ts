import { createId, TabIdSchema, type AgentLive, type Tab, type ThreadId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type { PlaceOccupant } from "@opensteer/protocol";
import { mockAgentLiveEpoch, mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import type { HostSnapshot } from "./client.js";
import { PlaceActivityStore } from "./place-activity.js";
import {
  actingTabCount,
  placeAgents,
  placeAgentsWords,
  samePlaceAgents,
  type PlaceAgentSource,
} from "./place-agents.js";
import type { PlaceItem } from "./places.js";

/*
 * Who a place's bar names. What can go wrong: an agent is invented from the
 * route or picked by being nearby; a Thread the reader cannot open is offered;
 * the idle agent is listed before the working one; Chat is named as a task.
 */

const tab = { kind: "tab", tabId: TabIdSchema.parse("tab-a") } as const;

function occupant(threadId: string, patch: Partial<PlaceOccupant> = {}): PlaceOccupant {
  return {
    acting: false,
    holding: true,
    lastActiveAt: "2026-10-20T10:00:00.000Z",
    owner: { kind: "task", threadId: threadId as ThreadId },
    ...patch,
  };
}

const threadOf = (agent: { readonly owner: PlaceOccupant["owner"] }) =>
  agent.owner.kind === "task" ? agent.owner.threadId : null;

function source(patch: Partial<PlaceAgentSource> = {}): PlaceAgentSource {
  return {
    activeTasks: [],
    tasks: null,
    threads: [
      { id: "thread-hotels", title: "Compare hotels", icon: "bed", color: "purple" },
      { id: "thread-notes", title: "Shopping list", icon: null, color: null },
      { id: "thread-trip", title: "Tokyo trip", icon: "plane", color: "sky" },
    ],
    ...patch,
  } as unknown as PlaceAgentSource;
}

function place(occupants: PlaceOccupant[], destination: PlaceItem["destination"] = tab) {
  return { destination, occupants };
}

describe("place agents", () => {
  it("lists acting agents first, then the most recently active, using each task title", () => {
    const value = placeAgents(
      place([
        occupant("thread-notes", { lastActiveAt: "2026-10-20T10:05:00.000Z" }),
        occupant("thread-trip", { lastActiveAt: "2026-10-20T10:01:00.000Z" }),
        occupant("thread-hotels", { acting: true, lastActiveAt: "2026-10-20T09:00:00.000Z" }),
      ]),
      source(),
    );
    expect(value.unnamedActing).toBe(false);
    expect(value.agents.map(threadOf)).toEqual(["thread-hotels", "thread-notes", "thread-trip"]);
    expect(value.agents[1]).toMatchObject({
      mark: { icon: "document", color: null },
      title: "Shopping list",
    });
    expect(value.agents[0]).toMatchObject({ mark: { color: "purple", icon: "bed" } });
    expect(placeAgentsWords(value)).toEqual({
      detail: "1 working",
      label: "3 agents, 1 working",
      title: "3 agents",
    });
  });

  it("names nobody in an empty place and says one agent's state", () => {
    expect(placeAgentsWords(placeAgents(place([]), source()))).toBeNull();
    expect(
      placeAgentsWords(placeAgents(place([occupant("thread-trip", { acting: true })]), source())),
    ).toEqual({ detail: "Working here", label: "Tokyo trip, working here", title: "Tokyo trip" });
  });

  it("drops a Thread the reader cannot open, keeping only that someone acts", () => {
    const hidden = placeAgents(place([occupant("thread-elsewhere", { acting: true })]), source());
    expect(hidden).toEqual({ agents: [], unnamedActing: true });
    expect(placeAgentsWords(hidden)).toEqual({
      detail: null,
      label: "Agent working",
      title: "Agent working",
    });
    expect(placeAgents(place([occupant("thread-elsewhere")]), source())).toEqual({
      agents: [],
      unnamedActing: false,
    });
  });

  it("does not say idle when an unseen agent works beside a visible idle occupant", () => {
    const value = placeAgents(
      place([occupant("thread-trip"), occupant("thread-private", { acting: true })]),
      source(),
    );
    expect(value.agents.map(threadOf)).toEqual(["thread-trip"]);
    expect(placeAgentsWords(value)).toEqual({
      title: "Tokyo trip",
      detail: "Agent working",
      label: "Tokyo trip, agent working",
    });
  });

  it("compares answers by what the bar says", () => {
    const one = placeAgents(place([occupant("thread-trip")]), source());
    expect(samePlaceAgents(one, placeAgents(place([occupant("thread-trip")]), source()))).toBe(
      true,
    );
    expect(
      samePlaceAgents(
        one,
        placeAgents(place([occupant("thread-trip", { acting: true })]), source()),
      ),
    ).toBe(false);
  });
});

describe("a connected agent in a place", () => {
  const claude = mockConnectedAgents("seeded").connections.find(
    ({ id }) => id === mockAgentWorkAgents.working,
  )!;
  const held = (patch: Partial<PlaceOccupant> = {}): PlaceOccupant => ({
    acting: false,
    holding: true,
    lastActiveAt: "2026-10-20T10:03:00.000Z",
    owner: { kind: "agent", connectionId: claude.id },
    ...patch,
  });
  const live = (patch: Partial<AgentLive> = {}): AgentLive => ({
    connectionId: claude.id,
    activity: 2,
    epoch: mockAgentLiveEpoch,
    acting: true,
    operations: [],
    connections: 0,
    place: tab,
    ...patch,
  });

  it("is named from the connections list, and as a connected agent before that is read", () => {
    const named = placeAgents(place([held()]), source(), [claude]);
    expect(named.agents).toEqual([
      expect.objectContaining({
        kind: "agent",
        key: `agent:${claude.id}`,
        owner: { kind: "agent", connectionId: claude.id },
        title: "Claude",
        acting: false,
      }),
    ]);
    expect(placeAgentsWords(named)).toMatchObject({ title: "Claude", detail: "Idle" });
    expect(placeAgents(place([held()]), source()).agents[0]?.title).toBe("A connected agent");
    // A new name redraws the bar.
    expect(samePlaceAgents(named, placeAgents(place([held()]), source()))).toBe(false);
  });

  it("works here while its live record says it acts with this tab as its place", () => {
    const at = (agentLive: Record<string, AgentLive>) =>
      placeAgents(place([held()]), source({ agentLive }), [claude]).agents[0]?.acting;
    expect(at({ [claude.id]: live() })).toBe(true);
    expect(at({ [claude.id]: live({ acting: false }) })).toBe(false);
    expect(
      at({ [claude.id]: live({ place: { kind: "tab", tabId: TabIdSchema.parse("tab-b") } }) }),
    ).toBe(false);
    expect(at({})).toBe(false);
    // The Home's own word on the occupant is enough.
    expect(placeAgents(place([held({ acting: true })]), source(), [claude]).agents[0]?.acting).toBe(
      true,
    );
  });

  it("sits beside a task in the same tab, the one at work first", () => {
    const value = placeAgents(
      place([occupant("thread-trip"), held()]),
      source({ agentLive: { [claude.id]: live() } }),
      [claude],
    );
    expect(value.agents.map(({ kind }) => kind)).toEqual(["agent", "task"]);
    expect(placeAgentsWords(value)).toEqual({
      detail: "1 working",
      label: "2 agents, 1 working",
      title: "2 agents",
    });
  });
});

describe("how many tabs an agent works in", () => {
  const [hotels, trip] = [createId("thread"), createId("thread")];
  const claude = mockConnectedAgents("seeded").connections.find(
    ({ id }) => id === mockAgentWorkAgents.working,
  )!;
  const tabOf = (name: string, usedBy: Tab["usedBy"] = []) =>
    tabFixture({ tabId: TabIdSchema.parse(name), usedBy });
  function client(tabs: readonly Tab[], agentLive: Record<string, AgentLive> = {}) {
    const store = tabStoreFixture(tabs);
    const activity = new PlaceActivityStore();
    let order = 0;
    return {
      store,
      count: () =>
        actingTabCount({
          activePlaces: activity.places,
          getSnapshot: () =>
            ({ agentLive, browserProfiles: [], tabs: store }) as never as HostSnapshot,
          placeActivity: activity.get,
        }),
      act: (tabId: string, threadId: ThreadId) =>
        activity.apply({
          type: "host.place-activity",
          activity: {
            tabId,
            threadId,
            runId: createId("run"),
            generation: 1,
            seq: 1,
            order: ++order,
            at: 1000,
            expiresAt: 2000,
            pointer: null,
            geometryRevision: 0,
          },
        }),
    };
  }
  const working = (tabId: string, acting = true): Record<string, AgentLive> => ({
    [claude.id]: {
      connectionId: claude.id,
      activity: 1,
      epoch: mockAgentLiveEpoch,
      acting,
      operations: [],
      connections: 0,
      place: { kind: "tab", tabId: TabIdSchema.parse(tabId) },
    },
  });

  it("counts a tab only while the task holding it acts there", () => {
    const { act, count } = client([
      tabOf("tab-a", [{ taskId: hotels }]),
      tabOf("tab-b", [{ taskId: trip }]),
      tabOf("tab-c"),
    ]);
    expect(count()).toBe(0);
    act("tab-a", hotels);
    // Another task's presence in a tab is not work its card shows; nor is a tab no longer open.
    act("tab-b", hotels);
    act("tab-gone", trip);
    expect(count()).toBe(1);
    act("tab-b", trip);
    expect(count()).toBe(2);
  });

  it("counts a connected agent's tab, and a tab two agents share once", () => {
    const tabs = [
      tabOf("tab-a", [{ connectionId: claude.id }, { taskId: hotels }]),
      tabOf("tab-b", [{ connectionId: claude.id }]),
    ];
    expect(client(tabs, working("tab-b")).count()).toBe(1);
    expect(client(tabs, working("tab-b", false)).count()).toBe(0);
    expect(client([tabOf("tab-b")], working("tab-b")).count()).toBe(0);
    const shared = client(tabs, working("tab-a"));
    shared.act("tab-a", hotels);
    expect(shared.count()).toBe(1);
  });

  it("never counts a tab before the list of open tabs has it", () => {
    const { act, count, store } = client([]);
    act("tab-new", hotels);
    store.changeRows([tabOf("tab-new", [{ taskId: hotels }])], [], true);
    expect(store.strip.ordered).toEqual([]);
    expect(count()).toBe(0);
    store.replaceLayout({
      revision: 2,
      items: [{ kind: "tab", tabId: TabIdSchema.parse("tab-new") }],
    });
    expect(count()).toBe(1);
  });

  it("looks only at the tabs agents act in, however many are open", () => {
    const { act, count, store } = client(
      Array.from({ length: 1_000 }, (_, at) =>
        tabOf(`tab-${at}`, at % 2 ? [] : [{ taskId: hotels }]),
      ),
    );
    act("tab-500", hotels);
    const rows = vi.spyOn(store, "rows", "get");
    const looked = vi.spyOn(store, "get");
    expect(count()).toBe(1);
    expect(looked).toHaveBeenCalledTimes(1);
    expect(rows).not.toHaveBeenCalled();
  });
});
