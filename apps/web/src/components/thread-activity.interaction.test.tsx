// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import {
  threadActivityScenarios,
  withAccountPreparing,
  type ThreadActivityScenario,
} from "@opensteer/client/test-support";
import { AppShell } from "./app-shell.js";
import { ThreadRoute } from "./thread-view.js";
import { ToastProvider } from "./toast.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let client: MockHostClient | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  client?.dispose();
  client = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
});

// The seeded Thread, on the account the mock names Codex.
const thread = { harnessLabel: "Codex", id: "thr_00000000-0000-4000-8000-000000000004" };

/** Draws the seeded Thread's real route over the Host state a scenario describes. */
async function renderScenario(scenario: ThreadActivityScenario): Promise<HTMLElement> {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    Object.assign(new EventTarget(), {
      addListener: () => undefined,
      matches: false,
      media: query,
      onchange: null,
      removeListener: () => undefined,
    }),
  );
  client = new MockHostClient({ latencyMs: 0 });
  const base = client.getSnapshot();
  const summary = base.threads.find(({ id }) => id === thread.id);
  const harness = base.harnesses.find(({ id }) => id === summary?.harnessInstanceId);
  if (!summary || !harness) throw new Error("The seeded Thread's account is missing.");
  const next = { ...summary, status: scenario.status, work: scenario.work ?? summary.work };
  const tasks = base.tasks && {
    ...base.tasks,
    entries: base.tasks.entries.map((entry) =>
      entry.thread.id === thread.id ? { ...entry, thread: next } : entry,
    ),
  };
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
    connection: "connected",
    environments: scenario.accountPreparing
      ? withAccountPreparing(base.environments, harness)
      : base.environments,
    // The scenario's own transcript says what the Run waits for; no card docks over it.
    requests: { ...base.requests, [thread.id]: [] },
    runQueue: [...scenario.runQueue],
    tasks,
    activeTasks: base.activeTasks.map((entry) =>
      entry.thread.id === thread.id ? { ...entry, thread: next } : entry,
    ),
    threads: base.threads.map((candidate) => (candidate.id === thread.id ? next : candidate)),
    threadVisits: {},
    transcripts: { ...base.transcripts, [thread.id]: [...scenario.entries] },
  });
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const hostClient = client;
  await act(async () =>
    root?.render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/tasks/${thread.id}`]}>
          <Routes>
            <Route element={<AppShell hostClient={hostClient} />}>
              <Route path="tasks/:threadId" element={<ThreadRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    ),
  );
  return node;
}

describe("a Thread's activity on the web", () => {
  it.each(threadActivityScenarios(thread).map((scenario) => [scenario.name, scenario] as const))(
    "shows the line and Stop every client shows when %s",
    async (_name, scenario) => {
      const node = await renderScenario(scenario);

      expect(node.querySelector(".conv-header__name")?.textContent).toBe(
        "Reconcile August expenses",
      );
      expect(node.querySelector('.work[role="status"] .work__label')?.textContent ?? null).toBe(
        scenario.expected.line,
      );
      const stop = node.querySelector<HTMLButtonElement>(".composer__stop");
      expect(stop === null ? "absent" : stop.disabled ? "disabled" : "enabled").toBe(
        scenario.expected.stop,
      );
    },
  );

  it.each([false, true])(
    "stops delegated work from the composer and menu with own Run active: %s",
    async (active) => {
      const scenarios = threadActivityScenarios(thread);
      const delegated = scenarios.find(({ work }) => work?.tasks.working === 2)!;
      const running = scenarios.find(({ runQueue }) => runQueue[0]?.status === "running")!;
      const node = await renderScenario(
        active ? { ...delegated, runQueue: running.runQueue, status: "running" } : delegated,
      );
      const stopTask = vi.spyOn(client!, "stopTask").mockResolvedValue(undefined);
      const stopRun = vi.spyOn(client!, "stopRun");
      const row = node.querySelector(`li[data-thread-id="${thread.id}"]`);
      expect(row?.querySelector(".side-task__work")?.textContent).toBe("Waiting on 2 tasks");
      expect(row?.querySelector(".side-task__work-count")?.textContent).toBe("2");

      const composer = node.querySelector<HTMLButtonElement>(".composer__stop")!;
      expect(composer.getAttribute("aria-label")).toBe("Stop the task");
      await act(async () => composer.click());
      expect(stopTask).toHaveBeenCalledExactlyOnceWith(thread.id);

      await act(async () => node.querySelector<HTMLButtonElement>(".conv-header__menu")!.click());
      const menuStop = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Stop task…",
      );
      expect(menuStop).toBeDefined();
      expect(document.querySelector(".conversation-menu .picker__info")).not.toBeNull();
      await act(async () => menuStop!.click());
      expect(document.querySelector(".conversation-menu .picker__info, .task-switcher")).toBeNull();
      const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Stop task",
      );
      expect(confirm).toBeDefined();
      await act(async () => confirm!.click());
      expect(stopTask.mock.calls).toEqual([[thread.id], [thread.id]]);
      expect(stopRun).not.toHaveBeenCalled();
    },
  );

  it("stops a task whose Run is still waiting for its AI account", async () => {
    const waiting = threadActivityScenarios(thread).find(
      ({ accountPreparing, runQueue }) => accountPreparing && runQueue[0]?.status === "queued",
    );
    if (!waiting) throw new Error("The waiting scenario is missing.");
    const node = await renderScenario(waiting);
    const dispatch = vi.spyOn(client!, "dispatch").mockResolvedValue({
      type: "thread.stop",
      interruptedRunIds: [],
      stopRequested: true,
      wasDuplicate: false,
    });

    await act(async () => node.querySelector<HTMLButtonElement>(".composer__stop")?.click());

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: thread.id,
        type: "thread.stop",
      }),
    );
  });
});

describe("a cold message link on the web", () => {
  it("reads around the linked message once the conversation is synchronized", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      Object.assign(new EventTarget(), {
        addListener: () => undefined,
        matches: false,
        media: query,
        onchange: null,
        removeListener: () => undefined,
      }),
    );
    client = new MockHostClient({ latencyMs: 0 });
    const real = client.getThreadTranscript(thread.id);
    let synchronized = false;
    const listeners = new Set<() => void>();
    let shown: ReturnType<typeof real.getSnapshot> | undefined;
    let view: ReturnType<typeof real.getSnapshot> | undefined;
    // The detail cut is drawn before it is synchronized, as on a fresh route.
    vi.spyOn(client, "getThreadTranscript").mockReturnValue({
      getSnapshot: () => {
        const current = real.getSnapshot();
        if (current !== shown || view?.synchronized !== synchronized) {
          shown = current;
          view = { ...current, synchronized };
        }
        return view!;
      },
      subscribe: (listener) => {
        listeners.add(listener);
        const release = real.subscribe(listener);
        return () => {
          listeners.delete(listener);
          release();
        };
      },
    });
    const loadEarlier = vi.spyOn(client, "loadEarlierTranscript").mockResolvedValue(true);
    const messageId = "msg_00000000-0000-4000-8000-0000000000aa";
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const hostClient = client;
    await act(async () =>
      root?.render(
        <ToastProvider>
          <MemoryRouter initialEntries={[`/tasks/${thread.id}?messageId=${messageId}`]}>
            <Routes>
              <Route element={<AppShell hostClient={hostClient} />}>
                <Route path="tasks/:threadId" element={<ThreadRoute />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </ToastProvider>,
      ),
    );
    expect(loadEarlier).not.toHaveBeenCalled();
    synchronized = true;
    await act(async () => listeners.forEach((listener) => listener()));
    expect(loadEarlier).toHaveBeenCalledWith(thread.id, { throughItemId: messageId });
  });

  it("hides the composer and shows the ended notice when the task's chat or connected agent ended", async () => {
    const idle = threadActivityScenarios(thread).find(({ status }) => status === "idle")!;
    for (const [origin, expected] of [
      [
        "chat",
        "This chat ended, so this task takes no new messages. Start a new task, or add the chat again on Messaging.",
      ],
      [
        "agent",
        "This connected agent's access ended, so this task takes no new messages. Start a new task, or reconnect it from Connected agents.",
      ],
    ] as const) {
      const node = await renderScenario(idle);
      const snap = client!.getSnapshot();
      vi.spyOn(client!, "getSnapshot").mockReturnValue({
        ...snap,
        threads: snap.threads.map((candidate) =>
          candidate.id === thread.id ? { ...candidate, endedOrigin: origin } : candidate,
        ),
      });
      await act(async () =>
        root?.render(
          <ToastProvider>
            <MemoryRouter initialEntries={[`/tasks/${thread.id}`]}>
              <Routes>
                <Route element={<AppShell hostClient={client!} />}>
                  <Route path="tasks/:threadId" element={<ThreadRoute />} />
                </Route>
              </Routes>
            </MemoryRouter>
          </ToastProvider>,
        ),
      );
      expect(node.querySelector("textarea")).toBeNull();
      expect(node.textContent).toContain(expected);
      act(() => root?.unmount());
      root = null;
      client?.dispose();
      client = null;
      document.body.replaceChildren();
    }
  });

  it("says a task whose computer was removed can't run again, instead of its composer", async () => {
    const idle = threadActivityScenarios(thread).find(({ status }) => status === "idle")!;
    const node = await renderScenario(idle);
    const snap = client!.getSnapshot();
    expect(snap.environments.length).toBeGreaterThan(0);
    // The task's computer is no longer one of the places the person's tasks run.
    vi.spyOn(client!, "getSnapshot").mockReturnValue({
      ...snap,
      threads: snap.threads.map((candidate) =>
        candidate.id === thread.id
          ? { ...candidate, environmentId: "env_removed_computer" }
          : candidate,
      ),
    });
    await act(async () =>
      root?.render(
        <ToastProvider>
          <MemoryRouter initialEntries={[`/tasks/${thread.id}`]}>
            <Routes>
              <Route element={<AppShell hostClient={client!} />}>
                <Route path="tasks/:threadId" element={<ThreadRoute />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </ToastProvider>,
      ),
    );
    expect(node.querySelector("textarea")).toBeNull();
    expect(node.textContent).toContain(
      "This task’s computer was removed, so this task can’t run again.",
    );
    const label = snap.threads.find(({ id }) => id === thread.id)?.runnerLabel;
    expect(label).toBeTruthy();
    expect(node.textContent).toContain(`${label} was removed`);
  });
});
