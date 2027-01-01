// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as platform from "../../test-support/answer-file-platform.js";
import type { CameraShot } from "./composer-camera.js";

/*
 * The camera a composer opens over itself. What can go wrong: the permission's answer comes after
 * the person has left, and the camera opens over another screen; it stays on behind the app or a
 * covered screen, or under the task list; a photo taken as it closes is kept, or left on the phone; a
 * refusal is argued with at once; a phone being turned shows it out of shape.
 */

const world = vi.hoisted(() => ({
  alert: vi.fn(),
  appState: new Set<(state: string) => void>(),
  back: new Set<() => boolean>(),
  covered: false,
  focused: true,
  granted: true,
  canAskAgain: true,
  asked: null as PromiseWithResolvers<{ granted: boolean }> | null,
  camera: null as { onCameraReady: () => void; onMountError: () => void; facing: string } | null,
  photo: null as PromiseWithResolvers<string> | null,
  readerFocus: vi.fn(),
}));

vi.mock("react-native", async () => {
  const React = await import("react");
  const { layoutReactNative } = await import("../../test-support/yoga-frames.js");
  return {
    ...layoutReactNative,
    AccessibilityInfo: { sendAccessibilityEvent: world.readerFocus },
    Alert: { alert: world.alert },
    AppState: {
      addEventListener: (_: string, listener: (state: string) => void) => {
        world.appState.add(listener);
        return { remove: () => world.appState.delete(listener) };
      },
    },
    BackHandler: {
      addEventListener: (_: string, listener: () => boolean) => {
        world.back.add(listener);
        return { remove: () => world.back.delete(listener) };
      },
    },
    Linking: { openSettings: vi.fn() },
    Modal: () => null,
    Pressable: ({
      ref,
      ...props
    }: Record<string, unknown> & { readonly ref?: { current: unknown } }) => {
      React.useLayoutEffect(() => {
        if (ref) ref.current = props["accessibilityLabel"];
      });
      return <layoutReactNative.Pressable {...props} />;
    },
  };
});
vi.mock("react-native-reanimated", async () => ({
  ...(await import("../../test-support/yoga-frames.js")).layoutReanimated,
  Easing: { bezier: () => undefined },
  interpolate: () => 0,
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: number) => ({ value }),
  // Nothing moves here: an animation is over as it starts.
  withTiming: (value: number, _: unknown, done?: (finished: boolean) => void) => {
    done?.(true);
    return value;
  },
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (run: () => void) => run() }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: async () => undefined },
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => world.focused }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
}));
vi.mock("expo-camera", async () => {
  const React = await import("react");
  return {
    Camera: {
      getCameraPermissionsAsync: async () => ({
        canAskAgain: world.canAskAgain,
        granted: world.granted,
      }),
      requestCameraPermissionsAsync: () =>
        (world.asked = Promise.withResolvers<{ granted: boolean }>()).promise,
    },
    CameraView: (props: NonNullable<typeof world.camera> & { ref?: { current: unknown } }) => {
      React.useLayoutEffect(() => {
        if (props.ref) props.ref.current = {};
      });
      world.camera = props;
      return <div data-testid="lens" />;
    },
  };
});
vi.mock("../platform/photo-file.js", () => ({
  takePhoto: () => (world.photo = Promise.withResolvers<string>()).promise,
}));
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
vi.mock("./load-camera-panel.js", async () => {
  const panel = await import("./camera-panel.js");
  return { loadCameraPanel: () => panel };
});
vi.mock("../shell/bottom-bar.js", () => ({
  useBottomBar: () => ({ bottom: 12, height: 48, left: 8, right: 8, width: 352 }),
}));
vi.mock("../shell/tab-dock-room.js", () => ({ useTabDockYield: () => undefined }));
vi.mock("../ui/pane.js", () => ({ usePaneGeometry: () => "", usePaneInView: () => true }));
vi.mock("../sidebar/sidebar-context.js", () => ({ useSidebarVisible: () => world.covered }));
vi.mock("../ui/glass.js", () => ({
  GlassSurface: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));

const { ComposerCameraLayer, useComposerCamera } = await import("./composer-camera.js");
const { Modal } = await import("../ui/modal.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLElement;
const onPhoto = vi.fn();
/** Whether the panel was still there as the control was told it had closed. */
const onClosed = vi.fn(() => lens() !== null);
let replacePlus: (control: ReactNode) => void;
let showSheet: (shown: boolean) => void;

function Plus({ take = onPhoto }: { readonly take?: CameraShot["onPhoto"] }) {
  const open = useComposerCamera();
  return <button aria-label="Camera" onClick={() => open({ onClosed, onPhoto: take })} />;
}
function Pane() {
  const [plus, setPlus] = useState<ReactNode>(<Plus />);
  const [sheet, setSheet] = useState(false);
  replacePlus = setPlus;
  showSheet = setSheet;
  return (
    <ComposerCameraLayer place={(panel) => panel} tabDock={false}>
      {plus}
      <Modal visible={sheet} />
    </ComposerCameraLayer>
  );
}
const draw = () => act(async () => root.render(<Pane />));
const lens = () => container.querySelector('[data-testid="lens"]');
const press = (label: string) =>
  act(async () => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());

beforeEach(async () => {
  Object.assign(world, {
    asked: null,
    canAskAgain: true,
    covered: false,
    focused: true,
    granted: true,
  });
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await draw();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("takes one photo once there is a picture, and is gone with it", async () => {
  await press("Camera");
  expect(lens()).not.toBeNull();
  // There is nothing to photograph yet.
  await press("Take photo");
  expect(world.photo).toBeNull();
  await act(async () => world.camera!.onCameraReady());
  await press("Take photo");
  await act(async () => world.photo!.resolve("file:///cache/shot.jpg"));
  expect(onPhoto).toHaveBeenCalledExactlyOnceWith({
    mediaType: "image/jpeg",
    name: expect.stringMatching(/^Photo \d\d\.\d\d\.\d\d\.jpg$/u),
    temporary: true,
    uri: "file:///cache/shot.jpg",
  });
  expect(lens()).toBeNull();
});

it("drops a photo that lands after the panel was closed", async () => {
  await press("Camera");
  await act(async () => world.camera!.onCameraReady());
  await press("Take photo");
  await press("Close camera");
  expect(lens()).toBeNull();
  await act(async () => world.photo!.resolve("file:///cache/late.jpg"));
  expect(onPhoto).not.toHaveBeenCalled();
  expect(platform.discardAttachmentSource).toHaveBeenCalledWith(
    expect.objectContaining({ uri: "file:///cache/late.jpg" }),
  );
});

it("sends the photo to the answer even after a Camera retry in the message box it replaced", async () => {
  const opening = Promise.withResolvers<"granted">();
  vi.spyOn(await import("./camera-panel.js"), "askForCamera").mockReturnValueOnce(opening.promise);
  await press("Camera");
  await press("Camera");
  expect(lens()).toBeNull();

  // A question replaces the message box before its camera has opened.
  const onAnswerPhoto = vi.fn();
  await act(async () => replacePlus(<Plus key="answer" take={onAnswerPhoto} />));
  await press("Camera");
  await act(async () => opening.resolve("granted"));
  expect(lens()).not.toBeNull();
  await act(async () => world.camera!.onCameraReady());
  await press("Take photo");
  await act(async () => world.photo!.resolve("file:///cache/answer.jpg"));
  expect(onPhoto).not.toHaveBeenCalled();
  expect(onAnswerPhoto).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ uri: "file:///cache/answer.jpg" }),
  );
});

it("goes with Back, the app leaving the screen, another screen, a sheet or the task list over it and the control that opened it", async () => {
  const ways: readonly (() => Promise<unknown>)[] = [
    () => act(async () => void [...world.back].at(-1)!()),
    () => act(async () => world.appState.forEach((listener) => listener("background"))),
    async () => {
      world.focused = false;
      await draw();
      world.focused = true;
      await draw();
    },
    async () => {
      world.covered = true;
      await draw();
      world.covered = false;
      await draw();
    },
    // A task's own sheets, such as Rename, take no focus from its screen.
    async () => {
      await act(async () => showSheet(true));
      expect(lens()).toBeNull();
      await act(async () => showSheet(false));
    },
    () => act(async () => replacePlus(null)),
  ];
  for (const leave of ways) {
    await press("Camera");
    expect(lens()).not.toBeNull();
    // Control Centre passing over it is not leaving.
    await act(async () => world.appState.forEach((listener) => listener("inactive")));
    expect(lens()).not.toBeNull();
    await leave();
    expect(lens()).toBeNull();
  }
  expect(world.back.size + world.appState.size).toBe(0);
});

it("takes a screen reader in, and hands it back once it is gone", async () => {
  await press("Camera");
  expect(world.readerFocus).toHaveBeenCalledExactlyOnceWith("Take photo", "focus");
  expect(onClosed).not.toHaveBeenCalled();
  await press("Close camera");
  expect(onClosed).toHaveBeenCalledOnce();
  expect(onClosed).toHaveReturnedWith(false);
});

// Its size is layout's alone, so it is right in the very frame a phone is turned in.
it.each([
  ["a phone", { height: 860, width: 412 }],
  ["a phone turned", { height: 380, width: 860 }],
  ["a narrow pane", { height: 1100, width: 320 }],
  ["a square one", { height: 560, width: 600 }],
  ["an unfolded one beside the task list", { height: 670, width: 590 }],
])(
  "is as large as the bar and the room allow on %s, and never wider than a photo",
  async (_, window) => {
    await press("Camera");
    const { layout } = await import("../../test-support/yoga-frames.js");
    // In the frame a phone turns or unfolds, the same views have just been another size.
    const frames = await layout(container, window, [
      { height: window.width, width: window.height },
      { height: window.height, width: window.width + 360 },
    ]);
    const panel = frames.frame(container.querySelector('[data-testid="camera-panel"]')!);
    const bar = window.width - 16;
    const height = Math.min(window.height * 0.68, (bar * 4) / 3);
    const width = Math.min(bar, (height * 4) / 3);
    // To the nearest point.
    const off = (is: number, wanted: number) => Math.abs(is - wanted);
    expect(off(panel.height, height)).toBeLessThanOrEqual(1);
    expect(off(panel.width, width)).toBeLessThanOrEqual(1);
    expect(off(panel.x + panel.width / 2, window.width / 2)).toBeLessThanOrEqual(1);
    expect(off(panel.y + panel.height, window.height - 12)).toBeLessThanOrEqual(1);
  },
);

it("asks on the first tap, and never opens for an answer that comes after the person left", async () => {
  world.granted = false;
  await press("Camera");
  world.focused = false;
  await draw();
  await act(async () => world.asked!.resolve({ granted: true }));
  world.focused = true;
  await draw();
  expect(lens()).toBeNull();
  // Asked again and allowed, it opens.
  await press("Camera");
  await act(async () => world.asked!.resolve({ granted: true }));
  expect(lens()).not.toBeNull();
});

it("takes a refusal quietly, and points to Settings only once it can no longer ask", async () => {
  world.granted = false;
  await press("Camera");
  await act(async () => world.asked!.resolve({ granted: false }));
  expect(world.alert).not.toHaveBeenCalled();
  world.canAskAgain = false;
  await press("Camera");
  expect(lens()).toBeNull();
  expect(world.alert).toHaveBeenCalledOnce();
  expect(world.alert.mock.calls[0]![2]).toMatchObject([
    { text: "Cancel" },
    { text: "Open Settings" },
  ]);
});

it("says so when no camera can be used", async () => {
  await press("Camera");
  await act(async () => world.camera!.onMountError());
  expect(lens()).toBeNull();
  expect(world.alert).toHaveBeenCalledOnce();
});
