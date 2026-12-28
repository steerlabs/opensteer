// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  goBack: vi.fn(),
  routes: [] as { name: string; params?: object }[],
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
    push: (name: string, params: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => ({ index: harness.routes.length - 1, routes: harness.routes }),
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
  harness.routes = [];
  harness.selection = { deploymentId: "dep", hostClient: null };
});

async function searchAndOpenResult(): Promise<void> {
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
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(<ThreadFindScreen route={{ params: { deploymentId: "dep", threadId: "thr" } }} />),
  );
  const field = container.querySelector<HTMLInputElement>('[aria-label="Find in conversation"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "ferry");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  });
  const result = [...container.querySelectorAll("button")].find((each) =>
    each.textContent?.includes("The ferry leaves at nine"),
  )!;
  act(() => result.click());
}

describe("Find in conversation navigation", () => {
  it("dismisses Find and pushes Thread when opened over a companion page with no Thread below", async () => {
    harness.routes = [
      { name: "Home", params: { deploymentId: "dep" } },
      { name: "WorkspaceBrowser", params: { deploymentId: "dep" } },
      { name: "ThreadFind", params: { deploymentId: "dep", threadId: "thr" } },
    ];
    await searchAndOpenResult();
    expect(harness.goBack).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: {
        name: "Thread",
        params: { deploymentId: "dep", messageId: "msg_1", threadId: "thr" },
      },
      type: "PUSH",
    });
  });

  it("pushes instead of overwriting a different Thread below WorkspaceBrowser", async () => {
    harness.routes = [
      { name: "Home", params: { deploymentId: "dep" } },
      { name: "Thread", params: { deploymentId: "dep", threadId: "other" } },
      { name: "WorkspaceBrowser", params: { deploymentId: "dep" } },
      { name: "ThreadFind", params: { deploymentId: "dep", threadId: "thr" } },
    ];
    await searchAndOpenResult();
    expect(harness.goBack).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: {
        name: "Thread",
        params: { deploymentId: "dep", messageId: "msg_1", threadId: "thr" },
      },
      type: "PUSH",
    });
  });

  it("pops back to the matching Thread when Find was opened directly over it", async () => {
    harness.routes = [
      { name: "Home", params: { deploymentId: "dep" } },
      { name: "Thread", params: { deploymentId: "dep", threadId: "thr" } },
      { name: "ThreadFind", params: { deploymentId: "dep", threadId: "thr" } },
    ];
    await searchAndOpenResult();
    expect(harness.goBack).not.toHaveBeenCalled();
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: {
        name: "Thread",
        params: { deploymentId: "dep", messageId: "msg_1", threadId: "thr" },
      },
      type: "POP_TO",
    });
  });
});
