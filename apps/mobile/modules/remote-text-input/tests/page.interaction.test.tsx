// @vitest-environment happy-dom
import { act, createRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { createMobileBrowserEditing } from "../../../src/browser/browser-editing.js";
import { BrowserEditingStore, type BrowserCommand } from "@opensteer/client/host";
const harness = vi.hoisted(() => ({
  proxy: null as null | {
    onEvent: (event: import("@opensteer/client/editing").EditingProxyEvent) => void;
    context: unknown;
    focused: boolean;
    softKeyboard: boolean;
    finishCompositionRequest?: number;
  },
  contexts: [] as unknown[],
  flattenViews: false,
  legacy: null as null | {
    value: string;
    onKeyPress(event: { nativeEvent: { key: string } }): void;
    onChangeText(text: string): void;
    onSubmitEditing(): void;
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  View: ({
    children,
    collapsable,
    testID,
    pointerEvents,
    style,
  }: {
    children?: ReactNode;
    collapsable?: boolean;
    testID?: string;
    pointerEvents?: string;
    style?: { overflow?: string };
  }) => {
    // Model the native parent changes Fabric makes for layout-only views.
    const native =
      !harness.flattenViews ||
      collapsable === false ||
      testID !== undefined ||
      pointerEvents === "none" ||
      style?.overflow === "hidden";
    return native ? <div>{children}</div> : <>{children}</>;
  },
  TextInput: (props: NonNullable<typeof harness.legacy>) => {
    harness.legacy = props;
    return <input aria-label="Type into the page" value={props.value} readOnly />;
  },
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("@react-navigation/elements", async () => ({
  HeaderHeightContext: (await import("react")).createContext<number | undefined>(undefined),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => undefined, setOptions: () => undefined }),
}));
vi.mock("../src/remote-text-input.js", () => ({
  RemoteTextInput: (props: {
    onEvent: (event: import("@opensteer/client/editing").EditingProxyEvent) => void;
    context: unknown;
    focused: boolean;
    softKeyboard: boolean;
    finishCompositionRequest?: number;
  }) => {
    harness.proxy = props;
    harness.contexts.push(props.context);
    return <div data-native-proxy />;
  },
}));
vi.mock("../../../src/ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Notice: () => null,
}));
vi.mock("../../../src/ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../../../src/browser/browser-stream.js", () => ({
  BrowserStream: () => null,
  submitBrowserCommand: () => true,
  useBrowserFeedState: () => ({ status: "live" }),
}));
vi.mock("../../../src/browser/chrome-sign-in-action.js", () => ({
  ChromeSignInAction: () => null,
}));
vi.mock("../../../src/browser/toolbar.js", async () => {
  const { View } = await import("react-native");
  return {
    ...(await import("../../../test-support/native-chrome.js")).toolbar,
    Toolbar: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
      <View collapsable={false} testID={testID}>
        {children}
      </View>
    ),
  };
});
vi.mock(
  "../../../src/ui/glass.js",
  async () => (await import("../../../test-support/native-chrome.js")).glass,
);
vi.mock(
  "react-native-gesture-handler",
  async () => (await import("../../../test-support/native-chrome.js")).gestureHandler,
);
vi.mock(
  "react-native-worklets",
  async () => (await import("../../../test-support/native-chrome.js")).worklets,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../../test-support/native-chrome.js")).reanimated,
);
vi.mock("../../../src/browser/agent-marks.js", () => ({ AgentMarks: () => null }));
vi.mock("../../../src/browser/place-foot.js", () => ({
  PlaceVoiceDock: () => null,
  usePlaceStatus: () => ({ height: 0, reserve: { value: 0 }, row: null }),
}));
vi.mock("../../../src/ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("../../../src/ui/chat-orb.js", () => ({ ChatOrb: () => null }));
vi.mock("../../../src/ui/motion.js", () => ({
  appear: undefined,
  duration: { enter: 0, exit: 0 },
  exit: undefined,
  move: undefined,
}));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({}));
vi.mock("../../../src/client/mobile-client.js", () => ({ operationDetail: () => "error" }));
vi.mock("../../../src/ui/action-review.js", () => ({ ActionReviewSheet: () => null }));
vi.mock("../../../src/ui/sheet.js", () => ({ Sheet: () => null }));
import { PageTyping } from "../../../src/browser/browser-page.js";
const context = {
  contextId: "00000000-0000-4000-8000-000000000001",
  field: { kind: "text", multiline: true, sensitive: true },
  caret: { x: 0.2, y: 0.3, height: 0.04 },
} as const;
const container = document.createElement("div");
document.body.append(container);
const root = createRoot(container);
afterEach(async () => {
  await act(async () => root.render(null));
  harness.proxy = null;
  harness.legacy = null;
});

it("preserves baseline Backspace intent through the production page and shared transport", async () => {
  const commands: BrowserCommand[] = [];
  const done = vi.fn();
  const port = createMobileBrowserEditing(
    {},
    "session",
    "srf_00000000-0000-4000-8000-000000000001",
    (command) => {
      commands.push(command);
      return true;
    },
    { write: async () => "written" },
  );
  const stop = port.activate(done);
  try {
    await act(async () =>
      root.render(<PageTyping legacy context={null} onDone={done} sendOperation={port.send} />),
    );
    const change = async (value: string) => act(async () => harness.legacy?.onChangeText(value));
    const backspace = async (value: string) => {
      await act(async () => harness.legacy?.onKeyPress({ nativeEvent: { key: "Backspace" } }));
      await change(value);
    };
    await change("a");
    await change("ab");
    await backspace("a");
    await backspace("");
    await backspace("");
    await change("👩‍💻");
    await backspace("");
    await change("c");
    await act(async () => harness.legacy?.onSubmitEditing());
    expect(done).not.toHaveBeenCalled();
    expect(harness.legacy?.value).toBe("");
    expect(
      commands
        .filter((command) => command.type === "clipboard.paste")
        .map((command) => command.text),
    ).toEqual(["a", "b", "👩‍💻", "c"]);
    expect(
      commands
        .filter((command) => command.type === "input.key")
        .map((command) => ({ action: command.action, key: command.key })),
    ).toEqual(
      ["Backspace", "Backspace", "Backspace", "Backspace", "Enter"].flatMap((key) => [
        { action: "down", key },
        { action: "up", key },
      ]),
    );
    const directory =
      process.env.OPENSTEER_MOBILE_EDITING_EVIDENCE_DIR ?? "/tmp/opensteer-mobile-editing";
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      `${directory}/baseline-journey.json`,
      JSON.stringify({ status: "passed-scripted-component-journey", commands }, null, 2),
    );
  } finally {
    stop();
  }
});

it("refuses a baseline replacement without an explicit Backspace intent", async () => {
  const send = vi.fn(() => true);
  const done = vi.fn();
  await act(async () =>
    root.render(<PageTyping legacy context={null} onDone={done} sendOperation={send} />),
  );
  await act(async () => harness.legacy?.onChangeText("ab"));
  await act(async () => harness.legacy?.onChangeText("a"));
  expect(done).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(1);
});
it("the page forwards native edits once and configures its sensitive field", async () => {
  const send = vi.fn(() => true);
  await act(async () =>
    root.render(<PageTyping context={context} onDone={() => undefined} sendOperation={send} />),
  );
  expect(harness.proxy?.context).toEqual(context);
  await act(async () =>
    harness.proxy?.onEvent({
      type: "input",
      inputType: "insertText",
      composing: false,
      proxy: { value: "👩‍💻", selectionStart: 5, selectionEnd: 5 },
    }),
  );
  expect(send).toHaveBeenCalledExactlyOnceWith({
    kind: "edit",
    edit: { contextId: context.contextId, text: "👩‍💻", before: "", after: "" },
  });
});
it("keeps the native proxy open when the remote operation is refused", async () => {
  const done = vi.fn();
  await act(async () =>
    root.render(<PageTyping context={context} onDone={done} sendOperation={() => false} />),
  );
  await act(async () =>
    harness.proxy?.onEvent({
      type: "input",
      inputType: "insertText",
      composing: false,
      proxy: { value: "a", selectionStart: 1, selectionEnd: 1 },
    }),
  );
  expect(done).not.toHaveBeenCalled();
});

it("ends native preedit when a remote pointer interrupts it", async () => {
  const send = vi.fn((_operation: import("@opensteer/client/editing").EditingOperation) => true);
  const control = createRef<import("../src/editing-proxy.js").NativeEditingProxyHandle>();
  await act(async () =>
    root.render(
      <PageTyping ref={control} context={context} onDone={() => undefined} sendOperation={send} />,
    ),
  );
  await act(async () => {
    harness.proxy?.onEvent({
      type: "compositionstart",
      proxy: { value: "", selectionStart: 0, selectionEnd: 0 },
    });
    harness.proxy?.onEvent({
      type: "compositionupdate",
      data: "に",
      proxy: { value: "に", selectionStart: 1, selectionEnd: 1, markedRange: { start: 0, end: 1 } },
    });
  });
  const previous = harness.proxy?.finishCompositionRequest ?? 0;
  await act(async () => control.current?.interrupt());
  expect(harness.proxy?.finishCompositionRequest ?? 0).toBeGreaterThan(previous);
  expect(
    send.mock.calls
      .map(([operation]) => operation)
      .filter((operation) => operation.kind === "edit"),
  ).toEqual([
    { kind: "edit", edit: { contextId: context.contextId, text: "に", before: "", after: "" } },
  ]);
});

it("lets native configuration end the old context without an extra unscoped finish request", async () => {
  const send = vi.fn((_operation: import("@opensteer/client/editing").EditingOperation) => true);
  const next = { ...context, contextId: "00000000-0000-4000-8000-000000000002" };
  const render = (field: typeof next) =>
    act(async () =>
      root.render(<PageTyping context={field} onDone={() => undefined} sendOperation={send} />),
    );
  await render(context);
  await act(async () => {
    harness.proxy?.onEvent({
      type: "compositionstart",
      proxy: { value: "", selectionStart: 0, selectionEnd: 0 },
    });
    harness.proxy?.onEvent({
      type: "compositionupdate",
      data: "に",
      proxy: { value: "に", selectionStart: 1, selectionEnd: 1, markedRange: { start: 0, end: 1 } },
    });
  });
  const requested = harness.proxy?.finishCompositionRequest;
  await render(next);
  expect(harness.proxy?.finishCompositionRequest).toBe(requested);
  await act(async () => {
    harness.proxy?.onEvent({
      type: "compositionend",
      data: "に",
      proxy: { value: "に", selectionStart: 1, selectionEnd: 1 },
    });
    harness.proxy?.onEvent({
      type: "input",
      inputType: "insertText",
      composing: false,
      proxy: { value: "a", selectionStart: 1, selectionEnd: 1 },
    });
    harness.proxy?.onEvent({
      type: "compositionstart",
      proxy: { value: "a", selectionStart: 1, selectionEnd: 1 },
    });
    harness.proxy?.onEvent({
      type: "compositionupdate",
      data: "한",
      proxy: {
        value: "a한",
        selectionStart: 2,
        selectionEnd: 2,
        markedRange: { start: 1, end: 2 },
      },
    });
    harness.proxy?.onEvent({
      type: "compositionend",
      data: "한",
      proxy: { value: "a한", selectionStart: 2, selectionEnd: 2 },
    });
  });
  expect(
    send.mock.calls
      .map(([operation]) => operation)
      .filter((operation) => operation.kind === "edit"),
  ).toEqual([
    { kind: "edit", edit: { contextId: context.contextId, text: "に", before: "", after: "" } },
    { kind: "edit", edit: { contextId: next.contextId, text: "a", before: "", after: "" } },
    { kind: "edit", edit: { contextId: next.contextId, text: "한", before: "", after: "" } },
  ]);
});

it.each([
  ["ios", false],
  ["ios", true],
  ["android", false],
  ["android", true],
] as const)(
  "forwards %s hardware page keys with the soft keyboard closed (negotiated=%s)",
  async (platform, negotiated) => {
    const { Platform } = await import("react-native");
    Platform.OS = platform as typeof Platform.OS;
    const commands: BrowserCommand[] = [];
    const store = new BrowserEditingStore((_session, _surface, command) => {
      commands.push(command);
    });
    if (negotiated) store.negotiate("session", 1);
    const port = createMobileBrowserEditing(
      negotiated ? { browserFrames: { editing: store } } : {},
      "session",
      "srf_00000000-0000-4000-8000-000000000001",
      (command) => {
        commands.push(command);
        return true;
      },
      { write: async () => "written" },
    );
    const stop = port.activate(() => undefined);
    try {
      await act(async () =>
        root.render(
          <PageTyping
            context={null}
            softKeyboard={false}
            sendOperation={port.send}
            onDone={() => undefined}
          />,
        ),
      );
      expect(harness.proxy?.focused).toBe(true);
      expect(harness.proxy?.softKeyboard).toBe(false);
      expect(container.querySelector('[data-testid="page-typing"]')).toBeNull();
      for (const key of [
        "Tab",
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "PageUp",
        "PageDown",
        " ",
        "Escape",
        "Enter",
      ]) {
        for (const type of ["keydown", "keyup"] as const)
          await act(async () =>
            harness.proxy?.onEvent({
              type,
              key,
              code: key === " " ? "Space" : key,
              control: false,
              meta: false,
              shift: false,
              alt: false,
              altGraph: false,
              location: 0,
              repeat: false,
              composing: false,
            }),
          );
      }
      expect(
        commands.filter((command) => command.type === "input.key").map((command) => command.key),
      ).toEqual([
        "Tab",
        "Tab",
        "ArrowLeft",
        "ArrowLeft",
        "ArrowRight",
        "ArrowRight",
        "ArrowUp",
        "ArrowUp",
        "ArrowDown",
        "ArrowDown",
        "PageUp",
        "PageUp",
        "PageDown",
        "PageDown",
        " ",
        " ",
        "Escape",
        "Escape",
        "Enter",
        "Enter",
      ]);
    } finally {
      stop();
    }
  },
);

it("keeps the native responder mounted when the page opens and closes its keyboard", async () => {
  harness.flattenViews = true;
  const done = vi.fn();
  const context = {
    contextId: "00000000-0000-4000-8000-000000000001",
    field: { kind: "text", multiline: false, sensitive: false },
    caret: null,
  } as const;
  const render = async (softKeyboard: boolean) =>
    act(async () => {
      root.render(
        <PageTyping
          focused
          softKeyboard={softKeyboard}
          context={context}
          onDone={done}
          sendOperation={() => true}
        />,
      );
    });
  try {
    await render(false);
    const input = container.querySelector("[data-native-proxy]");
    expect(input).not.toBeNull();
    for (const open of [true, false, true]) {
      await render(open);
      expect(container.querySelector("[data-native-proxy]")).toBe(input);
    }
    await act(async () => harness.proxy?.onEvent({ type: "blur" }));
    expect(done).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.render(null));
    harness.flattenViews = false;
  }
});
