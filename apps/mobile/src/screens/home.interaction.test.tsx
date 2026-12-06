// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Home is a new task's composer, and a task can't start before the computer
 * has answered. A first launch with no connection showed the composer under
 * the pill on iOS while the web showed the gate. A saved view keeps the
 * composer: on a cold offline launch, before any Host client exists, and as
 * the saved list hands over to the live one. What waits on the reader stands
 * above the live composer's invitation, while something does.
 *
 * Home's bar has a row for its Menu, and the stack lays Home out below it, so
 * nothing in Home clears it again. Beside iPhone Duo's vertical bar, where the
 * Menu stands in that bar, Home has no row and clears only the status bar.
 */

const harness = vi.hoisted(() => ({
  attached: true,
  focused: true,
  phoneSetup: vi.fn(() => false),
  notificationsIntro: vi.fn(),
  options: [] as object[],
  readyRevision: 0,
  saved: "pending" as "pending" | "saved" | "live",
  top: 0,
  verticalBar: false,
  waiting: true,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: () => ({}) },
  useIsFocused: () => harness.focused,
  useNavigation: () => ({
    dispatch: () => undefined,
    isFocused: () => true,
    setOptions: (options: object) => harness.options.push(options),
  }),
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({
    bottom: 0,
    left: 0,
    right: harness.verticalBar ? 84 : 0,
    top: harness.top,
  }),
}));
vi.mock("../ui/vertical-bar.js", () => ({ useVerticalBar: () => harness.verticalBar }));
vi.mock("../ui/composer-editor.js", () => ({ dismissKeyboard: () => undefined }));
vi.mock("../ui/connection-title.js", () => ({ ConnectionTitle: () => null }));
vi.mock("../ui/connection-gate.js", () => ({
  Gated: (props: { children: unknown; gate: unknown }) => props.gate ?? props.children,
}));
vi.mock("../ui/screen.js", () => ({ Screen: (props: { children: unknown }) => props.children }));
vi.mock("../ui/mobile-client-context.js", () => ({
  // Whether a request waits on the reader (`needsYouShown`).
  useHostValue: (client: unknown) => client !== null && harness.waiting,
  useMobileSelector: (select: (snapshot: unknown) => unknown) =>
    select({
      rows: [{ deploymentId: "dep_1", name: "Mac mini", signIn: null }],
      selection: { deploymentId: "dep_1", session: null },
    }),
  useSavedSurface: () =>
    harness.saved === "saved" ? { source: "saved", userId: "usr_1" } : { source: harness.saved },
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => "gate",
  useAttachedHostOf: () =>
    harness.attached
      ? {
          watchPersonalResource: () => () => undefined,
          connection: {
            getSnapshot: () => ({ readyRevision: harness.readyRevision }),
            subscribe: () => () => undefined,
          },
        }
      : null,
}));
vi.mock("./new-task.js", () => ({
  HeldNewTaskPane: (props: { waiting?: unknown; topInset?: number }) => [
    props.waiting,
    `held composer${props.topInset ? ` below ${props.topInset}` : ""}`,
  ],
  NewTaskPane: (props: { waiting?: unknown; topInset?: number }) => [
    props.waiting,
    `composer${props.topInset ? ` below ${props.topInset}` : ""}`,
  ],
}));
vi.mock("./needs-you.js", () => ({
  NeedsYouCard: (props: { deploymentId: string }) => `waiting on ${props.deploymentId}: `,
  needsYouShown: () => true,
}));
vi.mock("./notifications-intro.js", () => ({ useNotificationsIntro: harness.notificationsIntro }));
vi.mock("./setup-ai.js", () => ({ useAiSetup: () => false }));
vi.mock("../phone-setup/use-phone-setup.js", () => ({ usePhoneSetup: harness.phoneSetup }));

const { HomeScreen } = await import("./home.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  harness.phoneSetup.mockClear();
  harness.notificationsIntro.mockClear();
  Object.assign(harness, { focused: true, options: [], top: 0, verticalBar: false, waiting: true });
});

function home(): string {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const route = { key: "home", name: "Home", params: { deploymentId: "dep_1" } } as never;
  act(() => root?.render(<HomeScreen route={route} />));
  return node.textContent ?? "";
}

describe("Home", () => {
  it("keeps the composer mounted without running the setup prompts behind another route", () => {
    Object.assign(harness, { attached: true, focused: false, readyRevision: 1, saved: "pending" });
    expect(home()).toContain("composer");
    expect(harness.phoneSetup).not.toHaveBeenCalled();
    expect(harness.notificationsIntro).not.toHaveBeenCalled();
  });

  it.each([
    { attached: true, readyRevision: 0, saved: "pending", shows: "gate" },
    { attached: true, readyRevision: 0, saved: "saved", shows: "waiting on dep_1: composer" },
    { attached: true, readyRevision: 0, saved: "live", shows: "waiting on dep_1: composer" },
    { attached: true, readyRevision: 1, saved: "pending", shows: "waiting on dep_1: composer" },
    { attached: false, readyRevision: 0, saved: "saved", shows: "held composer" },
    { attached: false, readyRevision: 0, saved: "pending", shows: "gate" },
  ] as const)(
    "shows the $shows when attached is $attached, ever ready is $readyRevision and the saved view is $saved",
    ({ attached, readyRevision, saved, shows }) => {
      harness.attached = attached;
      harness.readyRevision = readyRevision;
      harness.saved = saved;
      expect(home()).toBe(shows);
    },
  );

  it("draws no card while nothing waits on the reader", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", waiting: false });
    expect(home()).toBe("composer");
  });

  it("keeps its row under the Menu and clears nothing the stack already cleared", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", top: 62 });
    expect(home()).toBe("waiting on dep_1: composer");
    // Its row says the connection's own trying where a title would stand.
    expect(harness.options.at(-1)).toEqual({
      headerTitle: expect.any(Function),
      headerTransparent: false,
    });
  });

  it("has no row beside the vertical bar, and clears only the status bar", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", top: 24 });
    harness.verticalBar = true;
    expect(home()).toBe("waiting on dep_1: composer below 24");
    expect(harness.options.at(-1)).toEqual({ headerTitle: "", headerTransparent: true });
  });
});
