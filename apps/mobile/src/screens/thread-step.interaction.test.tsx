// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * One step of an agent's work, in a sheet over its transcript. What can go wrong: the sheet has
 * no bar, or a way out of its own beside the bar's (a second Close); the step's own name is lost
 * to a bar that cuts it short.
 */

const state = vi.hoisted(() => ({
  entries: [] as unknown[],
  goBack: vi.fn(),
  selection: { deploymentId: "dep", hostClient: null as object | null },
  synchronized: true,
}));

vi.mock("../theme.js", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).theme,
  type: new Proxy({}, { get: () => ({}) }),
}));
vi.mock("react-native", async () => {
  const { reactNative } = await import("../../test-support/tab-screen-mocks.js");
  return {
    ...reactNative,
    ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  };
});
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: state.goBack }) }));
vi.mock("@opensteer/client/react", () => ({
  TranscriptImageContext: ({ children }: { children?: ReactNode }) => children,
  useThreadTranscript: () => ({ entries: state.entries, synchronized: state.synchronized }),
  useToolOutput: () => ({ error: false, images: [], loading: false, reload: () => {} }),
}));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(
    () => state.selection.hostClient,
  ),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileSelector: (select: (state: unknown) => unknown) =>
    select({ rows: [{ deploymentId: "dep" }], selection: state.selection }),
}));
vi.mock("../ui/primitives.js", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).primitives,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => ({ bottom: 0, left: 0, right: 0 }) }));
vi.mock("../ui/screen.js", () => ({ useGutter: () => 16 }));
vi.mock("../ui/copy-mark.js", () => ({ useCopy: () => ({ copied: false, copy: () => {} }) }));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => null }));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: (props: { text: string }) => <p>{props.text}</p>,
}));
vi.mock("../markdown/asset-image.js", () => ({
  AssetImage: () => null,
  RetainedToolImage: () => null,
}));
vi.mock("../thread/task-preview.js", () => ({
  usePreviewLink: () => ({ offered: false, open: () => false, view: null }),
}));
vi.mock("../thread/node-watch.js", () => ({
  useNodeWatch: () => ({ snapshot: null, unreachable: true }),
}));

const { ThreadStepScreen } = await import("./thread-step.js");
const { heldConnection } = await import("../../test-support/gate-mocks.js");
const host = { connection: heldConnection() };

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  state.entries = [];
  state.synchronized = true;
  state.goBack.mockReset();
  state.selection = { deploymentId: "dep", hostClient: host };
});
state.selection = { deploymentId: "dep", hostClient: host };

function render(): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <ThreadStepScreen
        route={{ params: { deploymentId: "dep", entryId: "step", threadId: "thr" } } as never}
      />,
    ),
  );
  return container;
}

function closes(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("button")].filter((each) =>
    /Close/u.test(each.getAttribute("aria-label") ?? each.textContent ?? ""),
  );
}

describe("a step's sheet", () => {
  it("names the step under the sheets' one bar, and closes from it", () => {
    state.entries = [
      {
        createdAt: "2026-11-14T12:00:00.000Z",
        id: "step",
        kind: "reasoning",
        runId: "run",
        text: "Comparing the two ferry timetables before booking",
        threadId: "thr",
      },
    ];
    const container = render();
    expect(container.querySelector('[data-testid="sheet-bar"] h1')?.textContent).toBe("Step");
    expect(container.textContent).toContain("Comparing the two ferry timetables");
    expect(closes(container)).toHaveLength(1);
    act(() => closes(container)[0]!.click());
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  // Titled as the trace titles it opened: a thought its Run left open is a thought.
  it("titles a thought Thinking while its Run is live, and Thought once the Run has ended", () => {
    const left = {
      createdAt: "2026-11-14T12:00:00.000Z",
      id: "step",
      kind: "reasoning",
      runId: "run",
      state: "streaming",
      text: "Comparing the two ferry timetables before booking",
    };
    const runEntry = (status: string) => ({
      createdAt: left.createdAt,
      error: null,
      id: "run:run",
      kind: "run",
      replyMessageId: null,
      runId: "run",
      status,
    });
    const title = (container: HTMLElement) =>
      [...container.querySelectorAll("span")].find((each) =>
        /^Thinking$|^Thought/u.test(each.textContent ?? ""),
      )?.textContent;
    state.entries = [runEntry("running"), left];
    expect(title(render())).toBe("Thinking");
    document.body.replaceChildren();
    state.entries = [runEntry("interrupted"), left];
    expect(title(render())).toBe("Thought");
  });

  it("waits for a connection for a step this phone does not hold, and shows it once it arrives", () => {
    state.synchronized = false;
    state.selection = {
      deploymentId: "dep",
      hostClient: { connection: heldConnection("recovering") },
    };
    const container = render();
    expect(container.querySelector('[data-testid="connection-gate"]')).not.toBeNull();
    expect(container.textContent).not.toContain("no longer");
    expect(closes(container)).toHaveLength(1);
    document.body.replaceChildren();
    state.entries = [
      {
        createdAt: "2026-11-14T12:00:00.000Z",
        id: "step",
        kind: "reasoning",
        runId: "run",
        text: "Comparing the two ferry timetables before booking",
      },
    ];
    const held = render();
    expect(held.querySelector('[data-testid="connection-gate"]')).toBeNull();
    expect(held.textContent).toContain("Comparing the two ferry timetables");
  });

  it("says a step that is gone from a conversation it holds, whether or not it is connected", () => {
    const container = render();
    expect(container.textContent).toContain("This step can't be shown");
    expect(container.textContent).toContain("no longer loaded");
  });

  it("says a computer no longer open under the same bar, with one Close", () => {
    state.selection = { deploymentId: "other", hostClient: null };
    const container = render();
    expect(container.textContent).toContain("This Opensteer is no longer open.");
    expect(container.querySelector('[data-testid="sheet-bar"] h1')?.textContent).toBe("Step");
    expect(closes(container)).toHaveLength(1);
    act(() => closes(container)[0]!.click());
    expect(state.goBack).toHaveBeenCalledOnce();
  });
});
