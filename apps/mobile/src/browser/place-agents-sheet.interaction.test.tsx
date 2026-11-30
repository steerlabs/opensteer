// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RankedPlaceAgents, StandingAgent } from "./place-agents.js";

/*
 * Who is in a tab, as its sheet lists them over the tab. What can go wrong: the rows leave the
 * tab's ranking; a row or Ask is done by the sheet over itself rather than by the tab once the
 * sheet has closed; with nobody in the tab, the sheet offers rows anyway.
 */

const state = vi.hoisted(() => ({
  dispatch: vi.fn(),
  goBack: vi.fn(),
  ranked: { agents: [], unnamedActing: false } as RankedPlaceAgents,
}));

vi.mock("react-native", async () => {
  const { reactNative } = await import("../../test-support/tab-screen-mocks.js");
  return { ...reactNative, ScrollView: reactNative.View };
});
vi.mock("@react-navigation/native", () => ({
  CommonActions: { setParams: (params: object) => ({ payload: { params }, type: "SET_PARAMS" }) },
  useNavigation: () => ({
    dispatch: state.dispatch,
    getState: () => ({
      index: 2,
      routes: [
        { key: "thread", name: "Thread" },
        { key: "tab", name: "WorkspaceBrowser" },
        { key: "sheet", name: "PlaceAgents" },
      ],
    }),
    goBack: state.goBack,
  }),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "deployment-a", hostClient: {} } }),
}));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => ({ bottom: 0, left: 0, right: 0 }) }));
vi.mock("../ui/fit-sheet.js", () => ({ useFitSheetHeight: () => 800 }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock(
  "../ui/primitives.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).primitives,
);
vi.mock("../ui/sheet-bar.js", () => ({
  SheetBar: (props: { closeLabel: string; onClose: () => void; title: string }) => (
    <header>
      <h1>{props.title}</h1>
      <button aria-label={props.closeLabel} onClick={props.onClose} />
    </header>
  ),
}));
vi.mock("./place-agents.js", () => ({ useRankedPlaceAgents: () => state.ranked }));
// Each row's own Stop and words are the row's to test; here a row is its press.
vi.mock("./place-agent-row.js", () => ({
  PlaceAgentRow: (props: { agent: StandingAgent; onOpen: (threadId: string) => void }) => (
    <button onClick={() => props.onOpen(props.agent.threadId)}>
      {`${props.agent.title} · ${props.agent.standing}`}
    </button>
  ),
}));

const { PlaceAgentsScreen } = await import("./place-agents-sheet.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  state.dispatch.mockReset();
  state.goBack.mockReset();
  state.ranked = { agents: [], unnamedActing: false };
});

const standing = (
  threadId: string,
  title: string,
  value: StandingAgent["standing"],
): StandingAgent => ({
  acting: value === "acting",
  lastActiveAt: "2026-10-13T00:00:00.000Z",
  mark: null,
  standing: value,
  threadId,
  title,
});

function render(): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <PlaceAgentsScreen
        route={{ params: { deploymentId: "deployment-a", tabId: "page-1" } } as never}
      />,
    ),
  );
  return container;
}

function press(container: HTMLElement, words: string) {
  const button = [...container.querySelectorAll("button")].find(
    (each) => each.textContent === words || each.getAttribute("aria-label") === words,
  );
  if (!button) throw new Error(`No ${words}`);
  act(() => button.click());
}

describe("the In this tab sheet", () => {
  it("lists the tab's agents in its ranking, then Ask about this page", () => {
    state.ranked = {
      agents: [
        standing("thread-trip", "Tokyo trip", "needs-you"),
        standing("thread-agent", "Compare hotels", "acting"),
      ],
      unnamedActing: false,
    };
    const container = render();
    expect(container.querySelector("h1")?.textContent).toBe("In this tab");
    expect([...container.querySelectorAll("button")].map((each) => each.textContent)).toEqual([
      "",
      "Tokyo trip · needs-you",
      "Compare hotels · acting",
      "Ask about this page",
    ]);
  });

  it("closes, and hands the tab under it the agent whose task to open", () => {
    state.ranked = {
      agents: [standing("thread-trip", "Tokyo trip", "acting")],
      unnamedActing: false,
    };
    const container = render();
    press(container, "Tokyo trip · acting");
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: { params: { chosen: { kind: "agent", threadId: "thread-trip" } } },
      source: "tab",
      type: "SET_PARAMS",
    });
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("closes, and hands the tab under it Ask about this page", () => {
    const container = render();
    // Nobody in the tab: Ask is all there is.
    expect([...container.querySelectorAll("button")].map((each) => each.textContent)).toEqual([
      "",
      "Ask about this page",
    ]);
    press(container, "Ask about this page");
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: { params: { chosen: { kind: "ask" } } },
      source: "tab",
      type: "SET_PARAMS",
    });
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("closes from its bar with nothing handed back", () => {
    const container = render();
    press(container, "Close");
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(state.dispatch).not.toHaveBeenCalled();
  });
});
