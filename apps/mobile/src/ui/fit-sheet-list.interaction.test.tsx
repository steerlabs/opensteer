// @vitest-environment happy-dom
import { act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

/*
 * A sheet beside iPhone Duo's vertical bar. What can go wrong: a short sheet keeps clear of a
 * column that nothing stands in over it, so it reads lopsided; or a tall one runs its Close and
 * rows under the time and battery.
 */

const duo = vi.hoisted(() => ({ besideBar: true, os: "ios", sheet: 0 }));
const insets = { bottom: 0, left: 0, right: 84, top: 0 };

vi.mock("react-native", async () => {
  const { reactNative } = await import("../../test-support/tab-screen-mocks.js");
  return {
    ...reactNative,
    Platform: {
      get OS() {
        return duo.os;
      },
    },
    ScrollView: (props: { children?: ReactNode; ref?: Ref<object> }) => {
      useImperativeHandle(props.ref, () => ({
        measure: (heard: (x: number, y: number, width: number, height: number) => void) =>
          heard(0, 0, 450, duo.sheet),
      }));
      return <div>{props.children}</div>;
    },
    View: (props: { children?: ReactNode; style?: object }) => (
      <div data-style={JSON.stringify(props.style)}>{props.children}</div>
    ),
    useWindowDimensions: () => ({ fontScale: 1, height: 678, scale: 3, width: 466 }),
  };
});
vi.mock("react-native-safe-area-context", async () => {
  const { createContext, useContext } = await import("react");
  const SafeAreaInsetsContext = createContext(insets);
  return { SafeAreaInsetsContext, useSafeAreaInsets: () => useContext(SafeAreaInsetsContext) };
});
vi.mock("./pane.js", async () => {
  const { useSafeAreaInsets } = await import("react-native-safe-area-context");
  return { useContentInsets: useSafeAreaInsets };
});
vi.mock("./fit-sheet.js", async () => {
  const { createContext } = await import("react");
  return { SheetWindow: createContext({ bottom: 34, top: 0 }), useFitSheetHeight: () => 668 };
});
vi.mock("./vertical-bar.js", () => ({ useVerticalBar: () => duo.besideBar }));

const { FitSheetList } = await import("./fit-sheet-list.js");
const { useContentInsets } = await import("./pane.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => act(() => root?.unmount()));

function Bar() {
  return <b>{useContentInsets().right}</b>;
}
function draw(sheet: number, { besideBar = true, os = "ios" } = {}) {
  Object.assign(duo, { besideBar, os, sheet });
  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root!.render(
      <FitSheetList bar={<Bar />}>
        <i />
      </FitSheetList>,
    ),
  );
  const rows = JSON.parse(container.querySelector<HTMLElement>("[data-style]")!.dataset["style"]!);
  return { bar: Number(container.querySelector("b")!.textContent), rows };
}
/** The room the bar and the rows leave at the sheet's right for contents this tall. */
const right = (sheet: number, besideBar = true) => {
  const { bar, rows } = draw(sheet, { besideBar });
  return [bar, rows.paddingRight];
};

it("gives a sheet below the status items its full width, and keeps a taller one clear of them", () => {
  // Two and six rows, then seven, which with iOS's own space under them reach the battery.
  expect(right(184)).toEqual([0, 0]);
  expect(right(432)).toEqual([0, 0]);
  expect(right(494)).toEqual([84, 84]);
  expect(right(668)).toEqual([84, 84]);
  // A side inset with no vertical bar is something else's, such as a turned phone's camera.
  expect(right(184, false)).toEqual([84, 84]);
});

it("adds no space of its own under the rows where iOS already leaves the home indicator's", () => {
  expect(draw(184).rows.paddingBottom).toBe(0);
  expect(draw(184, { os: "android" }).rows.paddingBottom).toBe(12);
});
