// @vitest-environment happy-dom
import { taskList, taskOriginLabels, type TaskRow } from "@opensteer/client/host";
import {
  MockHostClient,
  mockAgentOperationRequestId,
  mockAgentWorkAgents,
  mockConnectedAgents,
} from "@opensteer/client/mock";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => <span>Spinner</span>,
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  Platform: { OS: "ios", Version: "26", select: (options: { ios?: unknown }) => options.ios },
  PixelRatio: { get: () => 2, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1, flatten: (s: unknown) => s },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 390 }),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children?: ReactNode }) => <div>{props.children}</div> },
  LayoutAnimationConfig: (props: { children?: ReactNode }) => props.children,
  useReducedMotion: () => true,
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy" },
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: { children?: ReactNode }) => props.children,
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  StatusDot: () => null,
}));
vi.mock("../ui/pop-up.js", () => ({ useReportFailure: () => () => undefined }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/mark-picker.js", () => ({ TaskIconPicker: () => null }));
vi.mock("../threads/thread-link.js", () => ({ copyThreadLink: async () => undefined }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => <i data-mark="task" /> }));
vi.mock("./external-agent-mark.js", () => ({
  ExternalAgentMark: (props: { providerId: string | null; initial?: string }) => (
    <i data-mark={props.providerId ?? props.initial} />
  ),
}));
vi.mock("../thread/task-status.js", () => ({ taskHeading: () => null }));

const { TaskRowView } = await import("../threads/task-row.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
const hosts: MockHostClient[] = [];
afterEach(() => {
  act(() => root?.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  document.body.replaceChildren();
});

function host(agentWork: boolean) {
  const client = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  });
  if (agentWork) client.mockAgentWork();
  hosts.push(client);
  return client;
}
const rowsOf = (client: MockHostClient): TaskRow[] => {
  const list = taskList(client.getSnapshot());
  return [...list.open, ...list.done];
};
const agentNames = ["Claude", "Grok", "AgentPay", "ChatGPT", "Shop helper"];

/*
 * A connected agent is its own entity: it has one view of its own, reached from Agents, and is
 * never a task. What can go wrong: its ask or its work shows as a row in Tasks or the drawer, or a
 * task it started wears its mark and opens its view instead of the task.
 */
describe("connected agents and the task list, on the phone", () => {
  it("lists no agent, its work or its ask among the tasks", () => {
    const quiet = host(false);
    const busy = host(true);
    expect(
      busy
        .getSnapshot()
        .waitingRequests.some(({ request }) => request.id === mockAgentOperationRequestId),
    ).toBe(true);
    const rows = rowsOf(busy);
    // The same tasks as a Home where no agent works, row for row.
    expect(rows.map(({ title }) => title).sort()).toEqual(
      rowsOf(quiet)
        .map(({ title }) => title)
        .sort(),
    );
    for (const row of rows) {
      expect(busy.getSnapshot().threads.some(({ id }) => id === row.threadId)).toBe(true);
      expect(agentNames.some((name) => row.title.includes(name))).toBe(false);
    }
  });

  it("lists a task an agent started as a task, saying who started it", async () => {
    const client = host(true);
    const threadId = client.mockStartedTask(mockAgentWorkAgents.working, "Summarize my notes");
    const row = rowsOf(client).find((candidate) => candidate.threadId === threadId)!;
    expect(row).toBeDefined();
    expect(row.originConnectionId).toBe(mockAgentWorkAgents.working);
    const origins = taskOriginLabels(mockConnectedAgents("seeded").connections, new Set());
    const onOpen = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <TaskRowView
          hostClient={client}
          live
          onOpen={onOpen}
          onSetDone={() => undefined}
          origin={origins.get(row.originConnectionId ?? "")}
          row={row}
          selected={false}
          shelf="open"
          time={null}
        />,
      ),
    );
    // The task's own mark, never the agent's; the agent only in who started it.
    expect(container.querySelector('[data-mark="task"]')).not.toBeNull();
    expect(container.querySelector('[data-mark="anthropic"]')).toBeNull();
    expect(container.textContent).toContain("Summarize my notes");
    expect(container.textContent).toContain("Claude");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Summarize my notes"))!
        .click(),
    );
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(threadId);
  });
});
