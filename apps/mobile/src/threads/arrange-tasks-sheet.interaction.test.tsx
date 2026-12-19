// @vitest-environment happy-dom
import { presentClientIssue } from "@opensteer/client/feedback";
import { MockHostClient } from "@opensteer/client/mock";
import { listItemRows, taskList, type HostSnapshot } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The arrange sheet, through the UI thread's own drag and a screen reader's actions, against the
 * mock Home. What can go wrong:
 * - a drop moves a task somewhere other than the gap it opened, or a drop on its own place, a
 *   cancelled drag or one whose list changed under it moves it at all;
 * - a dropped task steps back before the Home's answer, or the list jumps when the answer comes;
 * - a screen reader can't move a task, pin it, or hear where it went;
 * - Done tasks are offered to arrange;
 * - a drop that was never sent stays drawn where it was dropped;
 * - Recent's older tasks can't be reached from the sheet.
 */

type Finished = (finished: boolean) => void;
interface Pan {
  readonly onActivate: () => void;
  readonly onUpdate: (event: { translationY: number }) => void;
  readonly onDeactivate: (event: { canceled: boolean }) => void;
  readonly onFinalize: () => void;
}
interface Reaction {
  readonly prepare: () => unknown;
  readonly react: (current: unknown, previous: unknown) => void;
  last: unknown;
}

const harness = vi.hoisted(() => ({
  running: new Map<object, { readonly to: number; readonly done?: Finished }>(),
  reactions: new Set<Reaction>(),
  styles: new Map<string, unknown>(),
  pans: new Map<string, Pan>(),
  actions: new Map<string, (name: string) => void>(),
  announced: [] as string[],
  goBack: vi.fn(),
  selection: { deploymentId: "", hostClient: null as unknown },
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: {
    announceForAccessibility: (words: string) => harness.announced.push(words),
  },
  ActivityIndicator: () => <progress />,
  Pressable: (props: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress} type="button">
      {props.children}
    </button>
  ),
  Platform: { OS: "ios", Version: "26.0", select: <T,>(choices: { ios?: T }) => choices.ios },
  PlatformColor: () => "#000",
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 400 }),
  View: (props: {
    accessibilityLabel?: string;
    accessibilityActions?: readonly { name: string; label: string }[];
    accessibilityValue?: { text?: string };
    accessibilityRole?: string;
    children?: ReactNode;
    onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
  }) => {
    if (props.accessibilityRole === "adjustable" && props.accessibilityLabel)
      harness.actions.set(props.accessibilityLabel, (name) =>
        props.onAccessibilityAction?.({ nativeEvent: { actionName: name } }),
      );
    return (
      <div
        aria-label={props.accessibilityLabel}
        data-actions={props.accessibilityActions?.map((action) => action.label).join(",")}
        data-role={props.accessibilityRole}
        data-value={props.accessibilityValue?.text}
      >
        {props.children}
      </div>
    );
  },
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: (props: {
    gesture: Pan;
    children: { props: { accessibilityLabel: string } } & ReactNode;
  }) => {
    harness.pans.set(props.children.props.accessibilityLabel, props.gesture);
    return props.children;
  },
  usePanGesture: (pan: Pan) => pan,
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
vi.mock("react-native-reanimated", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const react = () => {
    for (const reaction of harness.reactions) {
      const current = reaction.prepare();
      if (current === reaction.last) continue;
      const previous = reaction.last;
      reaction.last = current;
      reaction.react(current, previous);
    }
  };
  function shared<T>(initial: T) {
    let current = initial;
    const value = {
      settle(to: T) {
        current = to;
        react();
      },
      get value(): T {
        return current;
      },
      set value(next: T | { readonly to: number; readonly done?: Finished }) {
        const cut = harness.running.get(value);
        harness.running.delete(value);
        cut?.done?.(false);
        if (typeof next === "object" && next !== null && "to" in next && "animation" in next)
          harness.running.set(value, next);
        else current = next as T;
        react();
      },
    };
    return value;
  }
  const View = (props: { children?: ReactNode; style?: unknown; testID?: string }) => {
    if (props.testID !== undefined) harness.styles.set(props.testID, props.style);
    return <div data-testid={props.testID}>{props.children}</div>;
  };
  return {
    default: {
      ScrollView: (props: { children?: ReactNode; scrollEnabled: boolean }) => (
        <div data-scroll={props.scrollEnabled}>{props.children}</div>
      ),
      View,
    },
    Easing: { bezier: () => (value: number) => value },
    ReduceMotion: { System: "system" },
    scrollTo: () => undefined,
    useAnimatedReaction: (
      prepare: () => unknown,
      reactTo: (current: unknown, previous: unknown) => void,
    ) => {
      const reaction = React.useRef<Reaction | null>(null);
      reaction.current ??= { last: null, prepare, react: reactTo };
      Object.assign(reaction.current, { prepare, react: reactTo });
      React.useEffect(() => {
        const current = reaction.current!;
        harness.reactions.add(current);
        react();
        return () => {
          harness.reactions.delete(current);
        };
      }, []);
    },
    useAnimatedRef: () => ({ current: null }),
    useAnimatedScrollHandler: () => () => undefined,
    useAnimatedStyle: (worklet: () => object) => ({ animated: worklet }),
    useFrameCallback: () => React.useState(() => ({ setActive: () => undefined }))[0],
    useSharedValue: <T,>(initial: T) => React.useState(() => shared(initial))[0],
    withTiming: (to: number, _config: unknown, done?: Finished) => ({ animation: true, done, to }),
  };
});
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: harness.goBack }) }));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../screens/deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(
    () => harness.selection.hostClient,
  ),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({ selection: harness.selection });
  return {
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  Notice: (props: { title: string; detail: string }) => (
    <p>
      {props.title}: {props.detail}
    </p>
  ),
  SectionLabel: (props: { children: string }) => <h2>{props.children}</h2>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("../ui/toast.js", () => ({
  FloatingToast: (props: { notice: { message: string } | null }) =>
    props.notice === null ? null : <output>{props.notice.message}</output>,
}));
vi.mock("./task-row.js", () => ({ plainRowHeight: 52 }));

const { ArrangeTasksScreen } = await import("./arrange-tasks-sheet.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLElement;
let host: MockHostClient;
beforeEach(async () => {
  host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  harness.selection = { deploymentId: "dep", hostClient: host };
  container = document.createElement("div");
  document.body.append(container);
  await open();
});
const open = () => {
  root = createRoot(container);
  return act(async () =>
    root.render(
      <ArrangeTasksScreen
        route={{ key: "arrange", name: "ArrangeTasks", params: { deploymentId: "dep" } } as never}
      />,
    ),
  );
};
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  host.dispose();
  harness.running.clear();
  harness.reactions.clear();
  harness.styles.clear();
  harness.pans.clear();
  harness.actions.clear();
  harness.announced.length = 0;
});

/** The list's open tasks, as the client orders them: Pinned's, then the rest. */
function order(): { readonly pinned: string[]; readonly open: string[] } {
  const list = taskList(host.getSnapshot());
  const open = (items: typeof list.items) =>
    listItemRows(items).flatMap((row) => (row.done ? [] : [row.threadId]));
  return { pinned: open(list.pinned), open: open(list.items) };
}
const titleOf = (threadId: string) =>
  taskList(host.getSnapshot()).open.find((row) => row.threadId === threadId)!.title;
/** Opens the sheet of another Home instead, one that takes no group into Pinned. */
async function openWithoutGroupPins() {
  act(() => root.unmount());
  host.dispose();
  host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  const read = host.getSnapshot;
  let last = read();
  const unpinnable = (snapshot: typeof last) => ({ ...snapshot, taskGroupPinsAvailable: false });
  let shown = unpinnable(last);
  vi.spyOn(host, "getSnapshot").mockImplementation(() => {
    const snapshot = read();
    if (snapshot !== last) shown = unpinnable(snapshot);
    last = snapshot;
    return shown;
  });
  harness.selection = { deploymentId: "dep", hostClient: host };
  await open();
}

/** Where a line stands, as the UI thread draws it now. */
function standing(key: string): number {
  const parts = [harness.styles.get(`arrange-line:${key}`)].flat(Infinity);
  for (const part of parts) {
    const animated = (part as { animated?: () => { transform: { translateY?: number }[] } })
      ?.animated;
    if (animated) return animated().transform[0]!.translateY!;
  }
  throw new Error(`No line ${key}`);
}
/** How far a line stands in from the list's edge, past the sheet's own margin. */
function inset(key: string): number {
  const parts = [harness.styles.get(`arrange-line:${key}`)].flat(Infinity);
  for (const part of parts) {
    const animated = (part as { animated?: () => { left: number } })?.animated;
    if (animated) return animated().left - 8;
  }
  throw new Error(`No line ${key}`);
}
/** A group's tasks stand this far in. */
const groupIndent = 16;
/** The lines from the top, by where they stand. */
function drawnOrder(): string[] {
  return [...harness.styles.keys()]
    .map((id) => id.slice("arrange-line:".length))
    .sort((left, right) => standing(left) - standing(right));
}
/** Every running slide reaches its end, and so does any slide a finished one starts. */
function land(): void {
  act(() => {
    for (let pass = 0; pass < 4 && harness.running.size > 0; pass++) {
      const finishing = Array.from(harness.running);
      harness.running.clear();
      for (const [value, animation] of finishing) {
        (value as { settle: (to: number) => void }).settle(animation.to);
        animation.done?.(true);
      }
    }
  });
}
const settle = () =>
  act(async () => vi.waitFor(() => expect(host.getSnapshot().taskPlacements).toBeUndefined()));

describe("the arrange sheet", () => {
  it("lists every open task under Pinned and Recent, in the list's order, and no Done one", () => {
    const { pinned, open } = order();
    expect(drawnOrder()).toEqual(["arrange:pinned", ...pinned, "arrange:recent", ...open]);
    const done = taskList(host.getSnapshot()).done.map((row) => row.threadId);
    for (const id of done) expect(harness.styles.has(`arrange-line:${id}`)).toBe(false);
  });

  it("drops a dragged task where its gap opened, and holds it there through the Home's answer", async () => {
    const { open } = order();
    const [first, second, third] = open;
    const place = vi.spyOn(host, "placeTask");
    const pan = harness.pans.get(titleOf(first!))!;
    act(() => pan.onActivate());
    // Down past two lines (52 each, and a little more): below the third.
    act(() => pan.onUpdate({ translationY: 52 * 2 + 10 }));
    expect(drawnOrder().slice(-open.length)).toEqual([second, third, first, ...open.slice(3)]);
    await act(async () => {
      pan.onDeactivate({ canceled: false });
      pan.onFinalize();
      // The drop stands where it was let go, before the move is even sent.
      expect(place).not.toHaveBeenCalled();
      expect(drawnOrder().slice(-open.length)).toEqual([second, third, first, ...open.slice(3)]);
      await vi.waitFor(() => expect(place).toHaveBeenCalledTimes(1));
    });
    expect(place).toHaveBeenCalledWith(first, { pinned: false, groupId: null, after: third });
    // Shown there at once, before the Home answers, and never anywhere else after.
    await act(async () =>
      vi.waitFor(() => expect(order().open.slice(0, 3)).toEqual([second, third, first])),
    );
    land();
    expect(drawnOrder().slice(-open.length)).toEqual([second, third, first, ...open.slice(3)]);
    await settle();
    land();
    expect(drawnOrder().slice(-open.length)).toEqual([second, third, first, ...open.slice(3)]);
    expect(harness.announced.at(-1)).toBe(`In Recent, 3 of ${open.length}`);
  });

  it("moves a whole group past a task and another group, keeping its members in order", async () => {
    const [first, second, third, fourth] = order().open;
    const sales = await act(async () => host.createTaskGroup("Sales", first!));
    await act(async () =>
      host.placeTask(second!, { pinned: false, groupId: sales, after: first! }),
    );
    const hiring = await act(async () => host.createTaskGroup("Hiring", fourth!));
    land();
    const move = vi.spyOn(host, "moveTaskGroup");
    const place = vi.spyOn(host, "placeTask");
    const key = `arrange:group:${sales}`;
    const handle = container.querySelector('[aria-label="Sales, group"]')!;
    expect(handle.getAttribute("data-value")).toBe(
      `In Recent, 1 of ${taskList(host.getSnapshot()).items.length}`,
    );
    expect(handle.getAttribute("data-actions")).toBe("Move down,Pin");
    const pan = harness.pans.get("Sales, group")!;
    const start = standing(key);
    act(() => pan.onActivate());
    land();
    expect(standing(third!)).toBe(start + 52);
    act(() => pan.onUpdate({ translationY: 156 }));
    expect(inset(key)).toBe(0);
    expect(move).not.toHaveBeenCalled();
    await act(async () => {
      pan.onDeactivate({ canceled: false });
      pan.onFinalize();
      await vi.waitFor(() =>
        expect(move).toHaveBeenCalledWith(sales, { pinned: false, after: hiring }),
      );
    });
    await settle();
    land();
    expect(move).toHaveBeenCalledTimes(1);
    expect(place).not.toHaveBeenCalled();
    const at = drawnOrder().indexOf("arrange:recent");
    expect(drawnOrder().slice(at + 1, at + 7)).toEqual([
      third,
      `arrange:group:${hiring}`,
      fourth,
      key,
      first,
      second,
    ]);
    expect(harness.announced.at(-1)).toMatch(/^In Recent, 3 of /);
    await act(async () => harness.actions.get("Sales, group")!("decrement"));
    await settle();
    land();
    expect(move).toHaveBeenLastCalledWith(sales, { pinned: false, after: third });
    expect(drawnOrder().slice(at + 1, at + 7)).toEqual([
      third,
      key,
      first,
      second,
      `arrange:group:${hiring}`,
      fourth,
    ]);
  });

  it("pins a whole group dragged above Recent's heading, where tasks still go in and out of it", async () => {
    const [first, second, third] = order().open;
    const ops = await act(async () => host.createTaskGroup("Ops", first!));
    await act(async () => host.placeTask(second!, { pinned: false, groupId: ops, after: first! }));
    land();
    const key = `arrange:group:${ops}`;
    const move = vi.spyOn(host, "moveTaskGroup");
    const place = vi.spyOn(host, "placeTask");
    const drag = async (label: string, distance: number, sent: () => void) => {
      const pan = harness.pans.get(label)!;
      act(() => pan.onActivate());
      land();
      act(() => pan.onUpdate({ translationY: distance }));
      await act(async () => {
        pan.onDeactivate({ canceled: false });
        await vi.waitFor(sent);
      });
      await settle();
      land();
    };
    await drag("Ops, group", -500, () =>
      expect(move).toHaveBeenLastCalledWith(ops, { pinned: true, after: null }),
    );
    expect(harness.announced.at(-1)).toBe("In Pinned, 1 of 1");
    expect(drawnOrder().slice(0, 6)).toEqual([
      "arrange:pinned",
      key,
      first,
      second,
      "arrange:recent",
      third,
    ]);
    // Its tasks stay its own: in it, and not pinned themselves.
    expect(inset(first!)).toBe(groupIndent);
    const rows = () => taskList(host.getSnapshot()).groups[0]!;
    expect(rows()).toMatchObject({ pinned: true, rows: [{ pinned: false }, { pinned: false }] });
    const handle = () => container.querySelector('[aria-label="Ops, group"]')!;
    expect(handle().getAttribute("data-value")).toBe("In Pinned, 1 of 1");
    expect(handle().getAttribute("data-actions")).toBe("Unpin");

    // Up past Recent's heading: the upper half of the group's foot is in it, the lower just after.
    const heading = standing(third!) - standing("arrange:recent");
    await drag(titleOf(third!), -heading - 10, () =>
      expect(place).toHaveBeenLastCalledWith(third, {
        pinned: false,
        groupId: ops,
        after: second,
      }),
    );
    expect(harness.announced.at(-1)).toBe("In Ops, 3 of 3");
    await drag(titleOf(third!), 13, () =>
      expect(place).toHaveBeenLastCalledWith(third, { pinned: true, after: ops }),
    );
    expect(harness.announced.at(-1)).toBe("In Pinned, 2 of 2");
    expect(order().pinned).toEqual([first, second, third]);

    // Unpinned, it goes atop Recent, as a task does.
    await act(async () => harness.actions.get("Ops, group")!("pin"));
    await settle();
    land();
    expect(move).toHaveBeenLastCalledWith(ops, { pinned: false, after: null });
    expect(harness.announced.at(-1)).toMatch(/^In Recent, 1 of /);
    expect(drawnOrder().slice(0, 6)).toEqual([
      "arrange:pinned",
      third,
      "arrange:recent",
      key,
      first,
      second,
    ]);
  });

  it("keeps a group out of Pinned on a Home that pins none, and restores its members after cancellation or refusal", async () => {
    await openWithoutGroupPins();
    const task = order().open[0]!;
    await act(async () => host.createTaskGroup("Ops", task));
    land();
    const before = drawnOrder();
    const move = vi.spyOn(host, "moveTaskGroup");
    const pan = harness.pans.get("Ops, group")!;
    expect(
      container.querySelector('[aria-label="Ops, group"]')!.getAttribute("data-actions"),
    ).not.toContain("Pin");
    for (const [distance, canceled] of [
      [-500, false],
      [108, true],
    ] as const) {
      act(() => pan.onActivate());
      act(() => pan.onUpdate({ translationY: distance }));
      act(() => pan.onDeactivate({ canceled }));
      land();
      expect(drawnOrder()).toEqual(before);
    }
    act(() => host.goOffline());
    act(() => pan.onActivate());
    act(() => pan.onUpdate({ translationY: 108 }));
    await act(async () => {
      pan.onDeactivate({ canceled: false });
      await vi.waitFor(() => expect(container.querySelector("output")).not.toBeNull());
    });
    land();
    expect(move).not.toHaveBeenCalled();
    expect(drawnOrder()).toEqual(before);
  });

  it("releases scrolling and the next drag when another device removes the held group", async () => {
    const [first, second] = order().open;
    const id = await act(async () => host.createTaskGroup("Ops", first!));
    land();
    const move = vi.spyOn(host, "moveTaskGroup");
    const pan = harness.pans.get("Ops, group")!;
    act(() => pan.onActivate());
    act(() => pan.onUpdate({ translationY: 105 }));
    expect(container.querySelector('[data-scroll="false"]')).not.toBeNull();
    await act(async () => host.deleteTaskGroup(id));
    land();
    expect(container.querySelector('[data-scroll="true"]')).not.toBeNull();
    act(() => pan.onDeactivate({ canceled: false }));
    expect(move).not.toHaveBeenCalled();

    const next = harness.pans.get(titleOf(first!))!;
    const place = vi.spyOn(host, "placeTask");
    act(() => next.onActivate());
    act(() => next.onUpdate({ translationY: 52 }));
    await act(async () => {
      next.onDeactivate({ canceled: false });
      await vi.waitFor(() =>
        expect(place).toHaveBeenCalledWith(first, { pinned: false, groupId: null, after: second }),
      );
    });
    await settle();
    land();
  });

  it("drops into an empty group, then into another group, then just after it in Recent", async () => {
    // Groups made from no task stand atop Recent, so the first task stands right under Sales.
    const [sales, hiring] = await act(
      async () =>
        [await host.createTaskGroup("Sales"), await host.createTaskGroup("Hiring")] as const,
    );
    land();
    const task = order().open[0]!;
    const tasks = order().open.length;
    expect(drawnOrder().slice(drawnOrder().indexOf("arrange:recent"), -tasks + 1)).toEqual([
      "arrange:recent",
      `arrange:group:${hiring}`,
      `arrange:group:${sales}`,
      task,
    ]);
    expect(inset(task)).toBe(0);
    const place = vi.spyOn(host, "placeTask");
    const drag = async (
      distance: number,
      placement: { groupId: string | null; after: string | null },
      words: string,
    ) => {
      land();
      const pan = harness.pans.get(titleOf(task))!;
      act(() => pan.onActivate());
      act(() => pan.onUpdate({ translationY: distance }));
      // Held, it eases as far in as it will land.
      land();
      expect(inset(task)).toBe(placement.groupId === null ? 0 : groupIndent);
      await act(async () => {
        pan.onDeactivate({ canceled: false });
        await vi.waitFor(() =>
          expect(place).toHaveBeenLastCalledWith(task, { pinned: false, ...placement }),
        );
      });
      await settle();
      land();
      expect(harness.announced.at(-1)).toBe(words);
      expect(taskList(host.getSnapshot()).open.find((row) => row.threadId === task)?.groupId).toBe(
        placement.groupId,
      );
      expect(inset(task)).toBe(placement.groupId === null ? 0 : groupIndent);
    };
    // Up into Sales, which is empty: the upper half of its foot.
    await drag(-10, { groupId: sales, after: null }, "In Sales, 1 of 1");
    // Up past Sales' heading into Hiring.
    await drag(-57, { groupId: hiring, after: null }, "In Hiring, 1 of 1");
    // Down a quarter line: the lower half of Hiring's foot, just after the group.
    await drag(13, { groupId: null, after: hiring }, `In Recent, 2 of ${tasks + 2}`);
    expect(
      taskList(host.getSnapshot())
        .items.slice(0, 3)
        .map((item) => item.id),
    ).toEqual([hiring, task, sales]);
  });

  it("drops a task just after a group that ends the list, dragged past its end", async () => {
    const task = order().open.at(-1)!;
    const ops = await act(async () => host.createTaskGroup("Ops", task));
    land();
    const items = taskList(host.getSnapshot()).items.filter(
      (item) => item.kind === "group" || !item.row.done,
    );
    expect(items.at(-1)?.id).toBe(ops);
    expect(inset(task)).toBe(groupIndent);
    const place = vi.spyOn(host, "placeTask");
    const pan = harness.pans.get(titleOf(task))!;
    act(() => pan.onActivate());
    // The line stops at the list's end; the finger goes on, to just after Ops.
    act(() => pan.onUpdate({ translationY: 40 }));
    land();
    expect(inset(task)).toBe(0);
    await act(async () => {
      pan.onDeactivate({ canceled: false });
      await vi.waitFor(() =>
        expect(place).toHaveBeenCalledWith(task, { pinned: false, groupId: null, after: ops }),
      );
    });
    await settle();
    land();
    expect(harness.announced.at(-1)).toBe(`In Recent, ${items.length + 1} of ${items.length + 1}`);
    expect(taskList(host.getSnapshot()).items.at(-1)?.id).toBe(task);
  });

  it("pins a task dragged above Recent's heading", async () => {
    const { open } = order();
    const task = open[1]!;
    const place = vi.spyOn(host, "placeTask");
    const pan = harness.pans.get(titleOf(task))!;
    act(() => pan.onActivate());
    act(() => pan.onUpdate({ translationY: -400 }));
    await act(async () => {
      pan.onDeactivate({ canceled: false });
      await vi.waitFor(() =>
        expect(place).toHaveBeenCalledWith(task, { pinned: true, after: null }),
      );
    });
    await settle();
    land();
    expect(order().pinned[0]).toBe(task);
    expect(drawnOrder()[1]).toBe(task);
  });

  it("moves nothing for a drop on its own place, a cancelled drag, or a list that changed under it", async () => {
    const before = drawnOrder();
    const { open } = order();
    const place = vi.spyOn(host, "placeTask");
    const pan = harness.pans.get(titleOf(open[0]!))!;
    // A wiggle that comes back home.
    act(() => pan.onActivate());
    act(() => pan.onUpdate({ translationY: 20 }));
    act(() => pan.onDeactivate({ canceled: false }));
    land();
    // Down two rows, then cancelled by the system.
    act(() => pan.onActivate());
    act(() => pan.onUpdate({ translationY: 120 }));
    act(() => pan.onDeactivate({ canceled: true }));
    land();
    expect(place).not.toHaveBeenCalled();
    expect(drawnOrder()).toEqual(before);
    // Held while another device moves a task: the held one goes back, and the new order shows.
    act(() => pan.onActivate());
    act(() => pan.onUpdate({ translationY: 120 }));
    await act(async () => {
      await host.placeTask(open[2]!, { pinned: false, after: null });
    });
    await act(async () => pan.onDeactivate({ canceled: false }));
    land();
    expect(place).toHaveBeenCalledTimes(1);
    expect(drawnOrder().slice(-open.length)).toEqual([open[2], open[0], open[1], ...open.slice(3)]);
  });

  it("moves, pins and unpins a task by a screen reader's actions, saying where it went", async () => {
    const { open } = order();
    const task = open[0]!;
    const title = titleOf(task);
    const handle = container.querySelector(`[aria-label="${CSS.escape(title)}"]`)!;
    expect(handle.getAttribute("data-role")).toBe("adjustable");
    expect(handle.getAttribute("data-value")).toBe(`In Recent, 1 of ${open.length}`);
    // At the top of Recent it can go down, or into Pinned, not up.
    expect(handle.getAttribute("data-actions")).toBe("Move down,Pin");
    await act(async () => harness.actions.get(title)!("increment"));
    expect(harness.announced.at(-1)).toBe(`In Recent, 2 of ${open.length}`);
    await settle();
    expect(order().open.slice(0, 2)).toEqual([open[1], task]);
    await act(async () => harness.actions.get(title)!("pin"));
    expect(harness.announced.at(-1)).toBe("In Pinned, 1 of 1");
    await settle();
    expect(order().pinned).toEqual([task]);
    await act(async () => harness.actions.get(title)!("pin"));
    await settle();
    expect(order().pinned).toEqual([]);
    expect(order().open[0]).toBe(task);
    land();
    expect(drawnOrder()).toEqual(["arrange:pinned", "arrange:recent", ...order().open]);
  });

  it("puts a drop it could not send back where the list has it", async () => {
    const before = drawnOrder();
    const { open } = order();
    const place = vi.spyOn(host, "placeTask");
    act(() => host.goOffline());
    const pan = harness.pans.get(titleOf(open[0]!))!;
    act(() => pan.onActivate());
    act(() => pan.onUpdate({ translationY: 52 * 2 + 10 }));
    await act(async () => {
      pan.onDeactivate({ canceled: false });
      pan.onFinalize();
      // Told it wasn't sent, while the line is still landing.
      await vi.waitFor(() => expect(container.querySelector("output")).not.toBeNull());
    });
    land();
    expect(place).not.toHaveBeenCalled();
    expect(drawnOrder()).toEqual(before);
  });

  it("offers Recent's older tasks a page at a time, and says when they can't be read", async () => {
    const showMore = () =>
      [...container.querySelectorAll("button")].filter(
        (button) => button.textContent === "Show more",
      );
    // The mock Home has every task read already.
    expect(showMore()).toHaveLength(0);
    // A Home with more behind what this client has read, which can't be reached just now.
    const loadEarlierTasks = vi.fn(() => Promise.reject(new Error("unreachable")));
    const shown = new WeakMap<HostSnapshot, HostSnapshot>();
    const more = new Proxy(host, {
      get(target, property) {
        if (property === "loadEarlierTasks") return loadEarlierTasks;
        if (property === "getSnapshot")
          return () => {
            const snapshot = target.getSnapshot();
            let withMore = shown.get(snapshot);
            if (withMore === undefined) {
              const { tasks } = snapshot;
              withMore = tasks
                ? { ...snapshot, tasks: { ...tasks, window: { ...tasks.window, hasMore: true } } }
                : snapshot;
              shown.set(snapshot, withMore);
            }
            return withMore;
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    harness.selection = { deploymentId: "dep", hostClient: more };
    await act(async () =>
      root.render(
        <ArrangeTasksScreen
          route={{ key: "arrange", name: "ArrangeTasks", params: { deploymentId: "dep" } } as never}
        />,
      ),
    );
    expect(showMore()).toHaveLength(1);
    await act(async () => showMore()[0]!.click());
    expect(loadEarlierTasks).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      presentClientIssue({ code: "read-failed", resource: "earlier tasks" }).title,
    );
  });
});
