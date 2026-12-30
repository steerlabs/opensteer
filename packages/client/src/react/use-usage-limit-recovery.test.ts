// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "../host/client.js";
import {
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  usageLimitRequestCopied,
  type UsageLimitRecoveryModel,
} from "../host/usage-limit-recovery.js";
import {
  useTaskUsageLimitLabel,
  useUsageLimitRecoverySettings,
  useUsageLimitSteps,
  type ActiveUsageLimit,
} from "./use-usage-limit-recovery.js";

const resetAt = "2026-12-21T22:28:00.000Z";
const model: UsageLimitRecoveryModel = {
  runId: "run-1",
  driverKind: "codex",
  chatGptKind: "personal",
  title: "ChatGPT usage limit reached",
  timing: "Resets Dec 21, 5:28 PM",
  detail: null,
  resetAt,
  resetPassed: false,
  canSchedule: true,
  scheduled: false,
  resuming: false,
  resumeActionLabel: "Resume at reset",
  holdsMessages: true,
};

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Renders a hook and reads what it last returned. */
function read<T>(hook: () => T): () => T {
  let result!: T;
  function Reader() {
    result = hook();
    return null;
  }
  act(() => root.render(createElement(Reader)));
  return () => result;
}

it("offers to resume after usage limits only where the Home has that setting", () => {
  const home = (personalSettings: object) =>
    ({
      getSnapshot: () => ({ personalSettings }),
      subscribe: () => () => {},
    }) as unknown as HostClient;
  // A Home from before the setting refuses its change, so there is no switch to turn.
  const older = home({});
  expect(read(() => useUsageLimitRecoverySettings(older))()).toBeNull();
  const current = home({ usageLimitRecovery: { autoResume: true } });
  expect(read(() => useUsageLimitRecoverySettings(current))()?.policy.autoResume).toBe(true);
});

describe("useUsageLimitSteps", () => {
  const setThreadLimitRecovery = vi.fn();
  const copy = vi.fn(async () => true);
  const open = vi.fn(async () => true);
  const steps = (limit: Partial<ActiveUsageLimit> = {}, client = true) =>
    read(() =>
      useUsageLimitSteps({
        client: client
          ? ({
              setThreadLimitRecovery,
              getSnapshot: () => ({ environments: [] }),
            } as unknown as HostClient)
          : null,
        copy,
        limit: { canRespond: true, model, signIn: vi.fn(), switchAccount: null, ...limit },
        open,
        threadId: "thread-1",
      }),
    );
  beforeEach(() => {
    vi.clearAllMocks();
    setThreadLimitRecovery.mockResolvedValue({});
  });

  it("keeps the task paused while either personal choice opens AI settings", async () => {
    const signIn = vi.fn();
    const now = steps({ model: { ...model, included: "week" }, signIn });
    await act(() => now().take("wait"));
    expect(now().detail).toContain("paused");
    expect(now().actions.map(({ kind }) => kind)).toEqual(["sign-in", "add-key"]);
    expect(signIn).not.toHaveBeenCalled();
    await act(() => now().take("sign-in"));
    await act(() => now().take("add-key"));
    expect(signIn).toHaveBeenCalledTimes(2);
    expect(setThreadLimitRecovery).not.toHaveBeenCalled();
  });

  it("schedules the task, and calls it off", async () => {
    const now = steps();
    await act(() => now().take("resume"));
    const command = { threadId: "thread-1", runId: "run-1", resetAt };
    expect(setThreadLimitRecovery).toHaveBeenLastCalledWith({ ...command, autoResume: true });

    const scheduled = steps({ model: { ...model, scheduled: true } });
    await act(() => scheduled().take("resume"));
    expect(setThreadLimitRecovery).toHaveBeenLastCalledWith({ ...command, autoResume: false });
  });

  it("takes one step at a time and says when one fails", async () => {
    let fail!: (reason: unknown) => void;
    setThreadLimitRecovery.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const now = steps();
    let first!: Promise<void>;
    act(() => void (first = now().take("resume")));
    expect(now().busy).toBe(true);
    await act(() => now().take("resume"));
    expect(setThreadLimitRecovery).toHaveBeenCalledTimes(1);
    await act(async () => {
      fail(new Error("offline"));
      await first;
    });
    expect(now()).toMatchObject({ busy: false, error: "Couldn't confirm this change." });

    setThreadLimitRecovery.mockResolvedValue({});
    await act(() => now().take("resume"));
    expect(now().error).toBeNull();
  });

  it("confirms a copied request, and says when it could not copy", async () => {
    const now = steps({ model: { ...model, chatGptKind: "workspace", detail: "Ask." } });
    copy.mockResolvedValueOnce(false);
    await act(() => now().take("copy-request"));
    expect(now()).toMatchObject({ detail: "Ask.", error: "Couldn’t copy the request." });
    await act(() => now().take("copy-request"));
    expect(copy).toHaveBeenLastCalledWith(CHATGPT_WORKSPACE_ADMIN_REQUEST);
    expect(now()).toMatchObject({ detail: usageLimitRequestCopied, error: null });
    expect(now().actions.map(({ label }) => label)).toContain("Copy again");
  });

  it("opens ChatGPT, and switches accounts", async () => {
    const run = vi.fn(async () => {});
    const now = steps({ switchAccount: { title: "Personal", disabled: true, run } });
    expect(now().actions.at(-1)).toMatchObject({ label: "Switch to Personal", disabled: true });
    await act(() => now().take("switch-account"));
    expect(run).toHaveBeenCalledOnce();

    await act(() => now().take("manage-usage"));
    expect(open).toHaveBeenLastCalledWith(CHATGPT_USAGE_URL);
    open.mockRejectedValueOnce(new Error("no browser"));
    await act(() => now().take("manage-usage"));
    expect(now().error).toMatch(/chatgpt\.com/u);
  });

  it("offers nothing that needs the Host without one", () => {
    expect(steps({}, false)().actions.map(({ kind }) => kind)).toEqual(["manage-usage"]);
  });
});

describe("useTaskUsageLimitLabel", () => {
  it("changes when the limit resets, however long the computer slept", () => {
    vi.useFakeTimers({ now: Date.parse(resetAt) - 3 * 60 * 60_000 });
    const row = { usageLimit: { resetAt, scheduled: false } };
    const label = read(() => useTaskUsageLimitLabel(row));
    expect(label()).toBe("Limited");
    act(() => void vi.advanceTimersByTime(5 * 60_000));
    expect(label()).toBe("Limited");
    // Asleep past the reset: the clock moved on, the timer did not.
    vi.setSystemTime(Date.parse(resetAt) + 60_000);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(label()).toBe("Ready to resume");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says nothing for a row with no limit", () => {
    expect(read(() => useTaskUsageLimitLabel({}))()).toBeNull();
  });
});
