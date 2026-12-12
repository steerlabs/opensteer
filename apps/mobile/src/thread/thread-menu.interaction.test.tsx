// @vitest-environment happy-dom

import type { HostClient, ThreadAutomation } from "@opensteer/client/host";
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
 */

const harness = vi.hoisted(() => ({ dispatch: vi.fn() }));

vi.mock("react-native", () => ({
  AccessibilityInfo: { setAccessibilityFocus: vi.fn() },
  Alert: { alert: vi.fn() },
  findNodeHandle: () => null,
  Platform: { OS: "ios" },
  StyleSheet: { create: <T,>(styles: T) => styles },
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
      readonly id: string;
      readonly label: string;
      readonly onPress: () => void;
    }[])[];
  }) => (
    <div>
      {props.children}
      {props.options.flat().map((option) => (
        <button data-id={option.id} key={option.id} onClick={option.onPress}>
          {option.label}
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
  harness.dispatch.mockReset();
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
  const client = new Proxy(loaded, {
    get: (target, key) => {
      if (key === "getSnapshot") return () => ({ ...snapshot, threadAutomations, ...history });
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
