// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

interface Drawn {
  readonly children?: ReactNode;
}
vi.mock("react-native", () => ({
  Pressable: (props: Drawn) => <button type="button">{props.children}</button>,
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: (props: Drawn) => <div>{props.children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    // Only the status row comes and goes with a motion of its own.
    View: (props: Drawn & { readonly entering?: unknown }) => (
      <div data-row={props.entering ? "" : undefined}>{props.children}</div>
    ),
  },
  useAnimatedStyle: (run: () => unknown) => run(),
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number) => value,
}));
vi.mock("../theme.js", () => ({ color: {}, plateFill: "", space: {}, touchTarget: 44 }));
vi.mock("../ui/motion.js", () => ({ appear: "appear", duration: { enter: 0 }, exit: "exit" }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: Drawn) => <span>{props.children}</span>,
}));

import { MessageDelivery } from "./message-delivery.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

it("keeps the row and its buttons when only its words change", () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const show = (waiting: string, phase: "waiting" | "restoring" = "waiting", attempted = false) => {
    act(() =>
      root!.render(
        <MessageDelivery
          attempted={attempted}
          inline
          onAction={() => undefined}
          phase={phase}
          showStatus
          since={0}
          waiting={waiting}
        >
          <i />
        </MessageDelivery>,
      ),
    );
    return container.querySelector<HTMLElement>("[data-row]")!;
  };
  const row = show("Waiting to send");
  const button = row.querySelector("button");
  expect(button).not.toBeNull();
  expect(show("Sends when Studio Mac wakes")).toBe(row);
  expect(row.textContent).toContain("Sends when Studio Mac wakes");
  expect(row.querySelector("button")).toBe(button);
  expect(show("Waiting to send", "waiting", true)).toBe(row);
  expect(row.textContent).toContain("Not confirmed yet. It may have arrived.");
  expect(show("", "restoring")).not.toBe(row);
});
