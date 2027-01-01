// @vitest-environment happy-dom
import { countRenders } from "./render-count.test-support.js";
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockHostClient } from "@opensteer/client/mock";
import type { HostClient, HostSnapshot, ThreadSummary } from "@opensteer/client/host";
import { composerField, rewrite } from "./composer-editor.test-support.js";
import { click, element, mount, until } from "./workspace/workspace.interaction.test-support.js";

/**
 * The open task follows the stable shell and reads its live parts for itself: another task, tab,
 * assignment, browser use or question changing never redraws it, and its own always shows.
 */

type Patch = (snapshot: HostSnapshot) => HostSnapshot;

/** The mock Host, with snapshot changes the test publishes on top of its own, as the Host would. */
function patchableHost(source: MockHostClient) {
  const patches: Patch[] = [];
  const listeners = new Set<() => void>();
  let base: HostSnapshot | null = null;
  let held: HostSnapshot | null = null;
  const getSnapshot = () => {
    const current = source.getSnapshot();
    if (current !== base || held === null) {
      base = current;
      held = patches.reduce<HostSnapshot>((snapshot, patch) => patch(snapshot), current);
    }
    return held;
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    const off = source.subscribe(listener);
    return () => {
      listeners.delete(listener);
      off();
    };
  };
  const host = new Proxy(source, {
    get(target, name) {
      if (name === "getSnapshot") return getSnapshot;
      if (name === "subscribe") return subscribe;
      const value: unknown = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as HostClient;
  return {
    host,
    source,
    publish(patch: Patch) {
      patches.push(patch);
      held = null;
      act(() => {
        for (const listener of listeners) listener();
      });
    },
    /** One tab's row patched, as the tab stream patches it: the other rows keep theirs. */
    retitleTab(tabId: string, title: string) {
      const tabs = host.getSnapshot().tabs;
      act(() =>
        tabs.replaceRows(
          [...tabs.rows.values()].map((tab) => (tab.tabId === tabId ? { ...tab, title } : tab)),
          tabs.complete,
        ),
      );
    },
  };
}

const architecture = "thr_00000000-0000-4000-8000-000000000001";
const expenses = "thr_00000000-0000-4000-8000-000000000004";
const slack = "thr_00000000-0000-4000-8000-000000000005";
/** A listed tab no task here names. */
const flightAlerts = "mock-tab-13-0";
/** The tab the architecture task's Run stopped in, "Le Petit Jardin". */
const restaurant = "mock-tab-0-1";

let fixture: ReturnType<typeof patchableHost>;

async function open(threadId: string) {
  await mount(`/tasks/${threadId}`, {
    hostClient: (source) => {
      fixture = patchableHost(source);
      return fixture.host;
    },
  });
  await until("the task never drew", () => {
    expect(document.querySelector(".conv-header__name")).not.toBeNull();
    expect(document.querySelector(".transcript [data-transcript-row]")).not.toBeNull();
  });
}

function withThread(threadId: string, change: (thread: ThreadSummary) => ThreadSummary): Patch {
  return (snapshot) => ({
    ...snapshot,
    threads: snapshot.threads.map((thread) => (thread.id === threadId ? change(thread) : thread)),
  });
}

/** How many times each of the task's parts drew while `work` ran. */
async function drawsDuring(work: () => void | Promise<void>) {
  const counts = await countRenders(async () => {
    await work();
    // Whatever the change scheduled, effects and their renders included, lands before counting stops.
    await act(async () => {});
  });
  const total = (component: string) =>
    [...(counts.get(component)?.values() ?? [])].reduce((sum, count) => sum + count, 0);
  return {
    ThreadView: total("ThreadView"),
    AgentTranscript: total("AgentTranscript"),
    ConversationHeader: total("ConversationHeader"),
    ConversationActivity: total("ConversationActivity"),
  };
}

const untouched = {
  ThreadView: 0,
  AgentTranscript: 0,
  ConversationHeader: 0,
  ConversationActivity: 0,
};

it("shows the saved reminder date and time on the snoozed task", async () => {
  await open(expenses);
  const when = new Date(2028, 0, 6, 8, 30);
  fixture.publish((snapshot) => ({
    ...snapshot,
    tasks: {
      ...snapshot.tasks!,
      entries: snapshot.tasks!.entries.map((entry) =>
        entry.thread.id === expenses
          ? { ...entry, thread: { ...entry.thread, snoozedUntil: when.toISOString() } }
          : entry,
      ),
    },
  }));
  const row = element('.side-task[data-thread-id="' + expenses + '"] .side-task__main');
  expect(document.querySelector(".sidebar")?.textContent).toContain("Snoozed");
  const time = when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  expect(row.textContent).toContain(time);
  expect(row.getAttribute("aria-label")).toContain(time);
});

describe("what does not concern the open task", () => {
  beforeEach(() => open(expenses));

  it("never redraws it when another task's row changes", async () => {
    expect(
      await drawsDuring(() =>
        fixture.publish(withThread(slack, (thread) => ({ ...thread, title: "Renamed elsewhere" }))),
      ),
      "another task renamed",
    ).toEqual(untouched);
    expect(
      await drawsDuring(() =>
        fixture.publish(withThread(slack, (thread) => ({ ...thread, status: "running" }))),
      ),
      "another task started",
    ).toEqual(untouched);
    expect(
      await drawsDuring(() =>
        fixture.publish(
          withThread(slack, (thread) => ({ ...thread, updatedAt: new Date().toISOString() })),
        ),
      ),
      "another task's activity",
    ).toEqual(untouched);
  });

  it("never redraws it for another task's tab, assignment, browser use or question", async () => {
    expect(
      await drawsDuring(() => fixture.retitleTab(flightAlerts, "Fares dropped")),
      "an unrelated tab",
    ).toEqual(untouched);
    expect(
      await drawsDuring(() =>
        fixture.publish((snapshot) => ({
          ...snapshot,
          assignments: Object.fromEntries(
            Object.entries(snapshot.assignments).map(([id, assignment]) => [
              id,
              { ...assignment, revision: assignment.revision + 1 },
            ]),
          ),
        })),
      ),
      "another task's assignments",
    ).toEqual(untouched);
    expect(
      await drawsDuring(() =>
        fixture.publish((snapshot) => ({
          ...snapshot,
          browserUses: snapshot.browserUses.map((use) => ({
            ...use,
            lastUsedAt: new Date().toISOString(),
          })),
        })),
      ),
      "another task's browser uses",
    ).toEqual(untouched);
    expect(
      await drawsDuring(() =>
        fixture.publish((snapshot) => ({
          ...snapshot,
          waitingRequests: snapshot.waitingRequests.filter(
            ({ request }) => request.originatingThreadId === expenses,
          ),
        })),
      ),
      "other tasks' questions answered",
    ).toEqual(untouched);
    expect(
      await drawsDuring(() =>
        fixture.publish((snapshot) => ({
          ...snapshot,
          pendingRequestCount: (snapshot.pendingRequestCount ?? 0) + 3,
        })),
      ),
      "how many questions wait",
    ).toEqual(untouched);
  });
});

describe("what the open task's view does for itself", () => {
  it("redraws the view, not its transcript, and the transcript still follows its own changes", async () => {
    await open(expenses);
    // Find opens over the task: the view's own state changes, and nothing the transcript shows.
    const find = await drawsDuring(() =>
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
      }),
    );
    expect(document.querySelector(".thread-find"), "Find never opened").not.toBeNull();
    expect(find.ThreadView, "the view").toBeGreaterThan(0);
    expect(find.AgentTranscript, "its transcript").toBe(0);

    // Something said in the task is the transcript's own news.
    const said = await drawsDuring(async () => {
      await act(async () => {
        await fixture.host.dispatch({
          content: [{ type: "text", text: "Also the hotel receipts" }],
          delivery: "queue",
          idempotencyKey: "thread-view-scope-said",
          threadId: expenses,
          type: "thread.sendMessage",
        });
      });
      await until("the new message never showed", () =>
        expect(document.querySelector(".transcript")?.textContent).toContain(
          "Also the hotel receipts",
        ),
      );
    });
    expect(said.AgentTranscript, "its transcript").toBeGreaterThan(0);
  });

  it("redraws a conversation's open Run details only for what they show", async () => {
    await open(expenses);
    fixture.publish(withThread(expenses, (thread) => ({ ...thread, purpose: "voice" })));
    const more = await until("no reply offered its menu", () => {
      const button = document.querySelector<HTMLButtonElement>(".reply__more");
      expect(button).not.toBeNull();
      return button!;
    });
    act(() => more.click());
    const details = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.includes("Run details"),
    );
    expect(details, "Run details").toBeDefined();
    act(() => details!.click());
    await until("Run details never opened", () =>
      expect(document.querySelector('[aria-label="Close run details"]')).not.toBeNull(),
    );
    const find = await drawsDuring(() =>
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
      }),
    );
    expect(find.ThreadView, "the view").toBeGreaterThan(0);
    expect(find.ConversationActivity, "its Run details").toBe(0);
    expect(find.AgentTranscript, "its transcript").toBe(0);
  });
});

describe("what the open task shows of itself", () => {
  it("follows its own row, including what the stable shell leaves out", async () => {
    await open(expenses);
    fixture.publish(withThread(expenses, (thread) => ({ ...thread, title: "Close August" })));
    await until("its new name never showed", () =>
      expect(document.querySelector(".conv-header__name")?.textContent).toBe("Close August"),
    );
    fixture.publish(withThread(expenses, (thread) => ({ ...thread, status: "waiting" })));
    await until("it never waited", () =>
      expect(document.querySelector(".conv-header__cause")).toBeNull(),
    );
    // A paused queue alone leaves the stable projection as it was: only this row's own read sees it.
    fixture.publish(withThread(expenses, (thread) => ({ ...thread, inputQueuePaused: true })));
    await until("its paused queue never showed", () =>
      expect(document.querySelector(".conv-header__cause")?.textContent).toBe("Queue paused"),
    );
    // Its access mode, too, is drawn from the row as the stable projection never compares it.
    const access = () => document.querySelector('.composer-dock [aria-label^="Access mode:"]');
    expect(access()).toBeNull();
    fixture.publish(
      withThread(expenses, (thread) => ({ ...thread, accessMode: "approval-required" })),
    );
    await until("its access mode never showed", () => expect(access()).not.toBeNull());
    fixture.publish(withThread(expenses, (thread) => ({ ...thread, status: "archived" })));
    await until("its archive never showed", () =>
      expect(document.querySelector(".thread__connection-label")?.textContent).toBe("Archived"),
    );
  });

  it("follows the assignment it works on", async () => {
    await open(expenses);
    expect(document.querySelector(".conv-header__cause")).toBeNull();
    fixture.publish((snapshot) => {
      const model = Object.values(snapshot.assignments)[0]!;
      return {
        ...snapshot,
        assignments: {
          ...snapshot.assignments,
          dlg_scope_test: {
            ...model,
            id: "dlg_scope_test" as typeof model.id,
            parentThreadId: architecture as typeof model.parentThreadId,
            returnStatus: "undeliverable",
            status: "completed",
            workerThread: { ...model.workerThread, id: expenses as typeof model.workerThread.id },
          },
        },
      };
    });
    await until("its undeliverable result never showed", () =>
      expect(document.querySelector(".conv-header__cause")?.textContent).toBe(
        "The result could not be returned to Build the new architecture.",
      ),
    );
  });

  it("follows the tasks it handed out and the questions they ask", async () => {
    await open(architecture);
    const tasks = () => document.querySelector(".agent-tasks")?.textContent ?? "";
    expect(tasks()).toContain("Book a table for Friday");
    expect(tasks()).not.toContain("Finished");
    fixture.publish((snapshot) => ({
      ...snapshot,
      assignments: Object.fromEntries(
        Object.entries(snapshot.assignments).map(([id, assignment]) => [
          id,
          assignment.parentThreadId === architecture
            ? { ...assignment, revision: assignment.revision + 1, status: "completed" as const }
            : assignment,
        ]),
      ),
    }));
    await until("its task's finish never showed", () => expect(tasks()).toContain("Finished"));

    // One question of its own, and one from work it handed out.
    const stack = () => document.querySelector(".request-stack")?.textContent ?? "";
    expect(stack()).toContain("1/2");
    fixture.publish((snapshot) => ({
      ...snapshot,
      waitingRequests: snapshot.waitingRequests.filter(
        ({ assignments }) =>
          !assignments.some(({ parentThreadId }) => parentThreadId === architecture),
      ),
    }));
    await until("the answered question never left", () => expect(stack()).not.toContain("1/2"));
  });

  // Failure mode: the cards read the workers of the assignments this client lists, so a task only
  // the transcript still records (settled, past the newest page) keeps the name it was handed out
  // under after its worker is renamed.
  it("names a task only its transcript still records after its worker", async () => {
    await open(architecture);
    const tasks = () => document.querySelector(".agent-tasks")?.textContent ?? "";
    const handed = Object.values(fixture.host.getSnapshot().assignments).find(
      (assignment) =>
        assignment.parentThreadId === architecture &&
        tasks().includes(assignment.workerThread.title),
    );
    expect(handed, "a task it handed out").toBeDefined();
    const worker = handed!.workerThread.id;
    fixture.publish((snapshot) => ({
      ...snapshot,
      assignments: Object.fromEntries(
        Object.entries(snapshot.assignments).filter(([id]) => id !== handed!.id),
      ),
      threads: snapshot.threads.map((thread) =>
        thread.id === worker ? { ...thread, title: "Table for four, Friday" } : thread,
      ),
    }));
    await until("its worker's new name never showed", () =>
      expect(tasks()).toContain("Table for four, Friday"),
    );
  });

  it("follows the tabs its own transcript names, each where it is drawn", async () => {
    await open(architecture);
    // The stop is a row of the stretch under way, listed once its live row is opened.
    await act(async () => document.querySelector<HTMLElement>(".trace-live")?.click());
    const stop = () =>
      document.querySelector(".trace-list .trace-line__head[title] .trace-line__label")
        ?.textContent;
    expect(stop()).toBe("Le Petit Jardin");
    const counts = await drawsDuring(() => fixture.retitleTab(restaurant, "Le Petit Jardin · Fri"));
    // The stop reads its own tab: the transcript around it is not drawn again.
    expect(counts.AgentTranscript, "its transcript").toBe(0);
    await until("its tab's new title never showed", () =>
      expect(stop()).toBe("Le Petit Jardin · Fri"),
    );
  });

  it("follows the pages its finished reply used", async () => {
    await open(expenses);
    const runId = document.querySelector<HTMLElement>(".turn[data-run-id]")?.dataset.runId;
    expect(runId, "a finished reply").toBeDefined();
    const used = () =>
      document.querySelector('[aria-label="Pages and apps this reply used"]')?.textContent ?? "";
    expect(used()).toBe("");
    fixture.publish((snapshot) => ({
      ...snapshot,
      browserUses: [
        ...snapshot.browserUses,
        {
          firstUsedAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
          pageSite: "https://bank.example",
          pageTitle: "August statement",
          runId: runId!,
          sessionId: "bsn_00000000-0000-4000-8000-000000000800",
          tabId: "tab_00000000-0000-4000-8000-00000000c0de",
          threadId: expenses,
        },
      ],
    }));
    await until("the page it used never showed", () =>
      expect(used()).toContain("August statement"),
    );
  });

  it("keeps a single Home quiet and shows a stop even with the menu closed", async () => {
    await open(expenses);
    fixture.publish((snapshot) => ({
      ...snapshot,
      environments: snapshot.environments.filter((environment) => environment.kind === "main"),
    }));
    const title = element(".conv-header__menu");
    await click(title);
    expect(element(".conversation-menu").textContent).not.toContain("Runs on");
    await click(title);
    fixture.publish((snapshot) => ({
      ...snapshot,
      environments: snapshot.environments.map((environment) => ({
        ...environment,
        agentsStoppedSince: new Date().toISOString(),
      })),
    }));
    await until("the computer stop never showed in the title bar", () =>
      expect(element(".conv-header .thread__connection-label").textContent).toContain(
        "Stopped on Mac mini",
      ),
    );
    expect(document.querySelector(".conversation-menu")).toBeNull();
  });

  it("shows a traffic rest in a task before typing, without waking the computer", async () => {
    await open(expenses);
    const wake = vi.fn(async () => ({ ok: true, data: {} }));
    Object.defineProperty(fixture.host.rpc, "machines.wakeWorkspace", {
      configurable: true,
      value: wake,
    });
    fixture.publish((snapshot) => ({
      ...snapshot,
      environments: snapshot.environments.map((environment) => ({
        ...environment,
        can: { executeTasks: true, wakeWorkspace: true },
        connected: false,
        managedWorkspace: true,
        status: "disconnected",
        trafficRestUntil: "2099-01-08T00:00:00Z",
      })),
    }));
    expect(document.querySelector(".composer-notices")?.textContent).toMatch(
      /traffic.*2099-01-08 00:00 UTC/iu,
    );
    await act(async () => rewrite(composerField(document.body), "Check the receipts"));
    expect(wake).not.toHaveBeenCalled();
    expect(document.querySelector(".conv-header")?.textContent).not.toMatch(/Asleep|Waking/u);
  });

  it("shows the Account notice in an open task when writing a reply", async () => {
    await open(expenses);
    const message = "This computer rests until 2027-01-08 00:00 UTC.";
    const reset = "your time (2027-01-08 00:00 UTC).";
    const wake = vi.fn(async () => ({
      ok: false,
      error: { code: "runner_offline", reason: "workspace-wake-notice", message },
    }));
    Object.defineProperty(fixture.host.rpc, "machines.wakeWorkspace", {
      configurable: true,
      value: wake,
    });
    const environmentId = fixture.host
      .getSnapshot()
      .threads.find(({ id }) => id === expenses)!.environmentId;
    fixture.publish((snapshot) => ({
      ...snapshot,
      environments: snapshot.environments.map((environment) =>
        environment.id === environmentId
          ? {
              ...environment,
              can: { executeTasks: true, wakeWorkspace: true },
              connected: false,
              managedWorkspace: true,
              status: "disconnected",
            }
          : environment,
      ),
    }));
    const field = composerField(document.body);
    await act(async () => rewrite(field, "Check the receipts"));
    expect(wake).toHaveBeenCalledOnce();
    expect(document.querySelector(".composer-notices")?.textContent).toContain(reset);
    expect(document.querySelector(".conv-header")?.textContent).not.toMatch(/Asleep|Waking/u);
    expect(field.textContent).toContain("Check the receipts");
    fixture.publish((snapshot) => ({
      ...snapshot,
      environments: snapshot.environments.map((env) =>
        env.id === environmentId ? { ...env, connected: true, status: "connected" } : env,
      ),
    }));
    await until("the notice stayed after the computer came back", () =>
      expect(document.body.textContent).not.toContain(reset),
    );
  });

  it.each(["click", "letter"])("wakes on the first %s in a reply", async (start) => {
    await open(expenses);
    // A missed early request leaves the queued run to explain the wait.
    const wake = vi.fn(async () => {
      if (start === "letter") throw new Error("offline");
      return { ok: true, data: {} };
    });
    Object.defineProperty(fixture.host.rpc, "machines.wakeWorkspace", {
      configurable: true,
      value: wake,
    });
    const environmentId = fixture.host
      .getSnapshot()
      .threads.find(({ id }) => id === expenses)!.environmentId;
    fixture.publish((snapshot) => ({
      ...snapshot,
      environments: snapshot.environments.map((environment) =>
        environment.id === environmentId
          ? {
              ...environment,
              can: { executeTasks: true, wakeWorkspace: true },
              connected: false,
              managedWorkspace: true,
              status: "disconnected",
            }
          : environment,
      ),
    }));
    await until("its computer going to sleep never showed", () =>
      expect(element(".thread__connection-label").textContent).toContain("Asleep"),
    );
    expect(wake).not.toHaveBeenCalled();
    const field = composerField(document.body);
    await act(async () => field.focus());
    expect(wake).not.toHaveBeenCalled();
    if (start === "click") {
      await click(field);
      expect(wake.mock.calls).toEqual([[{ environmentId }]]);
    }
    await act(async () => rewrite(field, "A"));
    await act(async () => rewrite(field, "And"));
    expect(wake.mock.calls).toEqual([[{ environmentId }]]);
    expect(element(".thread__connection-label").textContent).toBe(
      start === "click" ? "Waking · Mac mini" : "Asleep · Mac mini",
    );
    // Sent, the computer that is asleep is what the task waits for.
    const transcript = fixture.source.getThreadTranscript(expenses)!;
    const run = { id: "run_1", runOrdinal: 1, createdAt: new Date().toISOString() };
    vi.spyOn(transcript, "getSnapshot").mockReturnValue({
      ...transcript.getSnapshot(),
      runQueue: [{ ...run, status: "queued", threadId: expenses }],
    });
    fixture.publish(withThread(expenses, (thread) => ({ ...thread, status: "running" })));
    act(() => fixture.source.setEnvironmentConnected(environmentId, false));
    await until("the wait for its computer never showed", () =>
      expect(element(".thread__connection-label").textContent).toBe("Waking · Mac mini"),
    );
  });

  it("starts its sleeping Cloud Computer as the person opens a task there", async () => {
    await open(expenses);
    const wake = vi.fn(async () => ({ ok: true, data: {} }));
    Object.defineProperty(fixture.host.rpc, "machines.wakeWorkspace", {
      configurable: true,
      value: wake,
    });
    const environmentId = fixture.host
      .getSnapshot()
      .threads.find(({ id }) => id === slack)!.environmentId;
    fixture.publish((snapshot) => ({
      ...snapshot,
      environments: snapshot.environments.map((environment) =>
        environment.id === environmentId
          ? {
              ...environment,
              can: { executeTasks: true, wakeWorkspace: true },
              connected: false,
              managedWorkspace: true,
              status: "disconnected",
            }
          : environment,
      ),
    }));
    await click(element(`a[href$="/tasks/${slack}"]`));
    await until("its computer was never started", () =>
      expect(wake.mock.calls).toEqual([[{ environmentId }]]),
    );
  });

  it("shows the full removal warning in the task while its temporary computer is offline", async () => {
    await open(expenses);
    const snapshot = fixture.host.getSnapshot();
    const environmentId = snapshot.threads.find(({ id }) => id === expenses)!.environmentId;
    const environment = snapshot.environments.find(({ id }) => id === environmentId)!;
    const machine = snapshot.machines.find(
      (entry) => entry.selfRunnerId === environment.runnerId || entry.id === environment.runnerId,
    )!;
    expect(machine).toBeDefined();
    fixture.publish((next) => ({
      ...next,
      environments: next.environments.map((item) =>
        item.id === environmentId
          ? { ...item, kind: "local", status: "disconnected", connected: false }
          : item,
      ),
      machines: next.machines.map((item) =>
        item.id === machine.id ? { ...item, lifecycle: "temporary", status: "offline" } : item,
      ),
    }));
    await until("missing temporary computer warning", () =>
      expect(element(".composer-notices").textContent).toContain(
        "Reconnect if offline. After 10 minutes offline, Opensteer can remove it and mark unfinished work failed.",
      ),
    );
  });

  it("follows its computer's connection and whether it is the Voice Thread", async () => {
    await open(expenses);
    const environmentId = fixture.host
      .getSnapshot()
      .threads.find(({ id }) => id === expenses)!.environmentId;
    act(() => fixture.source.setEnvironmentConnected(environmentId, false));
    await until("its computer going offline never showed", () =>
      expect(element(".thread__connection-label").textContent).toBe("Offline · Mac mini"),
    );
    const title = element(".conv-header__menu");
    await click(title);
    const computer = element(".conversation-menu .picker__info");
    expect(computer.textContent).toBe("Runs on Mac mini");
    expect(computer.getAttribute("title")).toBe("Mac mini · Asleep");
    act(() => fixture.source.setEnvironmentConnected(environmentId, true));
    // The main computer, back, is where a task is expected to run: nothing to say of it.
    await until("the computer never reconnected", () => {
      expect(document.querySelector(".thread__connection-label")).toBeNull();
      expect(document.querySelector(".conversation-menu .picker__info")).toBeNull();
    });
    await click(title);
    expect(document.querySelector("[data-composer-input]")).not.toBeNull();
    fixture.publish((snapshot) => ({ ...snapshot, voiceThreadId: expenses }));
    await until("becoming the Voice Thread never showed", () =>
      expect(document.querySelector("[data-composer-input]")).toBeNull(),
    );
  });
});
