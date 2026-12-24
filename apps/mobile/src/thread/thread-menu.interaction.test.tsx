// @vitest-environment happy-dom

import type { HostClient, HostSnapshot, ThreadAutomation } from "@opensteer/client/host";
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
 * And for how full the conversation is, which stands nowhere else on the phone:
 * it is missing, it offers to compact where the engine can't, or it reads the
 * conversation of the engine the task is leaving.
 */

const harness = vi.hoisted(() => ({
  alert: vi.fn(),
  dispatch: vi.fn(),
  enqueue: vi.fn<(command: object) => Promise<void>>(),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { setAccessibilityFocus: vi.fn() },
  Alert: { alert: harness.alert },
  findNodeHandle: () => null,
  Platform: { OS: "ios" },
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("@opensteer/client/host", async (original) => ({
  ...(await original<object>()),
  hostMessageOutbox: () => ({ enqueue: harness.enqueue }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params, type: "PUSH" }) },
  useNavigation: () => ({ dispatch: harness.dispatch }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/mark-picker.js", () => ({ TaskIconPicker: () => null }));
vi.mock("../threads/task-row.js", () => ({ setTaskDone: vi.fn() }));
vi.mock("./rename-task-dialog.js", () => ({ RenameTaskDialog: () => null }));
vi.mock("./task-line.js", () => ({
  useAssignmentStop: () => ({ ask: vi.fn(), sheet: null }),
  useLifecycleNews: () => undefined,
}));
vi.mock("./composer-menu.js", () => ({
  NativeMenu: (props: {
    readonly children?: ReactNode;
    readonly options: readonly (readonly {
      readonly detail?: string;
      readonly disabled?: boolean;
      readonly id: string;
      readonly label: string;
      readonly onPress: () => void;
    }[])[];
  }) => (
    <div>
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
  for (const mock of [harness.alert, harness.dispatch, harness.enqueue]) mock.mockReset();
});

const deploymentId = "deployment";
const threadId = "thr_00000000-0000-4000-8000-000000000001";

async function menu(
  automations: readonly ThreadAutomation[] | undefined,
  earlierCalls = false,
): Promise<HTMLElement> {
  const loaded = new MockHostClient({ latencyMs: 0 });
  clients.push(loaded);
  await loaded.load();
  const snapshot = loaded.getSnapshot();
  const current = createId("thread");
  const history = earlierCalls
    ? {
        voiceThreadId: current,
        taskMarksAvailable: true,
        threadRenameAvailable: true,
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
  return draw(loaded, { ...snapshot, threadAutomations, ...history }, threadId);
}

function draw(loaded: MockHostClient, snapshot: HostSnapshot, id: string): HTMLElement {
  const client = new Proxy(loaded, {
    get: (target, key) => {
      if (key === "getSnapshot") return () => snapshot;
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
        deploymentId={deploymentId}
        hostClient={client}
        maxWidth={260}
        onFind={() => undefined}
        onOpenThread={() => undefined}
        task={null}
        threadId={id}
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
    const container = await menu([automation({})], true);
    expect(container.querySelector('button[data-id="find"]')).not.toBeNull();
    for (const id of ["rename", "icon", "done", "automations", "stop"]) {
      expect(container.querySelector(`button[data-id="${id}"]`)).toBeNull();
    }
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

describe("how full the conversation is", () => {
  type Thread = HostSnapshot["threads"][number];
  const measured = { usedTokens: 54_000, windowTokens: 200_000 };

  async function room(
    over: Partial<Thread>,
    commands: readonly string[] = ["compact"],
  ): Promise<{ readonly container: HTMLElement; readonly thread: Thread }> {
    const loaded = new MockHostClient({ latencyMs: 0 });
    clients.push(loaded);
    await loaded.load();
    const snapshot = loaded.getSnapshot();
    const thread = snapshot.threads.find(
      ({ environmentId, harnessInstanceId, status }) =>
        status !== "archived" &&
        snapshot.environments
          .find(({ id }) => id === environmentId)
          ?.harnessCatalogs.some(
            (catalog) =>
              catalog.harnessInstanceId === harnessInstanceId && catalog.status === "ready",
          ),
    )!;
    const container = draw(
      loaded,
      {
        ...snapshot,
        environments: snapshot.environments.map((environment) => ({
          ...environment,
          harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
            catalog.status === "ready"
              ? { ...catalog, commands: commands.map((name) => ({ kind: "command", name })) }
              : catalog,
          ),
        })),
        threads: snapshot.threads.map((held) =>
          held === thread ? { ...held, context: measured, ...over } : held,
        ),
      } as HostSnapshot,
      thread.id,
    );
    return { container, thread };
  }
  const row = (container: HTMLElement, id: string) =>
    container.querySelector<HTMLButtonElement>(`button[data-id="${id}"]`);

  it("stands under the choice that asks the engine to summarize", async () => {
    harness.enqueue.mockResolvedValue();
    const { container, thread } = await room({});
    const compact = row(container, "compact")!;
    expect(compact.textContent).toBe("Compact (Conversation 27% full)");
    await act(async () => compact.click());
    expect(harness.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content: [{ type: "text", text: "/compact" }],
        delivery: "queue",
        threadId: thread.id,
      }),
    );
    expect(harness.alert).not.toHaveBeenCalled();
  });

  it("says so when the request could not be kept", async () => {
    harness.enqueue.mockRejectedValue(new Error("disk full"));
    const { container } = await room({});
    await act(async () => row(container, "compact")!.click());
    expect(harness.alert).toHaveBeenCalledOnce();
  });

  it("is only told where the engine can't summarize when asked", async () => {
    const { container } = await room({}, []);
    expect(row(container, "compact")).toBeNull();
    expect(row(container, "room")!.textContent).toBe("Conversation 27% full");
    expect(row(container, "room")!.disabled).toBe(true);
  });

  it.each([
    ["nothing is measured", { context: null }],
    ["the conversation is archived", { status: "archived" }],
    [
      "the next message goes to another engine",
      {
        nextExecution: {
          harnessInstanceId: "another-engine",
          modelSelection: { modelId: "other", options: {}, providerId: "other" },
        },
      },
    ],
  ])("is left out when %s", async (_case, over) => {
    const { container } = await room(over as unknown as Partial<Thread>);
    expect(row(container, "find")).not.toBeNull();
    expect(row(container, "compact")).toBeNull();
    expect(row(container, "room")).toBeNull();
  });
});
