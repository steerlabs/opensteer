import { macAppTarget } from "../mcp/device-things.test-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentActingWindowMs,
  createId,
  type AgentLive,
  type AgentOperationId,
  type AgentOperationTarget,
  type TabId,
  type UserId,
} from "@opensteer/core";
import { agentWorkBinding } from "@opensteer/database";
import { AgentLiveWork, browserGrantKey, type AgentWorkGeneration } from "./agent-live-work.js";

const agent = createId("agentConnection");
const other = createId("agentConnection");
const work: AgentWorkGeneration = { connectionId: agent, generation: 1 };
const otherWork: AgentWorkGeneration = { connectionId: other, generation: 1 };
const binding = agentWorkBinding(agent, 1);
const owner = "usr_owner" as UserId;
const tab = (name: string) => `tab_${name}` as TabId;
const inTab = (name: string) => ({ kind: "tab" as const, tabId: tab(name) });
const operation = (n: number) => `aop_00000000-0000-4000-8000-00000000000${n}` as AgentOperationId;
const profile: AgentOperationTarget = {
  grant: { kind: "browser-profile", profileId: "bpr_1" },
  name: "Helium",
  device: null,
};
const run = (n: number, tool = "browser_use") => ({ id: operation(n), tool, target: profile });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T19:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

function registry() {
  const told: { ownerUserId: UserId; notice: AgentLive }[] = [];
  const live = new AgentLiveWork((ownerUserId, notice) => told.push({ ownerUserId, notice }));
  return { live, told, last: () => told.at(-1)?.notice };
}

describe("what a connected agent is doing now", () => {
  it("shows only the owner the newest running reason, including on reconnect", () => {
    const { live, told, last } = registry();
    live.operationStarted(work, owner, { ...run(1), agentReason: "Read\nthe page" });
    live.operationStarted(work, owner, { ...run(2), agentReason: "x".repeat(200) });
    expect(live.current("usr_other" as UserId)).toEqual([]);
    expect(live.current(owner)).toEqual([last()]);
    expect(last()?.operations[0]).not.toHaveProperty("agentReason");
    expect(last()?.operations[1]?.agentReason).toBe("x".repeat(159) + "…");
    live.operationEnded(agent, operation(2));
    expect(last()?.operations[0]?.agentReason).toBe("Read the page");
    live.operationEnded(agent, operation(1));
    expect(live.current(owner)[0]?.operations).toEqual([]);
    expect(told.every((event) => event.ownerUserId === owner)).toBe(true);
  });

  it("is acting exactly while an operation runs, and for the window after it ends", () => {
    const { live, told, last } = registry();
    live.operationStarted(work, owner, run(1));
    expect(last()).toEqual({
      connectionId: agent,
      activity: 0,
      epoch: live.epoch,
      acting: true,
      operations: [{ ...run(1), since: "2026-11-29T19:00:00.000Z" }],
      connections: 0,
      lastActivityAt: "2026-11-29T19:00:00.000Z",
      place: null,
      lastTarget: profile,
    });
    vi.advanceTimersByTime(5 * 60_000);
    // However long it runs, it is acting: nothing has been told since.
    expect(told).toHaveLength(1);
    live.operationEnded(agent, operation(1));
    expect(last()).toMatchObject({
      acting: true,
      operations: [],
      lastActivityAt: "2026-11-29T19:05:00.000Z",
      lastTarget: profile,
    });
    vi.advanceTimersByTime(agentActingWindowMs - 1);
    expect(last()?.acting).toBe(true);
    vi.advanceTimersByTime(1);
    expect(last()).toMatchObject({ acting: false, operations: [], lastTarget: profile });
    expect(told).toHaveLength(3);
  });

  it("reads calls in quick succession as one stretch of work, never flickering to quiet", () => {
    const { live, told } = registry();
    live.operationStarted(work, owner, run(1));
    live.operationEnded(agent, operation(1));
    vi.advanceTimersByTime(agentActingWindowMs - 1_000);
    live.operationStarted(work, owner, run(2, "computer_use"));
    vi.advanceTimersByTime(agentActingWindowMs * 2);
    live.operationEnded(agent, operation(2));
    vi.advanceTimersByTime(agentActingWindowMs - 1);
    expect(told.every(({ notice }) => notice.acting)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(told.at(-1)?.notice.acting).toBe(false);
  });

  it("stays acting while any of its overlapping operations runs", () => {
    const { live, last } = registry();
    live.operationStarted(work, owner, run(1));
    live.operationStarted(work, owner, run(2));
    live.operationEnded(agent, operation(1));
    vi.advanceTimersByTime(agentActingWindowMs * 3);
    expect(last()).toMatchObject({ acting: true, operations: [{ id: operation(2) }] });
    live.operationEnded(agent, operation(2));
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(last()).toMatchObject({ acting: false, operations: [] });
  });

  it("keeps quiet connections open and shows activity again on the next command", () => {
    const { live, last } = registry();
    const helium = browserGrantKey(profile.grant);
    live.operationStarted(work, owner, run(1, "browser_connect"));
    live.operationEnded(agent, operation(1));
    vi.advanceTimersByTime(1_000);
    const { release, activity } = live.connectionOpened(binding, helium)!;
    expect(live.holdsConnection(agent)).toBe(true);
    vi.advanceTimersByTime(60 * 60_000);
    expect(last()).toMatchObject({ acting: false, connections: 1, operations: [] });
    expect(live.holdsConnection(agent)).toBe(true);
    activity();
    vi.advanceTimersByTime(agentActingWindowMs - 1);
    activity();
    vi.advanceTimersByTime(1);
    // It is the work the `browser_connect` that issued its ticket did, on that browser.
    expect(last()).toMatchObject({
      acting: true,
      connections: 1,
      operations: [
        {
          id: operation(1),
          tool: "browser_connect",
          target: profile,
          since: "2026-11-29T19:00:01.000Z",
        },
      ],
    });
    expect(release()).toEqual(work);
    expect(live.holdsConnection(agent)).toBe(false);
    expect(last()).toMatchObject({
      acting: true,
      connections: 0,
      operations: [],
      lastActivityAt: "2026-11-29T20:00:16.000Z",
    });
    expect(live.lastActivity(agent)).toBe(Date.parse("2026-11-29T20:00:16.000Z"));
    // Released once: a second release changes nothing.
    expect(release()).toBeNull();
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(last()?.acting).toBe(false);
    // A Run's binding is no agent's work, and an earlier generation is not its open work.
    expect(live.connectionOpened("run:run_1", helium)).toBeUndefined();
    expect(live.connectionOpened(agentWorkBinding(agent, 0), helium)).toBeUndefined();
  });

  it("shows only the browser that received a recent command", () => {
    const { live, last } = registry();
    live.operationStarted(work, owner, run(1, "browser_connect"));
    live.operationEnded(agent, operation(1));
    const first = live.connectionOpened(binding, browserGrantKey(profile.grant))!;
    vi.advanceTimersByTime(agentActingWindowMs);
    const other = {
      ...profile,
      name: "Second",
      grant: { kind: "browser-profile", profileId: "bpr_2" },
    } as const;
    live.operationStarted(work, owner, { ...run(2, "browser_connect"), target: other });
    live.operationEnded(agent, operation(2));
    const second = live.connectionOpened(binding, browserGrantKey(other.grant))!;
    expect(last()?.operations.map((op) => op.id)).toEqual([operation(2)]);
    vi.advanceTimersByTime(agentActingWindowMs);
    first.activity();
    expect(last()?.operations.map((op) => op.id)).toEqual([operation(1)]);
    vi.advanceTimersByTime(agentActingWindowMs);
    second.release();
    expect(last()).toMatchObject({ acting: false, connections: 1, operations: [] });
  });

  it("keeps a held connection's own browser when other work runs and ends on another target", () => {
    const { live, last } = registry();
    const safari: AgentOperationTarget = {
      grant: { kind: "browser-profile", profileId: "bpr_2" },
      name: "Safari",
      device: null,
    };
    live.operationStarted(work, owner, run(1, "browser_connect"));
    live.operationEnded(agent, operation(1));
    live.connectionOpened(binding, browserGrantKey(profile.grant));
    vi.advanceTimersByTime(1_000);
    live.operationStarted(work, owner, { id: operation(2), tool: "browser_use", target: safari });
    expect(last()?.operations.map(({ target }) => target.name)).toEqual(["Helium", "Safari"]);
    live.operationEnded(agent, operation(2));
    // Safari's work ended; what runs is still control of Helium, never "of Safari".
    expect(last()).toMatchObject({
      lastTarget: safari,
      operations: [{ tool: "browser_connect", target: { name: "Helium" } }],
    });
  });

  it("counts a connection whose browser it cannot name, naming nothing, and drops it as its work closes", () => {
    const { live, last } = registry();
    live.operationStarted(work, owner, run(1));
    live.operationEnded(agent, operation(1));
    const { release } = live.connectionOpened(binding, null)!;
    expect(last()).toMatchObject({ acting: true, connections: 1, operations: [] });
    live.close(work);
    // A relay that ends after its work closed releases nothing.
    expect(release()).toBeNull();
    expect(live.holdsConnection(agent)).toBe(false);
  });

  it("keeps where its latest command went between calls, for Watch, and tells the owner only of a change", () => {
    const { live, told } = registry();
    live.operationStarted(work, owner, run(1));
    live.note(binding, tab("a"));
    live.note(binding, tab("a"));
    live.operationEnded(agent, operation(1));
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(told.at(-1)?.notice).toMatchObject({ place: inTab("a"), acting: false });
    live.operationStarted(work, owner, run(2));
    live.note(binding, tab("b"));
    expect(told.map(({ notice }) => [notice.place, notice.acting])).toEqual([
      [null, true],
      [inTab("a"), true],
      [inTab("a"), true],
      [inTab("a"), false],
      [inTab("a"), true],
      [inTab("b"), true],
    ]);
    expect(told.every(({ ownerUserId }) => ownerUserId === owner)).toBe(true);
    expect(live.places(owner)).toEqual([{ connectionId: agent, place: inTab("b") }]);
    expect(live.tabOf(agent)).toBe(tab("b"));
    // Another person is told nothing as their socket attaches.
    expect(live.current("usr_other" as UserId)).toEqual([]);
  });

  it("forgets a closed tab for every agent naming it, and only for them, keeping what each does", () => {
    const { live, told } = registry();
    live.operationStarted(work, owner, run(1));
    live.operationStarted(otherWork, owner, run(2));
    live.note(binding, tab("a"));
    live.note(agentWorkBinding(other, 1), tab("b"));
    live.forgetTab(owner, tab("a"));
    expect(told.at(-1)?.notice).toMatchObject({ connectionId: agent, place: null, acting: true });
    expect(live.places(owner)).toEqual([{ connectionId: other, place: inTab("b") }]);
    // A narrowing clears one agent's place only; both agents are still known.
    live.clearPlace(other);
    expect(live.places(owner)).toEqual([]);
    expect(live.current(owner).map(({ connectionId }) => connectionId)).toEqual([agent, other]);
  });

  it("follows the agent to a device, telling each different app on it once", () => {
    const { live, told } = registry();
    const computerId = createId("device");
    const target = (name: string): AgentOperationTarget => ({
      name,
      device: { id: computerId, name: "Mac" },
      grant: macAppTarget(computerId, `com.apple.${name}`),
    });
    live.operationStarted(work, owner, run(1, "computer_use"));
    live.noteComputer(work, computerId, target("Safari"));
    live.noteComputer(work, computerId, target("Notes"));
    live.noteComputer(work, computerId, target("Notes"));
    expect(
      told.map(({ notice }) =>
        notice.place?.kind === "computer" ? notice.place.target.name : null,
      ),
    ).toEqual([null, "Safari", "Notes"]);
    // A device command of another generation is not where its work is now.
    live.noteComputer({ connectionId: agent, generation: 2 }, computerId, target("Mail"));
    expect(told).toHaveLength(3);
  });

  it("ignores a Run's binding and an agent it does not know, and has no place once its work closes", () => {
    const { live, told, last } = registry();
    live.note("run:run_1", tab("a"));
    live.note(binding, tab("a"));
    live.operationEnded(agent, operation(1));
    expect(told).toEqual([]);
    live.operationStarted(work, owner, run(1));
    live.note(binding, tab("a"));
    live.operationEnded(agent, operation(1));
    live.close(work);
    expect(last()).toEqual({
      connectionId: agent,
      activity: 0,
      epoch: live.epoch,
      acting: false,
      operations: [],
      connections: 0,
      lastActivityAt: "2026-11-29T19:00:00.000Z",
      place: null,
      lastTarget: profile,
    });
    expect(live.current(owner)).toEqual([]);
    const closed = told.length;
    // The window it had left never fires after the close, and a late note on the closed
    // binding is ignored.
    vi.advanceTimersByTime(agentActingWindowMs);
    live.note(binding, tab("b"));
    expect(told).toHaveLength(closed);
  });

  it("starts the next generation with no place, and a late frame or close of the earlier one never reaches it", () => {
    const { live, last } = registry();
    live.operationStarted(work, owner, run(1));
    live.note(binding, tab("a"));
    live.operationEnded(agent, operation(1));
    const next: AgentWorkGeneration = { connectionId: agent, generation: 2 };
    live.operationStarted(next, owner, run(2));
    expect(last()).toMatchObject({ place: null, operations: [{ id: operation(2) }] });
    // Generation 1's binding is closed: what it still sends lands nowhere.
    live.note(binding, tab("b"));
    expect(live.connectionOpened(binding, null)).toBeUndefined();
    expect(live.tabOf(agent)).toBeNull();
    live.close(work);
    expect(live.current(owner)).toEqual([
      expect.objectContaining({
        connectionId: agent,
        operations: [{ ...run(2), since: expect.any(String) }],
      }),
    ]);
    live.note(agentWorkBinding(agent, 2), tab("c"));
    expect(live.tabOf(agent)).toBe(tab("c"));
  });

  it("counts each change to its history or asks, also while it has no open work", () => {
    const { live, told } = registry();
    live.changed(owner, agent);
    live.changed(owner, agent);
    expect(told.map(({ notice }) => [notice.connectionId, notice.activity])).toEqual([
      [agent, 1],
      [agent, 2],
    ]);
    // An agent with no open work is not told as a socket attaches: its readers reread on attach.
    expect(live.current(owner)).toEqual([]);
    live.operationStarted(work, owner, run(1));
    expect(live.current(owner)).toEqual([expect.objectContaining({ activity: 2, acting: true })]);
  });

  it("names this process in every notice, and a new process differently", () => {
    const { live, last } = registry();
    live.operationStarted(work, owner, run(1));
    expect(last()?.epoch).toBe(live.epoch);
    expect(new AgentLiveWork(() => {}).epoch).not.toBe(live.epoch);
  });

  it("tells each working agent's whole state to the owner as their socket attaches", () => {
    const { live } = registry();
    live.operationStarted(work, owner, run(1));
    live.operationStarted(otherWork, owner, run(2, "computer_use"));
    live.operationEnded(other, operation(2));
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(live.current(owner)).toEqual([
      expect.objectContaining({
        connectionId: agent,
        acting: true,
        operations: [expect.anything()],
      }),
      expect.objectContaining({ connectionId: other, acting: false, operations: [] }),
    ]);
  });

  it("forgets everything as the Home stops, firing no window after it", () => {
    const { live, told } = registry();
    live.operationStarted(work, owner, run(1));
    live.operationEnded(agent, operation(1));
    const before = told.length;
    live.clear();
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(told).toHaveLength(before);
    expect(live.current(owner)).toEqual([]);
  });
});
