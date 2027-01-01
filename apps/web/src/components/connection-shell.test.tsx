// @vitest-environment happy-dom
import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import type {
  DesktopUpdateMode,
  DesktopUpdateState,
  DesktopUpdatesBridge,
} from "@opensteer/protocol/desktop";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { AppUpdateAction, AppUpdateGate, AppUpdateProvider } from "./app-update.js";
import {
  ConnectionGateScope,
  ConnectionGateView,
  ShellConnectionPill,
  useConnectionPillSlot,
  type GateHome,
  type ShellConnectionSource,
} from "./connection-shell.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const unreachable: ClientConnectionState = {
  epoch: 1,
  issue: { code: "connection", reason: "unreachable" },
  lastConnectedAt: null,
  name: "Mac mini",
  network: "online",
  pathRevision: 0,
  phase: "recovering",
  readyRevision: 1,
  route: null,
  scope: null,
  showInterruption: true,
  target: "computer",
  trying: false,
  visibility: "foreground",
};
const source: ShellConnectionSource = {
  key: "personal",
  mark: "desktop",
  connection: {
    getSnapshot: () => unreachable,
    subscribe: () => () => undefined,
    retry: () => undefined,
  } as unknown as ClientConnection,
};

function Column() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  useConnectionPillSlot(element);
  return <section data-column ref={setElement} />;
}

it("keeps the same pill, details open, as a layout's column takes it and gives it back", () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const render = (column: boolean) =>
    act(() =>
      root.render(
        <ConnectionGateScope>
          <main>
            <ShellConnectionPill current={source} />
            {column ? <Column /> : null}
          </main>
        </ConnectionGateScope>,
      ),
    );
  try {
    render(true);
    const pill = node.querySelector(".connection-pill");
    expect(pill?.closest("[data-column]")).not.toBeNull();
    const words = node.querySelector<HTMLButtonElement>(".connection-pill__words")!;
    act(() => words.click());
    expect(document.querySelector(".connection-details")).not.toBeNull();
    words.focus();
    // Screen readers hear a region again when it moves: it stays where it was.
    const spoken = node.querySelector("[aria-live]");
    expect(spoken?.closest("[data-column]")).toBeNull();
    // The dock closes: the pill goes back over the main column, as the same element.
    render(false);
    expect(node.querySelector(".connection-pill")).toBe(pill);
    expect(pill?.closest("[data-column]")).toBeNull();
    expect(document.querySelector(".connection-details")).not.toBeNull();
    expect(document.activeElement).toBe(words);
    expect(node.querySelector("[aria-live]")).toBe(spoken);
    render(true);
    expect(node.querySelector(".connection-pill")).toBe(pill);
    expect(pill?.closest("[data-column]")).not.toBeNull();
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

function mountPill() {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  onTestFinished(() => {
    act(() => root.unmount());
    node.remove();
  });
  return (state: ClientConnectionState) => {
    const connection = { ...source.connection, getSnapshot: () => state };
    act(() =>
      root.render(
        <ConnectionGateScope>
          <ShellConnectionPill current={{ ...source, connection }} />
        </ConnectionGateScope>,
      ),
    );
    return node.querySelector("[aria-live]")?.textContent;
  };
}

it("waits for Home to be ready before announcing recovery after a tab switch", () => {
  const show = mountPill();
  const offline: ClientConnectionState = {
    ...unreachable,
    network: "offline",
    issue: { code: "connection", reason: "offline" },
  };
  const quiet = { ...offline, showInterruption: false };
  const ready: ClientConnectionState = {
    ...unreachable,
    phase: "ready",
    issue: null,
    showInterruption: false,
  };
  expect(show(quiet)).toBe("");
  expect(show(ready)).toBe("");
  expect(show(offline)).toBe("Offline");
  // Going away resets the warning timer. Home is still unreachable on return.
  expect(show({ ...quiet, visibility: "background" })).toBe("");
  expect(show(quiet)).toBe("");
  expect(show(ready)).toBe("Connected");
  // An interruption too short to be announced has no recovery to announce either.
  expect(show(quiet)).toBe("");
  expect(show(ready)).toBe("");
  expect(show(offline)).toBe("Offline");
  expect(show(ready)).toBe("Connected");
});

it("announces the name shown in the pill and open details when it becomes known", () => {
  const show = mountPill();
  const state = { ...unreachable, asleep: false };
  expect(show({ ...state, name: null })).toBe("Can't reach your computer");
  act(() => document.querySelector<HTMLButtonElement>(".connection-pill__words")!.click());
  const spoken = show(state);
  expect(document.querySelector(".connection-pill__label")?.textContent).toBe(
    "Can't reach Mac mini",
  );
  expect(document.querySelector(".connection-details")?.getAttribute("aria-label")).toBe(
    "Mac mini",
  );
  expect(spoken).toBe("Can't reach Mac mini");
});

it("respects presenter retry authority on the gate and details while keeping secondary actions visible", () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const makeConnection = (state: ClientConnectionState): ClientConnection =>
    ({
      getSnapshot: () => state,
      subscribe: () => () => undefined,
      retry: () => undefined,
    }) as unknown as ClientConnection;
  const base: ClientConnectionState = {
    ...unreachable,
    phase: "connecting",
    readyRevision: 0,
    route: "same-computer",
    trying: true,
  };
  try {
    // Slow in-flight local connect: honest connecting copy, no Try again, Sign out… stays visible.
    const slowConnection = makeConnection({
      ...base,
      issue: { code: "connection", reason: "reconnecting", route: "same-computer" },
    });
    act(() =>
      root.render(
        <ConnectionGateScope>
          <ConnectionGateView
            connection={slowConnection}
            scope="app"
            secondary={{ label: "Sign out…", onPress: () => undefined }}
          />
        </ConnectionGateScope>,
      ),
    );
    expect(node.textContent).toContain("Connecting to Mac mini…");
    expect(node.textContent).toContain("taking longer than usual");
    expect([...node.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sign out…"]);

    // Offline gate: no Try again, Sign out… stays visible.
    const offlineConnection = makeConnection({
      ...base,
      phase: "recovering",
      network: "offline",
      trying: false,
      issue: { code: "connection", reason: "offline" },
    });
    act(() =>
      root.render(
        <ConnectionGateScope>
          <ConnectionGateView
            connection={offlineConnection}
            scope="app"
            secondary={{ label: "Sign out…", onPress: () => undefined }}
          />
        </ConnectionGateScope>,
      ),
    );
    expect(node.textContent).toContain("You're offline");
    expect([...node.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sign out…"]);

    // Offline pill details popover also omits Try now.
    act(() =>
      root.render(
        <ConnectionGateScope>
          <ShellConnectionPill
            current={{ key: "personal", mark: "desktop", connection: offlineConnection }}
          />
        </ConnectionGateScope>,
      ),
    );
    const words = node.querySelector<HTMLButtonElement>(".connection-pill__words")!;
    act(() => words.click());
    const popover = document.querySelector(".connection-details");
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("offline");
    expect(popover?.textContent).not.toContain("Try again");

    // Observed same-computer unreachable offers Try again (busy while trying) alongside Sign out….
    const localUnreachable = makeConnection({
      ...base,
      phase: "recovering",
      trying: true,
      issue: { code: "connection", reason: "unreachable", route: "same-computer" },
    });
    act(() =>
      root.render(
        <ConnectionGateScope>
          <ConnectionGateView
            connection={localUnreachable}
            scope="app"
            secondary={{ label: "Sign out…", onPress: () => undefined }}
          />
        </ConnectionGateScope>,
      ),
    );
    expect(node.textContent).toContain("Opensteer isn't responding");
    expect(node.textContent).not.toContain("internet");
    const buttons = [...node.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Try again", "Sign out…"]);
    expect(buttons[0]?.getAttribute("aria-busy")).toBe("true");
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

async function answerRestart(label: string) {
  const dialogs = document.querySelectorAll('[role="dialog"]');
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]!.textContent).toContain("Finish sign-ins first.");
  const button = [...dialogs[0]!.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
}

it.each([
  ["setup and the place chooser", <AppUpdateAction compact />],
  ["a blocked app before it connects", <AppUpdateGate detail="Update this app to continue." />],
] as const)("retries only the download in %s and asks before restart", async (_, surface) => {
  const failed: DesktopUpdateState = {
    status: "error",
    failed: "download",
    channel: "stable",
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    availableVersion: "1.1.0",
    downloadPercent: null,
  };
  const updates: DesktopUpdatesBridge = {
    get: async () => failed,
    onChanged: () => () => undefined,
    setChannel: vi.fn(),
    update: vi.fn(async () => ({ ...failed, status: "downloaded" as const, failed: null })),
  };
  const node = document.createElement("div");
  const root = createRoot(node);
  const primary = () => node.querySelector<HTMLButtonElement>(".btn--primary")!;
  try {
    await act(async () =>
      root.render(
        <AppUpdateProvider bridge={{ updates, openExternalUrl: vi.fn() }}>
          {surface}
        </AppUpdateProvider>,
      ),
    );
    expect(primary().textContent).toBe("Try again");
    await act(async () => primary().click());
    expect(updates.update).toHaveBeenCalledExactlyOnceWith("stage");
    expect(primary().textContent).toBe("Restart to update");
    await act(async () => primary().click());
    await answerRestart("Cancel");
    expect(updates.update).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("asks once per install from blocked gates and pills and offers reload on the web", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const makeState = (change: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
    status: "idle",
    channel: "stable",
    latestVersion: null,
    currentVersion: "0.1.800",
    availableVersion: null,
    downloadPercent: null,
    failed: null,
    unavailableReason: null,
    ...change,
  });
  let current = makeState({ status: "idle" });
  let push!: (next: DesktopUpdateState) => void;
  const openExternalUrl = vi.fn(async () => ({ opened: true as const }));
  const updates: DesktopUpdatesBridge = {
    get: vi.fn(async () => current),
    onChanged: (listener) => {
      push = (next) => {
        current = next;
        listener(next);
      };
      return () => undefined;
    },
    setChannel: vi.fn(async (channel) => {
      const next = makeState({ channel, status: "available", availableVersion: "0.1.825-insider" });
      push(next);
      return next;
    }),
    update: vi.fn(async (mode: DesktopUpdateMode) => {
      if (mode === "check") {
        const next = makeState({ status: "available", availableVersion: "0.1.825" });
        push(next);
        return next;
      }
      return current;
    }),
  };
  const updateRequiredState: ClientConnectionState = {
    ...unreachable,
    phase: "blocked",
    trying: false,
    issue: { code: "update-app" },
  };
  const updateRequiredConn = {
    getSnapshot: () => updateRequiredState,
    subscribe: () => () => undefined,
    retry: () => undefined,
  } as unknown as ClientConnection;

  try {
    // The automatic check can run immediately. Installing needs a separate choice.
    await act(async () =>
      root.render(
        <AppUpdateProvider bridge={{ updates, openExternalUrl }}>
          <ConnectionGateScope>
            <ConnectionGateView connection={updateRequiredConn} scope="app" />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
    await vi.waitFor(() => expect(updates.update).toHaveBeenCalledWith("check"));
    expect(node.textContent).toContain("Update Opensteer");
    const updateBtn = [...node.querySelectorAll("button")].find(
      (b) => b.textContent === "Update to 0.1.825",
    );
    expect(updateBtn).toBeDefined();
    await act(async () => updateBtn?.click());
    expect(updates.update).toHaveBeenCalledExactlyOnceWith("check");
    await answerRestart("Cancel");
    expect(updates.update).toHaveBeenCalledOnce();
    await act(async () => updateBtn?.click());
    await answerRestart("Restart");
    expect(updates.update).toHaveBeenCalledTimes(2);
    expect(updates.update).toHaveBeenLastCalledWith("install");

    // Switching to Beta can install immediately, so ask before changing the channel too.
    act(() => push(makeState({ status: "up-to-date", channel: "stable" })));
    const betaBtn = [...node.querySelectorAll("button")].find(
      (b) => b.textContent === "Switch to Beta & update",
    );
    expect(betaBtn).toBeDefined();
    expect(node.textContent).toContain("Download Opensteer");
    await act(async () => betaBtn?.click());
    expect(updates.setChannel).not.toHaveBeenCalled();
    await answerRestart("Switch to Beta & update");
    expect(updates.setChannel).toHaveBeenCalledExactlyOnceWith("beta");
    expect(updates.update).toHaveBeenCalledTimes(3);
    expect(updates.update).toHaveBeenLastCalledWith("install");

    // Downloaded update shows Restart to update on both the gate and the pill.
    act(() => push(makeState({ status: "downloaded", availableVersion: "0.1.825-insider" })));
    expect(node.textContent).toContain("Restart to update");

    const showPill = (connection: ClientConnection) =>
      act(async () =>
        root.render(
          <AppUpdateProvider bridge={{ updates, openExternalUrl }}>
            <ConnectionGateScope>
              <ShellConnectionPill current={{ key: "personal", mark: "desktop", connection }} />
            </ConnectionGateScope>
          </AppUpdateProvider>,
        ),
      );
    await showPill(updateRequiredConn);
    const pillAction = node.querySelector<HTMLButtonElement>(".connection-pill__action");
    expect(pillAction?.textContent).toBe("Restart to update");
    await act(async () => pillAction?.click());
    await answerRestart("Cancel");
    expect(updates.update).toHaveBeenCalledTimes(3);

    // A later interruption should not reopen an unanswered restart question.
    await act(async () => pillAction?.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await showPill(source.connection);
    await showPill(updateRequiredConn);
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Web (bridge: null): the page comes from the Opensteer itself, so a reload is the update,
    // and the title says what the button does.
    await act(async () =>
      root.render(
        <AppUpdateProvider bridge={null}>
          <ConnectionGateScope>
            <ConnectionGateView connection={updateRequiredConn} scope="app" />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
    expect([...node.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Reload"]);
    expect(node.textContent).toContain("Opensteer was updated");
    expect(node.textContent).toContain("Reload this page to use the latest version.");
    expect(node.textContent).not.toContain("Update Opensteer");
    expect(node.textContent).not.toContain("Choose Update");
    await act(async () =>
      root.render(
        <AppUpdateProvider bridge={null}>
          <ConnectionGateScope>
            <ShellConnectionPill
              current={{ key: "personal", mark: "desktop", connection: updateRequiredConn }}
            />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
    expect(node.querySelector(".connection-pill__action")?.textContent).toBe("Reload");
    expect(node.textContent).toContain("Opensteer was updated");
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("re-checks stale Stable up-to-date once across co-mounted surfaces and preserves refusal errors across same-status pushes", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const makeState = (change: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
    status: "up-to-date",
    channel: "stable",
    latestVersion: "0.1.800",
    currentVersion: "0.1.800",
    availableVersion: null,
    downloadPercent: null,
    failed: null,
    unavailableReason: null,
    ...change,
  });
  let current = makeState();
  let push!: (next: DesktopUpdateState) => void;
  const update = vi.fn(async (mode: DesktopUpdateMode) => {
    if (mode === "check") {
      // Fresh Stable check finds a brand-new Stable release instead of pushing to Beta.
      const next = makeState({ status: "available", availableVersion: "0.1.830" });
      push(next);
      return next;
    }
    throw new Error("Agent work started before the update could install.");
  });
  const updates: DesktopUpdatesBridge = {
    get: vi.fn(async () => current),
    onChanged: (listener) => {
      push = (next) => {
        current = next;
        listener(next);
      };
      return () => undefined;
    },
    setChannel: vi.fn(async () => current),
    update,
  };
  const updateRequiredState: ClientConnectionState = {
    ...unreachable,
    phase: "blocked",
    trying: false,
    issue: { code: "update-app" },
  };
  const updateRequiredConn = {
    getSnapshot: () => updateRequiredState,
    subscribe: () => () => undefined,
    retry: () => undefined,
  } as unknown as ClientConnection;

  try {
    // Two active surfaces mounted in the same commit trigger exactly ONE fresh Stable check.
    await act(async () =>
      root.render(
        <AppUpdateProvider bridge={{ updates, openExternalUrl: vi.fn() }}>
          <ConnectionGateScope>
            <ConnectionGateView connection={updateRequiredConn} scope="app" />
            <ShellConnectionPill
              current={{ key: "personal", mark: "desktop", connection: updateRequiredConn }}
            />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith("check");
    expect(node.textContent).toContain("Update to 0.1.830");

    // Failed restart keeps its refusal message even if a same-status push arrives.
    act(() => push(makeState({ status: "downloaded", availableVersion: "0.1.830" })));
    const restartBtn = [...node.querySelectorAll("button")].find(
      (b) => b.textContent === "Restart to update",
    );
    await act(async () => restartBtn?.click());
    expect(update).toHaveBeenCalledExactlyOnceWith("check");
    await answerRestart("Restart");
    expect(update).toHaveBeenCalledTimes(2);
    expect(node.textContent).toContain("Couldn’t restart to update right now.");
    act(() => push(makeState({ status: "downloaded", availableVersion: "0.1.830" })));
    expect(node.textContent).toContain("Couldn’t restart to update right now.");
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("runs the deferred blocked check once a remote reservation clears even if status stays up-to-date", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const makeState = (change: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
    status: "up-to-date",
    channel: "stable",
    latestVersion: "0.1.800",
    currentVersion: "0.1.800",
    availableVersion: null,
    downloadPercent: null,
    failed: null,
    unavailableReason: null,
    reservedBy: "remote",
    ...change,
  });
  let current = makeState();
  let push!: (next: DesktopUpdateState) => void;
  const update = vi.fn(async (mode: DesktopUpdateMode) => {
    if (mode === "check") {
      const next = makeState({
        reservedBy: null,
        status: "available",
        availableVersion: "0.1.831",
      });
      push(next);
      return next;
    }
    return current;
  });
  const updates: DesktopUpdatesBridge = {
    get: vi.fn(async () => current),
    onChanged: (listener) => {
      push = (next) => {
        current = next;
        listener(next);
      };
      return () => undefined;
    },
    setChannel: vi.fn(async () => current),
    update,
  };
  const updateRequiredState: ClientConnectionState = {
    ...unreachable,
    phase: "blocked",
    trying: false,
    issue: { code: "update-app" },
  };
  const updateRequiredConn = {
    getSnapshot: () => updateRequiredState,
    subscribe: () => () => undefined,
    retry: () => undefined,
  } as unknown as ClientConnection;

  try {
    await act(async () =>
      root.render(
        <AppUpdateProvider bridge={{ updates, openExternalUrl: vi.fn() }}>
          <ConnectionGateScope>
            <ConnectionGateView connection={updateRequiredConn} scope="app" />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
    // Skipped while reserved remotely.
    expect(update).not.toHaveBeenCalled();
    expect(node.textContent).toContain("Updating…");

    // Reservation clears while status stays "up-to-date" -> effect re-runs and performs the fresh check.
    await act(async () => push(makeState({ reservedBy: null, status: "up-to-date" })));
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith("check"));
    expect(node.textContent).toContain("Update to 0.1.831");
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("names what the agents run on when the whole window can't reach it, in a browser's own way", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const unnamed: ClientConnectionState = { ...unreachable, name: null };
  const connection = {
    getSnapshot: () => unnamed,
    subscribe: () => () => undefined,
    retry: vi.fn(),
  } as unknown as ClientConnection;
  const view = (home: GateHome) =>
    act(async () =>
      root.render(
        <AppUpdateProvider bridge={null}>
          <ConnectionGateScope>
            <ConnectionGateView connection={connection} home={home} scope="app" />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
  try {
    // A person's computer, by the name the Home gave it: asleep, with the tips in place.
    await view({ kind: "computer", name: "Studio Mac", helpInPlace: true });
    expect(node.textContent).toContain("Studio Mac is asleep");
    const help = [...node.querySelectorAll("button")].find(
      (b) => b.textContent === "Can’t wake it?",
    );
    expect(help?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // A Cloud Computer is never asleep.
    await view({ kind: "cloud", name: "k7q2", helpInPlace: true });
    expect(node.textContent).toContain("Your Cloud Computer isn’t responding");
    expect(node.textContent).not.toContain("asleep");
    // A server says it can't be reached.
    await view({ kind: "server", name: "build-box", helpInPlace: true });
    expect(node.textContent).toContain("Can’t reach build-box");
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("in the desktop app, offers the shared help for every case: waking an asleep computer in a dialog", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  let current: ClientConnectionState = { ...unreachable, name: null };
  const connection = {
    getSnapshot: () => current,
    subscribe: () => () => undefined,
    retry: vi.fn(),
  } as unknown as ClientConnection;
  const view = (home: GateHome) =>
    act(async () =>
      root.render(
        <AppUpdateProvider bridge={null}>
          <ConnectionGateScope>
            <ConnectionGateView connection={connection} home={home} scope="app" />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
  // The dialog opens over the whole page, outside the screen's own node.
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((entry) => entry.textContent === label);
  try {
    await view({ kind: "computer", name: "Studio Mac", helpInPlace: false });
    expect(node.textContent).toContain("Studio Mac is asleep");
    expect(node.querySelector(".away__tips")).toBeNull();
    await act(async () => button("Can’t wake it?")?.click());
    const dialog = document.querySelector('[role="dialog"]');
    const { help } = mainComputerAwayWords("Studio Mac");
    for (const tip of help.tips) expect(dialog?.textContent).toContain(tip);
    await act(async () => button("OK")?.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // A Cloud Computer or a server isn't woken: its own help opens in place, as on the entry
    // screen, and nothing says asleep.
    const inPlace = async (home: GateHome, label: string, tips: readonly string[]) => {
      await view(home);
      expect(node.textContent).not.toMatch(/asleep/iu);
      // The screen stays put from case to case, so its help may already be open.
      const toggle = button(label);
      expect(toggle).toBeDefined();
      if (toggle?.getAttribute("aria-expanded") !== "true") await act(async () => toggle?.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      const panel = node.querySelector<HTMLElement>(".away__tips");
      expect(panel?.hidden).toBe(false);
      for (const tip of tips) expect(panel?.textContent).toContain(tip);
    };
    await inPlace({ kind: "cloud", name: "k7q2", helpInPlace: false }, "Still not working?", [
      "If this keeps happening, contact support from opensteer.com/help.",
    ]);
    await inPlace({ kind: "server", name: "build-box", helpInPlace: false }, "Still not working?", [
      "Check that it’s on and connected to the internet.",
      "Check that Opensteer is running on it.",
    ]);
    // Paused, signed out there: how to get back, in place too.
    current = { ...current, signedOut: true };
    await inPlace(
      { kind: "computer", name: "Studio Mac", helpInPlace: false },
      "Not near it?",
      mainComputerAwayWords("Studio Mac", true).help.tips,
    );
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});

it("calls a Cloud Computer what it is in the pill's details", () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  try {
    act(() =>
      root.render(
        <AppUpdateProvider bridge={null}>
          <ConnectionGateScope>
            <ShellConnectionPill current={{ ...source, mark: "server", home: "cloud" }} />
          </ConnectionGateScope>
        </AppUpdateProvider>,
      ),
    );
    const words = node.querySelector<HTMLButtonElement>(".connection-pill__words")!;
    expect(words.textContent).toContain("Your Cloud Computer isn’t responding");
    act(() => words.click());
    const popover = document.querySelector(".connection-details");
    expect(popover?.textContent).toContain("Cloud Computer");
    expect(popover?.textContent).not.toContain("Mac mini");
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});
