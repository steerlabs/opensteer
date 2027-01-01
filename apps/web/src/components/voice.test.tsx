// @vitest-environment happy-dom
import { idleVoiceSnapshot, type VoiceSnapshot } from "@opensteer/client/voice";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { expect, it, vi } from "vitest";
import { InputSurface } from "./input-surface.js";
import { VoiceContext } from "@opensteer/client/react";
import { VoiceDock, VoiceIsland, type VoiceControls } from "./voice.js";
import { useWorkspaceNavigation } from "./workspace/navigation.js";
import {
  useWorkspace,
  WorkspaceProvider,
  type WorkspaceState,
} from "./workspace/workspace-context.js";

const hostSnapshot = vi.hoisted(() => ({
  activeTasks: [],
  threads: [],
  user: null,
  waitingRequests: [],
}));
vi.mock("./app-shell.js", () => ({
  useShell: () => ({
    hostClient: {
      connection: { getSnapshot: () => ({}), subscribe: () => () => undefined, retry() {} },
      // The conversation as the input surface reads it live, beside the stable shell.
      getSnapshot: () => hostSnapshot,
      subscribe: () => () => undefined,
    },
    snapshot: { threads: [], user: null, waitingRequests: [] },
    reportFailure: vi.fn(),
  }),
}));
vi.mock("./workspace/composer-context.js", () => ({ useComposerContext: () => null }));
vi.mock("./composer.js", () => ({ Composer: () => <textarea aria-label="Task message" /> }));
const iconRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("./icon.js", () => ({
  Icon: () => {
    iconRenders.count += 1;
    return <svg />;
  },
}));

it("docks an active call above the latest task composer and floats only without a visible composer", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const snapshot: VoiceSnapshot = {
    available: true,
    phase: "listening",
    muted: false,
    heard: null,
    spoken: null,
    since: null,
    activity: null,
    tasks: 0,
    ask: null,
    notice: null,
  };
  const controller: VoiceControls = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    subscribeLevel: () => () => undefined,
    openThread: vi.fn(async () => null),
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    setMuted: vi.fn(),
    dismissNotice: vi.fn(),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const task = (id: string, hidden = false, offScreen = false) => (
    <section aria-label={id} key={id}>
      <InputSurface
        threadId={id}
        disabled={false}
        running={false}
        placeholder="Task"
        composerHidden={hidden}
        voiceHidden={offScreen}
      />
    </section>
  );
  const draw = async (first: boolean, second = false, hidden = false, offScreen = false) =>
    act(async () =>
      root.render(
        <VoiceContext value={controller}>
          <VoiceIsland />
          {first ? task("First task", hidden, offScreen) : null}
          {second ? task("Second task") : null}
        </VoiceContext>,
      ),
    );
  try {
    await draw(true);
    const dock = () => container.querySelector(".voice-island--docked");
    expect(dock()?.closest('[aria-label="First task"]')).not.toBeNull();
    expect(container.querySelector(".voice-float")).toBeNull();
    expect(
      dock()!.compareDocumentPosition(container.querySelector("textarea")!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await draw(true, true);
    expect(dock()?.closest('[aria-label="Second task"]')).not.toBeNull();
    await draw(true);
    expect(dock()?.closest('[aria-label="First task"]')).not.toBeNull();
    await draw(false);
    expect(container.querySelector(".voice-float .voice-island")).not.toBeNull();
    await draw(true);
    expect(dock()).not.toBeNull();
    expect(container.querySelector(".voice-float")).toBeNull();
    await draw(true, false, true);
    expect(container.querySelector(".voice-float .voice-island")).not.toBeNull();
    // A phone's closed sheet keeps its composer mounted but off screen: the call
    // must not dock out of reach.
    await draw(true, false, false, true);
    expect(container.querySelector(".voice-float .voice-island")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("shows the agent's step beside its words and glints once when the call changes the screen", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let snapshot: VoiceSnapshot = {
    available: true,
    phase: "thinking",
    muted: false,
    heard: "Open my reading list",
    spoken: null,
    since: null,
    activity: "browser",
    tasks: 0,
    ask: null,
    notice: null,
  };
  const listeners = new Set<() => void>();
  let shown: () => void = () => undefined;
  const controller: VoiceControls = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    subscribeLevel: () => () => undefined,
    subscribeShown: (listener) => {
      shown = listener;
      return () => undefined;
    },
    openThread: vi.fn(async () => null),
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    setMuted: vi.fn(),
    dismissNotice: vi.fn(),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <VoiceContext value={controller}>
          <VoiceIsland />
        </VoiceContext>,
      ),
    );
    const island = container.querySelector(".voice-island")!;
    expect(island.getAttribute("data-phase")).toBe("thinking");
    expect(island.querySelector(".voice-island__activity svg")).not.toBeNull();
    expect(island.querySelector('[role="status"]')?.textContent).toBe("Working");
    expect(island.querySelector(".voice-island__caption")?.textContent).toBe(
      "Open my reading list",
    );
    const animate = vi.fn();
    Object.assign(island.querySelector(".voice-island__glow")!, { animate });
    shown();
    expect(animate).toHaveBeenCalledTimes(1);

    snapshot = { ...snapshot, phase: "listening", heard: null, activity: null };
    await act(async () => listeners.forEach((listener) => listener()));
    expect(island.querySelector(".voice-island__activity")).toBeNull();
    expect(island.querySelector('[role="status"]')?.textContent).toBe("Listening");
    expect(island.querySelector(".voice-island__caption")?.getAttribute("data-gone")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("carries what needs the person on the bar, and claims room over a place", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const snapshot: VoiceSnapshot = {
    available: true,
    phase: "listening",
    muted: false,
    heard: null,
    spoken: null,
    since: null,
    activity: null,
    tasks: 2,
    ask: null,
    notice: null,
  };
  const controller: VoiceControls = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    subscribeLevel: () => () => undefined,
    openThread: vi.fn(async () => null),
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    setMuted: vi.fn(),
    dismissNotice: vi.fn(),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <VoiceContext value={controller}>
          <VoiceIsland ask={<p className="fixture-ask">Sign in</p>} />
        </VoiceContext>,
      ),
    );
    const float = container.querySelector(".voice-float")!;
    expect(float.firstElementChild?.className).toBe("fixture-ask");
    expect(float.querySelector(".voice-island__tasks")?.textContent).toBe("2 tasks");
    expect(document.documentElement.style.getPropertyValue("--voice-reserve")).not.toBe("");
    await act(async () => root.unmount());
    expect(document.documentElement.style.getPropertyValue("--voice-reserve")).toBe("");
  } finally {
    container.remove();
  }
});

function liveVoice(heard: string) {
  let snapshot: VoiceSnapshot = {
    ...idleVoiceSnapshot,
    available: true,
    phase: "hearing",
    since: 1000,
    heard,
  };
  const listeners = new Set<() => void>();
  const update = (change: Partial<VoiceSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
  };
  const controller: VoiceControls = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    subscribeLevel: () => () => undefined,
    openThread: vi.fn(async () => null),
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    setMuted: vi.fn((muted) => update({ muted })),
    dismissNotice: vi.fn(),
  };
  return { controller, update };
}

it("redraws only the words as a caption streams in", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { controller, update } = liveVoice("Open");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <VoiceContext value={controller}>
          <VoiceIsland />
        </VoiceContext>,
      ),
    );
    const controlsDrawn = iconRenders.count;
    for (const heard of ["Open my", "Open my reading", "Open my reading list"]) {
      act(() => update({ heard }));
      expect(container.querySelector(".voice-island__caption")?.textContent).toBe(heard);
    }
    expect(iconRenders.count).toBe(controlsDrawn);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("keeps live words and mute focus as Voice switches tasks, hides the conversation and returns", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { controller, update } = liveVoice("Show the next task");
  let workspace!: WorkspaceState;
  function Conversation() {
    workspace = useWorkspace();
    const { pathname } = useLocation();
    return (
      <section aria-label={pathname} inert={!workspace.dock.open}>
        <InputSurface
          key={pathname}
          threadId={pathname}
          disabled={false}
          running={false}
          placeholder="Task"
        />
      </section>
    );
  }
  function Workspace() {
    const nav = useWorkspaceNavigation({ deploymentId: null, userId: null });
    return (
      <WorkspaceProvider nav={nav} openDrawer={() => {}}>
        <VoiceIsland />
        <Conversation />
      </WorkspaceProvider>
    );
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const control = (parent: string, words: string, label: "Mute" | "Unmute") => {
    expect(container.querySelectorAll(".voice-island")).toHaveLength(1);
    const pill = container.querySelector(`${parent} .voice-island`)!;
    expect(pill.closest("[inert]")).toBeNull();
    expect(pill.querySelector('.voice-island__caption[data-gone="false"]')?.textContent).toBe(
      words,
    );
    const button = pill.querySelector<HTMLButtonElement>(`[aria-label="${label} microphone"]`)!;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe(String(label === "Unmute"));
    return button;
  };
  try {
    const page = "/tasks/first?panel=browser&tab=tab_11111111-1111-4111-8111-111111111111";
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[page]}>
          <VoiceContext value={controller}>
            <Workspace />
          </VoiceContext>
        </MemoryRouter>,
      ),
    );
    control('[aria-label="/tasks/first"]', "Show the next task", "Mute").focus();
    await act(async () => workspace.nav.openConversation("/tasks/second"));
    const second = '[aria-label="/tasks/second"]';
    expect(document.activeElement).toBe(control(second, "Show the next task", "Mute"));

    act(() => update({ phase: "speaking", spoken: "Here it is" }));
    act(() => workspace.dock.close());
    const floating = control(".voice-float", "Here it is", "Mute");
    expect(document.activeElement).toBe(floating);
    act(() => floating.click());
    expect(controller.setMuted).toHaveBeenCalledExactlyOnceWith(true);

    act(() => update({ spoken: "Here it is on the page" }));
    control(".voice-float", "Here it is on the page", "Unmute");
    act(() => workspace.dock.show());
    const returned = control(second, "Here it is on the page", "Unmute");
    expect(document.activeElement).toBe(returned);
    act(() => returned.click());
    expect(vi.mocked(controller.setMuted).mock.calls).toEqual([[true], [false]]);
    expect(controller.stop).not.toHaveBeenCalled();
    control(second, "Here it is on the page", "Mute");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("preserves focus on End without taking it from the page or passing it to a new call", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { controller, update } = liveVoice("Show the page");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const draw = (hidden: boolean, focusPage = false) =>
    act(() =>
      root.render(
        <VoiceContext value={controller}>
          <VoiceIsland />
          <VoiceDock hidden={hidden} />
          <button
            type="button"
            ref={(button) => {
              if (focusPage) button?.focus();
            }}
          >
            Page
          </button>
        </VoiceContext>,
      ),
    );
  const end = () => container.querySelector<HTMLButtonElement>('[aria-label="End"]')!;
  try {
    draw(false);
    const page = container.querySelector<HTMLButtonElement>(":scope > button")!;
    page.focus();
    draw(true);
    expect(document.activeElement).toBe(page);
    end().focus();
    draw(false);
    expect(document.activeElement).toBe(end());
    draw(true, true);
    expect(document.activeElement).toBe(page);

    draw(false);
    end().focus();
    draw(true);
    act(() => update(idleVoiceSnapshot));
    expect(container.querySelector(".voice-island")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--voice-reserve")).toBe("");
    act(() => update({ phase: "listening", available: true }));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(document.activeElement).toBe(document.body);
    expect(controller.stop).not.toHaveBeenCalled();
    expect(controller.setMuted).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([
  "replacement controller",
  "connecting again",
  "new start time",
  "reused start time",
  "unknown start time",
])("leaves End unfocused when the dock changes (%s)", (change) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const first = liveVoice("First call");
  const next = change === "replacement controller" ? liveVoice("Second call") : first;
  if (change === "unknown start time") first.update({ since: null });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  // Both publications can happen while React is moving the bar, with no idle render.
  function Restart() {
    useLayoutEffect(() => {
      if (change === "replacement controller" || change === "unknown start time") return;
      first.update(idleVoiceSnapshot);
      first.update({ available: true, phase: "connecting" });
      if (change !== "connecting again")
        first.update({ phase: "listening", since: change === "new start time" ? 2000 : 1000 });
    }, []);
    return null;
  }
  const draw = (moving: boolean) =>
    act(() =>
      root.render(
        <VoiceContext value={moving ? next.controller : first.controller}>
          <VoiceIsland />
          <VoiceDock key={moving ? "second" : "first"} />
          {moving ? <Restart /> : null}
        </VoiceContext>,
      ),
    );
  const end = () => container.querySelector<HTMLButtonElement>('[aria-label="End"]')!;
  try {
    draw(false);
    const original = end();
    original.focus();
    expect(document.activeElement).toBe(original);
    draw(true);
    expect(original.isConnected).toBe(false);
    expect(end().disabled).toBe(false);
    expect(document.activeElement).toBe(document.body);
    expect(first.controller.stop).not.toHaveBeenCalled();
    expect(next.controller.stop).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it.each(["Mute microphone", "End"])(
  "does not carry %s into a call restarted before the dock moves, even at the same clock time",
  (label) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const { controller, update } = liveVoice("First call");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const draw = (task: string) =>
      root.render(
        <VoiceContext value={controller}>
          <VoiceIsland />
          <VoiceDock key={task} />
        </VoiceContext>,
      );
    const button = () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    try {
      act(() => draw("first"));
      const original = button();
      original.focus();
      expect(document.activeElement).toBe(original);
      act(() => {
        update(idleVoiceSnapshot);
        update({ available: true, phase: "connecting" });
        update({ phase: "listening", since: 1000 });
        draw("second");
      });
      expect(original.isConnected).toBe(false);
      expect(document.activeElement).toBe(document.body);

      // A new choice on this call follows its own moves, including after a caption update.
      button().focus();
      act(() => update({ phase: "hearing", heard: "Next task" }));
      act(() => draw("third"));
      expect(document.activeElement).toBe(button());
      expect(controller.stop).not.toHaveBeenCalled();
      expect(controller.setMuted).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  },
);
