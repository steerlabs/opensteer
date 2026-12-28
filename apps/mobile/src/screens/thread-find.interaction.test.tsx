// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Find in conversation, a route sheet. What can go wrong: the sheet draws a native header with a
 * Done beside the sheets' one bar, or its "no longer open" state adds a second way out under it;
 * the bar sits beside the results rather than as their list's held first item, so iOS sizes the
 * wrong view to each detent; a result opens anything but the conversation at its message.
 */

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  goBack: vi.fn(),
  selection: { deploymentId: "dep", hostClient: null as unknown },
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => <i role="progressbar" />,
  FlatList: (props: {
    data: readonly unknown[];
    keyExtractor: (item: never) => string;
    ListEmptyComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    ListHeaderComponent?: ReactNode;
    renderItem: (info: { item: never }) => ReactNode;
    stickyHeaderIndices?: readonly number[];
  }) => (
    <div data-list="" data-sticky={props.stickyHeaderIndices?.join(",")}>
      {props.ListHeaderComponent}
      {props.data.length === 0
        ? props.ListEmptyComponent
        : props.data.map((item) => (
            <div key={props.keyExtractor(item as never)}>
              {props.renderItem({ item: item as never })}
            </div>
          ))}
      {props.ListFooterComponent}
    </div>
  ),
  Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
  Pressable: (props: {
    accessibilityHint?: string;
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) => (
    <button
      aria-description={props.accessibilityHint}
      aria-label={props.accessibilityLabel}
      onClick={props.onPress}
    >
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles },
  TextInput: (props: {
    accessibilityLabel: string;
    onChangeText: (value: string) => void;
    onSubmitEditing: () => void;
    value: string;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      onChange={(event) => props.onChangeText(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") props.onSubmitEditing();
      }}
      value={props.value}
    />
  ),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    popTo: (name: string, params: object) => ({ payload: { name, params }, type: "POP_TO" }),
  },
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => ({
      index: 2,
      routes: [
        { name: "Home", params: { deploymentId: "dep" } },
        { name: "Thread", params: { deploymentId: "dep", threadId: "thr" } },
        { name: "ThreadFind", params: { deploymentId: "dep", threadId: "thr" } },
      ],
    }),
    goBack: harness.goBack,
  }),
}));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(
    () => harness.selection.hostClient,
  ),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileSelector: (select: (state: unknown) => unknown) =>
    select({ rows: [{ deploymentId: "dep" }], selection: harness.selection }),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  SecondaryButton: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/screen.js", () => ({
  useListContentInsets: () => ({ paddingBottom: 24, paddingLeft: 16, paddingRight: 16 }),
}));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));

const { ThreadFindScreen } = await import("./thread-find.js");
const { heldConnection } = await import("../../test-support/gate-mocks.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  harness.dispatch.mockReset();
  harness.goBack.mockReset();
  harness.selection = { deploymentId: "dep", hostClient: null };
});

function render(): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(<ThreadFindScreen route={{ params: { deploymentId: "dep", threadId: "thr" } }} />),
  );
  return container;
}

/** Every control drawn, by what it is called. */
function controls(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll("button")].map(
    (each) => each.getAttribute("aria-label") ?? each.textContent,
  );
}

describe("Find in conversation", () => {
  it("says a computer no longer open under the sheet's bar, with Close its one way out", () => {
    harness.selection = { deploymentId: "other", hostClient: null };
    const container = render();
    expect(container.textContent).toContain("This Opensteer is no longer open.");
    expect(container.querySelector('[data-testid="sheet-bar"] h1')?.textContent).toBe("Find");
    expect(controls(container)).toEqual(["Close"]);
    act(() => container.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
    expect(harness.goBack).toHaveBeenCalledOnce();
  });

  it("holds its bar and field as the results list's first item, and opens a result at its message", async () => {
    const searchThreadMessages = vi.fn(async () => ({
      messages: [
        {
          author: { kind: "person", name: "Alex", userId: "usr" },
          content: [{ text: "The ferry leaves at nine", type: "text" }],
          createdAt: "2026-11-14T12:00:00.000Z",
          id: "msg_1",
        },
      ],
      window: { nextBefore: null },
    }));
    harness.selection = {
      deploymentId: "dep",
      hostClient: { connection: heldConnection(), searchThreadMessages },
    };
    const container = render();
    const list = container.firstElementChild!;
    expect(list.hasAttribute("data-list")).toBe(true);
    expect(list.getAttribute("data-sticky")).toBe("0");
    const held = list.firstElementChild!;
    expect(held.querySelector('[data-testid="sheet-bar"] h1')?.textContent).toBe("Find");
    expect(held.querySelector('[aria-label="Find in conversation"]')).not.toBeNull();
    // The bar's Close is the sheet's one way out: no Done beside it.
    expect(controls(container)).toEqual(["Close"]);

    const field = container.querySelector<HTMLInputElement>('[aria-label="Find in conversation"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "ferry",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    });
    expect(searchThreadMessages).toHaveBeenCalledWith({ query: "ferry", threadId: "thr" });
    const result = [...container.querySelectorAll("button")].find((each) =>
      each.textContent?.includes("The ferry leaves at nine"),
    )!;
    act(() => result.click());
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: {
        name: "Thread",
        params: { deploymentId: "dep", messageId: "msg_1", threadId: "thr" },
      },
      type: "POP_TO",
    });
  });

  it("says a search was not made while offline, and makes it once the connection returns", async () => {
    const searchThreadMessages = vi.fn(async () => ({
      messages: [],
      window: { nextBefore: null },
    }));
    const hostClient = { connection: heldConnection("recovering"), searchThreadMessages };
    harness.selection = { deploymentId: "dep", hostClient };
    const container = render();
    const field = container.querySelector<HTMLInputElement>('[aria-label="Find in conversation"]')!;
    const submit = () =>
      act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "ferry",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    expect(searchThreadMessages).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Not searched. You're offline.");
    expect(container.textContent).not.toContain("Couldn't search");
    hostClient.connection = heldConnection();
    await submit();
    expect(searchThreadMessages).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Not searched");
  });
});
