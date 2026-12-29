// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldThread } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";

vi.mock("../ui/pop-up.js", () => ({ useReportFailure: () => () => () => undefined }));
vi.mock("./thread-link.js", () => ({ copyThreadLink: vi.fn(async () => undefined) }));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AccessibilityInfo: { announceForAccessibility: vi.fn(), setAccessibilityFocus: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  findNodeHandle: () => null,
  Alert: { alert: vi.fn() },
  ActivityIndicator: () => null,
  KeyboardAvoidingView: () => null,
  Modal: () => null,
  StyleSheet: { create: (styles: object) => styles, absoluteFill: {} },
  View: () => null,
  ScrollView: () => null,
  Text: () => null,
  TextInput: () => null,
  Pressable: () => null,
  FlatList: () => null,
}));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => false }));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
  Defs: () => null,
  Ellipse: () => null,
  Line: () => null,
  LinearGradient: () => null,
  Path: () => null,
  Polyline: () => null,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/primitives.js", () => ({
  TypingDots: () => null,
  AppText: () => null,
  Field: () => null,
  Notice: () => null,
  RowGroup: () => null,
  PrimaryButton: () => null,
  SecondaryButton: () => null,
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => undefined,
  useNavigation: () => ({
    navigate: vi.fn(),
    goBack: vi.fn(),
    setOptions: vi.fn(),
    isFocused: () => true,
  }),
}));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null, RowSubtitle: () => null }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ signIn: vi.fn() }),
  useSelectedHostClient: () => null,
  useHostValue: (_client: unknown, _select: unknown, detached: unknown) => detached,
  useMobileState: () => ({ selection: { deploymentId: "test", hostClient: null } }),
}));

import { Alert } from "react-native";
import { setTaskDone } from "./task-row.js";

const clients: MockHostClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
  vi.mocked(Alert.alert).mockReset();
  vi.restoreAllMocks();
});

async function runningTaskClient() {
  const client = new MockHostClient({ latencyMs: 0, automations: "absent" });
  clients.push(client);
  await client.load();
  const thread = client.getSnapshot().threads.find(
    ({ listed, pendingRequests, status, work }) =>
      listed &&
      status === "running" &&
      // Nothing else would be lost, so once the run ends there is nothing left to ask.
      pendingRequests === 0 &&
      !(work.tasks.working || work.tasks.needsYou || work.tasks.stalled),
  );
  if (!thread) throw new Error("No listed running task in mock");
  return { client, thread };
}

describe("confirming Mark Done on a phone alert after the task's work changes", () => {
  it("marks the task Done once its running work finishes while the alert is open", async () => {
    const alert = vi.mocked(Alert.alert);
    const { client, thread } = await runningTaskClient();
    const done = vi.spyOn(client, "setTaskDone");
    const advance = vi.fn();

    setTaskDone(client, thread.id, true, advance);
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    const buttons = alert.mock.calls[0]![2]!;
    expect(done).not.toHaveBeenCalled();

    await client.stopRun(thread.id);
    expect(heldThread(client.getSnapshot(), thread.id)?.status).toBe("idle");

    buttons.find(({ text }) => text === "Mark Done")!.onPress!();

    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(thread.id, true));
    await vi.waitFor(() =>
      expect(heldThread(client.getSnapshot(), thread.id)?.doneAt).not.toBeNull(),
    );
    expect(alert).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("asks anew instead of acting on an outdated alert when other work would now be lost", async () => {
    const alert = vi.mocked(Alert.alert);
    const { client, thread } = await runningTaskClient();
    const done = vi.spyOn(client, "setTaskDone");

    setTaskDone(client, thread.id, true);
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    expect(alert.mock.calls[0]![1]).not.toMatch(/queued|waiting/iu);
    const firstButtons = alert.mock.calls[0]![2]!;

    await client.dispatch({
      type: "thread.sendMessage",
      threadId: thread.id,
      delivery: "queue",
      content: [{ type: "text", text: "Follow up after this" }],
      idempotencyKey: "queued-while-alert-open",
    });
    await client.stopRun(thread.id);
    expect(heldThread(client.getSnapshot(), thread.id)?.status).toBe("idle");

    firstButtons.find(({ text }) => text === "Mark Done")!.onPress!();

    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
    expect(done).not.toHaveBeenCalled();
    expect(alert.mock.calls[1]![1]).toMatch(/cancel.*(?:queued|waiting) message/iu);

    const secondButtons = alert.mock.calls[1]![2]!;
    secondButtons.find(({ text }) => text === "Mark Done")!.onPress!();

    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(thread.id, true));
  });

  it("starts nothing after Keep or dismissing the alert", async () => {
    const alert = vi.mocked(Alert.alert);
    const { client, thread } = await runningTaskClient();
    const done = vi.spyOn(client, "setTaskDone");

    setTaskDone(client, thread.id, true);
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    const [, , firstButtons] = alert.mock.calls[0]!;
    firstButtons!.find(({ style }) => style === "cancel")!.onPress!();

    setTaskDone(client, thread.id, true);
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
    const [, , secondButtons, secondOptions] = alert.mock.calls[1]!;
    await client.stopRun(thread.id);
    secondOptions!.onDismiss!();
    // Even if a retained confirm callback ran after dismissal, nothing starts again.
    secondButtons!.find(({ text }) => text === "Mark Done")!.onPress!();

    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(2);
    expect(heldThread(client.getSnapshot(), thread.id)?.doneAt).toBeNull();
  });
});
