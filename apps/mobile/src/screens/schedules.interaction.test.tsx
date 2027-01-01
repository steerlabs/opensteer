import { testHostConnection } from "@opensteer/client/test-support";
// @vitest-environment happy-dom
import {
  HostClientRequestError,
  formatMoment,
  scheduleList,
  sectionAutomations,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, ThreadIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

/*
 * Schedules and one schedule, driven over the real MockHostClient's triggers
 * and commands through the real schedules client. Native views are DOM
 * stand-ins that keep their labels, presses, busy and disabled states.
 *
 * What can go wrong:
 * - the list is one undivided run, puts paused ones among what runs next, or
 *   loses the Host's next-run order;
 * - a failure or a dropped connection reads as "No schedules";
 *   a failure has no way to try again;
 * - Pause, Resume or Run now settles on the tap instead of on the Host's
 *   answer, gives no sign it is waiting, or can be pressed offline;
 * - "Runs in" opens a thread the reader cannot see, a second copy of the one
 *   underneath, or Chat as if it were a task;
 * - a run's reply opens anywhere but its thread, at the message it wrote.
 */

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  focused: true,
  foreground: true,
  host: null as unknown as HostClient,
  routes: [] as { name: string; params?: object }[],
  setOptions: vi.fn(),
}));

type Children = { readonly children?: ReactNode };
type Pressed = { readonly children?: ReactNode | ((state: { pressed: boolean }) => ReactNode) };

vi.mock("react-native", () => {
  const press = (props: Pressed & Record<string, unknown>) => {
    const state = props["accessibilityState"] as { busy?: boolean; disabled?: boolean } | undefined;
    return (
      <button
        aria-busy={state?.busy === true}
        aria-label={props["accessibilityLabel"] as string | undefined}
        data-role={props["accessibilityRole"] as string | undefined}
        disabled={props["disabled"] === true}
        onClick={props["onPress"] as () => void}
      >
        {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
      </button>
    );
  };
  return {
    ActivityIndicator: () => <i role="progressbar" />,
    Platform: {
      OS: "ios",
      select: (choices: { ios?: unknown; default?: unknown }) => choices.ios ?? choices.default,
    },
    Pressable: press,
    RefreshControl: (props: { onRefresh: () => void }) => (
      <button aria-label="Pull to refresh" onClick={props.onRefresh} />
    ),
    ScrollView: (props: Children & { refreshControl?: ReactNode }) => (
      <div>
        {props.refreshControl}
        {props.children}
      </div>
    ),
    SectionList: (props: {
      ListEmptyComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
      ListHeaderComponent?: ReactNode;
      keyExtractor: (item: never) => string;
      refreshControl?: ReactNode;
      renderItem: (info: { index: number; item: never; section: never }) => ReactNode;
      renderSectionHeader: (info: { section: never }) => ReactNode;
      renderSectionFooter: (info: { section: never }) => ReactNode;
      sections: readonly { data: readonly never[]; title: string }[];
    }) => (
      <div>
        {props.refreshControl}
        {props.ListHeaderComponent}
        {props.sections.length === 0
          ? props.ListEmptyComponent
          : props.sections.map((section) => (
              <section data-section={section.title} key={section.title}>
                {props.renderSectionHeader({ section: section as never })}
                {section.data.map((item, index) => (
                  <div key={props.keyExtractor(item)}>
                    {props.renderItem({ index, item, section: section as never })}
                  </div>
                ))}
                {props.renderSectionFooter({ section: section as never })}
              </section>
            ))}
        {props.ListFooterComponent}
      </div>
    ),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    Text: (props: Children) => <span>{props.children}</span>,
    TextInput: (props: {
      accessibilityLabel?: string;
      onChangeText?: (text: string) => void;
      placeholder?: string;
      secureTextEntry?: boolean;
      value?: string;
    }) => (
      <input
        aria-label={props.accessibilityLabel ?? props.placeholder}
        onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
        placeholder={props.placeholder}
        type={props.secureTextEntry ? "password" : "text"}
        value={props.value ?? ""}
      />
    ),
    View: (props: Children & { accessibilityLabel?: string; accessibilityRole?: string }) => (
      <div aria-label={props.accessibilityLabel} data-role={props.accessibilityRole}>
        {props.children}
      </div>
    ),
  };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    popTo: (name: string, params: object) => ({ payload: { name, params }, type: "POP_TO" }),
    popToTop: () => ({ type: "POP_TO_TOP" }),
    push: (name: string, params: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useIsFocused: () => harness.focused,
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => ({ index: harness.routes.length - 1, routes: harness.routes }),
    setOptions: harness.setOptions,
  }),
}));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => harness.foreground }));
vi.mock("../navigation-header.js", () => ({
  headerActions: (actions: object) => actions,
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => <p>No Host</p>,
  useAttachedHost: () => harness.host,
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("../ui/screen.js", () => ({
  Screen: (props: Children) => <main>{props.children}</main>,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => <i data-mark="chat" /> }));
vi.mock("../ui/task-mark.js", () => ({
  TaskMark: (props: { quiet?: boolean }) => <i data-mark="task" data-quiet={props.quiet} />,
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: Children & { accessibilityLabel?: string }) => (
    <span aria-label={props.accessibilityLabel}>{props.children}</span>
  ),
  Notice: (props: {
    action?: { label: string; onPress: () => void };
    detail: string;
    title: string;
  }) => (
    <aside aria-label={props.title}>
      <span>{props.detail}</span>
      {props.action === undefined ? null : (
        <button onClick={props.action.onPress}>{props.action.label}</button>
      )}
    </aside>
  ),
  StatusDot: () => <i />,
}));

const { SchedulesScreen } = await import("./schedules.js");
const { ScheduleScreen } = await import("./schedule.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const deploymentId = "dep-a";
const roots: Root[] = [];
const mocks: MockHostClient[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const mock of mocks.splice(0)) mock.dispose();
  document.body.replaceChildren();
  harness.dispatch.mockReset();
  harness.setOptions.mockReset();
  harness.focused = true;
  harness.foreground = true;
  harness.routes = [];
});

/** The real mock Host's triggers and commands behind a client whose connection the test holds. */
function host() {
  const mock = new MockHostClient({ latencyMs: 0 });
  mocks.push(mock);
  let snapshot: HostSnapshot = { ...mock.getSnapshot(), connection: "connected" };
  const listeners = new Set<() => void>();
  const list = vi.fn(mock.rpc["triggers.list"]);
  const get = vi.fn(mock.rpc["triggers.get"]);
  const dispatch = vi.fn(mock.dispatch.bind(mock));
  const client = {
    dispatch,
    setTaskDone: mock.setTaskDone.bind(mock),
    resumeThreadInputQueue: mock.resumeThreadInputQueue.bind(mock),
    getSnapshot: () => snapshot,
    rpc: { "triggers.get": get, "triggers.list": list },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClient;
  Object.assign(client, { connection: testHostConnection(client) });
  harness.host = client;
  return {
    dispatch,
    emit: (patch: Partial<HostSnapshot>) =>
      act(() => {
        snapshot = { ...snapshot, ...patch };
        for (const listener of listeners) listener();
      }),
    get,
    list,
    mock,
    snapshot: () => snapshot,
    summaries: async () => unwrapRpcResult(await mock.rpc["triggers.list"]({})).triggers,
  };
}

function mount(element: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return container;
}

function listScreen(): HTMLElement {
  harness.routes = [{ name: "Home", params: { deploymentId } }, { name: "Schedules" }];
  return mount(<SchedulesScreen route={{ params: { deploymentId } }} />);
}

function detailScreen(triggerId: string): HTMLElement {
  harness.routes = [
    ...(harness.routes.length === 0
      ? [{ name: "Home", params: { deploymentId } }]
      : harness.routes),
    { name: "Schedule", params: { deploymentId, triggerId } },
  ];
  return mount(<ScheduleScreen route={{ params: { deploymentId, triggerId } }} />);
}

async function shown(scope: HTMLElement, text: string, what: string): Promise<void> {
  await vi.waitFor(() => expect(scope.textContent, what).toContain(text), { timeout: 2000 });
}

function button(scope: HTMLElement, label: string | RegExp): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find((candidate) => {
    const name = candidate.getAttribute("aria-label") ?? candidate.textContent ?? "";
    return typeof label === "string" ? name === label : label.test(name);
  });
  if (found === undefined) throw new Error(`No control named ${String(label)}.`);
  return found;
}

function press(target: HTMLButtonElement): void {
  act(() => target.click());
}

function pushed(): unknown[] {
  return harness.dispatch.mock.calls.map(([action]) => action);
}

/** A dispatch the test lets through, so the waiting state can be seen first. */
function holdNextDispatch(f: ReturnType<typeof host>): () => void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.dispatch.mockImplementationOnce(async (command) => {
    await gate;
    return f.mock.dispatch(command);
  });
  return () => act(() => release());
}

describe("Schedules", () => {
  it("groups the list as the web does, each group in its own order", async () => {
    const f = host();
    const screen = listScreen();
    await shown(screen, "Morning email summary", "the list never loaded");
    const expected = sectionAutomations(
      scheduleList(await f.summaries(), f.snapshot()),
      Date.now(),
    );
    const sections = [...screen.querySelectorAll("section")];
    expect(sections.map((section) => section.dataset["section"])).toEqual(
      expected.map(({ title }) => title),
    );
    expect(expected.map(({ id }) => id)).toContain("attention");
    expect(screen.querySelector('[data-section="Needs attention"]')?.textContent).toContain(
      "renew passport",
    );
    expect(screen.querySelector('[data-section="Coming up"]')?.textContent).toMatch(
      /scheduled run succeeds/i,
    );
    sections.forEach((section, index) =>
      expect(
        [...section.querySelectorAll("button")].map(
          (row) => row.getAttribute("aria-label")!.split(". ")[0],
        ),
      ).toEqual(expected[index]!.items.map(({ item }) => item.name)),
    );
    // A schedule Opensteer paused says why, in place of its next run.
    const watcher = expected
      .flatMap(({ items }) => items)
      .find(({ item }) => item.name === "Inbox watcher")!;
    expect(button(screen, /^Inbox watcher\./).getAttribute("aria-label")).toContain(
      watcher.item.pauseReason!,
    );
    expect(button(screen, /^Morning email summary\./).getAttribute("aria-label")).toMatch(/Next /);
  });

  it("shows the second page without a first-100 warning", async () => {
    const f = host();
    const seed = (await f.summaries())[0]!;
    const triggers = Array.from({ length: 100 }, (_, index) => ({
      ...seed,
      id: createId("trigger"),
      name: `Schedule ${index}`,
    }));
    const last = triggers.at(-1)!;
    const next = { id: last.id, updatedAt: last.updatedAt, archived: false };
    f.list.mockImplementation(async (input) =>
      input.after
        ? { ok: true, data: { triggers: [{ ...seed, name: "Last schedule" }] } }
        : { ok: true, data: { triggers, next } },
    );
    const screen = listScreen();
    await shown(screen, "Last schedule", "the last page was missing");
    expect(screen.textContent).not.toContain("Showing the first 100 automations.");
  });

  it("lists one conversation's automations alone when opened from its menu", async () => {
    const f = host();
    const summaries = await f.summaries();
    const seed = summaries[0]!;
    const anchor = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-00000000c0de");
    const ownTaskId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-00000000c0d1");
    const workerId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-00000000c0d2");
    const trigger = (name: string, anchorThreadId: typeof anchor) => ({
      ...seed,
      anchorThreadId,
      id: createId("trigger"),
      name,
    });
    const family = [
      trigger("Its own reminder", anchor),
      trigger("Its own task's watch", ownTaskId),
    ];
    f.list.mockImplementation(async (input) => ({
      ok: true,
      data: {
        triggers:
          input.anchorThreadId === anchor
            ? family
            : [...summaries, ...family, trigger("The worker's own reminder", workerId)],
      },
    }));
    harness.routes = [
      { name: "Home", params: { deploymentId } },
      { name: "Thread", params: { deploymentId, threadId: anchor } },
      { name: "Schedules", params: { deploymentId, threadId: anchor } },
    ];
    const screen = mount(
      <SchedulesScreen route={{ params: { deploymentId, threadId: anchor } }} />,
    );
    await shown(screen, "Its own reminder", "the list never loaded");
    const rows = [...screen.querySelectorAll("section button")].map(
      (row) => row.getAttribute("aria-label")!.split(". ")[0],
    );
    expect(rows.sort()).toEqual(["Its own reminder", "Its own task's watch"]);
    expect(screen.textContent).not.toContain(seed.name);
    expect(f.list.mock.calls[0]?.[0]).toEqual({ anchorThreadId: anchor });
  });

  it("opens the schedule a row names", async () => {
    const f = host();
    const screen = listScreen();
    await shown(screen, "Morning email summary", "the list never loaded");
    press(button(screen, /^Morning email summary\./));
    const id = (await f.summaries()).find(({ name }) => name === "Morning email summary")!.id;
    expect(pushed()).toEqual([
      { payload: { name: "Schedule", params: { deploymentId, triggerId: id } }, type: "PUSH" },
    ]);
  });

  it("says when there are none, and only then", async () => {
    const f = host();
    f.list.mockResolvedValue({ data: { triggers: [] }, ok: true });
    const screen = listScreen();
    await shown(screen, "No automations yet", "the empty list was never told");
  });

  it("shows a failure with a way to try again", async () => {
    const f = host();
    f.list.mockRejectedValueOnce(new Error("The Host stopped answering."));
    const screen = listScreen();
    await shown(screen, "Couldn't load schedules.", "the failure was never shown");
    expect(screen.textContent).not.toContain("No automations yet");
    press(button(screen, "Try again"));
    await shown(screen, "Morning email summary", "Try again never read the list again");
    expect(f.list).toHaveBeenCalledTimes(2);
  });

  it("says why while the Home was never reached, not empty bars, and loads once it is", async () => {
    const f = host();
    const id = (await f.summaries())[0]!.id;
    f.emit({ connection: "offline" });
    const { connection } = harness.host!;
    const reached = vi
      .spyOn(connection, "getSnapshot")
      .mockReturnValue({ ...connection.getSnapshot(), showInterruption: true });
    const list = listScreen();
    const detail = detailScreen(id);
    expect(list.textContent).toBe("No Host");
    expect(detail.textContent).toBe("No Host");
    reached.mockRestore();
    f.emit({ connection: "connected" });
    await shown(list, "Morning email summary", "the list never loaded by itself");
    await shown(detail, "Runs in", "the automation never loaded by itself");
  });

  it("keeps the last list through a lost connection and says it is offline", async () => {
    const f = host();
    const screen = listScreen();
    await shown(screen, "Morning email summary", "the list never loaded");
    f.emit({ network: "offline" });
    expect(screen.querySelector('[aria-label="Offline"]')).toBeNull();
    expect(screen.textContent).toContain("Morning email summary");
  });

  it("reads neither list nor detail while the app is backgrounded", async () => {
    const f = host();
    const summary = (await f.summaries())[0]!;
    harness.foreground = false;
    listScreen();
    detailScreen(summary.id);
    expect(f.list).not.toHaveBeenCalled();
    expect(f.get).not.toHaveBeenCalled();
  });

  it("clears the previous reader's list immediately while the next reader's answer waits", async () => {
    const f = host();
    const screen = listScreen();
    await shown(screen, "Morning email summary", "first reader never loaded");
    let finish!: (answer: Awaited<ReturnType<typeof f.list>>) => void;
    f.list.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.emit({ user: { ...f.snapshot().user!, id: createId("user") } });
    expect(screen.textContent).not.toContain("Morning email summary");
    await act(async () => finish({ ok: true, data: { triggers: [] } }));
    await shown(screen, "No automations yet", "second reader's empty list never appeared");
  });

  it("reads nothing while another screen covers it", async () => {
    const f = host();
    harness.focused = false;
    const summary = (await f.summaries())[0]!;
    const screen = listScreen();
    detailScreen(summary.id);
    expect(f.list).not.toHaveBeenCalled();
    expect(screen.textContent).not.toContain("No automations yet");
    expect(f.get).not.toHaveBeenCalled();
  });
});

describe("One schedule", () => {
  async function named(f: ReturnType<typeof host>, name: string) {
    const summary = (await f.summaries()).find((candidate) => candidate.name === name);
    if (summary === undefined) throw new Error(`No seeded schedule ${name}.`);
    return summary;
  }

  it.each([
    ["running", "Watching"],
    ["starting", "Starting"],
    ["backoff", "Restarting after it stopped"],
    ["expired", "Waiting for its computer"],
    ["stopped", "Stopped"],
  ] as const)("describes a watch observed as %s", async (observed, words) => {
    const f = host();
    const summary = await named(f, "Inbox watcher");
    const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    if (wire.activation === null) throw new Error("Watch fixture lacks activation");
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...wire,
        trigger: { ...wire.trigger, status: "active", pauseReason: null },
        activation: { ...wire.activation, observed },
      },
    });
    const screen = detailScreen(summary.id);
    await shown(screen, words, "watch state was missing");
    expect(screen.textContent).toContain("Watching continuously");
    expect(screen.textContent).not.toMatch(/Recent runs|hasn’t run yet/i);
  });

  it.each(["paused", "archived"] as const)(
    "shows a watch that may still be running while %s",
    async (status) => {
      const f = host();
      const summary = await named(f, "Downloads folder");
      const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
      if (!wire.activation) throw new Error("Watch fixture lacks activation");
      f.get.mockResolvedValue({
        ok: true,
        data: {
          ...wire,
          trigger: { ...wire.trigger, status },
          activation: {
            ...wire.activation,
            desired: "stopped",
            observed: "running",
            runnerId: createId("runner"),
          },
        },
      });
      const screen = detailScreen(summary.id);
      await shown(screen, "Runs in", "the watch never loaded");
      expect(screen.textContent).toMatch(/may still be running/i);
      expect(screen.textContent).not.toMatch(/Watching continuously|hasn’t run yet/i);
    },
  );

  it.each(["backoff", "running", "halted", "stopped", "expired"] as const)(
    "preserves the last error for an archived watch with an unconfirmed stop (%s)",
    async (observed) => {
      const f = host();
      const summary = await named(f, "Downloads folder");
      const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
      if (!wire.activation) throw new Error("Watch fixture lacks activation");
      const lastError = "The folder is unavailable.";
      f.get.mockResolvedValue({
        ok: true,
        data: {
          ...wire,
          trigger: { ...wire.trigger, status: "archived" },
          activation: {
            ...wire.activation,
            desired: "stopped",
            observed,
            lastError,
            contactLostAt: observed === "running" ? new Date().toISOString() : null,
            runnerId: createId("runner"),
          },
        },
      });
      const screen = detailScreen(summary.id);
      await shown(screen, "Archived", "the archived watch never loaded");
      expect(screen.textContent).not.toMatch(/Restarting after it stopped|Watching continuously/);
      if (observed === "stopped" || observed === "expired") {
        expect(screen.textContent).not.toContain(lastError);
      } else {
        expect(screen.textContent).toMatch(/may still be running/i);
        expect(screen.textContent).toContain(`Last error · ${lastError}`);
      }
    },
  );

  it("can resume and pause a continuous watch without offering a one-off run", async () => {
    const f = host();
    const summary = await named(f, "Inbox watcher");
    const screen = detailScreen(summary.id);
    await shown(screen, "Resume", "the paused watch never loaded");
    expect(screen.querySelector('[aria-label="Run now"]')).toBeNull();
    press(button(screen, "Resume"));
    await vi.waitFor(() => expect(button(screen, "Pause").disabled).toBe(false), { timeout: 2000 });
    expect(screen.querySelector('[aria-label="Run now"]')).toBeNull();
    expect(screen.textContent).not.toMatch(/cancels queued runs/i);
    expect(screen.textContent).toMatch(/closes .*pending approval requests/i);
    expect.soft(screen.textContent).toMatch(/asks .*watch to stop/i);
    press(button(screen, "Pause"));
    await vi.waitFor(() => expect(button(screen, "Resume").disabled).toBe(false), {
      timeout: 2000,
    });
    expect(screen.textContent).not.toMatch(/may still be running/i);
    expect(f.dispatch.mock.calls.map(([command]) => command.type)).toEqual([
      "trigger.status.set",
      "trigger.status.set",
    ]);
  });

  it.each(["Reminder: buy groceries", "Reminder: renew passport"])(
    "keeps Run now off a one-time reminder before and after Pause (%s)",
    async (name) => {
      const f = host();
      const summary = await named(f, name);
      const screen = detailScreen(summary.id);
      await shown(screen, "Active", "the reminder never loaded");
      expect.soft(screen.querySelector('[aria-label="Run now"]')).toBeNull();
      await act(async () => button(screen, "Pause").click());
      await shown(screen, "Paused", "the reminder never paused");
      expect(screen.querySelector('[aria-label="Run now"]')).toBeNull();
    },
  );

  it("warns about queued and running work before pausing a reminder", async () => {
    const f = host();
    const summary = await named(f, "Reminder: buy groceries");
    const screen = detailScreen(summary.id);
    await act(async () => undefined);
    await shown(screen, "Next run", "the reminder never loaded");
    expect(button(screen, "Pause").disabled).toBe(false);
    expect(screen.textContent).toMatch(/cancels queued runs/i);
    expect(screen.textContent).toMatch(/asks .* to stop/i);
    expect(screen.textContent).toMatch(/closes .*pending approval requests/i);
    await act(async () => button(screen, "Pause").click());
    await shown(screen, "Resume", "the reminder never paused");
    expect(screen.textContent).not.toMatch(/cancels queued runs/i);
  });

  it.each(["Reminder: buy groceries", "Reminder: renew passport"])(
    "offers the original task for script repair before rescheduling %s",
    async (name) => {
      const f = host();
      const summary = await named(f, name);
      const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
      const pauseReason = "Needs an update: ask your agent";
      f.get.mockResolvedValue({
        ok: true,
        data: {
          ...detail,
          revision: { ...detail.revision, script: null },
          trigger: { ...detail.trigger, status: "paused", nextFireAt: null, pauseReason },
        },
      });
      const screen = detailScreen(summary.id);
      await shown(screen, pauseReason, "the repair guidance never appeared");
      expect.soft(screen.textContent).not.toMatch(/Change time|Resume/);
      press(button(screen, /^Runs in /));
      expect(pushed()).toEqual([
        {
          payload: { name: "Thread", params: { deploymentId, threadId: summary.anchorThreadId } },
          type: "PUSH",
        },
      ]);
    },
  );

  it("cannot resume a reminder paused after its failed run until its time changes", async () => {
    const f = host();
    const summary = await named(f, "Reminder: renew passport");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the overdue reminder never loaded");
    expect.soft(screen.textContent).toMatch(/Change time.*web.*Mac/);
    expect(screen.textContent).not.toContain("Resume");
    await act(async () => button(screen, "Pause").click());
    await shown(screen, "Paused", "the reminder never paused");
    expect.soft(screen.querySelector('[aria-label="Resume"]')).toBeNull();
    expect(screen.textContent).toMatch(/time has passed/i);
    expect(screen.textContent).toMatch(/Change time.*web.*Mac.*Resume/);
  });

  it.each(["missed", "system pause", "pending"] as const)(
    "explains the next step for an overdue reminder (%s)",
    async (state) => {
      const f = host();
      const summary = await named(f, "Reminder: renew passport");
      const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
      const paused = state === "system pause";
      const reason = "Its computer was removed.";
      f.get.mockResolvedValue({
        ok: true,
        data: {
          ...detail,
          trigger: {
            ...detail.trigger,
            status: paused ? "paused" : "active",
            pauseReason: paused ? reason : null,
          },
          occurrences:
            state === "pending"
              ? [
                  {
                    ...detail.occurrences[0]!,
                    status: "pending",
                    startedAt: null,
                    completedAt: null,
                    exitCode: null,
                    error: null,
                    stderr: "",
                  },
                ]
              : [],
        },
      });
      const screen = detailScreen(summary.id);
      await shown(screen, "Recent runs", "the reminder never loaded");
      expect(screen.querySelector('[aria-label="Run now"]')).toBeNull();
      expect(screen.querySelector('[aria-label="Resume"]')).toBeNull();
      if (state === "pending") {
        expect(screen.textContent).not.toMatch(/Change time|time has passed/i);
        return;
      }
      if (paused) {
        expect(screen.textContent).toContain("Paused by Opensteer");
        expect(screen.textContent).toContain(reason);
        expect.soft(screen.textContent).toMatch(/Change time.*Resume/);
      } else {
        expect(screen.textContent).not.toContain("Resume");
      }
      expect.soft(screen.textContent).toMatch(/time has passed/i);
      expect(screen.textContent).toMatch(/Change time.*web.*Mac/);
    },
  );

  it("shows the unknown effect of a reminder above its recent runs", async () => {
    const f = host();
    const summary = await named(f, "Reminder: renew passport");
    const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...detail,
        occurrences: [{ ...detail.occurrences[0]!, status: "unknown", exitCode: 3, error: null }],
      },
    });
    const screen = detailScreen(summary.id);
    await shown(screen, "Recent runs", "the reminder never loaded");
    expect(screen.textContent?.split("Recent runs")[0]).toContain(
      "It ended without saying whether its effect happened (exit 3).",
    );
    expect(screen.textContent).not.toMatch(/lost contact|Change time/i);
  });

  it("shows when a late run started and when it was due", async () => {
    const f = host();
    const summary = await named(f, "Morning email summary");
    const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    const run = detail.occurrences[0]!;
    const now = Date.now();
    const due = new Date(now - 3_600_000).toISOString();
    const startedAt = new Date(now - 60_000).toISOString();
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...detail,
        occurrences: [
          {
            ...run,
            createdAt: due,
            startedAt,
            completedAt: new Date(now).toISOString(),
            ranLate: true,
            event: { ...run.event, source: { kind: "schedule", scheduledFor: due } },
          },
        ],
      },
    });
    const screen = detailScreen(summary.id);
    await shown(screen, "Recent runs", "the schedule never loaded");
    expect(screen.textContent).toContain(formatMoment(startedAt, now));
    expect(screen.textContent).toContain(`Due ${formatMoment(due, now, true)}`);
  });

  it("shows Archived even if the last scheduled run succeeded", async () => {
    const f = host();
    const summary = await named(f, "Reminder: renew passport");
    const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    // A run can finish while the person archives the reminder. The reason is not on the wire.
    const run = detail.occurrences[0]!;
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...detail,
        trigger: {
          ...detail.trigger,
          status: "archived",
          nextFireAt: null,
          updatedAt: new Date().toISOString(),
        },
        occurrences: [{ ...run, status: "succeeded", error: null, exitCode: 0, stderr: "" }],
      },
    });
    const screen = detailScreen(summary.id);
    await shown(screen, "Recent runs", "the archived reminder never loaded");
    expect(screen.querySelector('[aria-label="Pause"]')).toBeNull();
    expect(screen.querySelector('[aria-label="Run now"]')).toBeNull();
    expect(button(screen, /Finished$/).textContent).toMatch(/Finished$/);
    expect(screen.textContent).not.toContain("Change time");
    expect(screen.textContent).not.toContain("Each run posts");
    expect(screen.querySelector("main div[aria-label]")?.getAttribute("aria-label")).toBe(
      "Archived",
    );
  });

  it("opens both task results from one scheduled run at their own messages", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2027, 0, 7, 8, 30) });
    onTestFinished(() => void vi.useRealTimers());
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    const completed = detail.downstreamRuns[0]!;
    const other = { ...f.snapshot().threads[0]!, id: createId("thread"), title: "Review warnings" };
    const seed = createId("message");
    const waiting = {
      occurrenceId: completed.occurrenceId,
      threadTitle: other.title,
      run: {
        ...completed.run,
        id: createId("run"),
        threadId: other.id,
        activationInputId: seed,
        seedInputId: seed,
        status: "waiting" as const,
        completedAt: null,
      },
    };
    const results = [completed, waiting];
    f.get.mockResolvedValue({ ok: true, data: { ...detail, downstreamRuns: results } });
    const screen = await act(async () => detailScreen(summary.id));
    await shown(screen, "Recent runs", "the schedule never loaded");
    expect(screen.textContent).toContain(`Waiting in ${other.title}`);
    expect(button(screen, /Waiting in/).disabled).toBe(true);
    f.emit({ threads: [...f.snapshot().threads, other] });
    press(button(screen, /Opensteer replied in/));
    press(button(screen, /Waiting in/));
    expect(pushed()).toEqual(
      results.map(({ run }) => ({
        payload: {
          name: "Thread",
          params: { deploymentId, threadId: run.threadId, messageId: run.seedInputId },
        },
        type: "PUSH",
      })),
    );
  });

  it("opens a reply in the task that received it without promising a post in the original task", async () => {
    const f = host();
    const summary = await named(f, "GitHub deploys");
    const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    const reply = detail.downstreamRuns[0]!;
    const other = f.snapshot().threads.find(({ id }) => id !== summary.anchorThreadId)!;
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...detail,
        downstreamRuns: [
          {
            ...reply,
            threadTitle: other.title,
            run: { ...reply.run, threadId: ThreadIdSchema.parse(other.id) },
          },
        ],
      },
    });
    const screen = detailScreen(summary.id);
    await shown(screen, "Recent runs", "the webhook never loaded");
    expect.soft(screen.textContent).not.toContain("Each run posts");
    press(button(screen, /Opensteer replied in/));
    expect(pushed()).toEqual([
      {
        payload: {
          name: "Thread",
          params: { deploymentId, threadId: other.id, messageId: reply.run.seedInputId },
        },
        type: "PUSH",
      },
    ]);
  });

  it("explains a saved short schedule alongside its next run", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const data = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    const nextFireAt = "2099-06-01T00:00:00.000Z";
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...data,
        trigger: { ...data.trigger, nextFireAt },
        revision: {
          ...data.revision,
          source: {
            kind: "schedule",
            schedule: { kind: "cron", expression: "1 * *", timezone: "UTC" },
          },
        },
      },
    });
    const screen = detailScreen(summary.id);
    await shown(screen, "Next run", "the schedule never loaded");
    expect(screen.textContent).toContain(
      "This schedule is missing a part, so it runs once at the first matching time. Check it.",
    );
    expect(screen.textContent).toContain(formatMoment(nextFireAt, Date.now()));
  });

  it("keeps Run now off a repeating schedule when the Home paused it", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const data = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...data,
        trigger: {
          ...data.trigger,
          status: "paused",
          nextFireAt: null,
          pauseReason: "The computer was removed.",
        },
      },
    });
    const screen = detailScreen(summary.id);
    await shown(screen, "The computer was removed.", "the reason never appeared");
    expect(screen.querySelector('[aria-label="Run now"]')).toBeNull();
  });

  it("can cancel one waiting manual run without changing the schedule", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the schedule never loaded");
    press(button(screen, "Run now"));
    await shown(screen, "Cancel", "the queued run never appeared");
    expect(button(screen, "Run now").disabled).toBe(true);
    press(button(screen, "Cancel"));
    await shown(screen, "Canceled", "the run was not canceled");
    expect(button(screen, "Run now").disabled).toBe(false);
    expect(screen.textContent).toContain("Active");
  });

  it("shows the webhook’s title, Run now and the task it runs in", async () => {
    const f = host();
    const summary = await named(f, "GitHub deploys");
    const screen = detailScreen(summary.id);
    await shown(screen, "Runs in", "the schedule never loaded");
    expect(button(screen, "Run now").disabled).toBe(false);
    expect(harness.setOptions).toHaveBeenLastCalledWith({ title: "GitHub deploys" });
    press(button(screen, /^Runs in /));
    expect(pushed()).toEqual([
      {
        payload: { name: "Thread", params: { deploymentId, threadId: summary.anchorThreadId } },
        type: "PUSH",
      },
    ]);
  });

  it("does not show the previous schedule while a replacement route waits for the Host", async () => {
    const f = host();
    const first = await named(f, "Nightly typecheck");
    const next = await named(f, "GitHub deploys");
    const screen = detailScreen(first.id);
    await shown(screen, "Active", "first schedule never loaded");
    let finish!: (answer: Awaited<ReturnType<typeof f.get>>) => void;
    f.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    act(() =>
      roots
        .at(-1)!
        .render(<ScheduleScreen route={{ params: { deploymentId, triggerId: next.id } }} />),
    );
    expect(screen.textContent).not.toContain("Runs in");
    expect(screen.querySelector('[aria-label="Pause"]')).toBeNull();
    const data = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: next.id }));
    await act(async () => finish({ ok: true, data }));
    await shown(screen, "When its webhook is called", "replacement schedule never loaded");
  });

  it("goes back to its thread rather than opening a second copy", async () => {
    const f = host();
    const summary = await named(f, "GitHub deploys");
    harness.routes = [
      { name: "Home", params: { deploymentId } },
      { name: "Thread", params: { deploymentId, threadId: summary.anchorThreadId } },
    ];
    const screen = detailScreen(summary.id);
    await shown(screen, "Runs in", "the schedule never loaded");
    press(button(screen, /^Runs in /));
    expect(pushed()).toEqual([
      {
        payload: { name: "Thread", params: { deploymentId, threadId: summary.anchorThreadId } },
        type: "POP_TO",
      },
    ]);
  });

  it("offers no way into a thread this reader cannot see", async () => {
    const f = host();
    const summary = await named(f, "GitHub deploys");
    const hidden = createId("thread");
    f.list.mockImplementation(async (input) => {
      const answer = unwrapRpcResult(await f.mock.rpc["triggers.list"](input));
      return {
        data: {
          triggers: answer.triggers.map((trigger) =>
            trigger.id === summary.id ? { ...trigger, anchorThreadId: hidden } : trigger,
          ),
        },
        ok: true,
      };
    });
    f.get.mockImplementation(async (input) => {
      const answer = unwrapRpcResult(await f.mock.rpc["triggers.get"](input));
      return {
        data: {
          ...answer,
          anchorThread: null,
          trigger: { ...answer.trigger, anchorThreadId: hidden },
        },
        ok: true,
      };
    });
    const list = listScreen();
    await shown(list, "Unavailable task", "the list never named the unavailable thread");
    expect(button(list, /^GitHub deploys\./).querySelector("[data-quiet]")).not.toBeNull();
    const screen = detailScreen(summary.id);
    await shown(screen, "That task isn’t available to you", "the schedule never loaded");
    const anchor = button(screen, "Runs in Unavailable task");
    expect(anchor.disabled).toBe(true);
    press(anchor);
    expect(pushed()).toEqual([]);
  });

  it("pauses, resumes and runs only on the Host's word, waiting visibly", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the schedule never loaded");
    expect(screen.textContent).toContain(
      "Pausing stops everything it's doing now. You can still run it once yourself.",
    );
    // A waiting run adds its row and its Cancel button.
    const controls = () => screen.querySelectorAll("button[aria-label]").length;
    const before = controls();

    let confirm!: (answer: Awaited<ReturnType<typeof f.get>>) => void;
    f.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    );
    let release = holdNextDispatch(f);
    press(button(screen, "Pause"));
    expect(button(screen, "Pause").getAttribute("aria-busy")).toBe("true");
    expect(button(screen, "Run now").disabled).toBe(true);
    press(button(screen, "Pause"));
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(1));
    expect(screen.textContent).not.toContain("Resume");
    release();
    await vi.waitFor(
      () => expect(f.get, "confirmation read never started").toHaveBeenCalledTimes(2),
      { timeout: 1000 },
    );
    expect(button(screen, "Pause").getAttribute("aria-busy")).toBe("false");
    expect(screen.textContent).not.toContain("Resume");
    const confirmed = await f.mock.rpc["triggers.get"]({ triggerId: summary.id });
    await act(async () => confirm(confirmed));
    await vi.waitFor(() => expect(button(screen, "Resume"), "never paused").toBeDefined(), {
      timeout: 2000,
    });
    expect(screen.textContent).toContain("Paused");
    expect(f.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "paused",
        triggerId: summary.id,
        type: "trigger.status.set",
      }),
    );

    release = holdNextDispatch(f);
    press(button(screen, "Resume"));
    expect(button(screen, "Resume").getAttribute("aria-busy")).toBe("true");
    release();
    // Pause shows before the resume settles; Run now is enabled only once it has.
    await vi.waitFor(() => expect(button(screen, "Pause").disabled, "never resumed").toBe(false), {
      timeout: 2000,
    });

    release = holdNextDispatch(f);
    press(button(screen, "Run now"));
    expect(button(screen, "Run now").getAttribute("aria-busy")).toBe("true");
    release();
    await vi.waitFor(
      () =>
        expect(button(screen, "Run now").getAttribute("aria-busy"), "the run never settled").toBe(
          "false",
        ),
      { timeout: 2000 },
    );
    expect(f.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ triggerId: summary.id, type: "trigger.run" }),
    );
    expect(controls()).toBe(before + 2);
    expect(button(screen, "Cancel").disabled).toBe(false);
    expect(screen.textContent).toContain("Queued");
  });

  it.each([
    ["Pause", "paused", "Resume", "active"],
    ["Resume", "resumed", "Pause", "paused"],
  ] as const)("checks %s by reading the current status", async (action, done, other, status) => {
    const f = host();
    const { id: triggerId } = await named(f, "Nightly typecheck");
    if (action === "Resume") {
      await f.mock.dispatch({
        type: "trigger.status.set",
        triggerId,
        status: "paused",
        idempotencyKey: "initial-pause",
      });
    }
    const screen = detailScreen(triggerId);
    await shown(screen, action, "the schedule never loaded");
    f.dispatch.mockImplementationOnce(async (command) => {
      await f.mock.dispatch(command);
      throw new Error("Lost answer");
    });
    press(button(screen, action));
    const warning = `Couldn't confirm this schedule was ${done}.`;
    await shown(screen, warning, "missing warning");
    await vi.waitFor(() => expect(button(screen, other).disabled).toBe(false));

    // The same person changes the status in another window.
    await f.mock.dispatch({
      type: "trigger.status.set",
      triggerId,
      status,
      idempotencyKey: "other-window",
    });
    f.emit({ triggerRevision: f.snapshot().triggerRevision + 1 });
    await vi.waitFor(() => expect(button(screen, action).disabled).toBe(false));
    const reads = f.get.mock.calls.length;
    press(button(screen, "Check"));
    await vi.waitFor(() => expect(f.get.mock.calls.length).toBeGreaterThan(reads));
    const current = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId }));
    expect(current.trigger.status).toBe(status);
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(screen.textContent).not.toContain(warning));
  });

  it("keeps Check available until the current status loads", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the schedule never loaded");
    f.dispatch.mockRejectedValueOnce(new Error("Lost answer"));
    press(button(screen, "Pause"));
    const warning = "Couldn't confirm this schedule was paused.";
    await shown(screen, warning, "missing warning");
    f.get.mockRejectedValueOnce(new Error("Lost read"));
    press(button(screen, "Check"));
    await shown(screen, "Couldn't refresh schedules.", "missing refresh problem");
    expect(screen.textContent).toContain(warning);
    press(button(screen, "Check"));
    await vi.waitFor(() => expect(screen.textContent).not.toContain(warning));
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it("shows recent runs and an honest warning when the run answer is lost", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the schedule never loaded");
    const before = screen.querySelectorAll("button[aria-label]").length;
    f.dispatch.mockImplementationOnce(async (command) => {
      await f.mock.dispatch(command);
      throw new Error("Lost answer");
    });
    press(button(screen, "Run now"));
    await shown(screen, "Couldn't confirm the run was queued.", "run uncertainty was never shown");
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    // The queued run, Cancel, and Check.
    expect(screen.querySelectorAll("button[aria-label]").length).toBe(before + 3);
    // Check asks again under the same key; the Host answers for the first run.
    press(button(screen, "Check"));
    await vi.waitFor(() => expect(f.dispatch, "check never asked").toHaveBeenCalledTimes(2), {
      timeout: 2000,
    });
    await vi.waitFor(
      () => expect(screen.textContent, "check never settled").not.toContain("Couldn't confirm"),
      { timeout: 2000 },
    );
    expect(f.dispatch.mock.calls[1]![0]).toEqual(f.dispatch.mock.calls[0]![0]);
    expect(button(screen, "Run now").disabled).toBe(true);
    expect(button(screen, "Cancel").disabled).toBe(false);
  });

  it.each(["Check", "Run now"])("uses the right receipt for %s after a run ends", async (label) => {
    const f = host();
    const { id } = await named(f, "Nightly typecheck");
    const screen = await act(async () => detailScreen(id));
    f.dispatch.mockImplementationOnce(async (command) => {
      await f.mock.dispatch(command);
      throw new Error("Lost answer");
    });
    await act(async () => button(screen, "Run now").click());
    expect(screen.textContent).toContain("Couldn't confirm the run was queued.");
    expect(button(screen, "Run now").disabled).toBe(true);
    await f.mock.dispatch({ type: "trigger.cancel", triggerId: id, idempotencyKey: "cancel" });
    await act(async () => f.emit({ triggerRevision: f.snapshot().triggerRevision + 1 }));
    expect(button(screen, "Run now").disabled).toBe(false);
    const ended = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: id }));
    if (label === "Check")
      f.dispatch.mockResolvedValueOnce({ type: "trigger.run", occurrence: ended.occurrences[0]! });
    await act(async () => button(screen, label).click());
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    const [first, second] = f.dispatch.mock.calls;
    if (label === "Check") expect(second).toEqual(first);
    else expect(second).not.toEqual(first);
  });

  it("keeps the unknown run warning visible when confirmation reads also fail", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the schedule never loaded");
    f.dispatch.mockRejectedValueOnce(new Error("Lost answer"));
    f.get.mockRejectedValue(new Error("Unable to read runs"));
    press(button(screen, "Run now"));
    await shown(screen, "Couldn't confirm the run was queued.", "run uncertainty was never shown");
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it("drops a deleted schedule without claiming this Host lacks schedules", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the detail never loaded");
    f.get.mockRejectedValue(
      new HostClientRequestError({ code: "not_found", status: 404, message: "Trigger not found" }),
    );
    f.emit({ triggerRevision: 1 });
    await vi.waitFor(() =>
      expect(
        screen.querySelector('[aria-label="This isn\'t available"]'),
        "deleted detail was never removed",
      ).not.toBeNull(),
    );
    expect(screen.textContent).not.toContain("Update Opensteer");
    expect(screen.querySelector('[aria-label="Pause"]')).toBeNull();
  });

  it("says why a change failed and leaves the schedule as the Host has it", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the schedule never loaded");
    f.dispatch.mockRejectedValueOnce(new Error("The Host refused the change."));
    press(button(screen, "Pause"));
    await shown(
      screen,
      "Couldn't confirm this schedule was paused.",
      "the lost answer was never shown",
    );
    expect(button(screen, "Pause").disabled).toBe(false);
    expect(screen.textContent).not.toContain("Resume");
  });

  it("answers a tap while disconnected beside the buttons, without sending it", async () => {
    const f = host();
    const summary = await named(f, "Nightly typecheck");
    const screen = detailScreen(summary.id);
    await shown(screen, "Active", "the schedule never loaded");
    f.emit({ connection: "offline" });
    expect(screen.querySelector('[aria-label="Offline"]')).toBeNull();
    expect(button(screen, "Run now").disabled).toBe(false);
    press(button(screen, "Run now"));
    // The one sentence for a main computer that is away answers the tap.
    await shown(screen, "Your computer is asleep", "the unsent run was never answered");
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(screen.textContent).toContain("Active");
  });
});

describe("Automation secrets", () => {
  it("shows automation secret names and lets the person add, replace, and remove secrets", async () => {
    const f = host();
    const trigger = (await f.summaries())[0]!;
    const screen = detailScreen(trigger.id);
    await shown(screen, "Secrets", "secrets section did not appear");
    expect(screen.textContent).toContain("can read them there");
    expect(screen.textContent).toContain("prints a secret");
    expect(screen.textContent?.toLowerCase()).not.toContain("agent cannot see");

    const setInput = (label: string, value: string) => {
      const input = screen.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      expect(input).not.toBeNull();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };

    press(button(screen, "Add"));
    setInput("Secret name", "API_TOKEN");
    const valInput = screen.querySelector<HTMLInputElement>('input[aria-label="Secret value"]')!;
    expect(valInput.type).toBe("password");
    setInput("Secret value", "mobile-secret-1");
    press(button(screen, "Save"));
    await shown(screen, "API_TOKEN", "added secret name never appeared");
    expect(screen.textContent).not.toContain("mobile-secret-1");

    // R7: Lost answer after a committed Add -> Check reads names and confirms (never says "Not saved.").
    f.dispatch.mockImplementationOnce(async (command) => {
      await f.mock.dispatch(command);
      throw new Error("Lost answer");
    });
    press(button(screen, "Add"));
    setInput("Secret name", "LOST_TOKEN");
    setInput("Secret value", "SOL_R7_FIXTURE_TOKEN");
    press(button(screen, "Save"));
    await shown(screen, "Couldn't confirm the secret was saved.", "expected uncertainty");
    press(button(screen, "Check"));
    await shown(screen, "LOST_TOKEN", "committed secret name did not appear after Check");
    await vi.waitFor(
      () => {
        expect(screen.textContent).not.toContain("Not saved.");
        expect(screen.textContent).not.toContain("Couldn't confirm the secret was saved.");
      },
      { timeout: 2000 },
    );
    expect(screen.textContent).not.toContain("SOL_R7_FIXTURE_TOKEN");

    // R7 / Rule 4: Lost answer on Add where name is still ABSENT on Check -> absence is NOT
    // evidence it failed (the request may still be running); stay unknown, never say "Not saved."
    f.dispatch.mockRejectedValueOnce(new Error("Lost answer while still in flight"));
    press(button(screen, "Add"));
    setInput("Secret name", "IN_FLIGHT_TOKEN");
    setInput("Secret value", "SOL_R7_INFLIGHT_TOKEN");
    press(button(screen, "Save"));
    await shown(screen, "Couldn't confirm the secret was saved.", "expected in-flight uncertainty");
    press(button(screen, "Check"));
    await vi.waitFor(() => expect(f.get).toHaveBeenCalled(), { timeout: 2000 });
    await act(async () => undefined);
    expect(screen.textContent).toContain("Couldn't confirm the secret was saved.");
    expect(screen.textContent).not.toContain("Not saved.");
    expect(screen.textContent).not.toContain("SOL_R7_INFLIGHT_TOKEN");
    press(button(screen, "Cancel"));

    // R7: Lost answer on Replace has no name-level evidence -> Check does NOT falsely say "Not saved."
    f.dispatch.mockImplementationOnce(async (command) => {
      await f.mock.dispatch(command);
      throw new Error("Lost replace answer");
    });
    press(button(screen, "Replace LOST_TOKEN"));
    setInput("New value", "SOL_R7_REPLACE_TOKEN");
    press(button(screen, "Save"));
    await shown(screen, "Couldn't confirm the secret was saved.", "expected replace uncertainty");
    expect(screen.textContent).not.toContain("Not saved.");
    expect(screen.textContent).not.toContain("SOL_R7_REPLACE_TOKEN");
    press(button(screen, "Cancel"));

    // Failed save shows why the Home refused it rather than hiding the reason (S7).
    const beforeRefusedDispatch = f.dispatch.mock.calls.length;
    vi.spyOn(harness.host, "dispatch").mockRejectedValueOnce(
      new HostClientRequestError({
        code: "bad_request",
        reason: "automation-secret-case-conflict",
        status: 400,
        message:
          'Secret "api_token" conflicts with "API_TOKEN" which already exists with different casing.',
      }),
    );
    press(button(screen, "Add"));
    setInput("Secret name", "api_token");
    setInput("Secret value", "other");
    press(button(screen, "Save"));
    await shown(screen, "different capitalization", "save refusal reason did not appear");
    expect(f.dispatch.mock.calls.length).toBe(beforeRefusedDispatch + 1);
    press(button(screen, "Cancel"));

    press(button(screen, "Replace API_TOKEN"));
    const replaceInput = screen.querySelector<HTMLInputElement>('input[aria-label="New value"]')!;
    expect(replaceInput.type).toBe("password");
    setInput("New value", "mobile-secret-2");
    press(button(screen, "Save"));
    await vi.waitFor(
      () => expect(screen.querySelector('input[aria-label="New value"]')).toBeNull(),
      { timeout: 2000 },
    );
    expect(screen.textContent).toContain("API_TOKEN");
    expect(screen.textContent).not.toContain("mobile-secret-2");

    // Remove requires confirmation before deleting (S7).
    press(button(screen, "Remove API_TOKEN"));
    await shown(screen, "Confirm remove", "remove confirmation did not appear");
    expect(screen.textContent).toContain("API_TOKEN");
    press(button(screen, "Confirm remove"));
    await vi.waitFor(() => expect(screen.textContent).not.toContain("API_TOKEN"), {
      timeout: 2000,
    });

    // R7: Refresh failure after a committed write does NOT turn the write into an error/uncertainty.
    f.get.mockRejectedValueOnce(new Error("refresh offline"));
    press(button(screen, "Add"));
    setInput("Secret name", "AFTER_REFRESH_FAIL");
    setInput("Secret value", "mobile-secret-3");
    press(button(screen, "Save"));
    await vi.waitFor(
      () => expect(screen.querySelector('input[aria-label="Secret value"]')).toBeNull(),
      { timeout: 2000 },
    );
    expect(screen.textContent).not.toContain("Couldn't confirm");
    expect(screen.textContent).not.toContain("Not saved.");
    expect(screen.textContent).not.toContain("mobile-secret-3");
  });

  it("shows an explicit recovery state with confirmation when secrets can no longer be read (R6)", async () => {
    const f = host();
    const trigger = (await f.summaries())[0]!;
    const baseGet = f.mock.rpc["triggers.get"];
    let unreadable = true;
    f.get.mockImplementation(async (input) => {
      const detail = unwrapRpcResult(await baseGet(input));
      return {
        ok: true as const,
        data: {
          ...detail,
          secretNames: unreadable ? [] : detail.secretNames,
          secretsUnreadable: unreadable,
        },
      };
    });
    f.dispatch.mockImplementation(async (command) => {
      if (command.type === "trigger.secrets.set" && command.clearAll) {
        unreadable = false;
      }
      return f.mock.dispatch(command);
    });
    const screen = detailScreen(trigger.id);
    await shown(screen, "These secrets can no longer be read.", "unreadable state did not appear");
    expect(() => button(screen, "Add")).toThrow();
    press(button(screen, "Clear all secrets"));
    await shown(screen, "Confirm clear all", "clear-all confirmation did not appear");
    press(button(screen, "Confirm clear all"));
    await shown(screen, "No secrets yet.", "empty readable state did not return after clearAll");
    expect(f.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "trigger.secrets.set",
        triggerId: trigger.id,
        clearAll: true,
      }),
    );
  });
});
