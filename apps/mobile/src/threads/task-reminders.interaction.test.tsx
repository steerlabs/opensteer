// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { taskList, type TaskRow } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Children {
  readonly children?: ReactNode;
}

const { appState } = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    appState: {
      currentState: "active",
      addEventListener: (_event: string, listener: (state: string) => void) => {
        listeners.add(listener);
        return { remove: () => listeners.delete(listener) };
      },
      emit(next: string) {
        this.currentState = next;
        for (const listener of listeners) listener(next);
      },
    },
  };
});

vi.mock("expo-haptics", () => ({
  selectionAsync: async () => undefined,
  notificationAsync: async () => undefined,
  NotificationFeedbackType: { Warning: "warning", Error: "error" },
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: Children) => <div>{children}</div> },
  useReducedMotion: () => false,
}));
vi.mock("../ui/pop-up.js", () => ({ useReportFailure: () => () => () => undefined }));
vi.mock("../ui/mark-picker.js", () => ({ TaskIconPicker: () => null }));
vi.mock("../ui/client-feedback.js", () => ({
  screenAction: () => undefined,
  useScreenAction: () => ({ line: null }),
}));
vi.mock("../voice/workspace-items.js", () => ({ useWorkspaceRow: () => undefined }));
vi.mock("./thread-link.js", () => ({ copyThreadLink: async () => undefined }));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/task-mark.js", () => ({
  ContactAvatar: () => <span />,
  TaskMark: () => <span />,
}));
vi.mock("../ui/primitives.js", () => ({
  TypingDots: () => <i />,
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../ui/action-line.js", () => ({
  ActionLine: (props: { readonly line: { readonly text: string } }) => (
    <p data-action-line>{props.line.text}</p>
  ),
  RowSubtitle: () => null,
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: (props: {
    readonly open?: boolean;
    readonly title: string;
    readonly children?: ReactNode;
  }) =>
    props.open ? (
      <div aria-label={props.title} role="dialog">
        <h2>{props.title}</h2>
        {props.children}
      </div>
    ) : null,
}));
vi.mock("../ui/platform-menu.js", () => ({
  MenuView: (props: {
    readonly actions: readonly { readonly id: string; readonly title: string }[];
    readonly children?: ReactNode;
    readonly onPressAction: (event: { readonly nativeEvent: { readonly event: string } }) => void;
  }) => (
    <div>
      {props.children}
      {props.actions.map(({ id, title }) => (
        <button key={id} onClick={() => props.onPressAction({ nativeEvent: { event: id } })}>
          {title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useSelectedHostClient: () => null,
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(), setAccessibilityFocus: vi.fn() },
  ActivityIndicator: () => <span />,
  Alert: { alert: vi.fn() },
  AppState: appState,
  Platform: { OS: "ios", select: (v: { ios?: unknown }) => v.ios },
  StyleSheet: {
    create: <T extends Record<string, unknown>>(s: T) => s,
    hairlineWidth: 1,
  },
  findNodeHandle: () => 1,
  View: ({ children }: Children) => <div>{children}</div>,
  TextInput: (props: {
    readonly value?: string;
    readonly onChangeText?: (text: string) => void;
    readonly accessibilityLabel?: string;
    readonly placeholder?: string;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      placeholder={props.placeholder}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
    />
  ),
  Pressable: (props: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress} type="button">
      {props.children}
    </button>
  ),
}));

import { TaskRowView } from "./task-row.js";

const previousTz = process.env.TZ;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
const clients: MockHostClient[] = [];

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  for (const client of clients.splice(0)) client.dispose();
  vi.useRealTimers();
  appState.currentState = "active";
  if (previousTz === undefined) delete process.env.TZ;
  else process.env.TZ = previousTz;
});

function setZone(timeZone: string) {
  process.env.TZ = timeZone;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function renderTaskRow() {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  const dispatched: Array<{ readonly threadId: string; readonly until: string | null }> = [];
  const originalDispatch = client.dispatch.bind(client);
  client.dispatch = ((command: unknown) => {
    if (
      typeof command === "object" &&
      command !== null &&
      "type" in command &&
      command.type === "thread.reminder" &&
      "threadId" in command &&
      "until" in command
    ) {
      dispatched.push({
        threadId: String(command.threadId),
        until: command.until === null ? null : String(command.until),
      });
    }
    return originalDispatch(command as never);
  }) as typeof client.dispatch;

  const open = taskList(client.getSnapshot()).open.find(
    (item) => !item.done && !item.chat && !item.snoozedUntil,
  )!;
  const row: TaskRow = { ...open, title: "Flight check-in" };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <TaskRowView
        hostClient={client}
        live
        onOpen={() => undefined}
        onSetDone={() => undefined}
        row={row}
        rowWidth={320}
        selected={false}
        shelf="open"
        time={null}
      />,
    );
  });

  return { row, dispatched, container };
}

function sheet(rootEl: HTMLElement): HTMLElement {
  const dialog = rootEl.querySelector<HTMLElement>('[role="dialog"][aria-label="Remind me"]');
  if (!dialog) throw new Error("Remind me sheet not open");
  return dialog;
}

function buttonWith(scope: HTMLElement, predicate: (text: string) => boolean): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
    predicate(btn.textContent?.trim() ?? ""),
  );
  if (!found) throw new Error("Expected matching button");
  return found;
}

describe("mobile TaskRowView reminders across time zone travel", () => {
  it("prevents silent +3h shift on NY -> LA flight, shows visible zone, and offers recovery", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z")); // 8:00 AM EST

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());

    expect(sheet(container).textContent).toContain("America/New_York");
    expect(sheet(container).textContent).toContain("EST");

    const input = sheet(container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    act(() => setInputValue(input, "2027-01-12 09:00"));

    // Fly NY -> LA before pressing Set custom reminder.
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z")); // 5:30 AM PST
    act(() => buttonWith(sheet(container), (t) => t === "Set custom reminder").click());

    expect(dispatched).toEqual([]);
    expect(sheet(container).textContent).toContain("America/Los_Angeles");
    expect(sheet(container).textContent).toContain("PST");

    const keepButton = buttonWith(
      sheet(container),
      (t) => t.includes("Keep original") && t.includes("6:00 AM"),
    );
    act(() => keepButton.click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-01-12T14:00:00.000Z" }]);
  });

  it("allows explicit confirmation in arrival zone (NY -> LA)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z"));

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());

    const input = sheet(container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    act(() => setInputValue(input, "2027-01-12 09:00"));

    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z"));
    act(() => buttonWith(sheet(container), (t) => t === "Set custom reminder").click());
    expect(dispatched).toEqual([]);

    const useArrival = buttonWith(
      sheet(container),
      (t) => t.startsWith("Use ") && t.includes("9:00 AM"),
    );
    act(() => useArrival.click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-01-12T17:00:00.000Z" }]);
  });

  it("does not falsely reject a future time on LA -> NY flight and preserves the original instant", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T17:00:00.000Z")); // 9:00 AM PST

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());

    const input = sheet(container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    act(() => setInputValue(input, "2027-01-12 13:00")); // 1:00 PM PST = 21:00Z

    // Fly LA -> NY, arrive at 2:30 PM EST (19:30Z).
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T19:30:00.000Z"));
    act(() => buttonWith(sheet(container), (t) => t === "Set custom reminder").click());

    expect(dispatched).toEqual([]);
    expect(sheet(container).textContent).not.toContain("Choose a time that is still to come.");
    const keepButton = buttonWith(
      sheet(container),
      (t) => t.includes("Keep original") && t.includes("4:00 PM"),
    );
    act(() => keepButton.click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-01-12T21:00:00.000Z" }]);
  });

  it("recomputes preset labels and choices on app resume and guards stale taps across flights", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T15:00:00.000Z")); // 10:00 AM EST

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());

    // Without resume yet, tapping stale "Tomorrow · 9:00 AM" after flying NY -> LA must NOT dispatch 14:00Z.
    setZone("America/Los_Angeles");
    act(() => buttonWith(sheet(container), (t) => t.startsWith("Tomorrow · ")).click());
    expect(dispatched).toEqual([]);
    expect(sheet(container).textContent).toContain("America/Los_Angeles");

    // Refreshed preset now agrees in LA (9:00 AM PST = 17:00Z).
    act(() => buttonWith(sheet(container), (t) => t.startsWith("Tomorrow · ")).click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-01-13T17:00:00.000Z" }]);
  });

  it("refreshes preset choices automatically when returning from background after LA -> NY flight", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T17:00:00.000Z")); // 9:00 AM PST

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());
    expect(buttonWith(sheet(container), (t) => t.startsWith("In 1 hour · ")).textContent).toContain(
      "10:00 AM",
    );

    // App backgrounds, user flies LA -> NY, app returns active.
    act(() => appState.emit("background"));
    setZone("America/New_York");
    act(() => appState.emit("active"));

    expect(buttonWith(sheet(container), (t) => t.startsWith("In 1 hour · ")).textContent).toContain(
      "1:00 PM",
    );
    act(() => buttonWith(sheet(container), (t) => t.startsWith("Tomorrow · ")).click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-01-13T14:00:00.000Z" }]);
  });

  it("submits custom times directly when zone is unchanged, handles DST, and still rejects past times", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-03-13T18:00:00.000Z")); // 1:00 PM EST

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());

    const input = sheet(container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    // Past time rejected.
    act(() => setInputValue(input, "2027-03-13 12:00"));
    act(() => buttonWith(sheet(container), (t) => t === "Set custom reminder").click());
    expect(dispatched).toEqual([]);
    expect(sheet(container).textContent).toContain("Choose a time that is still to come.");

    // Future time after spring-forward DST (EDT, UTC-4) submits directly.
    act(() => setInputValue(input, "2027-03-15 09:00"));
    expect(sheet(container).textContent).toContain("EDT");
    act(() => buttonWith(sheet(container), (t) => t === "Set custom reminder").click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-03-15T13:00:00.000Z" }]);
  });

  it("keeps the shown departure zone across multiple keystrokes typed from blank before redraw (NY -> LA)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z")); // 8:00 AM EST

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());

    // Fly NY -> LA before redraw; sheet still displays America/New_York (EST).
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z")); // 5:30 AM PST

    const input = sheet(container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    // Keystroke 1 (incomplete) triggers a render in LA; keystroke 2 finishes the time.
    act(() => setInputValue(input, "2027-01-12 09:0"));
    act(() => setInputValue(input, "2027-01-12 09:00"));

    act(() => buttonWith(sheet(container), (t) => t === "Set custom reminder").click());
    expect(dispatched).toEqual([]);

    const keepButton = buttonWith(
      sheet(container),
      (t) => t.includes("Keep original") && t.includes("6:00 AM"),
    );
    act(() => keepButton.click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-01-12T14:00:00.000Z" }]);
  });

  it("keeps the shown departure zone when nudging before redraw in both NY -> LA and LA -> NY directions", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z"));

    const west = renderTaskRow();
    act(() => buttonWith(west.container, (t) => t === "Remind me…").click());
    const westInput = sheet(west.container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    act(() => setInputValue(westInput, "2027-01-12 09:00"));

    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z"));
    act(() => setInputValue(westInput, "2027-01-12 09:15"));
    act(() => setInputValue(westInput, "2027-01-12 09:20"));
    act(() => buttonWith(sheet(west.container), (t) => t === "Set custom reminder").click());
    expect(west.dispatched).toEqual([]);
    act(() =>
      buttonWith(
        sheet(west.container),
        (t) => t.includes("Keep original") && t.includes("6:20 AM"),
      ).click(),
    );
    expect(west.dispatched).toEqual([
      { threadId: west.row.threadId, until: "2027-01-12T14:20:00.000Z" },
    ]);

    // Reverse direction: LA -> NY with pre-redraw nudge + second keystroke.
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T17:00:00.000Z"));
    act(() => buttonWith(west.container, (t) => t === "Remind me…").click());
    const eastInput = sheet(west.container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    act(() => setInputValue(eastInput, "2027-01-12 13:00"));

    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T19:30:00.000Z"));
    act(() => setInputValue(eastInput, "2027-01-12 13:15"));
    act(() => setInputValue(eastInput, "2027-01-12 13:20"));
    act(() => buttonWith(sheet(west.container), (t) => t === "Set custom reminder").click());
    expect(west.dispatched).toHaveLength(1);
    expect(sheet(west.container).textContent).not.toContain("Choose a time that is still to come.");
    act(() =>
      buttonWith(
        sheet(west.container),
        (t) => t.includes("Keep original") && t.includes("4:20 PM"),
      ).click(),
    );
    expect(west.dispatched[1]).toEqual({
      threadId: west.row.threadId,
      until: "2027-01-12T21:20:00.000Z",
    });
  });

  it("adopts arrival zone without conflict when typing into a blank field after foreground resume redraw", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setZone("America/New_York");
    vi.setSystemTime(new Date("2027-01-12T13:00:00.000Z"));

    const { row, dispatched, container } = renderTaskRow();
    act(() => buttonWith(container, (t) => t === "Remind me…").click());

    act(() => appState.emit("background"));
    setZone("America/Los_Angeles");
    vi.setSystemTime(new Date("2027-01-12T13:30:00.000Z"));
    act(() => appState.emit("active"));
    expect(sheet(container).textContent).toContain("America/Los_Angeles");

    const input = sheet(container).querySelector<HTMLInputElement>(
      'input[aria-label="Custom date and time"]',
    )!;
    act(() => setInputValue(input, "2027-01-12 09:00"));
    act(() => buttonWith(sheet(container), (t) => t === "Set custom reminder").click());
    expect(dispatched).toEqual([{ threadId: row.threadId, until: "2027-01-12T17:00:00.000Z" }]);
  });
});
