// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/*
 * What stands alone on the phone. What can go wrong: on iOS it is a modal, which doesn't come up
 * while a sheet is open; the camera under it goes on; or the screens it covers start anew.
 */
const native = vi.hoisted(() => ({ ios: true }));
vi.mock("react-native", () => ({
  Modal: ({ children }: { children: ReactNode }) => <section data-modal>{children}</section>,
  StyleSheet: { absoluteFill: {} },
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  initialWindowMetrics: null,
  SafeAreaProvider: ({ children }: { children: ReactNode }) => <div data-insets>{children}</div>,
}));
vi.mock("../../modules/native-layout/index.js", () => ({
  loadNativeOnlyWindowView: () =>
    native.ios
      ? ({ children }: { children: ReactNode }) => <main data-window>{children}</main>
      : null,
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.resetModules();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

it.each([
  ["a window of its own on iOS", true, "[data-window]", "[data-modal]"],
  ["the modal on Android, which is one there", false, "[data-modal]", "[data-window]"],
])("is %s, over what stays as it was", async (_what, ios, one, other) => {
  native.ios = ios;
  const { OnlyWindow } = await import("./only-window.js");
  const { useModalOver } = await import("./modal.js");
  function Typing() {
    return <input data-covered={useModalOver()} />;
  }
  const draw = (over: boolean) =>
    act(async () =>
      root.render(
        <>
          <Typing />
          {over ? <OnlyWindow>Join Acme</OnlyWindow> : null}
        </>,
      ),
    );
  await draw(false);
  const input = container.querySelector("input")!;
  input.value = "half a sentence";
  await draw(true);
  // It keeps clear of the phone's own bars where it stands, not where the app does.
  expect(container.querySelector(`${one} [data-insets]`)!.textContent).toBe("Join Acme");
  expect(container.querySelector(other)).toBeNull();
  expect(input.dataset["covered"]).toBe("true");
  await draw(false);
  expect(container.querySelector("input")).toBe(input);
  expect(input.value).toBe("half a sentence");
  expect(input.dataset["covered"]).toBe("false");
});
