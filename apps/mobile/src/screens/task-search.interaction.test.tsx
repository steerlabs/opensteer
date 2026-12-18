// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Search, as the window changes shape. What can go wrong:
 * - a result opens differently on a phone and on a wide window, so where Back
 *   leads depends on the window's size at the moment of the tap;
 * - a result retargets a task already open behind the list instead of being
 *   pushed over it, so Back skips the list;
 * - narrowing the window navigates by itself, pushing a task the reader
 *   never chose to open again or dropping the one they had;
 * - opening a result and coming back loses what was typed or the results;
 * - closing Search leaves the reader on a
 *   list of every task with no way back but the sidebar, or takes Search from
 *   under a task opened over it.
 */

const harness = vi.hoisted(() => ({
  window: { fontScale: 1, height: 844, width: 390 },
  navigate: vi.fn(),
  enter: vi.fn(),
  dispatch: vi.fn(),
  goBack: vi.fn(),
  dismiss: vi.fn(),
  focused: true,
  canGoBack: true,
  queries: [] as string[],
}));

vi.mock("react-native", () => ({
  Keyboard: { dismiss: harness.dismiss },
  Platform: { OS: "ios" },
  Pressable: (props: { accessibilityLabel: string; onPress: () => void }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress} />
  ),
  TextInput: (props: {
    accessibilityLabel: string;
    autoFocus: boolean;
    onChangeText: (text: string) => void;
    value: string;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      autoFocus={props.autoFocus}
      onChange={(event) => props.onChangeText(event.currentTarget.value)}
      value={props.value}
    />
  ),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => harness.window,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useNavigation: () => ({
    canGoBack: () => harness.canGoBack,
    dispatch: harness.dispatch,
    goBack: harness.goBack,
    isFocused: () => harness.focused,
    navigate: harness.navigate,
  }),
}));

vi.mock("../top-level.js", () => ({ enterTopLevel: harness.enter }));
vi.mock("../threads/tasks-pane.js", () => ({
  TasksPane: (props: {
    onNewTask: (id: string) => void;
    onOpenTask: (threadId: string) => void;
    query: string;
  }) => {
    harness.queries.push(props.query);
    return (
      <section data-query={props.query}>
        <button aria-label="New task" onClick={() => props.onNewTask("group-a")} />
        <button onClick={() => props.onOpenTask("thread-b")}>Result B</button>
      </section>
    );
  },
}));
vi.mock("../thread/thread-pane.js", () => ({
  ThreadPane: () => <article>Task beside the list</article>,
}));
vi.mock("../ui/pane.js", () => ({
  TopBandRow: (props: { children: ReactNode }) => <header>{props.children}</header>,
}));
vi.mock("../ui/glass.js", () => ({ GlassSurface: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useReadingColumn: () => ({}),
  useLayout: () => ({
    gutter: 16,
    kind: harness.window.width >= 720 && harness.window.height >= 600 ? "split" : "compact",
    readingWidth: harness.window.width >= 600 && harness.window.height >= 600 ? 960 : null,
  }),
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => ({}),
}));
vi.mock("../ui/connection-gate.js", () => ({
  Gated: (props: { children?: ReactNode; gate: ReactNode }) => props.gate ?? props.children,
}));

import { TaskSearchScreen } from "./task-search.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  harness.window = { fontScale: 1, height: 844, width: 390 };
  harness.navigate.mockReset();
  harness.enter.mockReset();
  harness.dispatch.mockReset();
  harness.goBack.mockReset();
  harness.dismiss.mockReset();
  harness.focused = true;
  harness.canGoBack = true;
  harness.queries = [];
});

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const route = { key: "search", name: "TaskSearch" as const, params: { deploymentId: "dep-a" } };
  const render = () => act(() => root.render(<TaskSearchScreen route={route} />));
  render();
  return { container, render };
}

function searchField() {
  return document.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
}

function typeQuery(words: string) {
  const input = searchField();
  act(() => {
    // Simulate a user edit without React's programmatic value setter.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, words);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(label: string) {
  act(() => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
}

function open(container: HTMLElement) {
  const result = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Result B",
  );
  if (!result) throw new Error("No result.");
  act(() => result.click());
}

describe("search as the window changes shape", () => {
  it("pushes a result over the list the same way on a phone and on a wide window", () => {
    const phone = mount();
    open(phone.container);
    harness.window = { fontScale: 1, height: 1133, width: 744 };
    const wide = mount();
    open(wide.container);
    const pushed = {
      payload: { name: "Thread", params: { deploymentId: "dep-a", threadId: "thread-b" } },
      type: "PUSH",
    };
    expect(harness.dispatch.mock.calls).toEqual([[pushed], [pushed]]);
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(wide.container.textContent).not.toContain("Task beside the list");
    expect(wide.container.textContent).not.toContain("Pick a task");
  });

  it("navigates nowhere on its own as the window narrows and widens with a result opened", () => {
    harness.window = { fontScale: 1, height: 1133, width: 744 };
    const { container, render } = mount();
    typeQuery("contract");
    open(container);
    harness.dispatch.mockReset();
    harness.window = { fontScale: 1, height: 844, width: 390 };
    render();
    harness.window = { fontScale: 1, height: 1133, width: 744 };
    render();
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("keeps the query and its results for the return from a result", () => {
    const { container, render } = mount();
    typeQuery("contract");
    open(container);
    expect(harness.dismiss).toHaveBeenCalledOnce();
    render();
    expect(container.querySelector("section")?.dataset["query"]).toBe("contract");
    expect(harness.queries.at(-1)).toBe("contract");
  });
});

describe("leaving search", () => {
  it("dismisses Search before starting a new task in a group", () => {
    mount();
    press("New task");
    expect(harness.dismiss).toHaveBeenCalledBefore(harness.enter);
    expect(harness.enter).toHaveBeenCalledWith(expect.anything(), {
      name: "Home",
      params: { deploymentId: "dep-a", groupId: "group-a" },
    });
  });

  it("clears the query in place without closing the screen or replacing the field", () => {
    const { container } = mount();
    const field = searchField();
    expect(document.activeElement).toBe(field);
    typeQuery("contract");
    press("Clear search");
    expect(searchField()).toBe(field);
    expect(field.value).toBe("");
    expect(container.querySelector("section")?.dataset["query"]).toBe("");
    expect(harness.goBack).not.toHaveBeenCalled();
    expect(harness.dismiss).not.toHaveBeenCalled();
  });

  it("dismisses the keyboard and pops once without flashing the unfiltered list", () => {
    harness.goBack.mockImplementation(() => {
      harness.focused = false;
    });
    mount();
    typeQuery("contract");
    press("Close search");
    press("Close search");
    expect(harness.goBack).toHaveBeenCalledOnce();
    expect(harness.dismiss).toHaveBeenCalledOnce();
    expect(harness.queries.at(-1)).toBe("contract");
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("ignores a late close after opening a result, including its keyboard", () => {
    const { container } = mount();
    typeQuery("contract");
    open(container);
    harness.focused = false;
    harness.dismiss.mockClear();
    press("Close search");
    expect(harness.dismiss).not.toHaveBeenCalled();
    expect(harness.goBack).not.toHaveBeenCalled();
  });

  it("stays put when nothing stands behind it to return to", () => {
    harness.canGoBack = false;
    mount();
    press("Close search");
    expect(harness.goBack).not.toHaveBeenCalled();
  });
});
