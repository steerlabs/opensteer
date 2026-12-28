// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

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
    <div data-list="">
      {props.ListHeaderComponent}
      {props.data.length === 0
        ? props.ListEmptyComponent
        : props.data.map((item) => (
            <div data-result="" key={props.keyExtractor(item as never)}>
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

it("lists mobile Find matches newest first and keeps descending order across Older matches", async () => {
  const entry = (id: string, createdAt: string, text: string) => ({
    author: { kind: "human", displayName: "Alex", userId: "usr" },
    content: [{ text, type: "text" }],
    createdAt,
    id,
  });
  const searchThreadMessages = vi.fn(async (input: { before?: string }) =>
    input.before
      ? {
          messages: [
            entry("msg_1", "2026-12-01T10:00:00.000Z", "First invoice note"),
            entry("msg_2", "2026-12-10T10:00:00.000Z", "Second invoice note"),
          ],
          window: { nextBefore: null },
        }
      : {
          messages: [
            entry("msg_3", "2026-12-20T10:00:00.000Z", "Third invoice note"),
            entry("msg_4", "2026-12-26T10:00:00.000Z", "Fourth invoice note"),
          ],
          window: { nextBefore: "before-3" },
        },
  );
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
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "invoice",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  });

  const texts = () =>
    [...container.querySelectorAll("[data-result]")].map((row) => row.textContent ?? "");

  expect(
    texts().map((text) => text.match(/(?:First|Second|Third|Fourth) invoice note/)?.[0]),
  ).toEqual(["Fourth invoice note", "Third invoice note"]);

  const olderButton = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Older matches",
  )!;
  await act(async () => {
    olderButton.click();
  });

  expect(
    texts().map((text) => text.match(/(?:First|Second|Third|Fourth) invoice note/)?.[0]),
  ).toEqual([
    "Fourth invoice note",
    "Third invoice note",
    "Second invoice note",
    "First invoice note",
  ]);
});
