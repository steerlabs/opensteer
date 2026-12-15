// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createOverlayPortalLayer,
  OverlayPortal,
  OverlayPortalProvider,
  useOverlayBack,
} from "./overlay-portal.js";
import { Sheet } from "./sheet.js";

/** The system's Back, and the `Modal` the sheet presents, as a test drives them. */
const system = vi.hoisted(() => ({
  backListeners: [] as (() => boolean)[],
  modalClose: null as (() => void) | null,
  pressBack(): boolean {
    // As React Native runs them: the newest listener first, until one takes it.
    for (const listener of [...system.backListeners].reverse()) if (listener()) return true;
    return false;
  },
}));

vi.mock("react-native", () => {
  const View = (props: {
    readonly children?: ReactNode;
    readonly importantForAccessibility?: string;
  }) => (
    <div data-important-for-accessibility={props.importantForAccessibility}>{props.children}</div>
  );
  return {
    BackHandler: {
      addEventListener: (_event: string, listener: () => boolean) => {
        system.backListeners.push(listener);
        return {
          remove: () => {
            system.backListeners = system.backListeners.filter((item) => item !== listener);
          },
        };
      },
    },
    KeyboardAvoidingView: View,
    Modal: (props: { readonly children?: ReactNode; readonly onRequestClose?: () => void }) => {
      system.modalClose = props.onRequestClose ?? null;
      return <section data-modal>{props.children}</section>;
    },
    Platform: { OS: "android" },
    Pressable: View,
    ScrollView: View,
    StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    TextInput: { State: { currentlyFocusedInput: () => null } },
    View,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
  SafeAreaView: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../theme.js", () => ({
  color: new Proxy({}, { get: () => "#000000" }),
  controlFontScaleLimit: 1.3,
  space: new Proxy({}, { get: () => 8 }),
  touchTarget: 44,
}));
vi.mock("./primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let element: HTMLDivElement;
let root: Root;

beforeEach(() => {
  system.backListeners = [];
  system.modalClose = null;
  element = document.createElement("div");
  root = createRoot(element);
});

afterEach(() => {
  act(() => root.unmount());
});

/** How many times `text` is drawn. */
function count(text: string): number {
  return (element.textContent ?? "").split(text).length - 1;
}

/** An open menu: drawn in its window's layer, holding that window's Back while open. */
function OpenMenu(props: { readonly label: string; readonly onBack: () => void }): ReactNode {
  useOverlayBack(true, props.onBack);
  return (
    <OverlayPortal>
      <b data-layer-entry>{props.label}</b>
    </OverlayPortal>
  );
}

it("draws each portal once, in the layer of the window it is in", () => {
  const outer = createOverlayPortalLayer();
  const inner = createOverlayPortalLayer();
  act(() =>
    root.render(
      <OverlayPortalProvider layer={outer}>
        <OpenMenu label="app menu" onBack={() => undefined} />
        <section data-window="sheet">
          <OverlayPortalProvider layer={inner}>
            <OpenMenu label="sheet menu" onBack={() => undefined} />
          </OverlayPortalProvider>
        </section>
      </OverlayPortalProvider>,
    ),
  );

  expect(count("app menu")).toBe(1);
  expect(count("sheet menu")).toBe(1);
  // The sheet's menu is drawn inside the sheet's window, the app's outside it.
  const sheet = element.querySelector('[data-window="sheet"]')!;
  expect(sheet.textContent).toContain("sheet menu");
  expect(sheet.textContent).not.toContain("app menu");
});

it("draws nothing for a portal outside every layer", () => {
  act(() => root.render(<OpenMenu label="stray menu" onBack={() => undefined} />));
  expect(element.textContent).toBe("");
});

it("routes a window's Back to the overlay opened last in it, and to no other layer's", () => {
  const outer = createOverlayPortalLayer();
  const inner = createOverlayPortalLayer();
  const appBack = vi.fn();
  const firstSheetBack = vi.fn();
  const lastSheetBack = vi.fn();
  act(() =>
    root.render(
      <OverlayPortalProvider layer={outer}>
        <OpenMenu label="app menu" onBack={appBack} />
        <OverlayPortalProvider layer={inner}>
          <OpenMenu label="first" onBack={firstSheetBack} />
          <OpenMenu label="last" onBack={lastSheetBack} />
        </OverlayPortalProvider>
      </OverlayPortalProvider>,
    ),
  );

  expect(inner.dismissTop()).toBe(true);
  expect(lastSheetBack).toHaveBeenCalledTimes(1);
  expect(firstSheetBack).not.toHaveBeenCalled();
  expect(appBack).not.toHaveBeenCalled();

  expect(outer.dismissTop()).toBe(true);
  expect(appBack).toHaveBeenCalledTimes(1);
});

it("answers the system's Back in the app's layer only while something is open in it", () => {
  const onBack = vi.fn();
  act(() => root.render(<OverlayPortalProvider hardwareBack>{null}</OverlayPortalProvider>));
  expect(system.backListeners).toHaveLength(0);

  act(() =>
    root.render(
      <OverlayPortalProvider hardwareBack>
        <OpenMenu label="menu" onBack={onBack} />
      </OverlayPortalProvider>,
    ),
  );
  expect(system.pressBack()).toBe(true);
  expect(onBack).toHaveBeenCalledTimes(1);

  act(() => root.render(<OverlayPortalProvider hardwareBack>{null}</OverlayPortalProvider>));
  expect(system.backListeners).toHaveLength(0);
  expect(system.pressBack()).toBe(false);
});

it("draws a menu opened in a sheet in the sheet's own layer, and Back closes it before the sheet", () => {
  const appLayer = createOverlayPortalLayer();
  const onClose = vi.fn();
  const menuBack = vi.fn();
  const render = (menuOpen: boolean) =>
    act(() =>
      root.render(
        <OverlayPortalProvider layer={appLayer}>
          <Sheet anchor={false} footer={null} onClose={onClose} open title="Add account">
            {menuOpen ? <OpenMenu label="runtime menu" onBack={menuBack} /> : null}
          </Sheet>
        </OverlayPortalProvider>,
      ),
    );

  render(true);
  // Drawn inside the sheet's `Modal` — the window above the app's — and only there.
  expect(count("runtime menu")).toBe(1);
  expect(element.querySelector("[data-modal]")?.textContent).toContain("runtime menu");
  expect(appLayer.dismissTop()).toBe(false);

  // The `Modal` takes the system's Back: the menu answers it, and the sheet stays.
  act(() => system.modalClose?.());
  expect(menuBack).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();

  // With the menu gone, Back closes the sheet.
  render(false);
  act(() => system.modalClose?.());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("hides the background window from Android accessibility only while an overlay is open", () => {
  const render = (open: boolean) =>
    act(() =>
      root.render(
        <OverlayPortalProvider>
          <span data-bg>screen</span>
          {open ? <OpenMenu label="menu" onBack={() => undefined} /> : null}
        </OverlayPortalProvider>,
      ),
    );

  render(false);
  const host = element.querySelector("[data-important-for-accessibility]")!;
  expect(host.getAttribute("data-important-for-accessibility")).toBe("auto");

  render(true);
  expect(host.getAttribute("data-important-for-accessibility")).toBe("no-hide-descendants");

  render(false);
  expect(host.getAttribute("data-important-for-accessibility")).toBe("auto");
});
