// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unwrapRpcResult } from "@opensteer/client/host";
import {
  mockAgentOperationRequestId,
  mockAgentWorkAgents,
  mockConnectedAgents,
  type MockHostClient,
} from "@opensteer/client/mock";
import { deviceThingKey, type AgentCommandActivity } from "@opensteer/core";
import {
  click,
  client,
  element,
  history,
  mount,
} from "./workspace/workspace.interaction.test-support.js";

/*
 * A connected agent's view at /agents/:connectionId: everything it did here, day by day, newest
 * at the bottom, what it asks answered at its foot, and a dock saying how it stands, with Stop
 * whenever it is connected and not stopped, Resume while stopped, and Watch while its work holds
 * a place.
 */
const seededAgents = mockConnectedAgents("seeded");
const { working: claude, waiting: grok, stopped: errand, quiet: chatgpt } = mockAgentWorkAgents;
const agentView = (connectionId: string) => `/agents/${encodeURIComponent(connectionId)}`;

const view = () => document.querySelector<HTMLElement>(".agent-view");
const log = () => document.querySelector<HTMLElement>(".agent-view .agent-view__log");
const dock = () => document.querySelector<HTMLElement>(".agent-view .composer-dock");
const bar = () => dock()?.querySelector<HTMLElement>(".agent-dock") ?? null;
const headState = () => view()?.querySelector(".conv-header__state")?.textContent ?? null;
const days = () => [...(log()?.querySelectorAll<HTMLElement>(".agent-view__day") ?? [])];
const dayLabels = () =>
  days().map((day) => day.querySelector(".agent-view__day-label")?.textContent);
const stepsOf = (parent: ParentNode | null | undefined) =>
  [...(parent?.querySelectorAll(".work-step .trace-line__label") ?? [])].map(
    (label) => label.textContent,
  );
const button = (name: string | RegExp, parent: ParentNode = document) =>
  [...parent.querySelectorAll("button")].find((entry) =>
    [entry.getAttribute("aria-label") ?? "", entry.textContent?.trim() ?? ""].some((said) =>
      typeof name === "string" ? said === name : name.test(said),
    ),
  );
const earlier = () => log()?.querySelector<HTMLButtonElement>(".agent-view__earlier") ?? null;

function withWork(options: Parameters<MockHostClient["mockAgentWork"]>[0] = {}) {
  return (source: MockHostClient) => {
    source.mockAgentWork(options);
    return source;
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a connected agent's view", () => {
  it("opens a quiet agent's view from the popover, its history under each day's label", async () => {
    // ChatGPT has no open work: everything it did comes from its history.
    let reads = 0;
    await mount("/", {
      mock: seededAgents,
      hostClient: (source) => {
        source.mockAgentWork({ livePanel: "history" });
        const activity = source.rpc["connections.activity"];
        Object.defineProperty(source.rpc, "connections.activity", {
          configurable: true,
          value: async (...args: Parameters<typeof activity>) => {
            const read = await activity(...args);
            if (!read.ok || args[0].connectionId !== chatgpt) return read;
            reads += 1;
            // A command it sent through the door, as the Home lists it with its operations.
            const command: AgentCommandActivity = {
              id: "cmd-renamed-task",
              type: "thread.rename",
              sentence: "Renamed a task: “Groceries”",
              status: "done",
              outcome: null,
              requestId: null,
              createdAt: read.data.operations.at(0)!.createdAt,
            };
            return { ...read, data: { ...read.data, commands: [command] } };
          },
        });
        return source;
      },
    });
    await click(element(".sidebar__header [data-agents-button]"));
    const row = () =>
      [...document.querySelectorAll<HTMLElement>(".popover--agents .agents-menu__row")].find(
        (entry) => entry.dataset.connectionId === chatgpt,
      );
    await vi.waitFor(() => expect(row()?.dataset.state).toBe("quiet"));
    await click(row()!);
    expect(history.at(-1)?.path).toBe(agentView(chatgpt));
    // Oldest day first, the newest at the bottom.
    await vi.waitFor(() => expect(dayLabels()).toEqual(["Yesterday", "Today"]));
    expect(reads).toBeGreaterThan(0);
    const [yesterday, today] = days();
    expect(yesterday!.getAttribute("aria-label")).toBe("Yesterday");
    // Each stretch under its place.
    expect(
      [...yesterday!.querySelectorAll(".work-trace__place .trace-line__label")].map(
        (place) => place.textContent,
      ),
    ).toEqual(["Travel · Studio Mac", "Work · Studio Mac", "Travel · Studio Mac"]);
    expect(stepsOf(today)).toEqual(["Opened a tab in Shopping"]);
    // The command sits among the day's work, with how it ended.
    const command = today!.querySelector<HTMLElement>(".agent-view__command")!;
    expect(command.textContent).toContain("Renamed a task: “Groceries”");
    expect(command.querySelector(".chip")?.textContent).toBeTruthy();
    // Nothing of it is open: the foot offers Stop, no Watch or Resume, and nothing to write in.
    expect(dock()!.querySelector(".agent-dock__dot--quiet")).not.toBeNull();
    expect(dock()!.querySelector(".agent-dock__stop")).not.toBeNull();
    expect(dock()!.querySelector(".agent-dock__resume, .agent-dock__watch")).toBeNull();
    expect(dock()!.querySelector("[contenteditable], textarea")).toBeNull();
    expect(bar()!.getAttribute("aria-description")).toBeTruthy();
    expect(headState()).toBeNull();
    expect(earlier()).toBeNull();
  });

  it("stops once on a double press, then allows Resume and another Stop", async ({
    onTestFinished,
  }) => {
    await mount(agentView(chatgpt), { mock: seededAgents });
    await vi.waitFor(() => expect(bar()?.textContent).toMatch(/ChatGPT.? is idle/u));
    // Idle, it can already be stopped: Stop refuses its every call until Resume.
    expect(button("Watch ChatGPT")).toBeUndefined();
    expect(button("Stop ChatGPT", dock()!)).toBeDefined();
    await act(async () => client.mockAgentWork({ livePanel: "three" }));
    // The step under way, live, at the bottom of today.
    await vi.waitFor(() =>
      expect(log()?.querySelector(".work-step--active .trace-line__label")?.textContent).toBe(
        "Running a script on Shopping",
      ),
    );
    expect(dock()!.querySelectorAll(".agent-dock")).toHaveLength(1);
    expect(dock()!.querySelector(".agent-dock__dot--working")).not.toBeNull();
    expect(button("Watch ChatGPT", dock()!)?.textContent).toBe("Watch");
    const dispatch = vi.spyOn(client, "dispatch");
    const stop = button("Stop ChatGPT", dock()!)!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    stop.focus();
    await act(async () => stop.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.stop", connectionId: chatgpt }),
    );
    // Stopped: it says so, in its head and its dock, with Resume in Stop's place and no Watch.
    await vi.waitFor(() => expect(button("Resume ChatGPT", dock()!)).toBeDefined());
    expect(button("Resume ChatGPT", dock()!)!.textContent).toBe("Resume");
    expect(button("Stop ChatGPT")).toBeUndefined();
    expect(button("Watch ChatGPT")).toBeUndefined();
    expect(bar()!.textContent).toContain("Stopped by you");
    expect(headState()).toBe("Stopped");
    // What it did stays in its view.
    expect(stepsOf(log())).toContain("Opened a tab in Shopping");
    const resume = button("Resume ChatGPT", dock()!)!;
    await act(async () => resume.click());
    expect(dispatch.mock.calls.filter(([action]) => action.type === "agent.stop")).toHaveLength(1);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent.resume" }));
    expect(resume).not.toBe(stop);
    expect(resume.disabled).toBe(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(600)));
    expect(resume.disabled).toBe(false);
    vi.useRealTimers();
    // Holding Enter or releasing Space must not activate the replacement.
    expect(document.activeElement).not.toBe(resume);
    await act(async () => resume.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.resume", connectionId: chatgpt }),
    );
    await vi.waitFor(() => expect(button("Resume ChatGPT")).toBeUndefined());
    expect(button("Stop ChatGPT", dock()!)).toBeDefined();
    expect(button("Stop ChatGPT", dock()!)).not.toBe(resume);
    expect(bar()!.textContent).not.toContain("Stopped by you");
    expect(headState()).toBeNull();
  });

  it("resumes an agent the person stopped earlier", async () => {
    await mount(agentView(errand), { mock: seededAgents, hostClient: withWork() });
    await vi.waitFor(() => expect(bar()?.textContent).toContain("Stopped by you"));
    expect(headState()).toBe("Stopped");
    // What it did before it was stopped stays, refused step and all.
    expect(log()!.querySelector(".work-step--refused .work-step__why")?.textContent).toBe(
      "You didn’t allow it",
    );
    const resume = button(/^Resume /u, dock()!)!;
    expect(resume.getAttribute("title")).toBeTruthy();
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => resume.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.resume", connectionId: errand }),
    );
    await vi.waitFor(() => expect(button(/^Resume /u, dock()!)).toBeUndefined());
    // Resumed, it can be stopped again at once.
    expect(button(/^Stop /u, dock()!)).toBeDefined();
    expect(bar()!.textContent).not.toContain("Stopped by you");
  });

  it("offers no Resume while the company refuses the agent, and says why", async () => {
    await mount(agentView(errand), { mock: seededAgents, hostClient: withWork() });
    await vi.waitFor(() => expect(button(/^Resume /u, dock()!)).toBeDefined());
    await act(async () => client.mockCompany("limited"));
    expect(bar()!.textContent).toContain("Not allowed by Acme.");
    expect(button(/^Resume /u, dock()!)).toBeUndefined();
  });

  it("says what Stop came to when it did not go through, and keeps Stop", async () => {
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    await vi.waitFor(() => expect(button("Stop Claude", dock()!)).toBeDefined());
    vi.spyOn(client, "dispatch").mockRejectedValueOnce(new Error("The Home did not answer."));
    await act(async () => button("Stop Claude", dock()!)!.click());
    await vi.waitFor(() => expect(bar()!.querySelector(".action-line")).not.toBeNull());
    expect(button("Stop Claude", dock()!)).toBeDefined();
    expect(button("Resume Claude")).toBeUndefined();
  });

  it("quotes and isolates self-declared names in its dock's action labels", async () => {
    await mount(agentView(grok), {
      mock: seededAgents,
      hostClient: withWork({ livePanel: "long-panel" }),
    });
    const name = "“⁨Grok research assistant for the entire household⁩”";
    await vi.waitFor(() => expect(button(`Watch ${name}`, dock()!)).toBeDefined());
    expect(button(`Stop ${name}`, dock()!)).toBeDefined();
  });

  it("answers what it asks inline at its foot, with Stop, and Watch where its work holds a page", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    await mount(agentView(claude), { mock: seededAgents });
    await act(async () => client.mockAgentWork({ livePanel: "asking" }));
    const card = () =>
      dock()?.querySelector<HTMLElement>(
        `.operation-request[data-request-id="${mockAgentOperationRequestId}"]`,
      ) ?? null;
    await vi.waitFor(() => expect(card()).not.toBeNull());
    // Its question is on the page; the header does not say so again.
    expect(headState()).toBeNull();
    expect(dock()!.querySelector(".agent-dock__dot--asking")).not.toBeNull();
    expect(button("Watch Claude", dock()!)).toBeDefined();
    expect(button("Stop Claude", dock()!)).toBeDefined();
    expect(card()!.textContent).toContain("Run a script in Travel?");
    const waiting = client
      .getSnapshot()
      .waitingRequests.find(({ request }) => request.id === mockAgentOperationRequestId)!.request;
    expect(waiting.reviewedRevision).toBeDefined();
    const dispatch = vi.spyOn(client, "dispatch");
    vi.advanceTimersByTime(1_000);
    await act(async () => button("Allow once", card()!)!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "request.respond",
        requestId: mockAgentOperationRequestId,
        expectedRevision: waiting.reviewedRevision,
        response: { kind: "form", answers: { "operation-decision": ["allow"] } },
        idempotencyKey: expect.stringMatching(`^request:${mockAgentOperationRequestId}:`),
      }),
    );
    await vi.waitFor(() => expect(card()).toBeNull());
    expect(headState()).toBeNull();
  });

  it("names the agent at its head, with Access to what it may use and no task's controls", async () => {
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    await vi.waitFor(() => expect(bar()).not.toBeNull());
    const head = view()!.querySelector<HTMLElement>(".conv-header__bar")!;
    expect(head.querySelector(".conv-header__mark .agent-mark")).not.toBeNull();
    expect(head.querySelector(".conv-header__name")?.textContent).toBe("Claude");
    expect(head.querySelector(".conv-header__menu")).toBeNull();
    await act(async () => button("Access", head)!.click());
    expect(history.at(-1)?.path).toBe(`/settings/external-agents/${encodeURIComponent(claude)}`);
  });

  it("shows how an operation ended as soon as the Home says so", async () => {
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    const live = () => log()?.querySelectorAll(".work-step--active").length ?? 0;
    await vi.waitFor(() => expect(live()).toBe(1));
    expect(log()!.querySelector(".work-step--active .trace-line__label")?.textContent).toBe(
      "Running a script on Travel",
    );
    // Another agent's work is never in this one's view.
    expect(log()!.textContent).not.toContain("Shopping");
    const running = client
      .agentActivity({ connectionId: claude })
      .operations.find(({ outcome, state }) => outcome === null && state === "handed-off")!;
    await act(async () => client.settleAgentOperation(running.id, "failed"));
    await vi.waitFor(() => expect(live()).toBe(0));
    const steps = [...log()!.querySelectorAll(".work-step")];
    expect(steps.at(-1)?.classList.contains("work-step--failed")).toBe(true);
    expect(steps.at(-1)?.querySelector(".trace-line__label")?.textContent).toBe(
      "Couldn’t run a script on Travel",
    );
  });

  it("says it is idle once the Home says it works no more, keeping Stop, and Watch while its work is open", async () => {
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    // At work, the dock says the step under way and how long it has run.
    await vi.waitFor(() => expect(bar()?.textContent).toContain("Running a script on Travel"));
    expect(bar()!.querySelector(".agent-dock__time")?.textContent).toMatch(/^\d+:\d\d$/u);
    await act(async () => client.mockAgentLive(claude, { acting: false, operations: [] }));
    expect(bar()!.textContent).toMatch(/Claude.? is idle/u);
    // Between calls its work is still open in its page: Stop and Watch stay.
    expect(button("Stop Claude", dock()!)).toBeDefined();
    expect(button("Watch Claude", dock()!)).toBeDefined();
    // Its work released while quiet: nowhere to watch, and Stop still stands.
    await act(async () => client.mockAgentLive(claude, { place: null }));
    expect(button("Watch Claude")).toBeUndefined();
    expect(button("Stop Claude", dock()!)).toBeDefined();
    await act(async () => client.mockAgentLive(claude, { acting: true }));
    expect(bar()!.textContent).not.toMatch(/Claude.? is idle/u);
  });

  it("says its activity could not be read, never an empty view, and reads it again when the agent moves", async () => {
    let fail = true;
    const reads = vi.fn();
    await mount(agentView(claude), {
      mock: seededAgents,
      hostClient: (source: MockHostClient) => {
        source.mockAgentWork();
        const activity = source.rpc["connections.activity"].bind(source.rpc);
        Object.defineProperty(source.rpc, "connections.activity", {
          configurable: true,
          value: async (...args: Parameters<typeof activity>) => {
            reads();
            if (fail) throw new Error("The Home did not answer.");
            return activity(...args);
          },
        });
        return source;
      },
    });
    const unavailable = () => view()?.querySelector<HTMLElement>(".ref-unavailable") ?? null;
    await vi.waitFor(() =>
      expect(unavailable()?.textContent).toContain("Couldn't load this agent’s activity."),
    );
    expect(log()!.textContent).not.toContain("Nothing yet.");
    // How it stands now is still said: its dock reads the Home's live record, not its history.
    expect(button("Stop Claude", dock()!)).toBeDefined();
    fail = false;
    const before = reads.mock.calls.length;
    const running = client
      .agentActivity({ connectionId: claude })
      .operations.find(({ outcome, state }) => outcome === null && state === "handed-off")!;
    await act(async () => client.settleAgentOperation(running.id, "failed"));
    await vi.waitFor(() => expect(unavailable()).toBeNull());
    expect(reads.mock.calls.length).toBeGreaterThan(before);
    expect(stepsOf(log())).toContain("Couldn’t run a script on Travel");
  });

  it("pages from the oldest day's heading once per click, keeping the current days on failure", async () => {
    const calls: { before?: string | undefined }[] = [];
    const firstAttempt = Promise.withResolvers<void>();
    await mount(agentView(chatgpt), {
      mock: seededAgents,
      hostClient: (source) => {
        source.mockAgentWork({ livePanel: "history" });
        const original = source.rpc["connections.activity"];
        Object.defineProperty(source.rpc, "connections.activity", {
          configurable: true,
          value: async (...args: Parameters<typeof original>) => {
            const [input] = args;
            if (input.connectionId !== chatgpt) return original(...args);
            calls.push({ before: input.before });
            if (input.before && calls.length === 2) {
              await firstAttempt.promise;
              throw new Error("Could not read the page");
            }
            const all = unwrapRpcResult(await original({ connectionId: chatgpt }));
            // Newest first: the first page holds only today's work.
            return {
              ok: true as const,
              data: input.before
                ? { ...all, operations: all.operations.slice(1), nextBefore: null }
                : { ...all, operations: all.operations.slice(0, 1), nextBefore: "page-2" },
            };
          },
        });
        return source;
      },
    });
    await vi.waitFor(() => expect(dayLabels()).toEqual(["Today"]));
    expect(calls).toEqual([{ before: undefined }]);
    expect(earlier()?.textContent).toBe("Earlier activity");
    expect(days()[0]!.querySelector(".agent-view__day-head button")).toBe(earlier());
    await act(async () => earlier()!.click());
    expect(earlier()!.disabled).toBe(true);
    expect(earlier()!.getAttribute("aria-busy")).toBe("true");
    expect(earlier()!.querySelector(".spinner")).not.toBeNull();
    await act(async () => earlier()!.click());
    expect(calls).toEqual([{ before: undefined }, { before: "page-2" }]);
    await act(async () => firstAttempt.resolve());
    await vi.waitFor(() => expect(log()!.querySelector('[role="alert"]')).not.toBeNull());
    expect(dayLabels()).toEqual(["Today"]);
    expect(earlier()!.disabled).toBe(false);
    expect(earlier()!.querySelector(".transcript__earlier-label > :last-child")?.textContent).toBe(
      "Try again",
    );
    earlier()!.focus();
    await act(async () => earlier()!.click());
    expect(calls.at(-1)).toEqual({ before: "page-2" });
    await vi.waitFor(() => expect(dayLabels()).toEqual(["Yesterday", "Today"]));
    expect(log()!.querySelector('[role="alert"]')).toBeNull();
    expect(stepsOf(days()[1])).toEqual(["Opened a tab in Shopping"]);
    expect(stepsOf(days()[0])).toHaveLength(4);
    // All of it read: no more to show.
    expect(earlier()).toBeNull();
    expect(document.activeElement).toBe(days()[0]!.querySelector("h2"));
    expect(calls).toHaveLength(3);
  });

  it("counts repeated actions and opens the ordered details without hiding live work or a final failure", async () => {
    const time = (second: number) => new Date(2026, 11, 5, 10, 0, second).toISOString();
    const error = "That element moved since it was observed.";
    const lastError = "The Mac is locked.";
    await mount(agentView(claude), {
      mock: seededAgents,
      hostClient: (source) => {
        source.mockAgentWork();
        const sample = source.agentActivity({ connectionId: claude }).operations[0]!;
        const outcomes = [
          "completed",
          "completed",
          "failed",
          "failed",
          "completed",
          "failed",
          "completed",
          "pending",
          "handed-off",
          "unknown",
          "refused",
          "failed",
        ];
        const operations = outcomes.map((state, index) => {
          const live = state === "pending" || state === "handed-off";
          return {
            ...sample,
            id: `aop_${index}`,
            tool: "computer_use",
            effect: "write",
            target: { ...sample.target, name: "Helium" },
            state,
            outcome: live ? null : state,
            createdAt: time(index),
            completedAt: live ? null : time(index + 1),
            handedOffAt: time(index),
            failure:
              state === "failed"
                ? { from: "work", words: index === outcomes.length - 1 ? lastError : error }
                : undefined,
          };
        });
        Object.defineProperty(source.rpc, "connections.activity", {
          configurable: true,
          value: async () => ({
            ok: true,
            data: { operations: operations.toReversed(), commands: [], nextBefore: null },
          }),
        });
        return source;
      },
    });
    const summary = () => log()!.querySelector<HTMLButtonElement>(".work-trace__summary button")!;
    await vi.waitFor(() => expect(summary()).not.toBeNull());
    expect(summary().getAttribute("aria-expanded")).toBe("false");
    expect(summary().textContent).toContain("4 actions completed");
    expect(summary().textContent).toContain("3 failed");
    expect(log()!.querySelector("time")?.dateTime).toBe(time(0));
    expect(log()!.textContent).not.toContain(error);
    expect(log()!.textContent).toContain(lastError);
    for (const state of ["asking", "active", "unknown", "refused", "failed"])
      expect(log()!.querySelectorAll(`.work-step--${state}`)).toHaveLength(1);
    await click(summary());
    expect(summary().getAttribute("aria-expanded")).toBe("true");
    expect(stepsOf(log()).slice(0, 5)).toEqual([
      "2 actions completed",
      "2 actions failed",
      "Action completed",
      "Action failed",
      "Action completed",
    ]);
    expect(log()!.querySelector(".work-step__why bdi")?.textContent).toBe(error);
    expect(log()!.querySelector(".work-step--failed .trace-line__failed")).toBeNull();
    await click(summary());
    expect(log()!.textContent).not.toContain(error);
    expect(log()!.textContent).toContain(lastError);
  });

  it("shows a Mac app by its name and the Mac it is on", async () => {
    const deviceId = "dev_00000000-0000-4000-8000-0000000000d1";
    const app = { bundleId: "com.apple.Safari", displayName: "Safari", teamId: null };
    const safari = {
      grant: {
        kind: "device-thing" as const,
        deviceId,
        thing: deviceThingKey(app),
        app,
      },
      name: "Safari",
      untrustedTitle: "Safari",
      device: { id: deviceId, name: "Managed’s Virtual Machine" },
    };
    await mount(agentView(claude), {
      mock: seededAgents,
      hostClient: (source: MockHostClient) => {
        source.mockAgentWork();
        source.mockAgentLive(claude, {
          operations: [
            {
              id: "aop_00000000-0000-4000-8000-0000000003b1" as never,
              tool: "computer_use",
              target: safari as never,
              since: new Date().toISOString(),
            },
          ],
          lastTarget: safari as never,
        });
        const activity = source.rpc["connections.activity"].bind(source.rpc);
        Object.defineProperty(source.rpc, "connections.activity", {
          configurable: true,
          value: async (input: Parameters<typeof activity>[0]) => {
            const read = await activity(input);
            if (!read.ok || input.connectionId !== claude) return read;
            return {
              ...read,
              data: {
                ...read.data,
                operations: read.data.operations.map((operation) =>
                  operation.outcome === null && operation.state === "handed-off"
                    ? { ...operation, tool: "computer_use", target: safari }
                    : operation,
                ),
              },
            };
          },
        });
        return source;
      },
    });
    const places = () =>
      [...(log()?.querySelectorAll(".work-trace__place .trace-line__label") ?? [])].map(
        (row) => row.textContent ?? "",
      );
    await vi.waitFor(() => expect(places()).toContain("Safari · Managed’s Virtual Machine"));
    expect(log()!.textContent).not.toContain("com.apple.Safari");
  });
});
