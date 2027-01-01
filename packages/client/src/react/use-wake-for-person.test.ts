// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localTrafficReset } from "../computers/cloud-computer-copy.js";
import { clientScopeKey } from "../connections/connection-controller.js";
import type { EnvironmentSummary, HostClient } from "../host/client.js";
import type { ExecutionComputer } from "../host/execution-computers.js";
import { useCloudAiAway } from "./use-cloud-ai-away.js";
import { useWakeForPerson, useWorkspaceWake } from "./use-workspace-wake.js";

let root: ReturnType<typeof createRoot>;
let write: () => void;
let waking: boolean;
let notice: string | undefined;
const wake = vi.fn<
  () => Promise<
    | { ok: true; data: Record<string, never> }
    | {
        ok: false;
        error: { code: string; reason?: string; message: string; provenance?: string };
      }
  >
>(async () => ({ ok: true, data: {} }));
const connectionScope = {
  authorityKey: "https://home.example",
  deploymentId: "dep_1",
  viewerId: "usr_1",
  loginId: "lgn_1",
} as Parameters<typeof clientScopeKey>[0];
const scopeKey = clientScopeKey(connectionScope)!;
const client = {
  rpc: { "machines.wakeWorkspace": wake },
  connection: { getSnapshot: () => ({ scope: connectionScope }) },
} as unknown as HostClient;
const environmentId = "env_00000000-0000-4000-8000-000000000001";
const asleep = {
  environmentId,
  online: false,
  canExecuteTasks: true,
  canWakeWorkspace: true,
} as unknown as ExecutionComputer;

function Page(props: { readonly computer: ExecutionComputer | null; readonly opens?: string }) {
  ({ wakeComputer: write, waking, notice } = useWakeForPerson(client, props.computer, props.opens));
  return null;
}
const show = (opens?: string, computer: ExecutionComputer | null = asleep) =>
  act(async () =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(Page, { computer, ...(opens ? { opens } : {}) }),
      ),
    ),
  );
/** Whether a click or key of the person's was a moment ago. */
const press = (isActive: boolean) => vi.stubGlobal("navigator", { userActivation: { isActive } });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wake.mockClear();
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("starts a sleeping computer once as the person opens a task there", async () => {
  press(true);
  await show("thr_1");
  await show("thr_1", { ...asleep });
  await act(async () => write());
  expect(wake.mock.calls).toEqual([[{ environmentId }]]);
});

it("holds a person's wake during the first status read, and discards it on a confirmed rest", async () => {
  press(true);
  const checking = { ...asleep, trafficRestUntil: null, detail: "Checking computer…" };
  await show("thr_1", checking);
  expect(wake).not.toHaveBeenCalled();
  await show("thr_1", {
    ...checking,
    trafficRestUntil: "2099-01-08T00:00:00Z",
    detail: "Traffic limit",
  });
  await act(async () => write());
  await show("thr_1", asleep);
  expect(wake).not.toHaveBeenCalled();
  await show("thr_2", checking);
  expect(wake).not.toHaveBeenCalled();
  await show("thr_2", asleep);
  expect(wake).toHaveBeenCalledOnce();
});

it("lets a computer fall asleep under an open task that the person is clicking in", async () => {
  press(true);
  // The page names a computer that is up only where there are several.
  await show("thr_1", null);
  await show("thr_1");
  expect(wake).not.toHaveBeenCalled();
  await show("thr_2");
  expect(wake).toHaveBeenCalledOnce();
});

it("starts nothing for a page that comes back by itself, until the person writes", async () => {
  press(false);
  await show("thr_1");
  // A press somewhere on it later opens nothing.
  press(true);
  await show("thr_1", { ...asleep });
  expect(wake).not.toHaveBeenCalled();
  await act(async () => write());
  expect(wake).toHaveBeenCalledOnce();
});

it("starts nothing for a computer that is up, or a page that opens no task", async () => {
  press(true);
  await show("thr_1", { ...asleep, online: true });
  await show(undefined);
  expect(wake).not.toHaveBeenCalled();
});

it("takes the page itself for the tap on a phone, which knows no presses", async () => {
  vi.stubGlobal("navigator", {});
  await show("thr_1");
  expect(wake).toHaveBeenCalledOnce();
});

it("ignores a late answer from a previous sleep", async () => {
  press(true);
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof wake>>>();
  wake.mockReturnValueOnce(pending.promise);
  await show("thr_1");
  expect(waking).toBe(false);
  await show("thr_1", { ...asleep, online: true });
  await show("thr_1");
  await act(async () => pending.resolve({ ok: true, data: {} }));
  expect(waking).toBe(false);
  await act(async () => write());
  expect(waking).toBe(true);
  await show("thr_1", null);
  expect(waking).toBe(false);
});

it("leaves a lost head start to the send", async () => {
  press(true);
  wake.mockRejectedValueOnce(new Error("Disconnected"));
  await show("thr_1");
  expect(waking).toBe(false);
});

it("lets the person try again if a wake was accepted but the computer never came back", async () => {
  vi.useFakeTimers();
  press(true);
  await show("thr_1");
  expect(waking).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(180_000));
  expect(waking).toBe(false);
  expect(wake).toHaveBeenCalledOnce();
});

it("leaves an offline ordinary computer alone on open and on input", async () => {
  press(true);
  const local = { ...asleep, canWakeWorkspace: undefined } as unknown as ExecutionComputer;
  await show("thr_1", local);
  await act(async () => write());
  expect(wake).not.toHaveBeenCalled();
  expect(waking).toBe(false);
});

it("formats an Account traffic rest wake notice with local time", async () => {
  press(true);
  const message = "This computer rests until 2027-01-08 00:00 UTC.";
  wake.mockResolvedValueOnce({
    ok: false,
    error: { code: "runner_offline", reason: "workspace-wake-notice", message },
  });
  await show("thr_1");
  expect(waking).toBe(false);
  expect(notice).toBe(localTrafficReset(message));
  expect(notice).toContain("your time (2027-01-08 00:00 UTC)");
});

it("offers no retry for a confirmed traffic rest until reset, even before the next Home snapshot", async () => {
  vi.useFakeTimers();
  const state: { view: ReturnType<typeof useWorkspaceWake> } = { view: null };
  function Picker() {
    state.view = useWorkspaceWake(client, asleep, environmentId, scopeKey);
    return null;
  }
  const trafficRestUntil = new Date(Date.now() + 60_000).toISOString();
  const error = {
    code: "runner_offline",
    reason: "workspace-wake-notice",
    message: "Please wait.",
    trafficRestUntil,
  };
  await act(async () => root.render(createElement(Picker)));
  wake.mockResolvedValueOnce({ ok: false, error });
  await act(async () => state.view?.action?.run());
  expect(state.view?.message).toMatch(/traffic.*until/iu);
  expect(state.view?.action).toBeUndefined();
  expect(state.view?.onWrite).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(state.view?.action?.label).toBe("Wake Linux");
  expect(wake).toHaveBeenCalledOnce();
});

it("ignores raw failure text from an unknown wake error", async () => {
  press(true);
  wake.mockResolvedValueOnce({
    ok: false,
    error: { code: "runner_offline", message: "ECONNREFUSED /internal/socket" },
  });
  await show("thr_1");
  expect(waking).toBe(false);
  expect(notice).toBeUndefined();
});

it("shows our own sentence in useWorkspaceWake for unknown or blank wake failures", async () => {
  const state: { view: ReturnType<typeof useWorkspaceWake> } = { view: null };
  function Picker() {
    state.view = useWorkspaceWake(client, asleep, environmentId, scopeKey);
    return null;
  }
  await act(async () => root.render(createElement(StrictMode, null, createElement(Picker))));
  for (const error of [
    { code: "internal", reason: "workspace-wake-notice", message: "SQL error at line 42" },
    { code: "runner_offline", message: "Raw Home failure text" },
    { code: "runner_offline", reason: "workspace-wake-notice", message: "   " },
  ]) {
    wake.mockResolvedValueOnce({ ok: false, error });
    await act(async () => state.view?.action?.run());
    expect(state.view?.message).toContain("Couldn't confirm the wake request.");
    expect(state.view?.message).not.toContain(error.message.trim() || "Raw");
  }
});

it("points to the apps' own settings, and to the website only in a browser", async () => {
  const messages: (string | null | undefined)[] = [];
  for (const inBrowser of [undefined, true]) {
    const state: { view: ReturnType<typeof useWorkspaceWake> } = { view: null };
    function Picker() {
      state.view = useWorkspaceWake(client, asleep, environmentId, scopeKey, undefined, inBrowser);
      return null;
    }
    await act(async () => root.render(createElement(Picker)));
    wake.mockResolvedValueOnce({
      ok: false,
      error: { code: "conflict", reason: "workspace-stopped", message: "Stopped." },
    });
    await act(async () => state.view?.action?.run());
    messages.push(state.view?.message);
  }
  expect(messages).toEqual([
    "Linux was stopped manually. In the desktop or mobile app, sign in and open Opensteer Cloud Computer under Account settings. Choose Start Linux.",
    "Linux was stopped manually. Open your Cloud Computer page on the Opensteer website. Choose Start Linux.",
  ]);
});

it("sends a person to check an offline Cloud Computer in the app they are in", async () => {
  const snapshot = { scope: connectionScope };
  const connected = {
    connection: { getSnapshot: () => snapshot, subscribe: () => () => undefined },
  } as unknown as HostClient;
  const offline = {
    environmentId,
    kind: "main",
    managedWorkspace: true,
    connected: false,
    can: {},
  } as unknown as EnvironmentSummary;
  const texts: (string | undefined)[] = [];
  for (const inBrowser of [undefined, true]) {
    function Away() {
      texts.push(useCloudAiAway(connected, offline, inBrowser)?.text);
      return null;
    }
    await act(async () => root.render(createElement(Away)));
  }
  expect(texts).toEqual([
    "Your Cloud Computer is offline. In the desktop or mobile app, open Settings → Account → Cloud Computer to check startup or start Linux.",
    "Your Cloud Computer is offline. Open your Cloud Computer page on the Opensteer website to check its status.",
  ]);
});
