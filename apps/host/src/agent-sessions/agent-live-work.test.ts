import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentActingWindowMs,
  type AgentLiveWork as AgentLiveWorkNotice,
  type AgentOperationId,
  type AgentOperationTarget,
  type AgentSessionId,
  type DeviceId,
  type TabId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { AgentLiveWork, browserGrantKey } from "./agent-live-work.js";

const session = "ags_00000000-0000-4000-8000-000000000001" as AgentSessionId;
const other = "ags_00000000-0000-4000-8000-000000000002" as AgentSessionId;
const task = "thr_00000000-0000-4000-8000-000000000001" as ThreadId;
const otherTask = "thr_00000000-0000-4000-8000-000000000002" as ThreadId;
const owner = "usr_owner" as UserId;
const tab = (name: string) => `tab_${name}` as TabId;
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
  const told: { ownerUserId: UserId; notice: AgentLiveWorkNotice }[] = [];
  const live = new AgentLiveWork((ownerUserId, notice) => told.push({ ownerUserId, notice }));
  return { live, told, last: () => told.at(-1)?.notice };
}

describe("what a connected agent's session is doing now", () => {
  it("is acting exactly while an operation runs, and for the window after it ends", () => {
    const { live, told, last } = registry();
    live.operationStarted(session, task, owner, run(1));
    expect(last()).toEqual({
      threadId: task,
      sessionId: session,
      tabId: null,
      acting: true,
      operations: [{ ...run(1), since: "2026-11-29T19:00:00.000Z" }],
      connections: 0,
      lastActivityAt: "2026-11-29T19:00:00.000Z",
      lastTarget: profile,
    });
    vi.advanceTimersByTime(5 * 60_000);
    // However long it runs, it is acting: nothing has been told since.
    expect(told).toHaveLength(1);
    live.operationEnded(session, operation(1));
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
    live.operationStarted(session, task, owner, run(1));
    live.operationEnded(session, operation(1));
    vi.advanceTimersByTime(agentActingWindowMs - 1_000);
    live.operationStarted(session, task, owner, run(2, "computer_use"));
    vi.advanceTimersByTime(agentActingWindowMs * 2);
    live.operationEnded(session, operation(2));
    vi.advanceTimersByTime(agentActingWindowMs - 1);
    expect(told.every(({ notice }) => notice.acting)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(told.at(-1)?.notice.acting).toBe(false);
  });

  it("stays acting while any of its overlapping operations runs", () => {
    const { live, last } = registry();
    live.operationStarted(session, task, owner, run(1));
    live.operationStarted(session, task, owner, run(2));
    live.operationEnded(session, operation(1));
    vi.advanceTimersByTime(agentActingWindowMs * 3);
    expect(last()).toMatchObject({ acting: true, operations: [{ id: operation(2) }] });
    live.operationEnded(session, operation(2));
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(last()).toMatchObject({ acting: false, operations: [] });
  });

  it("holds an attached raw browser connection as work on its own browser, however long, until released once", () => {
    const { live, last } = registry();
    const helium = browserGrantKey(profile.grant);
    live.operationStarted(session, task, owner, run(1, "browser_connect"));
    live.operationEnded(session, operation(1));
    vi.advanceTimersByTime(1_000);
    const release = live.connectionOpened(`session:${session}`, helium)!;
    expect(live.holdsConnection(session)).toBe(true);
    vi.advanceTimersByTime(10 * 60_000);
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
    expect(release()).toBe(session);
    expect(live.holdsConnection(session)).toBe(false);
    expect(last()).toMatchObject({
      acting: true,
      connections: 0,
      operations: [],
      lastActivityAt: "2026-11-29T19:10:01.000Z",
    });
    expect(live.lastActivity(session)).toBe(Date.parse("2026-11-29T19:10:01.000Z"));
    // Released once: a second release changes nothing.
    expect(release()).toBeNull();
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(last()?.acting).toBe(false);
    // A Run's binding is no session's, and is never counted.
    expect(live.connectionOpened("run:run_1", helium)).toBeUndefined();
  });

  it("keeps a held connection's own browser when other work runs and ends on another target", () => {
    const { live, last } = registry();
    const safari: AgentOperationTarget = {
      grant: { kind: "browser-profile", profileId: "bpr_2" },
      name: "Safari",
      device: null,
    };
    live.operationStarted(session, task, owner, run(1, "browser_connect"));
    live.operationEnded(session, operation(1));
    live.connectionOpened(`session:${session}`, browserGrantKey(profile.grant));
    vi.advanceTimersByTime(1_000);
    live.operationStarted(session, task, owner, {
      id: operation(2),
      tool: "browser_use",
      target: safari,
    });
    expect(last()?.operations?.map(({ target }) => target.name)).toEqual(["Helium", "Safari"]);
    live.operationEnded(session, operation(2));
    // Safari's work ended; what runs is still control of Helium, never "of Safari".
    expect(last()).toMatchObject({
      lastTarget: safari,
      operations: [{ tool: "browser_connect", target: { name: "Helium" } }],
    });
  });

  it("counts a connection whose browser it cannot name, naming nothing, and drops it at the session's end", () => {
    const { live, last } = registry();
    live.operationStarted(session, task, owner, run(1));
    live.operationEnded(session, operation(1));
    const release = live.connectionOpened(`session:${session}`, null)!;
    expect(last()).toMatchObject({ acting: true, connections: 1, operations: [] });
    live.close(session);
    // A relay that ends after its session ended releases nothing.
    expect(release()).toBeNull();
    expect(live.holdsConnection(session)).toBe(false);
  });

  it("keeps where its latest command went between calls, for Watch, and tells the owner only of a change", () => {
    const { live, told } = registry();
    live.operationStarted(session, task, owner, run(1));
    live.note(`session:${session}`, tab("a"));
    live.note(`session:${session}`, tab("a"));
    live.operationEnded(session, operation(1));
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(told.at(-1)?.notice).toMatchObject({ tabId: tab("a"), acting: false });
    live.operationStarted(session, task, owner, run(2));
    live.note(`session:${session}`, tab("b"));
    expect(told.map(({ notice }) => [notice.tabId, notice.acting])).toEqual([
      [null, true],
      [tab("a"), true],
      [tab("a"), true],
      [tab("a"), false],
      [tab("a"), true],
      [tab("b"), true],
    ]);
    expect(told.every(({ ownerUserId }) => ownerUserId === owner)).toBe(true);
    expect(live.places(owner)).toEqual([{ threadId: task, sessionId: session, tabId: tab("b") }]);
    // Another person is told nothing as their socket attaches.
    expect(live.current("usr_other" as UserId)).toEqual([]);
  });

  it("forgets a closed tab for every session naming it, and only for them, keeping what each does", () => {
    const { live, told } = registry();
    live.operationStarted(session, task, owner, run(1));
    live.operationStarted(other, otherTask, owner, run(2));
    live.note(`session:${session}`, tab("a"));
    live.note(`session:${other}`, tab("b"));
    live.forgetTab(owner, tab("a"));
    expect(told.at(-1)?.notice).toMatchObject({
      threadId: task,
      sessionId: session,
      tabId: null,
      acting: true,
    });
    expect(live.places(owner)).toEqual([
      { threadId: otherTask, sessionId: other, tabId: tab("b") },
    ]);
    // Cleared for one session only; both sessions are still known.
    live.clearSession(other);
    expect(live.places(owner)).toEqual([]);
    expect(live.current(owner).map(({ sessionId }) => sessionId)).toEqual([session, other]);
  });

  it("publishes a different app on the same device once", () => {
    const { live, told } = registry();
    const computerId = "dev_test" as DeviceId;
    const target = (name: string): AgentOperationTarget => ({
      name,
      device: { id: computerId, name: "Mac" },
      grant: {
        kind: "computer-app",
        deviceId: computerId,
        approvalId: name,
        app: { kind: "mac-app", bundleId: `com.apple.${name}`, teamId: null },
      },
    });
    live.operationStarted(session, task, owner, run(1, "computer_use"));
    live.noteComputer(session, computerId, target("Safari"));
    live.noteComputer(session, computerId, target("Notes"));
    live.noteComputer(session, computerId, target("Notes"));
    expect(told.map(({ notice }) => notice.target?.name)).toEqual([undefined, "Safari", "Notes"]);
  });

  it("ignores a Run's binding and a session it does not know, and forgets a session at its end", () => {
    const { live, told, last } = registry();
    live.note("run:run_1", tab("a"));
    live.note(`session:${session}`, tab("a"));
    live.operationEnded(session, operation(1));
    expect(told).toEqual([]);
    live.operationStarted(session, task, owner, run(1));
    live.note(`session:${session}`, tab("a"));
    live.operationEnded(session, operation(1));
    live.close(session);
    expect(last()).toEqual({
      threadId: task,
      sessionId: session,
      tabId: null,
      acting: false,
      operations: [],
      connections: 0,
      lastActivityAt: "2026-11-29T19:00:00.000Z",
      ended: true,
    });
    expect(live.current(owner)).toEqual([]);
    const ended = told.length;
    // The window it had left never fires after its end, and later notes are ignored.
    vi.advanceTimersByTime(agentActingWindowMs);
    live.note(`session:${session}`, tab("b"));
    expect(told).toHaveLength(ended);
  });

  it("tells each session's whole state to the owner as their socket attaches", () => {
    const { live } = registry();
    live.operationStarted(session, task, owner, run(1));
    live.operationStarted(other, otherTask, owner, run(2, "computer_use"));
    live.operationEnded(other, operation(2));
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(live.current(owner)).toEqual([
      expect.objectContaining({
        sessionId: session,
        acting: true,
        operations: [expect.anything()],
      }),
      expect.objectContaining({ sessionId: other, acting: false, operations: [] }),
    ]);
  });

  it("forgets everything at a stop, firing no window after it", () => {
    const { live, told } = registry();
    live.operationStarted(session, task, owner, run(1));
    live.operationEnded(session, operation(1));
    const before = told.length;
    live.clear();
    vi.advanceTimersByTime(agentActingWindowMs);
    expect(told).toHaveLength(before);
    expect(live.current(owner)).toEqual([]);
  });
});
