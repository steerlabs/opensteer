// @vitest-environment happy-dom

import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PopUps } from "./pop-up.js";

/*
 * What can go wrong: a pop-up leaves under a finger, behind a sheet or while the app is away; a
 * failure leaves by itself; a screen reader is not told; its action or Close does nothing.
 */
const state = vi.hoisted(() => ({ announced: [] as string[], foreground: true }));

vi.mock("react-native", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).reactNative,
  AccessibilityInfo: {
    announceForAccessibility: (words: string) => void state.announced.push(words),
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: {
      children?: ReactNode;
      onTouchEnd?: () => void;
      onTouchStart?: () => void;
      testID?: string;
    }) => (
      <div data-testid={props.testID} onMouseDown={props.onTouchStart} onMouseUp={props.onTouchEnd}>
        {props.children}
      </div>
    ),
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 34, left: 0, right: 0, top: 59 }),
}));
vi.mock("./foreground.js", () => ({ useAppForeground: () => state.foreground }));
vi.mock("./motion.js", () => ({ descend: null, exit: null, move: null }));
vi.mock("./symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-icon={props.name} />,
}));
vi.mock("./primitives.js", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).primitives,
}));

const { PopUpProvider, usePopUps } = await import("./pop-up.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let popUps: PopUps;

function Holder(): ReactNode {
  const held = usePopUps();
  useEffect(() => {
    popUps = held;
  }, [held]);
  return null;
}
function render(covered = false) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root!.render(
      <PopUpProvider covered={covered}>
        <Holder />
      </PopUpProvider>,
    ),
  );
}
const cards = () => [...document.querySelectorAll<HTMLElement>('[data-testid^="pop-up-"]')];
const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  state.announced = [];
  state.foreground = true;
  vi.useRealTimers();
});

it("leaves by itself, but never under a finger, behind a sheet or while the app is away", () => {
  render();
  act(() => popUps.done("Saved"));
  expect(state.announced).toEqual(["Saved"]);
  act(() => {
    cards()[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  wait(60_000);
  expect(cards()).toHaveLength(1);
  act(() => {
    cards()[0]!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  render(true);
  wait(60_000);
  expect(cards()).toHaveLength(1);
  state.foreground = false;
  render();
  wait(60_000);
  expect(cards()).toHaveLength(1);
  state.foreground = true;
  render(true);
  render();
  wait(5_000);
  expect(cards()).toHaveLength(0);
});

it("keeps a failure until it is closed or acted on, and says why", () => {
  render();
  const run = vi.fn();
  act(() =>
    popUps.failed({
      title: "Couldn’t open that link",
      detail: "Try opening it again.",
      action: { label: "Try again", run },
    }),
  );
  wait(600_000);
  expect(cards()[0]!.dataset["testid"]).toBe("pop-up-failed");
  expect(state.announced).toEqual(["Couldn’t open that link. Try opening it again."]);
  const press = (label: string) =>
    act(() => {
      cards()[0]!.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click();
    });
  press("Try again");
  expect(run).toHaveBeenCalledOnce();
  expect(cards()).toHaveLength(0);
  act(() => popUps.failed("Couldn’t save."));
  press("Close");
  expect(cards()).toHaveLength(0);
});
