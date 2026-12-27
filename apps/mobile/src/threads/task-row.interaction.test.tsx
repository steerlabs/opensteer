// @vitest-environment happy-dom
import { act, useEffect, useLayoutEffect, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  heldThread,
  HttpHostClient,
  markColorPaint,
  taskAfter,
  taskList,
  taskMark,
  taskRowLabel,
  taskUnderWay,
  unwrapRpcResult,
  type TaskRow,
} from "@opensteer/client/host";
import { MockHostClient, MockPersonalHost } from "@opensteer/client/mock";
import { harnessUsageLimitFailureCode, iconNames } from "@opensteer/core";
import { color } from "../theme.js";

/* Interaction failures: identity disappears behind state; unread replaces state;
 * Done hides a failure; a mark-only update is memoized away; default/search/edit
 * errors are inaccessible; targets shrink. */
const harness = vi.hoisted(() => ({
  copy: vi.fn(async () => undefined),
  reducedMotion: false,
  client: null as MockHostClient | null,
  navigate: vi.fn(),
  goBack: vi.fn(),
  dismissModal: null as (() => void) | null,
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type Children = { readonly children?: ReactNode };
vi.mock("../ui/pop-up.js", () => ({ useReportFailure: () => () => () => undefined }));
vi.mock("./thread-link.js", () => ({ copyThreadLink: harness.copy }));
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
      readonly testID?: string;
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
        data-testid={props.testID}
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
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/primitives.js", () => ({
  TypingDots: (props: { still?: boolean }) => <i data-typing={props.still ? "still" : "moving"} />,
  AppText: (props: Children & { style?: unknown; role?: string; tone?: string }) => (
    <span data-type={props.role} data-style={JSON.stringify(props.style)} data-tone={props.tone}>
      {props.children}
    </span>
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
vi.mock("../ui/action-line.js", () => ({ ActionLineSlot: () => null, RowSubtitle: () => null }));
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
    ...taskList(client.getSnapshot()).open.find((item) => item.tone === "working")!,
    title: "Tokyo flights",
    icon: "plane",
    color: "teal",
  };
}

it("says when a task stopped by a usage limit can go on, quietly", () => {
  const draw = (resetAt: string | null, scheduled: boolean) =>
    render(
      <TaskRowView
        hostClient={null}
        live
        row={{
          ...row(),
          tone: "failed",
          unread: false,
          failureCode: harnessUsageLimitFailureCode,
          usageLimit: { resetAt, scheduled },
        }}
        shelf="open"
        time={null}
        selected={false}
        onOpen={vi.fn()}
        onSetDone={vi.fn()}
      />,
    );
  const hour = 60 * 60_000;
  const later = new Date(Date.now() + 30 * 24 * hour);
  const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(later);
  for (const [resetAt, scheduled, said] of [
    [null, false, "Limited"],
    [later.toISOString(), false, "Limited"],
    [later.toISOString(), true, `Resumes ${date}`],
    [new Date(Date.now() - hour).toISOString(), false, "Ready to resume"],
  ] as const) {
    const view = draw(resetAt, scheduled);
    expect(view.querySelector('[data-tone="muted"]')?.textContent).toBe(said);
    expect(view.querySelector('[data-tone="danger"]')).toBeNull();
    expect(button(`Tokyo flights, ${said[0]!.toLowerCase()}${said.slice(1)}`)).toBeDefined();
  }
});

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
  expect(draw("stopped", false).textContent).toContain("Stopped");
  for (const tone of ["asking", "working", "waiting", "failed", "finished"] as const) {
    const view = draw(tone, true);
    expect(view.querySelector("svg")?.getAttribute("color")).toBe(markColorPaint.teal.glyph);
    expect(view.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(view.querySelector('[data-style*="backgroundColor"]')).not.toBeNull();
    expect(view.querySelector('button[aria-label*="Tokyo flights"]')).not.toBeNull();
    expect(view.textContent).not.toContain("Asking");
    expect(view.textContent).toContain(
      tone === "failed"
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
  // An unsent reply sits beside the asking dot; it never takes its place.
  const penned = render(
    <TaskRowState live drafted row={{ ...original, tone: "asking" }} shelf="open" time={null} />,
  );
  expect(penned.textContent).not.toContain("Asking");
  expect(penned.querySelector(`[data-style*='${color.amber}']`)).not.toBeNull();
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
  const task = { ...row(), canBeDone: true, tone: "working" as const };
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

it("marks an asking task with one dot, and leaves its question to the task", () => {
  const original = { ...row(), tone: "asking" as const, unread: false };
  const draw = (ask: string | null, line = original.line) =>
    render(
      <TaskRowView
        hostClient={null}
        live
        ask={ask}
        onOpen={vi.fn()}
        onSetDone={vi.fn()}
        row={{ ...original, line }}
        selected={false}
        shelf="open"
        time={null}
      />,
    );
  const asked = draw("Pick a room: King $212 or Twin $189?");
  expect(asked.textContent).not.toContain("Pick a room");
  expect(asked.textContent).not.toContain("Asking");
  expect(
    asked.querySelector(`[data-style*='${color.amber}'][data-style*='height']`),
  ).not.toBeNull();
  expect(asked.querySelector('[data-symbol="exclamationmark.circle"]')).toBeNull();
  const title = [...asked.querySelectorAll("span")].find(
    (span) => span.textContent === "Tokyo flights",
  )!;
  expect(title.dataset.style).toContain('"fontWeight":"600"');
  const label = () => asked.querySelector("button")!.getAttribute("aria-label")!;
  expect(label()).toBe("Tokyo flights, asks: Pick a room: King $212 or Twin $189?");
  expect(label()).not.toMatch(/asking/iu);
  // With no ask from its caller, a screen reader hears its own line; with none, that it waits.
  draw(null, "Which hotel?");
  expect(label()).toBe("Tokyo flights, asks: Which hotel?");
  draw(null, "");
  expect(label()).toBe("Tokyo flights, waiting for your answer");
});

it("draws a chat on one line: who, then a dot once it has texted, or when", () => {
  const base = {
    ...row(),
    title: "Ada",
    icon: null,
    line: "",
    quiet: false,
    tone: "idle" as const,
    unread: false,
  };
  const chat = { at: "2026-12-24T09:41:00.000Z", typing: false };
  for (const plain of [true, false]) {
    const onOpen = vi.fn();
    const onSetDone = vi.fn();
    const draw = (task: Partial<TaskRow>, live = true) =>
      render(
        <TaskRowView
          hostClient={null}
          live={live}
          onOpen={onOpen}
          onSetDone={onSetDone}
          plain={plain}
          row={{ ...base, chat, ...task }}
          selected={false}
          shelf="open"
          time="9:41"
        />,
      );
    const label = () => container.querySelector("button")!.getAttribute("aria-label");
    const texts = () => [...container.querySelectorAll("span")].map((span) => span.textContent);
    const dot = (tint: string) =>
      [...container.querySelectorAll<HTMLElement>("[data-style*='\"height\":8']")].filter((node) =>
        node.dataset.style!.includes(tint),
      ).length;
    draw({});
    expect(texts()).toEqual(["A", "Ada", "9:41"]);
    expect(container.querySelector("[data-spinner]")).toBeNull();
    expect(label()).toBe("Ada");
    draw({ chat: { ...chat, typing: true } });
    expect(texts()).toEqual(["A", "Ada"]);
    expect(container.querySelector('[data-typing="moving"]')).not.toBeNull();
    expect(label()).toBe("Ada, typing");
    // Nothing moves under a closed drawer or while the Home can't be reached.
    draw({ chat: { ...chat, typing: true } }, false);
    expect(container.querySelector('[data-typing="still"]')).not.toBeNull();
    draw({ unread: true });
    expect(texts()).toEqual(["A", "Ada"]);
    expect(dot(color.ember)).toBe(1);
    expect(label()).toBe("Ada, unread");
    draw({ tone: "waiting", line: "Couldn’t confirm it stopped" });
    expect(texts()).toEqual(["A", "Ada"]);
    expect(label()).toBe("Ada: Couldn’t confirm it stopped");
    draw({ tone: "asking", line: "Book the 6 o’clock?" });
    expect(dot(color.amber)).toBe(1);
    expect(label()).toBe("Ada, asks: Book the 6 o’clock?");
  }
});

it("draws a plain row: the title at reading size with one mark of state and no other words", () => {
  const base = { ...row(), quiet: false, unread: false };
  const draw = (
    task: TaskRow,
    options: { selected?: boolean; ask?: string; drafted?: boolean } = {},
  ) =>
    render(
      <TaskRowView
        ask={options.ask ?? null}
        drafted={options.drafted === true}
        hostClient={null}
        live
        onOpen={vi.fn()}
        onSetDone={vi.fn()}
        origin={[{ kind: "text", text: "Started by Slack" }] as never}
        plain
        row={task}
        selected={options.selected === true}
        shelf="open"
        time="9:41 AM"
      />,
    );
  const mark = () => container.querySelector('[data-testid="task-row-mark"]');
  const texts = () => [...container.querySelectorAll("span")];
  const title = () => texts().find((span) => span.textContent === "Tokyo flights")!;

  // Read and quiet: the title alone, soft, regular, in an empty mark column. No subject tile, no
  // time, no words of state, no line of who started it.
  draw({ ...base, tone: "finished" });
  expect(container.querySelector("svg")).toBeNull();
  expect(mark()?.childElementCount).toBe(0);
  expect(texts().map((span) => span.textContent)).toEqual(["Tokyo flights"]);
  expect(title().dataset.style).toContain(color.textSoft);
  expect(title().dataset.style).not.toContain("fontWeight");
  const pressable = container.querySelector("button")!;
  expect(pressable.dataset.style).toContain('"minHeight":52');
  expect(pressable.getAttribute("aria-label")).not.toContain("Slack");

  draw({ ...base, tone: "stopped", line: "Stopped" });
  expect(container.textContent).toContain("Stopped");
  expect(container.querySelector("button")?.getAttribute("aria-label")).toContain("stopped");

  // Finished and unread: bright, with the ember dot as its one mark.
  draw({ ...base, tone: "finished", unread: true });
  expect(title().dataset.style).toContain(color.text);
  expect(mark()!.innerHTML).toContain(color.ember);

  // Working: the spinner, and nothing else.
  draw({ ...base, tone: "working" });
  expect(mark()!.querySelector("[data-spinner]")).not.toBeNull();
  expect(texts()).toHaveLength(1);

  // Asking: an amber dot. What it asks is in the task, and read out.
  draw({ ...base, tone: "asking" }, { ask: "Pick a room: King $212 or Twin $189?" });
  expect(mark()!.innerHTML).toContain(color.amber);
  expect(texts().map((span) => span.textContent)).toEqual(["Tokyo flights"]);
  expect(title().dataset.style).toContain(color.text);
  expect(title().dataset.style).not.toContain("fontWeight");
  expect(container.querySelector("button")!.getAttribute("aria-label")).toBe(
    "Tokyo flights, asks: Pick a room: King $212 or Twin $189?",
  );

  // An unsent reply is a small pen after the title, and said.
  draw({ ...base, tone: "finished" }, { drafted: true });
  expect(container.querySelector('[data-symbol="pencil"]')).not.toBeNull();
  expect(container.querySelector("button")!.getAttribute("aria-label")).toContain("unsent reply");

  // The current plain task is semibold, including when its status is already bright.
  const chosen = draw({ ...base, tone: "finished" }, { selected: true }).querySelector("button")!;
  expect(chosen.dataset.style).not.toContain("backgroundColor");
  expect(title().dataset.type).toBe("action");
  expect(chosen.dataset.style).not.toContain(color.lineStrong);
});

it("shows delegated work and its count in the task row", () => {
  const client = new MockHostClient({ latencyMs: 0, taskWork: "seeded" });
  clients.push(client);
  const work = taskList(client.getSnapshot()).open.find(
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

it("hears the task after the one marked Done once the Host agrees, whatever its Done list does, and nothing on Reopen", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  await mock.load();
  const host = new MockPersonalHost(mock);
  const listRead = Promise.withResolvers<void>();
  let holding = false;
  let sent = 0;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    webSocketFactory: host.connect,
    fetch: async (input, init) => {
      if (holding && String(input).includes("/tasks.page")) await listRead.promise;
      if (String(init?.body).includes('"thread.done.set"')) sent++;
      return host.fetch(input, init);
    },
  });
  try {
    await client.load();
    await client.loadDoneTasks();
    holding = true;
    const list = taskList(client.getSnapshot());
    const doneAt = (threadId: string) => heldThread(client.getSnapshot(), threadId)?.doneAt;
    const row = list.open.find(
      (item) => item.canBeDone && !taskUnderWay(heldThread(client.getSnapshot(), item.threadId)!),
    )!;
    const advance = vi.fn();
    setTaskDone(client, row.threadId, true, advance);
    // A second tap while the first is under way.
    setTaskDone(client, row.threadId, true, advance);
    expect(advance).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(advance, "Done waited for the Done list").toHaveBeenCalled(), {
      timeout: 2_000,
      interval: 10,
    });
    expect(advance).toHaveBeenCalledExactlyOnceWith(taskAfter(list, row.threadId));
    expect(doneAt(row.threadId)).not.toBeNull();
    expect(sent).toBe(1);

    setTaskDone(client, row.threadId, false, advance);
    await vi.waitFor(() => expect(doneAt(row.threadId), "the task never reopened").toBeNull(), {
      timeout: 2_000,
      interval: 10,
    });
    expect(advance).toHaveBeenCalledOnce();
  } finally {
    listRead.resolve();
    client.dispose();
    host.dispose();
  }
});

it.each([
  { queued: true, automations: false },
  { queued: false, automations: true },
  { queued: true, automations: true },
  { queued: false, automations: false },
])(
  "checks what Done would cancel or pause before the task has been opened %j",
  async ({ queued, automations }) => {
    const { Alert } = await import("react-native");
    const alert = vi.mocked(Alert.alert).mockReset();
    const mock = new MockHostClient({
      latencyMs: 0,
      automations: automations ? "seeded" : "absent",
    });
    await mock.load();
    const { id } = mock
      .getSnapshot()
      .threads.find((item) => item.listed && item.status === "running")!;
    if (queued)
      await mock.dispatch({
        type: "thread.sendMessage",
        threadId: id,
        delivery: "queue",
        content: [{ type: "text", text: "Compare the other estimate too" }],
        idempotencyKey: "second-estimate",
      });
    // Stop leaves the queue paused even when it is empty.
    await mock.stopRun(id);
    const host = new MockPersonalHost(mock);
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      webSocketFactory: host.connect,
      fetch: host.fetch,
    });
    try {
      await client.load();
      // The Home can answer both questions without opening the task or reading its history.
      const queue = unwrapRpcResult(await client.rpc["thread.inputQueue.get"]({ threadId: id }));
      const family = unwrapRpcResult(await client.rpc["triggers.list"]({ anchorThreadId: id }));
      expect(queue.items).toHaveLength(queued ? 1 : 0);
      expect(
        family.triggers.some((item) => item.anchorThreadId === id && item.status === "active"),
      ).toBe(automations);
      const task = heldThread(client.getSnapshot(), id)!;
      expect(taskUnderWay(task)).toBe(false);
      expect(task.inputQueuePaused).toBe(true);
      expect(client.getThreadTranscript(id)).toBeUndefined();
      expect(client.getSnapshot().threadAutomations[id]).toBeUndefined();
      const done = vi.spyOn(client, "setTaskDone").mockResolvedValue(undefined);
      setTaskDone(client, id, true);
      // A second tap while the Home is answering must not put up a second alert.
      setTaskDone(client, id, true);
      await vi.waitFor(() => expect(alert.mock.calls.length + done.mock.calls.length).toBe(1));
      if (queued || automations || task.pendingRequests > 0) {
        expect(alert.mock.calls[0]![1]).toContain("pending requests");
        expect(done).not.toHaveBeenCalled();
        const [, detail, buttons] = alert.mock.calls[0]!;
        expect(/cancel.*(?:queued|waiting) message/iu.test(detail!)).toBe(queued);
        expect(/paus.*automation/iu.test(detail!)).toBe(automations);
        if (queued || automations)
          expect(detail).toMatch(/reopen.*(?:won['’]t|doesn['’]t|will not|does not)/iu);
        buttons!.find(({ text }) => text === "Mark Done")!.onPress!();
      }
      await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(id, true));
      expect(client.getThreadTranscript(id)).toBeUndefined();
    } finally {
      client.dispose();
      host.dispose();
    }
  },
);

it("checks for a new automation before accepting a phone alert", async () => {
  const { Alert } = await import("react-native");
  const alert = vi.mocked(Alert.alert).mockReset();
  const client = new MockHostClient({ latencyMs: 0, automations: "absent" });
  clients.push(client);
  await client.load();
  const { id } = client
    .getSnapshot()
    .threads.find((item) => item.listed && item.status === "running")!;
  const done = vi.spyOn(client, "setTaskDone");
  await act(async () => setTaskDone(client, id, true));
  expect(alert.mock.calls[0]![1]).not.toMatch(/automation/iu);
  await client.dispatch({
    type: "trigger.create",
    idempotencyKey: "new-watch",
    input: {
      anchorThreadId: id,
      name: "Price watch",
      source: { kind: "watch" },
      script: { interpreter: null, text: "void 0" },
    },
  });
  const accept = () =>
    alert.mock.calls.at(-1)![2]!.find(({ text }) => text === "Mark Done")!.onPress!();
  await act(async () => accept());
  expect(done).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(2);
  expect(alert.mock.calls[1]![1]).toMatch(/paus.*automation/iu);
  await act(async () => accept());
  expect(done).toHaveBeenCalledExactlyOnceWith(id, true);
});

it("limits Done to open assignments when a task has delegated work", async () => {
  const { Alert } = await import("react-native");
  const alert = vi.mocked(Alert.alert).mockReset();
  const client = new MockHostClient({ latencyMs: 0, taskWork: "seeded" });
  clients.push(client);
  await client.load();
  const task = taskList(client.getSnapshot()).open.find(
    ({ title }) => title === "Plan the launch",
  )!;
  await act(async () => setTaskDone(client, task.threadId, true));
  expect(alert.mock.calls[0]![1]).toMatch(/open assignments/iu);
});

it("asks before a chat ends, whether or not it is at work, and an ordinary idle task goes at once", async () => {
  const { Alert } = await import("react-native");
  const alert = vi.mocked(Alert.alert);
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const [chat, plain] = taskList(client.getSnapshot()).open.filter(
    (item) => item.canBeDone && !taskUnderWay(heldThread(client.getSnapshot(), item.threadId)!),
  );
  await client.dispatch({
    type: "thread.chat.set",
    threadId: chat!.threadId,
    chat: true,
    idempotencyKey: "chat",
  });
  await client.renameThread(chat!.threadId, "Ada");
  await client.setTaskDone(plain!.threadId, true);
  await client.setTaskDone(plain!.threadId, false);
  const done = vi.spyOn(client, "setTaskDone");
  const end = async () => {
    alert.mockReset();
    // Its menu's action, as a screen reader's is.
    render(
      <TaskRowView
        hostClient={client}
        live
        onOpen={vi.fn()}
        onSetDone={(item, toDone) => setTaskDone(client, item.threadId, toDone)}
        plain
        row={taskList(client.getSnapshot()).chats[0]!}
        rowWidth={320}
        selected={false}
        shelf="open"
        time={null}
      />,
    );
    expect(() => button("Mark Done")).toThrow();
    // It stands over the list for good, so it is never put away until later.
    expect(() => button("Remind me…")).toThrow();
    await act(async () => button("Turn off…").click());
    expect(alert).toHaveBeenCalledOnce();
    const [title, , buttons, options] = alert.mock.calls[0]!;
    expect(title).toBe("Turn off Ada?");
    expect(done).not.toHaveBeenCalled();
    const confirm = buttons!.find(({ text }) => text === "Turn off")!;
    expect(confirm.style).toBe("default");
    return { confirm: confirm.onPress!, options: options! };
  };
  // Android's Back or a tap outside cancels, and the answer it was for ends nothing any more.
  const dismissed = await end();
  expect(dismissed.options.cancelable).toBe(true);
  dismissed.options.onDismiss!();
  await act(async () => dismissed.confirm());
  expect(done).not.toHaveBeenCalled();
  const accepted = await end();
  await act(async () => accepted.confirm());
  await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(chat!.threadId, true));

  alert.mockReset();
  await act(async () => setTaskDone(client, plain!.threadId, true));
  expect(alert).not.toHaveBeenCalled();
  expect(done).toHaveBeenLastCalledWith(plain!.threadId, true);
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

it("holds what is about the task's place in the list and its link, after Mark Done", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  const item = taskList(client.getSnapshot()).open.find((task) => task.canBeDone && !task.unread)!;
  render(
    <TaskRowView
      hostClient={client}
      live
      menu={[{ title: "Pin", onPress: vi.fn() }]}
      onOpen={vi.fn()}
      onSetDone={vi.fn()}
      row={item}
      rowWidth={320}
      selected={false}
      shelf="open"
      time={null}
    />,
  );
  expect(
    [...container.querySelectorAll("button")].slice(1).map((node) => node.textContent),
  ).toEqual(["Mark Done", "Remind me…", "Mark unread", "Pin", "Change icon…", "Copy link"]);
  await act(async () => button("Copy link").click());
  expect(harness.copy).toHaveBeenCalledExactlyOnceWith(
    client.getSnapshot().deploymentId ?? null,
    item.threadId,
  );
  await act(async () => button("Change icon…").click());
  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
});

it("renders an unproven stop hold as a muted waiting caption instead of a failure alert", () => {
  render(
    <TaskRowView
      hostClient={null}
      live
      onOpen={vi.fn()}
      onSetDone={vi.fn()}
      row={{
        ...row(),
        tone: "waiting",
        failureCode: "execution_termination_unproven",
        line: "Couldn’t confirm it stopped",
        stopped: true,
        quiet: true,
      }}
      rowWidth={320}
      selected={false}
      shelf="open"
      time={null}
    />,
  );
  expect(container.textContent).toContain("Couldn’t confirm it stopped");
  expect(container.textContent).not.toContain("Couldn't finish");
});
