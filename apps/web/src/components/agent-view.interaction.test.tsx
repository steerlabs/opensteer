// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectedAgentsClient, unwrapRpcResult } from "@opensteer/client/host";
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
const lines = (parent: ParentNode | null | undefined) => [
  ...(parent?.querySelectorAll<HTMLButtonElement>(".work-trace__place button") ?? []),
];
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

const emptyActivity = "It hasn’t used any of your browsers, devices or plugins yet.";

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
    await click(element(".agents-button--row"));
    const row = () =>
      [...document.querySelectorAll<HTMLElement>(".popover--agents .agents-menu__row")].find(
        (entry) => entry.dataset.connectionId === chatgpt,
      );
    // It rests, behind those at work.
    const more = () => button(/more agents$/u);
    await vi.waitFor(() => expect(more()).toBeDefined());
    await click(more()!);
    await vi.waitFor(() => expect(row()?.dataset.state).toBe("quiet"));
    await click(row()!);
    await vi.waitFor(() =>
      expect(document.querySelector(".agent-history a")?.textContent).toContain("What it did"),
    );
    expect(element(".agent-history a").closest("details")).toBeNull();
    await click(element(".agent-history a"));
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
    ).toEqual(["Travel", "Work", "Travel"]);
    expect(lines(today).map((row) => row.querySelector(".trace-line__label")?.textContent)).toEqual(
      ["Shopping", "Renamed a task: “Groceries”"],
    );
    expect(today!.textContent).not.toContain("Done");
    // Nothing of it is open: the foot offers Stop, no Watch or Resume, and nothing to write in.
    expect(dock()!.querySelector(".agent-dock__dot--quiet")).not.toBeNull();
    expect(dock()!.querySelector(".agent-dock__stop")).not.toBeNull();
    expect(dock()!.querySelector(".agent-dock__resume, .agent-dock__watch")).toBeNull();
    expect(dock()!.querySelector("[contenteditable], textarea")).toBeNull();
    expect(bar()!.getAttribute("aria-description")).toBeTruthy();
    expect(headState()).toBeNull();
    expect(earlier()).toBeNull();
  });

  it("opens at the newest, also when its history is there before the agent itself", async () => {
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    try {
      let arrive = () => {};
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      const activity = vi.fn();
      await mount(agentView(chatgpt), {
        mock: seededAgents,
        hostClient: (source) => {
          source.mockAgentWork({ livePanel: "history" });
          const list = source.rpc["connections.list"];
          Object.defineProperty(source.rpc, "connections.list", {
            configurable: true,
            value: async (...args: Parameters<typeof list>) => {
              await arrived;
              return list(...args);
            },
          });
          const read = source.rpc["connections.activity"];
          Object.defineProperty(source.rpc, "connections.activity", {
            configurable: true,
            value: (...args: Parameters<typeof read>) => read(...args).finally(activity),
          });
          return source;
        },
      });
      await vi.waitFor(() => expect(activity).toHaveBeenCalled());
      expect(log()).toBeNull();
      await act(async () => arrive());
      await vi.waitFor(() => expect(dayLabels()).toEqual(["Yesterday", "Today"]));
      expect(view()!.querySelector(".transcript-scroll")!.scrollTop).toBe(900);
    } finally {
      height.mockRestore();
    }
  });

  it("waits after Stop finishes even when the list has already updated", async () => {
    await mount(agentView(chatgpt), { mock: seededAgents });
    await vi.waitFor(() => expect(button("Stop ChatGPT", dock()!)).toBeDefined());
    const agents = connectedAgentsClient(client);
    const stop = client.agentStop.bind(client);
    const reply = Promise.withResolvers<void>();
    vi.spyOn(client, "agentStop").mockImplementationOnce(async (id) => {
      const stopped = await stop(id);
      await agents.refresh();
      await reply.promise;
      return stopped;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    await act(async () => button("Stop ChatGPT", dock()!)!.click());
    await vi.waitFor(() => expect(button("Resume ChatGPT", dock()!)).toBeDefined());
    expect(agents.getSnapshot().pendingAction).toBe("stop");
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)));
    await act(async () => reply.resolve());
    expect(agents.getSnapshot().pendingAction).toBeNull();
    const resume = () => button("Resume ChatGPT", dock()!)!;
    expect(resume().disabled).toBe(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_499)));
    expect(resume().disabled).toBe(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(resume().disabled).toBe(false);
  });

  it("stops once on a double press, then allows Resume and another Stop", async ({
    onTestFinished,
  }) => {
    await mount(agentView(chatgpt), { mock: seededAgents });
    await vi.waitFor(() =>
      expect(bar()?.querySelector(".agent-dock__status")?.textContent).toBe(""),
    );
    // Idle, it can already be stopped: Stop refuses its every call until Resume.
    expect(button("Follow ChatGPT across tabs and apps")).toBeUndefined();
    expect(button("Stop ChatGPT", dock()!)).toBeDefined();
    await act(async () => client.mockAgentWork({ livePanel: "three" }));
    // The step under way, live, at the bottom of today.
    await vi.waitFor(() =>
      expect(log()?.querySelector(".work-trace__place .trace-line__label--live")?.textContent).toBe(
        "Shopping",
      ),
    );
    expect(bar()?.querySelector(".agent-dock__status")?.textContent).toBe("Working in Shopping");
    expect(dock()!.querySelectorAll(".agent-dock")).toHaveLength(1);
    expect(dock()!.querySelector(".agent-dock__dot--working")).not.toBeNull();
    expect(button("Follow ChatGPT across tabs and apps", dock()!)?.textContent).toBe("Watch");
    const dispatch = vi.spyOn(client, "dispatch");
    const stop = button("Stop ChatGPT", dock()!)!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    stop.focus();
    await act(async () => stop.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.stop", connectionId: chatgpt }),
    );
    // Stopped: it says so, in its dock only, with Resume in Stop's place and no Watch.
    await vi.waitFor(() => expect(button("Resume ChatGPT", dock()!)).toBeDefined());
    expect(button("Resume ChatGPT", dock()!)!.textContent).toBe("Resume ChatGPT");
    expect(button("Stop ChatGPT")).toBeUndefined();
    expect(button("Follow ChatGPT across tabs and apps")).toBeUndefined();
    expect(bar()!.textContent).toContain("You stopped");
    expect(bar()!.querySelector(".agent-dock__status")?.textContent).toContain(
      "until you resume it.",
    );
    expect(headState()).toBeNull();
    // What it did stays in its view.
    expect(log()?.textContent).toContain("Shopping");
    const resume = button("Resume ChatGPT", dock()!)!;
    await act(async () => resume.click());
    expect(dispatch.mock.calls.filter(([action]) => action.type === "agent.stop")).toHaveLength(1);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent.resume" }));
    expect(resume).not.toBe(stop);
    expect(resume.disabled).toBe(true);
    // Finding Resume took up to 50 ms of its 1.5 seconds: waitFor moves fake timers on.
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_449)));
    expect(resume.disabled).toBe(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(51)));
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
    expect(bar()!.textContent).not.toContain("You stopped");
    expect(headState()).toBeNull();
  });

  it("leaves access out after disconnect", async () => {
    await mount(agentView(mockAgentWorkAgents.ended), {
      mock: seededAgents,
      hostClient: withWork(),
    });
    await vi.waitFor(() => expect(bar()?.textContent).toContain("was disconnected"));
    expect(view()?.querySelector(".conv-header__access")).toBeNull();
  });

  it("resumes an agent the person stopped earlier", async () => {
    await mount(agentView(errand), { mock: seededAgents, hostClient: withWork() });
    await vi.waitFor(() => expect(bar()?.textContent).toContain("You stopped"));
    expect(headState()).toBeNull();
    expect(view()?.querySelector(".conv-header__access")?.textContent).toBe("May use nothing yet");
    // What it did before it was stopped stays, refused step and all.
    expect(log()!.textContent).toContain("You didn’t allow it");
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
    expect(bar()!.textContent).not.toContain("You stopped");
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
    await vi.waitFor(() =>
      expect(button(`Follow ${name} across tabs and apps`, dock()!)).toBeDefined(),
    );
    expect(button(`Stop ${name}`, dock()!)).toBeDefined();
    expect(view()?.querySelector(".conv-header__access")?.textContent).toBe(
      "May use the browser “Shopping”",
    );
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
    expect(button("Follow Claude across tabs and apps", dock()!)).toBeDefined();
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
    const access = () => button(/^Files and commands · everything on this Mac/u, head);
    await vi.waitFor(() => expect(access()).toBeDefined());
    await act(async () => access()!.click());
    expect(history.at(-1)?.path).toBe(`/settings/external-agents/${encodeURIComponent(claude)}`);
  });

  it("loads the exact script only on opening the named page", async () => {
    // Midnight would split the two steps on this page into separate rows.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 30, 12) });
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    await vi.waitFor(() => expect(log()?.textContent).toContain("Write the pickup notes"));
    const reads = vi.fn(client.rpc["connections.activity"]);
    Object.defineProperty(client.rpc, "connections.activity", { configurable: true, value: reads });
    const page = lines(log()).find((row) => row.textContent.includes("Pickup notes"))!;
    expect(page.textContent).toContain("Check the pickup time");
    expect(log()!.textContent).not.toContain("print(");
    expect(log()!.textContent?.match(/Lost contact/g)).toHaveLength(1);
    await click(page);
    await vi.waitFor(() =>
      expect(log()?.querySelector("pre")?.textContent).toBe("print(await page.title())"),
    );
    expect(reads.mock.calls.filter(([input]) => input.operationId)).toHaveLength(1);
    expect(log()?.querySelectorAll(".work-step")).toHaveLength(2);
    await click(page);
    expect(log()?.querySelector("pre")).toBeNull();
  });

  it("shows how an operation ended as soon as the Home says so", async () => {
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    const live = () =>
      log()?.querySelectorAll(".work-trace__place .trace-line__label--live").length ?? 0;
    await vi.waitFor(() => expect(live()).toBe(1));
    // This live operation targets a different profile from the tab it holds.
    expect(log()!.querySelector(".work-trace__place .trace-line__label--live")?.textContent).toBe(
      "Travel",
    );
    expect(log()?.querySelector(".work-trace__now")?.textContent).toBe("Now");
    // Another agent's work is never in this one's view.
    expect(log()!.textContent).not.toContain("Shopping");
    const running = client
      .agentActivity({ connectionId: claude })
      .operations.find(({ outcome, state }) => outcome === null && state === "handed-off")!;
    await act(async () => client.settleAgentOperation(running.id, "failed"));
    await vi.waitFor(() => expect(live()).toBe(0));
    expect(lines(log()).at(-1)?.textContent).toContain("Failed");
    expect(log()?.querySelector(".work-trace__now")).toBeNull();
  });

  it("keeps the held page, Stop and Watch between calls", async () => {
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    await vi.waitFor(() => expect(bar()?.querySelector(".agent-dock__dot--working")).toBeTruthy());
    await click(bar()!.querySelector<HTMLButtonElement>(".agent-dock__toggle")!);
    expect(bar()?.querySelector(".agent-dock__toggle")?.textContent).toBe("1 tab");
    await vi.waitFor(() =>
      expect(bar()?.querySelector(".agent-dock__status")?.textContent).toBe(
        "Check the opening times Travel",
      ),
    );
    expect(bar()?.querySelector(".agent-dock__place")?.textContent?.trim()).toBe("Travel");
    const current = client.getSnapshot().agentLive![claude]!.operations[0]!;
    const older = client.agentActivity({ connectionId: claude }).operations[1]!;
    await act(async () =>
      client.mockAgentLive(claude, {
        operations: [{ ...current, id: older.id, since: older.createdAt }, current],
      }),
    );
    expect(bar()?.querySelector(".agent-dock__more")?.textContent).toBe("+ 1 more");
    expect(bar()?.querySelector(".agent-dock__status")?.textContent).toBe(
      "Check the opening times Travel",
    );
    expect(bar()!.querySelector(".agent-dock__time")?.textContent).toMatch(/^\d+:\d\d$/u);
    await act(async () => client.mockAgentLive(claude, { acting: false, operations: [] }));
    expect(bar()!.querySelector(".agent-dock__dot--quiet")).toBeTruthy();
    expect(bar()?.querySelector(".agent-dock__status")?.textContent).toBe("");
    expect(bar()?.querySelector(".agent-dock__toggle")?.textContent).toBe("1 tab");
    // Between calls its work is still open in its page: Stop and Watch stay.
    expect(button("Stop Claude", dock()!)).toBeDefined();
    expect(button("Follow Claude across tabs and apps", dock()!)).toBeDefined();
    // Its work released while quiet: nowhere to watch, and Stop still stands.
    await act(async () => client.mockAgentLive(claude, { place: null }));
    expect(button("Follow Claude across tabs and apps")).toBeUndefined();
    expect(button("Stop Claude", dock()!)).toBeDefined();
    await act(async () => client.mockAgentLive(claude, { acting: true }));
    expect(bar()!.textContent).not.toMatch(/Claude.? is idle/u);
  });

  it("explains an empty activity history for a connected agent", async () => {
    await mount(agentView(chatgpt), { mock: seededAgents });
    await vi.waitFor(() => expect(log()?.textContent).toBe(emptyActivity));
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
    expect(log()!.textContent).not.toContain(emptyActivity);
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
    expect(lines(log()).at(-1)?.textContent).toContain("Failed");
    expect(log()?.querySelector(".work-trace__now")).toBeNull();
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
    expect(lines(days()[1])[0]?.textContent).toContain("Shopping");
    expect(lines(days()[0])).toHaveLength(3);
    // All of it read: no more to show.
    expect(earlier()).toBeNull();
    expect(document.activeElement).toBe(days()[0]!.querySelector("h2"));
    expect(calls).toHaveLength(3);
  });

  it("groups repeated actions and opens the ordered details without hiding live work or a final failure", async () => {
    const time = (second: number) => new Date(2026, 11, 5, 10, 0, second).toISOString();
    const error = "That element moved since it was observed.";
    const lastError = "The Mac is locked.";
    await mount(agentView(claude), {
      mock: seededAgents,
      hostClient: (source) => {
        source.mockAgentWork();
        source.mockAgentLive(claude, { place: null });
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
    const summary = () => lines(log())[0]!;
    await vi.waitFor(() => expect(summary()).toBeDefined());
    expect(lines(log())).toHaveLength(1);
    expect(summary().getAttribute("aria-expanded")).toBe("false");
    expect(summary().textContent).toContain("Failed");
    expect(summary().querySelector(".trace-line__label--live")).not.toBeNull();
    expect(log()!.textContent).not.toContain(error);
    expect(summary().textContent).toContain("Now");
    await click(summary());
    expect(summary().getAttribute("aria-expanded")).toBe("true");
    expect(log()!.querySelectorAll(".work-step")).toHaveLength(12);
    expect(log()!.querySelector("time")?.dateTime).toBe(time(0));
    for (const state of ["asking", "active", "unknown", "refused", "failed"])
      expect(log()!.querySelector(`.work-step--${state}`)).not.toBeNull();
    expect(log()!.querySelector(".work-step__why bdi")?.textContent).toBe(error);
    expect(log()!.textContent).toContain(lastError);
    await click(summary());
    expect(log()!.textContent).not.toContain(error);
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

  it("lists by name what the agent is at: a tab to close, a task it started to stop", async () => {
    await mount(agentView(claude), { mock: seededAgents, hostClient: withWork() });
    const title = "Compare the ferry prices";
    let task = "";
    await act(async () => {
      task = client.mockStartedTask(claude, title, "running");
    });
    const held = () => [...(dock()?.querySelectorAll<HTMLElement>(".agent-holdings li") ?? [])];
    const toggle = () => bar()!.querySelector<HTMLButtonElement>(".agent-dock__toggle")!;
    expect(held()).toHaveLength(0);
    expect(toggle().textContent).toBe("1 tab, 1 task");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await click(toggle());
    expect(held()).toHaveLength(0);
    await click(toggle());
    await vi.waitFor(() =>
      expect(held().some((row) => row.textContent.includes(title))).toBe(true),
    );
    const tabs = held().filter((row) => row.textContent.endsWith("Close"));
    expect(tabs.length).toBeGreaterThan(0);
    const closeTabs = vi.spyOn(client, "closeTabs");
    await click(button(/^Close /u, tabs[0])!);
    await vi.waitFor(() => expect(closeTabs).toHaveBeenCalledTimes(1));
    // Stopping the task leaves the agent at work.
    const stopTask = vi.spyOn(client, "stopTask");
    await click(button(/^Stop .*ferry prices/u, dock()!)!);
    expect(stopTask).toHaveBeenCalledWith(task);
    expect(button("Stop Claude", bar()!)).toBeDefined();
    await click(button(title, dock()!)!);
    expect(history.at(-1)?.path).toContain(task);
  });
});
