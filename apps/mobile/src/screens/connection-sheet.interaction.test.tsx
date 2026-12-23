// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

/*
 * What the connection pill opens. What can go wrong: the sheet draws no bar, or a second way
 * out beside it; Close does more than close; another session's row navigates rather than
 * switching the sheet in place.
 */

const state = vi.hoisted(() => ({ goBack: vi.fn(), setParams: vi.fn() }));
const troubled = { lastConnectedAt: null, route: null, trying: false };
const session = (key: string, name: string) => ({
  connection: { getSnapshot: () => troubled, subscribe: () => () => undefined } as never,
  key,
  mark: null as never,
  name,
  signIn: async () => undefined,
});

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    goBack: state.goBack,
    isFocused: () => true,
    setParams: state.setParams,
  }),
}));
vi.mock("@opensteer/client/react", () => ({
  useClientConnection: () => ({ lastConnectedAt: null, route: null, trying: false }),
}));
vi.mock("@opensteer/client/feedback", () => ({
  feedbackActions: { signIn: "Sign in", tryAgain: "Try again", update: "Update" },
  presentClientIssue: () => ({ title: "Offline" }),
  presentConnectionDetail: () => ({ detail: "Messages wait here.", title: "Offline" }),
}));
vi.mock("../ui/connection-live.js", () => ({ shellIssue: () => ({ code: "connection" }) }));
vi.mock("../ui/shell-gate.js", () => ({ useShellGate: () => undefined }));
vi.mock("../ui/connection-shell.js", () => ({
  shellAction: () => null,
  useShellSessions: () => [session("tasks", "Studio Mac mini"), session("other", "Office")],
}));
vi.mock("../threads/deployment-mark.js", () => ({ DeploymentMarkView: () => null }));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
// The details' own layout is `fit-sheet-bars-layout`'s; here they are the bar and the rows.
vi.mock("../ui/connection-details.js", () => ({
  ConnectionDetails: (props: {
    bar?: ReactNode;
    name: string;
    others: readonly { key: string; name: string; onPress: () => void }[];
  }) => (
    <div>
      {props.bar}
      <p>{props.name}</p>
      {props.others.map((other) => (
        <button key={other.key} onClick={other.onPress} type="button">
          {other.name}
        </button>
      ))}
    </div>
  ),
}));

const { ConnectionSheetScreen } = await import("./connection-sheet.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  state.goBack.mockReset();
  state.setParams.mockReset();
});

function render(): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(<ConnectionSheetScreen route={{ params: { session: "tasks" } } as never} />),
  );
  return container;
}

it("draws the sheets' one bar, and closes from it", () => {
  const container = render();
  expect(container.querySelector('[data-testid="sheet-bar"] h1')?.textContent).toBe("Connection");
  const closes = container.querySelectorAll<HTMLElement>('[aria-label="Close"]');
  expect(closes).toHaveLength(1);
  act(() => closes[0]!.click());
  expect(state.goBack).toHaveBeenCalledOnce();
  expect(state.setParams).not.toHaveBeenCalled();
});

it("switches to another session in place, never opening anything over itself", () => {
  const container = render();
  const office = [...container.querySelectorAll("button")].find((b) => b.textContent === "Office")!;
  act(() => office.click());
  expect(state.setParams).toHaveBeenCalledExactlyOnceWith({ session: "other" });
  expect(state.goBack).not.toHaveBeenCalled();
});
