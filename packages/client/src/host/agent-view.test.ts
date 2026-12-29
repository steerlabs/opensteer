import type {
  AgentCommandActivity,
  AgentLive,
  AgentOperationTarget,
  AgentOperationView,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { mockAgentWorkAgents, mockAgentLiveEpoch } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  agentAccessLine,
  agentDockTime,
  agentDock,
  agentHistory,
  agentHistoryDayLabel,
  type AgentActivityPage,
} from "./agent-view.js";
import { phoneSentence, plainSentence } from "./sentence-parts.js";
import type { WaitingRequestView } from "./client.js";

it("counts the browsers, computers and phones the grant names", () => {
  const names = {
    profiles: ["Personal", "Shop", "Work"].map((name) => ({ id: name, name })),
    devices: ["Desk", "Laptop", "Phone", "Tablet"].map((name, i) => ({
      id: name,
      name,
      kind: i < 2 ? ("computer" as const) : ("phone" as const),
      selfRunnerId: null,
    })),
  };
  const show = (resources: object[], tasks = false) =>
    plainSentence(agentAccessLine({ scope: "selected", tasks, resources } as never, names), {
      quoteNames: false,
    });
  expect(agentAccessLine({ scope: "everything" }, names)).toEqual(["May use everything you allow"]);
  expect(show([])).toBe("May use nothing yet");
  expect(show([], true)).toBe("May start tasks");
  const browsers = names.profiles.map((p) => ({ kind: "browser-profile", profileId: p.id }));
  const devices = names.devices.map((d) => ({ kind: "device", deviceId: d.id }));
  expect(show([browsers[0]!])).toBe("May use the browser “Personal”");
  const guest = { kind: "guest-browser", deviceId: "Desk" };
  expect(show([guest])).toBe("May use the guest browser");
  expect(show([guest, devices[0]!])).toBe("May use Desk");
  expect(show([...browsers, guest])).toBe("May use 4 browsers");
  expect(show([...browsers, { kind: "device-thing", deviceId: "Desk", tools: [] }])).toBe(
    "May use 3 browsers",
  );
  expect(show([...browsers, browsers[0]!])).toBe("May use 3 browsers");
  expect(show([...browsers, devices[0]!])).toBe("May use 3 browsers and Desk");
  expect(show([...browsers, ...devices.slice(0, 3)], true)).toBe(
    "May use 3 browsers, 2 computers, Phone and start tasks",
  );
  const plugins = ["one", "two"].map((pluginId) => ({
    kind: "plugin",
    target: { kind: "installed", pluginId },
    access: "read",
  }));
  expect(show([...browsers, devices[0]!, ...plugins])).toBe(
    "May use 3 browsers, 1 computer and 2 plugins",
  );
  const app = { kind: "device-thing", deviceId: "Laptop", thing: "app:notes", access: "read" };
  expect(show([...browsers, app, ...plugins], true)).toBe(
    "May use 3 browsers, 1 app, 2 plugins and start tasks",
  );
  expect(
    show([
      ...browsers,
      { kind: "device-thing", deviceId: "Phone", thing: "screen", access: "read" },
    ]),
  ).toBe("May use 3 browsers and Phone");
  expect(show([...devices, devices[0]!])).toBe("May use 2 computers and 2 phones");
});

it("says when a quiet agent last worked", () => {
  const now = new Date();
  const line = (minutes: number) =>
    agentDockTime(
      { tone: "quiet", at: new Date(now.getTime() - minutes * 60000).toISOString() },
      now,
    );
  expect(line(0)).toBe("Worked just now");
  expect(line(35)).toBe("Worked 35 min ago");
  expect(
    agentDockTime({ tone: "quiet", at: "2026-12-19T12:00:00Z" }, new Date("2026-12-27T12:00:00Z")),
  ).toBe("Worked on Dec 19");
});

const studio = { id: "rnr_00000000-0000-4000-8000-0000000000c1", name: "Studio Mac" };
const personal = {
  grant: { kind: "browser-profile", profileId: "bpr_personal" },
  name: "Personal",
  device: studio,
} as AgentOperationTarget;
const work = {
  grant: { kind: "browser-profile", profileId: "bpr_work" },
  name: "Work",
  device: studio,
} as AgentOperationTarget;

const now = new Date(2026, 11, 10, 15, 0, 0);
const at = (daysAgo: number, minute: number) =>
  new Date(2026, 11, 10 - daysAgo, 10, minute, 0).toISOString();

let counter = 0;
function operation(
  target: AgentOperationTarget,
  createdAt: string,
  patch: Partial<AgentOperationView> = {},
): AgentOperationView {
  counter += 1;
  return {
    id: `aop_${counter}`,
    tool: "browser_use",
    target,
    mode: "auto",
    effect: "write",
    state: "completed",
    decision: { by: "full-access" },
    outcome: "completed",
    requestId: null,
    createdAt,
    handedOffAt: createdAt,
    completedAt: createdAt,
    ...patch,
  } as AgentOperationView;
}

function command(createdAt: string, sentence: string): AgentCommandActivity {
  counter += 1;
  return {
    id: `cmd_${counter}`,
    type: "thread.rename",
    sentence,
    status: "done",
    outcome: null,
    requestId: null,
    createdAt,
  } as AgentCommandActivity;
}

/** A page as `connections.activity` returns it: newest first. */
const page = (
  operations: readonly AgentOperationView[],
  commands: readonly AgentCommandActivity[] = [],
  nextBefore: string | null = null,
): AgentActivityPage => ({ operations: [...operations].reverse(), commands, nextBefore });

describe("an agent's history", () => {
  it("reads all of its work as one history, oldest first, each day under its date", () => {
    const yesterday = operation(personal, at(1, 0));
    const first = operation(personal, at(0, 0));
    const second = operation(personal, at(0, 1));
    const third = operation(work, at(0, 2));
    const history = agentHistory({
      page: page([yesterday, first, second, third]),
      loadingMore: false,
      failed: false,
    });
    expect(history.days.map((day) => agentHistoryDayLabel(day, now))).toEqual([
      "Yesterday",
      "Today",
    ]);
    const today = history.days[1]!;
    expect(today.items.map((item) => item.place.name)).toEqual(["Personal", "Work"]);
    expect(today.items[0]!.steps.map(({ id }) => id)).toEqual([first.id, second.id]);
    expect(history).toMatchObject({ loading: false, failed: false, empty: false, more: null });
    expect(history.latest?.id).toBe(third.id);
    expect(history.latest?.at).toBe(third.completedAt);
  });

  it("never dates work by a refusal, even on the same page", () => {
    const worked = operation(personal, at(0, 1));
    const refused = operation(personal, at(0, 10), {
      state: "refused",
      outcome: "refused",
      handedOffAt: null,
    });
    for (const previous of [[], [worked]]) {
      const history = agentHistory({
        page: page([...previous, refused]),
        loadingMore: false,
        failed: false,
      });
      expect(history.latest?.at ?? null).toBe(previous[0]?.completedAt ?? null);
    }
  });

  it("keeps the latest finish when overlapping calls fold or appear on different rows", () => {
    const first = operation(personal, at(0, 0), { completedAt: at(0, 10) });
    const repeated = operation(personal, at(0, 1), { completedAt: at(0, 2) });
    const other = operation(personal, at(0, 3), { tool: "tab_open", completedAt: at(0, 4) });
    const history = agentHistory({
      page: page([first, repeated, other]),
      loadingMore: false,
      failed: false,
    });
    const item = history.days[0]!.items[0]!;
    const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    expect(item.time).toBe(
      `${clock.format(new Date(at(0, 0)))}–${clock.format(new Date(at(0, 10)))}`,
    );
    expect(item.steps.map(({ at }) => at)).toEqual([
      first.completedAt,
      repeated.completedAt,
      other.completedAt,
    ]);
    expect(history.latest?.at).toBe(first.completedAt);
  });

  it("dates an older day plainly, and orders pages read out of order by when each step began", () => {
    const old = operation(work, at(5, 0));
    const recent = operation(personal, at(0, 0));
    const history = agentHistory({
      // An earlier page appended after the first: still oldest first.
      page: { operations: [recent, old], commands: [], nextBefore: null },
      loadingMore: false,
      failed: false,
    });
    expect(history.days).toHaveLength(2);
    expect(agentHistoryDayLabel(history.days[0]!, now)).not.toMatch(/Today|Yesterday/);
    expect(agentHistoryDayLabel(history.days[1]!, now)).toBe("Today");
    // The next day the same history names its days again, and holds the same entries.
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
    expect(agentHistoryDayLabel(history.days[1]!, tomorrow)).toBe("Yesterday");
  });

  it("puts a command where it happened among the steps, and on a day with no steps", () => {
    const before = operation(personal, at(0, 0));
    const after = operation(work, at(0, 10));
    const renamed = command(at(0, 5), "Claude renamed a task: “Notes”");
    const alone = command(at(2, 0), "Claude created a task: “Trip”");
    const history = agentHistory({
      page: page([before, after], [alone, renamed]),
      loadingMore: false,
      failed: false,
    });
    expect(history.days.map(({ items }) => items.map(({ place }) => place.name))).toEqual([
      [alone.sentence],
      ["Personal", renamed.sentence, "Work"],
    ]);
    expect(history.latest?.at).toBe(after.completedAt);
  });

  it("says Now at the last word to a task of its own that works, and at no other", () => {
    const about = (when: string, id: string) => ({
      ...command(when, `Claude started a task: “${id}”`),
      task: { id, title: id },
    });
    const history = agentHistory({
      page: page([], [
        about(at(0, 3), "Trip"),
        about(at(0, 2), "Notes"),
        about(at(1, 0), "Trip"),
      ] as never),
      loadingMore: false,
      failed: false,
      tasks: [{ id: "Trip" }],
    });
    expect(
      history.days.map(({ items }) => items.map(({ place, now: works }) => [place.name, works])),
    ).toEqual([
      [["Trip", null]],
      [
        ["Notes", null],
        ["Trip", "Now"],
      ],
    ]);
  });

  it("keeps a command between identical actions in the same place", () => {
    const before = operation(personal, at(0, 0));
    const after = operation(personal, at(0, 2));
    const between = command(at(0, 1), "Renamed a task");
    const history = agentHistory({
      page: page([before, after], [between]),
      loadingMore: false,
      failed: false,
    });
    expect(history.days[0]!.items.map(({ key }) => key)).toEqual([before.id, between.id, after.id]);
    expect(history.latest?.id).toBe(after.id);
  });

  it("says loading, empty, a failed read, and earlier work still to read, each apart", () => {
    expect(agentHistory({ page: undefined, loadingMore: false, failed: false })).toMatchObject({
      loading: true,
      failed: false,
      empty: false,
      latest: null,
    });
    expect(agentHistory({ page: null, loadingMore: false, failed: true })).toMatchObject({
      loading: false,
      failed: true,
      empty: false,
    });
    expect(agentHistory({ page: page([]), loadingMore: false, failed: false })).toMatchObject({
      loading: false,
      failed: false,
      empty: true,
    });
    const earlier = page([operation(personal, at(0, 0))], [], "cursor");
    expect(agentHistory({ page: earlier, loadingMore: false, failed: false }).more).toMatchObject({
      label: "Earlier activity",
      disabled: false,
    });
    expect(agentHistory({ page: earlier, loadingMore: false, failed: true }).more).toMatchObject({
      disabled: false,
      label: "Try again",
      accessibilityLabel: "Try loading earlier activity again",
      issue: "Couldn’t load earlier activity.",
    });
    // Reading the earlier page: the button waits; that read failing keeps what was read.
    expect(agentHistory({ page: earlier, loadingMore: true, failed: true })).toMatchObject({
      failed: false,
      moreFailed: true,
      more: { disabled: true },
      empty: false,
    });
  });

  it("shows each step as the person is shown it", () => {
    const step = operation(personal, at(0, 0));
    const history = agentHistory({
      page: page([step]),
      loadingMore: false,
      failed: false,
      shown: (operations) =>
        operations.map((row) => ({ ...row, target: { ...row.target, name: "Renamed" } })),
    });
    const [stretch] = history.days[0]!.items;
    expect(stretch?.place.name).toBe("Renamed");
  });
});

describe("an agent's dock", () => {
  const scene = mockConnectedAgents("seeded", now);
  const claude = scene.connections.find(({ id }) => id === mockAgentWorkAgents.working)!;
  const live = (patch: Partial<AgentLive> = {}): AgentLive => ({
    connectionId: claude.id,
    activity: 3,
    epoch: mockAgentLiveEpoch,
    acting: true,
    operations: [
      { id: "aop_live" as never, tool: "browser_use", target: personal, since: at(0, 30) },
    ],
    connections: 0,
    lastActivityAt: at(0, 30),
    place: { kind: "tab", tabId: "tab_1" as never },
    ...patch,
  });
  function asksOf(connectionId: string): readonly WaitingRequestView[] {
    const client = new MockHostClient({ latencyMs: 0, ...scene, now: () => now });
    try {
      client.mockAgentWork();
      return client
        .getSnapshot()
        .waitingRequests.filter(({ request }) => request.originatingConnectionId === connectionId);
    } finally {
      client.dispose();
    }
  }

  it("offers Stop while the agent works, naming where it works, and Watch opens that place", () => {
    const working = live();
    const dock = agentDock({
      connection: claude,
      phase: "active",
      live: working,
      asks: [],
      latest: null,
    });
    expect(dock.state).toBe("working");
    expect(dock.status).toMatchObject({ tone: "working", since: at(0, 30), plainNames: true });
    expect(dock.status.text).toBe("Working in Personal");
    expect(dock.control).toMatchObject({ kind: "stop", word: "Stop", label: "Stop Claude" });
    expect(dock.control?.detail).toBe("Stops Claude. Its tabs stay open.");
    expect(dock.watch).toEqual(working.place);
    expect(dock.noComposer).toContain("works from its own app");
  });

  it("says only Working when the Home cannot name a place, with nowhere to watch", () => {
    const dock = agentDock({
      connection: claude,
      phase: "active",
      live: live({ operations: [], connections: 1, place: null }),
      asks: [],
      latest: null,
    });
    expect(dock).toMatchObject({ state: "working", watch: null, control: { kind: "stop" } });
    expect(dock.status.text).toBe("Working");
  });

  it("offers Stop while the agent asks, with its question as the line, and Watch its place", () => {
    const asks = asksOf(mockAgentWorkAgents.waiting);
    expect(asks).toHaveLength(1);
    const grok = scene.connections.find(({ id }) => id === mockAgentWorkAgents.waiting)!;
    const asking = live({ connectionId: grok.id, acting: false, operations: [] });
    const dock = agentDock({ connection: grok, phase: "active", live: asking, asks, latest: null });
    expect(dock).toMatchObject({ state: "asking", control: { kind: "stop" }, watch: asking.place });
    expect(dock.status).toMatchObject({ tone: "asking", since: asks[0]!.request.createdAt });
    expect(dock.status.text).toBe(asks[0]!.request.presentation.title);
  });

  it("names only the tasks and automations covered by this Stop", () => {
    const dock = (count: number, stopped: boolean, grant = claude.grant) =>
      agentDock({
        connection: {
          ...claude,
          grant,
          tasks: Array.from({ length: count }, (_, i) => ({
            id: String(i) as never,
            title: "Read",
          })),
          ...(stopped
            ? { stoppedAt: at(0, 40), stoppedWork: { tasks: count, automations: count > 1 } }
            : {}),
        },
        phase: "active",
        live: null,
        asks: [],
        latest: null,
      });
    expect(dock(1, false).control?.detail).toBe(
      "Stops Claude and its work in one task. Its tabs stay open.",
    );
    expect(dock(2, false).control?.detail).toBe(
      "Stops Claude and its work in 2 tasks. Its tabs stay open.",
    );
    expect(dock(1, true).status.text).toBe(
      "You stopped Claude and its work in one task. It stays stopped until you resume it. Its tabs stay open.",
    );
    expect(dock(2, true).status.text).toBe(
      "You stopped Claude and its work in 2 tasks. It and its automations stay stopped until you resume it. Its tabs stay open.",
    );
    // One that has no browser has no tabs to speak of.
    const tasksOnly = { scope: "selected", resources: [], tasks: true } as typeof claude.grant;
    expect(dock(1, false, tasksOnly).control?.detail).toBe(
      "Stops Claude and its work in one task.",
    );
    expect(dock(1, true, tasksOnly).status.text).toBe(
      "You stopped Claude and its work in one task. It stays stopped until you resume it.",
    );
  });

  it("offers Resume while earlier work is ending, even with an old live notice", () => {
    const dock = agentDock({
      connection: { ...claude, stoppedAt: at(0, 40), stopPending: true },
      phase: "active",
      live: live(),
      asks: [],
      latest: null,
    });
    expect(dock).toMatchObject({
      state: "stopped",
      status: {
        tone: "ended",
        text: "Stopping…\nIt can’t start anything new. What it already began is still ending.",
      },
      control: { kind: "resume", word: "Resume", label: "Resume Claude" },
      watch: null,
    });
    const onPhone = phoneSentence(dock.status.parts, { quoteNames: !dock.status.plainNames });
    expect(onPhone).toBe(
      "Stopping…\nIt can’t start anything new. What it already began is still ending.",
    );
    expect(onPhone).not.toContain("Stopped by you");
  });

  it("offers Resume only while stopped, and Stop outranks what it was doing", () => {
    const stoppedAt = at(0, 40);
    const dock = agentDock({
      connection: { ...claude, stoppedAt },
      phase: "active",
      live: live(),
      asks: [],
      latest: null,
    });
    expect(dock).toMatchObject({
      state: "stopped",
      status: {
        tone: "ended",
        text: "You stopped Claude. It stays stopped until you resume it. Its tabs stay open.",
        at: stoppedAt,
      },
      control: { kind: "resume", word: "Resume", label: "Resume Claude" },
      watch: null,
    });
    expect(dock.control?.detail).toBe(
      "Lets Claude and its automations work again. A task it started goes on when somebody writes in it.",
    );
  });

  it("offers Stop while quiet, keeping its last time, and Watch while its work holds a place", () => {
    const failed = operation(personal, at(0, 5), {
      state: "failed",
      outcome: "failed",
    });
    const history = agentHistory({ page: page([failed]), loadingMore: false, failed: false });
    const resting = live({ acting: false, operations: [] });
    const dock = agentDock({
      connection: claude,
      phase: "active",
      live: resting,
      asks: [],
      latest: history.latest,
    });
    // Stop is a standing refusal, not the end of a stretch of work: a quiet agent can be stopped.
    expect(dock).toMatchObject({ state: "quiet", control: { kind: "stop" }, watch: resting.place });
    expect(dock.status).toMatchObject({ tone: "quiet", at: history.latest!.at });
    const idle = agentDock({
      connection: claude,
      phase: "active",
      live: null,
      asks: [],
      latest: null,
    });
    // Its work closed (released while quiet): still Stop, and nowhere to watch.
    expect(idle).toMatchObject({ state: "quiet", control: { kind: "stop" }, watch: null });
    expect(idle.status).toMatchObject({ tone: "quiet", text: "" });
  });

  it("says why a disconnected or expired agent no longer works, with no control", () => {
    for (const phase of ["revoked", "stopping", "stopped"] as const) {
      const dock = agentDock({ connection: claude, phase, live: live(), asks: [], latest: null });
      expect(dock).toMatchObject({ state: "ended", control: null, watch: null });
      expect(dock.status.text).toBe("Ended: “Claude” was disconnected");
    }
    expect(
      agentDock({ connection: claude, phase: "expired", live: null, asks: [], latest: null }).status
        .text,
    ).toBe("Ended: “Claude”’s access expired");
  });
});
