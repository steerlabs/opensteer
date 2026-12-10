// @vitest-environment happy-dom
import { act, useEffect, useLayoutEffect, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  heldThread,
  markColorPaint,
  taskAfter,
  taskList,
  taskMark,
  taskRowLabel,
  taskUnderWay,
  type TaskRow,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { iconNames } from "@opensteer/core";
import { color } from "../theme.js";

/* Interaction failures: identity disappears behind state; unread replaces state;
 * Done hides a failure; a mark-only update is memoized away; default/search/edit
 * errors are inaccessible; targets shrink. */
const harness = vi.hoisted(() => ({
  reducedMotion: false,
  client: null as MockHostClient | null,
  navigate: vi.fn(),
  goBack: vi.fn(),
  dismissModal: null as (() => void) | null,
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type Children = { readonly children?: ReactNode };
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AccessibilityInfo: { announceForAccessibility: vi.fn(), setAccessibilityFocus: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  findNodeHandle: (node: HTMLElement | null) => (node?.isConnected ? 1 : null),
  Alert: { alert: vi.fn() },
  ActivityIndicator: () => <i data-spinner />,
  KeyboardAvoidingView: ({ children }: Children) => <div>{children}</div>,
  Modal: (props: Children & { readonly visible?: boolean; readonly onDismiss?: () => void }) => {
    useEffect(() => {
      harness.dismissModal = props.visible === false ? () => props.onDismiss?.() : null;
      return () => {
        harness.dismissModal = null;
      };
    }, [props.visible, props.onDismiss]);
    return (
      <div role="dialog" data-modal-visible={props.visible !== false}>
        {props.children}
      </div>
    );
  },
  StyleSheet: { create: (styles: object) => styles, absoluteFill: {} },
  View: (
    props: Children & {
      readonly ref?: Ref<HTMLDivElement>;
      readonly accessibilityElementsHidden?: boolean;
      readonly style?: unknown;
      readonly onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
    },
  ) => {
    useLayoutEffect(() => {
      props.onLayout?.({ nativeEvent: { layout: { width: 350 } } });
    }, []);
    return (
      <div
        ref={props.ref}
        aria-hidden={props.accessibilityElementsHidden}
        data-style={JSON.stringify(props.style)}
      >
        {props.children}
      </div>
    );
  },
  ScrollView: ({ children }: Children) => <div>{children}</div>,
  Text: ({ children }: Children) => <span>{children}</span>,
  Pressable: (props: {
    readonly children?: ReactNode;
    readonly ref?: Ref<HTMLButtonElement>;
    readonly accessibilityLabel?: string;
    readonly accessibilityRole?: string;
    readonly accessibilityState?: { checked?: boolean; disabled?: boolean };
    readonly disabled?: boolean;
    readonly onPress?: () => void;
    readonly onPressIn?: () => void;
    readonly style?: unknown;
  }) => (
    <button
      ref={props.ref}
      aria-label={props.accessibilityLabel}
      role={props.accessibilityRole === "radio" ? "radio" : undefined}
      aria-checked={props.accessibilityState?.checked}
      disabled={props.disabled}
      onClick={props.onPress}
      onPointerDown={props.onPressIn}
      data-style={JSON.stringify(
        typeof props.style === "function" ? props.style({ pressed: false }) : props.style,
      )}
    >
      {props.children}
    </button>
  ),
  FlatList: (props: {
    readonly data: readonly unknown[];
    readonly renderItem: (info: { item: unknown }) => ReactNode;
    readonly ListEmptyComponent?: ReactNode;
  }) => (
    <div>
      {props.data.length === 0
        ? props.ListEmptyComponent
        : props.data.map((item, i) => <div key={i}>{props.renderItem({ item })}</div>)}
    </div>
  ),
}));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => harness.reducedMotion }));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (
    props: Children & {
      actions: readonly { id: string; title: string }[];
      onPressAction: (event: { nativeEvent: { event: string } }) => void;
    },
  ) => (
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
vi.mock("react-native-svg", async () => {
  const { createElement } = await import("react");
  const element = (tag: string) => (props: object) => createElement(tag, props);
  return {
    default: element("svg"),
    Circle: element("circle"),
    Defs: element("defs"),
    Ellipse: element("ellipse"),
    Line: element("line"),
    LinearGradient: element("linearGradient"),
    Path: element("path"),
    Polyline: element("polyline"),
    Rect: element("rect"),
    Stop: element("stop"),
  };
});
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: Children & { style?: unknown }) => (
    <span data-style={JSON.stringify(props.style)}>{props.children}</span>
  ),
  Field: (props: {
    label: string;
    input: { value: string; onChangeText: (value: string) => void };
  }) => (
    <input
      aria-label={props.label}
      value={props.input.value}
      onChange={(event) => props.input.onChangeText(event.currentTarget.value)}
    />
  ),
  Notice: (props: { title: string; detail: string }) => (
    <p>
      {props.title}
      {props.detail}
    </p>
  ),
  RowGroup: ({ children }: Children) => <div>{children}</div>,
  PrimaryButton: (props: { label: string; onPress: () => void; disabled?: boolean }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
  SecondaryButton: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
  useNavigation: () => ({
    navigate: harness.navigate,
    goBack: harness.goBack,
    setOptions: vi.fn(),
    isFocused: () => true,
  }),
}));
vi.mock("../ui/action-line.js", () => ({ RowSubtitle: () => null }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ signIn: vi.fn() }),
  useSelectedHostClient: () => null,
  useHostValue: (_client: unknown, _select: unknown, detached: unknown) => detached,
  useMobileState: () => ({ selection: { deploymentId: "test", hostClient: harness.client } }),
}));
import { setTaskDone, TaskRowState, TaskRowView } from "./task-row.js";
import { TaskMark } from "../ui/task-mark.js";
import { IconChoices } from "../ui/mark-choices.js";

let root: Root | null = null;
let container: HTMLDivElement;
const clients: MockHostClient[] = [];
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  for (const client of clients.splice(0)) client.dispose();
  harness.reducedMotion = false;
  harness.dismissModal = null;
});
function render(content: ReactNode) {
  if (root === null) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => root!.render(content));
  return container;
}
function button(label: string) {
  const target = [...container.querySelectorAll("button")].find(
    (node) => node.getAttribute("aria-label") === label || node.textContent === label,
  );
  if (!target) throw new Error(`No button ${label}`);
  return target;
}
function row(): TaskRow {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  return {
    ...taskList(client.getSnapshot()).working[0]!,
    title: "Tokyo flights",
    icon: "plane",
    color: "teal",
  };
}

it("keeps subject, state, unread, time, quiet styling and long-press actions independent", async () => {
  const original = row();
  const open = vi.fn();
  const move = vi.fn();
  const draw = (
    tone: TaskRow["tone"],
    unread: boolean,
    shelf: "open" | "done" = "open",
    quiet = false,
  ) =>
    render(
      <TaskRowView
        hostClient={null}
        live
        row={{
          ...original,
          tone,
          unread,
          done: shelf === "done",
          stopped: tone !== "working",
          quiet,
        }}
        shelf={shelf}
        time="2:14 PM"
        selected={false}
        onOpen={open}
        onSetDone={move}
      />,
    );
  for (const tone of ["needs-you", "working", "waiting", "failed", "finished"] as const) {
    const view = draw(tone, true);
    expect(view.querySelector("svg")?.getAttribute("color")).toBe(markColorPaint.teal.glyph);
    expect(view.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(view.querySelector('[data-style*="backgroundColor"]')).not.toBeNull();
    expect(view.querySelector('button[aria-label*="Tokyo flights"]')).not.toBeNull();
    expect(view.textContent).toContain(
      tone === "needs-you"
        ? "Needs you"
        : tone === "failed"
          ? "Couldn't finish"
          : tone === "waiting"
            ? "Waiting"
            : tone === "finished"
              ? "2:14 PM"
              : "Tokyo flights",
    );
    expect(view.querySelector("[data-spinner]") !== null).toBe(tone === "working");
  }
  // A seen, finished task with no time to show keeps no state column beside its title.
  const state = (unread: boolean) =>
    render(
      <TaskRowState
        live
        row={{ ...original, tone: "finished", unread }}
        shelf="open"
        time={null}
      />,
    ).childElementCount;
  expect(state(false)).toBe(0);
  expect(state(true)).toBe(1);
  // An unsent reply sits beside what the row says; it never takes Needs you's place.
  const penned = render(
    <TaskRowState live drafted row={{ ...original, tone: "needs-you" }} shelf="open" time={null} />,
  );
  expect(penned.textContent).toContain("Needs you");
  expect(penned.querySelector('[data-symbol="pencil"]')).not.toBeNull();
  // The mark and title step back exactly when the task list calls the row quiet.
  const markQuiet = () =>
    container.querySelector("svg")!.parentElement!.dataset.style!.includes('"opacity":0.6');
  const titleColor = () =>
    container.querySelector('[data-style*="color"]')!.getAttribute("data-style");
  draw("finished", false, "open", false);
  const brightTitle = titleColor();
  expect(markQuiet()).toBe(false);
  draw("finished", false, "open", true);
  expect(markQuiet()).toBe(true);
  expect(titleColor()).not.toBe(brightTitle);
  draw("failed", true, "done");
  expect(container.textContent).toContain("Couldn't finish");
  expect(
    container.querySelector('[data-style*="minHeight"]')?.getAttribute("data-style"),
  ).toContain('"minHeight":48');
  await act(async () => button("Reopen").click());
  expect(move).toHaveBeenCalledWith(expect.objectContaining({ title: "Tokyo flights" }), false);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[aria-label*="Tokyo flights"]')?.click(),
  );
  expect(open).toHaveBeenCalledWith(original.threadId);
  draw("finished", false);
  await act(async () => button("Mark Done").click());
  expect(move).toHaveBeenLastCalledWith(expect.objectContaining({ tone: "finished" }), true);
});

it("warms on press-in and keeps the menu row mounted when the measured list resizes", () => {
  const task = { ...row(), canBeDone: true };
  const onOpen = vi.fn();
  const onPressIn = vi.fn();
  const onSetDone = vi.fn();
  const draw = (width: number) =>
    render(
      <TaskRowView
        hostClient={null}
        live
        onOpen={onOpen}
        onPressIn={onPressIn}
        onSetDone={onSetDone}
        row={task}
        rowWidth={width}
        selected={false}
        shelf="open"
        time={null}
      />,
    );
  draw(320);
  const pressable = button(taskRowLabel(task));
  expect(pressable.dataset.style).toContain('"width":320');
  act(() => {
    pressable.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(onPressIn).toHaveBeenCalledExactlyOnceWith(task.threadId);
  expect(onOpen).not.toHaveBeenCalled();
  draw(420);
  expect(button(taskRowLabel(task))).toBe(pressable);
  expect(pressable.dataset.style).toContain('"width":420');
  act(() => pressable.click());
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(task.threadId);
});

it("gives the title the width under an amber ask: the attention mark stands for Needs you, and is still said", () => {
  const original = { ...row(), tone: "needs-you" as const, unread: false };
  const draw = (ask: string | null) =>
    render(
      <TaskRowView
        hostClient={null}
        live
        ask={ask}
        onOpen={vi.fn()}
        onSetDone={vi.fn()}
        row={original}
        selected={false}
        shelf="open"
        time={null}
      />,
    );
  const asked = draw("Pick a room: King $212 or Twin $189?");
  expect(asked.textContent).toContain("Pick a room");
  expect(asked.textContent).not.toContain("Needs you");
  expect(asked.querySelector('[data-symbol="exclamationmark.circle"]')).not.toBeNull();
  expect(button(taskRowLabel(original)).getAttribute("aria-label")).toMatch(/needs you/u);
  // Without the ask under its title, the row says it in words, as Done and search draw it.
  const plain = draw(null);
  expect(plain.textContent).toContain("Needs you");
  expect(plain.querySelector('[data-symbol="exclamationmark.circle"]')).toBeNull();
});

it("shows delegated work and its count in the task row", () => {
  const client = new MockHostClient({ latencyMs: 0, taskWork: "seeded" });
  clients.push(client);
  const work = taskList(client.getSnapshot()).working.find(
    ({ title }) => title === "Plan the launch",
  )!;
  const view = render(
    <TaskRowView
      hostClient={null}
      live
      row={work}
      shelf="open"
      time={null}
      selected={false}
      onOpen={vi.fn()}
      onSetDone={vi.fn()}
    />,
  );
  expect(view.querySelector('button[aria-label*="Waiting on 2 tasks"]')).not.toBeNull();
  expect(view.textContent).toContain("Waiting on 2 tasks");
  expect(view.querySelector('[data-symbol="person.2"]')?.parentElement?.textContent).toContain("2");
});

it("repaints a memoized row on icon/color-only arrival and leaves unnamed or colourless marks on a neutral tile", () => {
  const original = row();
  const open = vi.fn();
  const move = vi.fn();
  const draw = (value: TaskRow) =>
    render(
      <TaskRowView
        hostClient={null}
        live
        row={value}
        shelf="open"
        time={null}
        selected={false}
        onOpen={open}
        onSetDone={move}
      />,
    );
  draw(original);
  const art = container.querySelector("svg")!.innerHTML;
  draw({ ...original, icon: "hotel", color: "magenta" });
  expect(container.querySelector("svg")!.innerHTML).not.toBe(art);
  expect(container.querySelector("svg")!.getAttribute("color")).toBe(markColorPaint.magenta.glyph);
  expect(container.querySelector("svg")!.parentElement!.dataset.style).toContain(
    markColorPaint.magenta.wash,
  );
  const tile = () => container.firstElementChild!.getAttribute("data-style");
  render(<TaskMark mark={taskMark({ icon: "plane", color: null })} />);
  expect(container.querySelector("svg")!.getAttribute("color")).toBe(color.muted);
  expect(tile()).toContain(color.surfaceRaised);
  render(<TaskMark mark={taskMark({ icon: null, color: "blue" })} />);
  expect(container.querySelector("svg")).not.toBeNull();
  expect(tile()).toContain(markColorPaint.blue.wash);
  render(<TaskMark mark={{ icon: null, color: null }} />);
  expect(container.querySelector("svg")).not.toBeNull();
  harness.reducedMotion = true;
  draw({ ...original, tone: "working" });
  expect(container.querySelector("[data-spinner]")).toBeNull();
  expect(container.querySelector('[data-symbol="circle.dotted"]')).not.toBeNull();
});

it("offers all 130 searchable icons with accessible selected states and a distinct default", async () => {
  const choose = vi.fn();
  render(<IconChoices task color="blue" value="plane" onChange={choose} />);
  expect(container.querySelectorAll('button[role="radio"]').length).toBe(iconNames.length + 1);
  expect(button("Plane").getAttribute("aria-checked")).toBe("true");
  await act(async () => button("Use default").click());
  expect(choose).toHaveBeenCalledWith(null);
  const input = container.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "plane");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.querySelectorAll('button[role="radio"]').length).toBe(2);
  await act(async () => button("Plane").click());
  expect(choose).toHaveBeenLastCalledWith("plane");
});

it("hears the task after the one marked Done once the Host agrees, and nothing on Reopen", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const list = taskList(client.getSnapshot());
  const doneAt = (threadId: string) => heldThread(client.getSnapshot(), threadId)?.doneAt;
  const row = [...list.working, ...list.ready].find(
    (item) => item.canBeDone && !taskUnderWay(heldThread(client.getSnapshot(), item.threadId)!),
  )!;
  const advance = vi.fn();
  setTaskDone(client, row.threadId, true, advance);
  expect(advance).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(advance).toHaveBeenCalled(), {
    timeout: 2_000,
    interval: 10,
  });
  expect(advance).toHaveBeenCalledExactlyOnceWith(taskAfter(list, row.threadId));
  expect(doneAt(row.threadId)).not.toBeNull();

  setTaskDone(client, row.threadId, false, advance);
  await vi.waitFor(() => expect(doneAt(row.threadId), "the task never reopened").toBeNull(), {
    timeout: 2_000,
    interval: 10,
  });
  expect(advance).toHaveBeenCalledOnce();
  client.dispose();
});

it("adds a phone interface's items after the row's own Done or Reopen, and holds a menu for them alone", async () => {
  const archive = vi.fn();
  const pin = vi.fn();
  const items = [
    { title: "Archive", icon: "archivebox" as const, destructive: true, onPress: archive },
    { title: "Pin", onPress: pin },
  ];
  const draw = (canBeDone: boolean) =>
    render(
      <TaskRowView
        hostClient={null}
        live
        menu={items}
        onOpen={vi.fn()}
        onSetDone={vi.fn()}
        row={{ ...row(), canBeDone, tone: "finished" }}
        rowWidth={320}
        selected={false}
        shelf="open"
        time={null}
      />,
    );
  const titles = () =>
    [...container.querySelectorAll("button")]
      .map((node) => node.textContent ?? "")
      .filter((text) => ["Mark Done", "Archive", "Pin"].includes(text));
  draw(true);
  expect(titles()).toEqual(["Mark Done", "Archive", "Pin"]);
  await act(async () => button("Archive").click());
  expect(archive).toHaveBeenCalledOnce();
  draw(false);
  expect(titles()).toEqual(["Archive", "Pin"]);
  await act(async () => button("Pin").click());
  expect(pin).toHaveBeenCalledOnce();
});
