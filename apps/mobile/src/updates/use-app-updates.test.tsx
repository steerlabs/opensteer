// @vitest-environment happy-dom
import type { ClientIssue } from "@opensteer/client/feedback";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectionGateButton } from "../ui/connection-gate.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const phone = vi.hoisted(() => ({
  focused: true,
  foreground: true,
  state: {} as {
    isStartupProcedureRunning?: boolean;
    isChecking?: boolean;
    isDownloading?: boolean;
    isUpdatePending?: boolean;
    availableUpdate?: { updateId: string };
    downloadedUpdate?: { updateId: string };
    lastCheckForUpdateTimeSinceRestart?: Date;
  },
  check: vi.fn(async () => ({ isAvailable: false })),
  fetch: vi.fn(async () => ({ isNew: true, manifest: { id: "downloaded" } })),
  reload: vi.fn(async () => undefined),
  open: vi.fn(async () => undefined),
  alert: vi.fn(),
}));
vi.mock("expo-updates", () => ({
  isEnabled: true,
  channel: "stable",
  useUpdates: () => phone.state,
  checkForUpdateAsync: phone.check,
  fetchUpdateAsync: phone.fetch,
  reloadAsync: phone.reload,
}));
vi.mock("react-native", () => ({
  Alert: { alert: phone.alert },
  Linking: { canOpenURL: async () => true, openURL: phone.open },
  Platform: { OS: "ios" },
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => phone.focused }));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => phone.foreground }));
vi.mock("../ui/connection-gate.js", () => ({
  ConnectionGate: ({ primary }: { primary: ConnectionGateButton | null }) =>
    primary ? (
      <button disabled={primary.busy} onClick={primary.onPress}>
        {primary.label}
      </button>
    ) : null,
}));
vi.mock("../ui/connection-pill.js", () => ({ ConnectionPillView: () => null }));
vi.mock("../ui/cant-wake.js", () => ({ CantWake: () => null }));
vi.mock("../navigation-ref.js", () => ({ navigationRef: {} }));
vi.mock("../screens/deployment-recovery.js", () => ({ runDeploymentRecovery: vi.fn() }));
vi.mock("../threads/deployment-identity.js", () => ({ deploymentMark: vi.fn() }));
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({ selection: { row: null, session: null } });
  return {
    useMobileClient: () => ({}),
    useMobileSelector: (select: (state: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});

const { ConnectionRouteGate } = await import("../ui/route-gate.js");
const { ConnectionPill } = await import("../ui/connection-shell.js");
const { updateNow } = await import("./app-updates.js");
const host = document.createElement("div");
const root = createRoot(host);
const hour = 60 * 60 * 1000;
let now = 0;

beforeEach(() => {
  vi.clearAllMocks();
  phone.foreground = true;
  phone.focused = true;
  phone.state = {};
  now += 2 * hour;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  act(() => root.render(null));
});

async function show(code: ClientIssue["code"] | null = "update-app") {
  await act(async () => {
    root.render(
      <>
        <ConnectionPill />
        {code && <ConnectionRouteGate connection={null} issue={{ code }} />}
      </>,
    );
  });
}

it("checks even without a selected computer and only on eligible foreground transitions", async () => {
  await show(null);
  expect(phone.check).toHaveBeenCalledTimes(1);
  phone.foreground = false;
  await show(null);
  now += hour - 1;
  phone.foreground = true;
  await show(null);
  expect(phone.check).toHaveBeenCalledTimes(1);
  phone.foreground = false;
  now++;
  await show(null);
  expect(phone.check).toHaveBeenCalledTimes(1);
  phone.foreground = true;
  await show(null);
  expect(phone.check).toHaveBeenCalledTimes(2);
  expect(phone.open).not.toHaveBeenCalled();
});

it("joins ON_LOAD across its check and download and reloads only once for a tap", async () => {
  phone.state = { isStartupProcedureRunning: true, isChecking: true };
  await show();
  await act(async () => host.querySelector("button")?.click());
  expect(host.querySelector("button")?.disabled).toBe(true);
  expect(host.textContent).toBe("Updating…");
  phone.state = { isStartupProcedureRunning: true, isDownloading: true };
  await show();
  expect(phone.reload).not.toHaveBeenCalled();
  phone.state = { isUpdatePending: true, downloadedUpdate: { updateId: "startup" } };
  await show();
  expect(phone.check).not.toHaveBeenCalled();
  expect(phone.fetch).not.toHaveBeenCalled();
  expect(phone.reload).toHaveBeenCalledTimes(1);
  expect(phone.open).not.toHaveBeenCalled();
  expect(host.querySelector("button")?.disabled).toBe(false);
});

it("keeps looking every few minutes while the gate stays open, and stops when it is not", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const minutes = async (count: number) => {
    for (let index = 0; index < count; index++) {
      now += 60_000;
      await act(async () => vi.advanceTimersByTime(60_000));
    }
  };
  try {
    await show();
    expect(phone.check).toHaveBeenCalledTimes(1);
    await minutes(4);
    expect(phone.check).toHaveBeenCalledTimes(1);
    await minutes(1);
    expect(phone.check).toHaveBeenCalledTimes(2);
    phone.foreground = false;
    await show();
    await minutes(10);
    expect(phone.check).toHaveBeenCalledTimes(2);
    phone.foreground = true;
    await show();
    expect(phone.check).toHaveBeenCalledTimes(3);
    await show(null);
    await minutes(10);
    expect(phone.check).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("does not repeat a startup check which finished before navigation mounted", async () => {
  phone.state = { lastCheckForUpdateTimeSinceRestart: new Date(now) };
  await show();
  expect(phone.check).not.toHaveBeenCalled();
  expect(phone.open).not.toHaveBeenCalled();
});

it("finishes the download on a tap if the native check only found an available update", async () => {
  phone.state = { isChecking: true };
  await show();
  const action = updateNow();
  phone.state = { availableUpdate: { updateId: "downloaded" } };
  await show();
  await expect(action).resolves.toBe("reloading");
  expect(phone.fetch).toHaveBeenCalledTimes(1);
  expect(phone.reload).toHaveBeenCalledTimes(1);
  expect(phone.check).not.toHaveBeenCalled();
  expect(phone.open).not.toHaveBeenCalled();
});

it("reports a failed tap and leaves the update button ready to retry", async () => {
  phone.state = { lastCheckForUpdateTimeSinceRestart: new Date(now) };
  await show();
  phone.check.mockRejectedValueOnce(new Error("offline"));
  await act(async () => host.querySelector("button")?.click());
  expect(phone.alert).toHaveBeenCalledOnce();
  expect(host.querySelector("button")?.disabled).toBe(false);
  expect(phone.open).not.toHaveBeenCalled();
});

it("keeps Update busy when the gate reopens and accepts a new tap after failure", async () => {
  const check = Promise.withResolvers<{ isAvailable: boolean }>();
  const tap = () => act(async () => host.querySelector("button")?.click());
  phone.check.mockReturnValueOnce(check.promise);
  await show();
  expect(phone.check).toHaveBeenCalledOnce();
  await tap();
  expect(host.textContent).toBe("Updating…");

  await show(null);
  phone.foreground = false;
  await show(null);
  phone.foreground = true;
  await show();
  expect.soft(host.textContent).toBe("Updating…");
  expect.soft(host.querySelector("button")?.disabled).toBe(true);
  await tap();
  await act(async () => check.reject(new Error("offline")));
  expect(phone.check).toHaveBeenCalledTimes(1);
  expect.soft(phone.alert).toHaveBeenCalledOnce();
  expect(host.querySelector("button")?.disabled).toBe(false);

  phone.check.mockResolvedValueOnce({ isAvailable: true });
  await tap();
  expect(phone.check).toHaveBeenCalledTimes(2);
  expect(phone.fetch).toHaveBeenCalledOnce();
  expect(phone.reload).toHaveBeenCalledOnce();
  expect(phone.open).not.toHaveBeenCalled();
});

it("uses an already pending update immediately on an explicit tap", async () => {
  phone.state = { isUpdatePending: true, downloadedUpdate: { updateId: "ready" } };
  await show(null);
  expect(phone.reload).not.toHaveBeenCalled();
  await expect(updateNow()).resolves.toBe("reloading");
  expect(phone.reload).toHaveBeenCalledTimes(1);
  expect(phone.check).not.toHaveBeenCalled();
  expect(phone.fetch).not.toHaveBeenCalled();
  expect(phone.open).not.toHaveBeenCalled();
});

it("automatically reloads only a focused, foreground update-app gate once per pending id", async () => {
  phone.state = { isUpdatePending: true, downloadedUpdate: { updateId: "first" } };
  await show("update-server");
  phone.focused = false;
  await show();
  phone.foreground = false;
  phone.focused = true;
  await show();
  expect(phone.reload).not.toHaveBeenCalled();
  phone.foreground = true;
  phone.reload.mockRejectedValueOnce(new Error("cannot reload"));
  await show();
  expect(phone.reload).toHaveBeenCalledTimes(1);
  await show(null);
  await show();
  expect(phone.reload).toHaveBeenCalledTimes(1);
  expect(phone.alert).not.toHaveBeenCalled();
  await expect(updateNow()).resolves.toBe("reloading");
  expect(phone.reload).toHaveBeenCalledTimes(2);
  phone.state = { isUpdatePending: false, downloadedUpdate: { updateId: "second" } };
  await show();
  expect(phone.reload).toHaveBeenCalledTimes(2);
  phone.state = { ...phone.state, isUpdatePending: true };
  await show();
  expect(phone.reload).toHaveBeenCalledTimes(3);
  expect(phone.open).not.toHaveBeenCalled();
});

it.each([true, false])(
  "rechecks focus when a background download becomes pending (focused %s)",
  async (focused) => {
    const result = Promise.withResolvers<Awaited<ReturnType<typeof phone.fetch>>>();
    phone.check.mockResolvedValueOnce({ isAvailable: true });
    phone.fetch.mockReturnValueOnce(result.promise);
    await show();
    expect(phone.fetch).toHaveBeenCalledTimes(1);
    expect(phone.reload).not.toHaveBeenCalled();
    phone.focused = focused;
    await show();
    const id = focused ? "visible" : "covered";
    result.resolve({ isNew: true, manifest: { id } });
    phone.state = { isUpdatePending: true, downloadedUpdate: { updateId: id } };
    await show();
    expect(phone.reload).toHaveBeenCalledTimes(focused ? 1 : 0);
    expect(phone.open).not.toHaveBeenCalled();
  },
);
