// @vitest-environment happy-dom

import type { HostClient, TaskMenuRow, ThreadAutomation } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, ThreadIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The conversation's menu, for its automations. What can go wrong: the item
 * shows for a conversation with none, or only ended ones, so it opens an
 * empty list; it opens every automation rather than this conversation's; it
 * opens them over the menu's sheet rather than as a page.
 *
 * And for what every app offers for a task (`taskMenuRows`): a row does another row's work, or
 * offers to compact where the engine can't.
 */

const harness = vi.hoisted(() => ({
  alert: vi.fn(),
  dispatch: vi.fn(),
  find: vi.fn(),
  rows: null as readonly TaskMenuRow[] | null,
  setDone: vi.fn(),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { setAccessibilityFocus: vi.fn() },
  Alert: { alert: harness.alert },
  findNodeHandle: () => null,
  Platform: { OS: "ios" },
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("@opensteer/client/react", async (original) => {
  const react = await original<typeof import("@opensteer/client/react")>();
  return {
    ...react,
    useTaskMenu: (...asked: Parameters<typeof react.useTaskMenu>) => {
      const rows = react.useTaskMenu(...asked);
      return harness.rows ?? rows;
    },
  };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params, type: "PUSH" }) },
  useNavigation: () => ({ dispatch: harness.dispatch }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../threads/task-row.js", () => ({ setTaskDone: harness.setDone }));
vi.mock("./rename-task-dialog.js", () => ({ RenameTaskDialog: () => <i data-renaming /> }));
vi.mock("./task-line.js", () => ({
  useAssignmentStop: () => ({ ask: vi.fn(), sheet: null }),
  useLifecycleNews: () => undefined,
}));
vi.mock("./composer-menu.js", () => ({
  NativeMenu: (props: {
    readonly accessibilityLabel: string;
    readonly children?: ReactNode;
    readonly options: readonly (readonly {
      readonly detail?: string;
      readonly disabled?: boolean;
      readonly id: string;
      readonly label: string;
      readonly onPress: () => void;
    }[])[];
  }) => (
    <div aria-label={props.accessibilityLabel}>
      {props.children}
      {props.options.flat().map((option) => (
        <button
          data-id={option.id}
          disabled={option.disabled}
          key={option.id}
          onClick={option.onPress}
        >
          {option.label}
          {option.detail === undefined ? null : ` (${option.detail})`}
        </button>
      ))}
    </div>
  ),
}));

const { ThreadMenu } = await import("./thread-menu.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  harness.alert.mockReset();
  harness.dispatch.mockReset();
  harness.find.mockReset();
  harness.rows = null;
  harness.setDone.mockReset();
});

const deploymentId = "deployment";
const threadId = "thr_00000000-0000-4000-8000-000000000001";

async function menu(
  automations: readonly ThreadAutomation[] | undefined,
  earlierCalls = false,
  chat?: Parameters<typeof ThreadMenu>[0]["chat"],
  purpose?: "task" | "voice",
): Promise<HTMLElement> {
  const loaded = new MockHostClient({ latencyMs: 0 });
  clients.push(loaded);
  await loaded.load();
  const snapshot = loaded.getSnapshot();
  const current = createId("thread");
  const history = earlierCalls
    ? {
        voiceThreadId: current,
        personalSettings: {
          ...snapshot.personalSettings!,
          voiceThreadId: current,
          voiceHistories: [
            {
              id: ThreadIdSchema.parse(threadId),
              createdAt: "2026-10-08T10:00:00Z",
              removed: true,
            },
          ],
        },
      }
    : {};
  const threadAutomations = { ...snapshot.threadAutomations };
  if (automations === undefined) delete threadAutomations[threadId];
  else threadAutomations[threadId] = automations;
  const held = purpose && {
    voiceThreadId: null,
    threads: [{ ...snapshot.threads[0]!, id: threadId, purpose }],
  };
  const client = new Proxy(loaded, {
    get: (target, key) => {
      if (key === "getSnapshot")
        return () => ({ ...snapshot, threadAutomations, ...held, ...history });
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as HostClient;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <ThreadMenu
        chat={chat}
        deploymentId={deploymentId}
        hostClient={client}
        maxWidth={260}
        onFind={harness.find}
        onOpenThread={() => undefined}
        task={null}
        threadId={threadId}
        title="Build the new architecture"
      >
        Build the new architecture
      </ThreadMenu>,
    ),
  );
  return container;
}

const automation = (values: Partial<ThreadAutomation>): ThreadAutomation => ({
  ended: false,
  id: "trg_daily",
  kind: "schedule",
  name: "Daily summary",
  nextFireAt: null,
  paused: false,
  taskId: null,
  ...values,
});

describe("the conversation's menu", () => {
  it("keeps search and omits task controls from earlier Voice conversations", async () => {
    const container = await menu([automation({})], true, undefined, "voice");
    expect(container.querySelector('button[data-id="find"]')).not.toBeNull();
    for (const id of ["rename", "done", "compact", "fullness", "automations", "stop"]) {
      expect(container.querySelector(`button[data-id="${id}"]`)).toBeNull();
    }
  });
  it("offers no task's rows for a Voice conversation before the settings that name it are read", async () => {
    const voice = await menu([], false, undefined, "voice");
    expect(voice.querySelector('button[data-id="find"]')).not.toBeNull();
    for (const id of ["rename", "done", "compact", "fullness"])
      expect(voice.querySelector(`button[data-id="${id}"]`)).toBeNull();
    const task = await menu([], false, undefined, "task");
    expect(task.querySelector('button[data-id="rename"]')).not.toBeNull();
  });
  it("opens this conversation's automations as a page while it has any", async () => {
    const container = await menu([automation({}), automation({ id: "trg_paused", paused: true })]);
    const item = container.querySelector<HTMLButtonElement>('button[data-id="automations"]')!;
    expect(item.textContent).toBe("Automations");
    act(() => item.click());
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "Schedules",
      params: { deploymentId, threadId },
      type: "PUSH",
    });
  });

  it.each([
    ["none read", undefined],
    ["none", []],
    ["only ended ones", [automation({ ended: true })]],
  ] as const)("offers no automations with %s", async (_case, automations) => {
    const container = await menu(automations);
    expect(container.querySelector('button[data-id="find"]')).not.toBeNull();
    expect(container.querySelector('button[data-id="automations"]')).toBeNull();
  });
});

describe("what every app offers for a task", () => {
  const row = (container: HTMLElement, id: string) =>
    container.querySelector<HTMLButtonElement>(`button[data-id="${id}"]`);
  const compacting = (compact: () => Promise<void>): readonly TaskMenuRow[] => [
    { id: "compact", label: "Compact", detail: "Conversation 27% full", compact },
  ];

  it("runs each row's own work, in the order they are given", async () => {
    const compact = vi.fn(async () => undefined);
    harness.rows = [
      { id: "done", label: "Mark Done", done: true, ends: false },
      { id: "rename", label: "Rename…" },
      { id: "find", label: "Find…" },
      ...compacting(compact),
    ];
    const container = await menu([]);
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Mark Done",
      "Rename…",
      "Find…",
      "Compact (Conversation 27% full)",
    ]);
    await act(async () => row(container, "done")!.click());
    expect(harness.setDone.mock.calls[0]!.slice(1, 3)).toEqual([threadId, true]);
    await act(async () => row(container, "find")!.click());
    expect(harness.find).toHaveBeenCalledOnce();
    await act(async () => row(container, "compact")!.click());
    expect(compact).toHaveBeenCalledOnce();
    expect(harness.alert).not.toHaveBeenCalled();
    expect(container.querySelector("[data-renaming]")).toBeNull();
    await act(async () => row(container, "rename")!.click());
    expect(container.querySelector("[data-renaming]")).not.toBeNull();
  });

  it("shows a chat's other side, and leaves turning it off for last", async () => {
    harness.rows = [
      { id: "log", label: "Work log", whole: true },
      { id: "rename", label: "Rename…" },
      { id: "done", label: "Turn off…", done: true, ends: true },
    ];
    const show = vi.fn();
    const container = await menu([automation({})], false, { show, whole: false });
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Work log",
      "Rename…",
      "Automations",
      "Turn off…",
    ]);
    act(() => row(container, "log")!.click());
    expect(show).toHaveBeenCalledExactlyOnceWith(true);
    // The title says which of the two it stands over, as the line under it does.
    const title = (within: HTMLElement) =>
      within.querySelector('[aria-label$="Actions"]')!.getAttribute("aria-label");
    expect(title(container)).toBe("Build the new architecture. Actions");
    expect(title(await menu([], false, { show, whole: true }))).toBe(
      "Build the new architecture, Work log. Actions",
    );
    act(() => row(container, "done")!.click());
    expect(harness.setDone.mock.calls[0]!.slice(1, 3)).toEqual([threadId, true]);
  });

  it("says so when the request to compact could not be kept", async () => {
    harness.rows = compacting(() => Promise.reject(new Error("disk full")));
    const container = await menu([]);
    await act(async () => row(container, "compact")!.click());
    expect(harness.alert).toHaveBeenCalledOnce();
  });

  it("only says how full it is where the engine can't summarize when asked", async () => {
    harness.rows = [{ id: "fullness", label: "Conversation 27% full" }];
    const container = await menu([]);
    expect(row(container, "compact")).toBeNull();
    expect(row(container, "fullness")!.disabled).toBe(true);
  });
});
