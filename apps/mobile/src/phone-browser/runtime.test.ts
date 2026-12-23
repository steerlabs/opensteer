import type { HostClient } from "@opensteer/client/host";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakePhoneBrowserNative } from "./fake-native.test-support.js";
import type { PhoneBrowserPlatform } from "./platform.js";

const state = vi.hoisted(() => ({
  change: (_state: string) => {},
  initialize: vi.fn<() => Promise<void>>(),
  dispose: vi.fn<() => Promise<void>>(),
  /** Each binding of the tabs to a browser, by whether it still stands. */
  bindings: [] as { manager: unknown; bound: boolean }[],
}));
vi.mock("../browser/local-tabs.js", () => ({
  bindLocalTabs: (_host: unknown, _deploymentId: string, manager: unknown) => {
    const binding = { manager, bound: true };
    state.bindings.push(binding);
    return () => void (binding.bound = false);
  },
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_name: string, listener: (value: string) => void) => {
      state.change = listener;
    },
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("./manager.js", () => ({
  PhoneBrowserManager: class {
    initialize = state.initialize;
    dispose = state.dispose;
  },
}));

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.resetModules();
  state.initialize.mockReset().mockResolvedValue(undefined);
  state.dispose.mockReset().mockResolvedValue(undefined);
  state.bindings.length = 0;
});
afterEach(() => vi.useRealTimers());

function platformFixture() {
  let enrollment: ReturnType<PhoneBrowserPlatform["getEnrollment"]> = {
    deploymentId: "deployment",
    runnerId: "runner",
  };
  let changed = () => {};
  let erase: (deploymentId: string) => Promise<void> = async () => {};
  const platform: PhoneBrowserPlatform = {
    getEnrollment: () => enrollment,
    subscribeEnrollment: (listener) => {
      changed = listener;
      return () => {};
    },
    loadNativePort: async () => new FakePhoneBrowserNative(),
    subscribeErasure: (listener) => {
      erase = listener;
      return () => {};
    },
    retryErasure: async () => {},
  };
  return {
    platform,
    enroll(next: typeof enrollment) {
      enrollment = next;
      changed();
    },
    erase: (deploymentId: string) => erase(deploymentId),
  };
}

test("keeps the initializing and initialized manager across interruption and background", async () => {
  const initializing = Promise.withResolvers<void>();
  state.initialize.mockReturnValueOnce(initializing.promise);
  const { startPhoneBrowserRuntime } = await import("./runtime.js");
  startPhoneBrowserRuntime(platformFixture().platform);
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledOnce());
  state.change("inactive");
  state.change("background");
  expect(state.dispose).not.toHaveBeenCalled();

  initializing.resolve();
  await settle();
  state.change("active");
  state.change("inactive");
  state.change("active");
  await settle();
  expect(state.initialize).toHaveBeenCalledOnce();
  expect(state.dispose).not.toHaveBeenCalled();
});

test("ends pages on private state loss but keeps them across detach", async () => {
  const { startPhoneBrowserRuntime, attachPhoneBrowserHost, clearPhoneBrowser } =
    await import("./runtime.js");
  startPhoneBrowserRuntime(platformFixture().platform);
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledOnce());
  attachPhoneBrowserHost(null);
  clearPhoneBrowser("other");
  expect(state.dispose).not.toHaveBeenCalled();
  clearPhoneBrowser("deployment");
  expect(state.dispose).toHaveBeenCalledOnce();
});

test("clearPhoneBrowser before runtime startup keeps the signed-out deployment from starting until re-authenticated", async () => {
  const { startPhoneBrowserRuntime, attachPhoneBrowserHost, clearPhoneBrowser } =
    await import("./runtime.js");
  clearPhoneBrowser("deployment");
  startPhoneBrowserRuntime(platformFixture().platform);
  await settle();
  expect(state.initialize).not.toHaveBeenCalled();

  // Foregrounding while still signed out must not start the browser either.
  state.change("background");
  state.change("active");
  await settle();
  expect(state.initialize).not.toHaveBeenCalled();

  // Once a fresh authenticated session attaches, startup resumes normally.
  let listener = () => {};
  const hostClient = {
    getSnapshot: () => ({
      deploymentId: "deployment",
      session: "authenticated",
      user: { id: "next-user" },
    }),
    subscribe: (fn: () => void) => {
      listener = fn;
      return () => {};
    },
  } as unknown as HostClient;
  attachPhoneBrowserHost({ deploymentId: "deployment", hostClient });
  listener();
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledOnce());
  attachPhoneBrowserHost(null);
});

test.each(["deployment", null])(
  "sign-out disposes the enrolled browser with snapshot deployment %s",
  async (deploymentId) => {
    const { attachPhoneBrowserHost, startPhoneBrowserRuntime } = await import("./runtime.js");
    startPhoneBrowserRuntime(platformFixture().platform);
    await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledOnce());
    await settle();
    const hostClient = {
      getSnapshot: () => ({ deploymentId, session: "authentication-required" }),
      subscribe: () => () => {},
    } as unknown as HostClient;
    attachPhoneBrowserHost({ deploymentId: "deployment", hostClient });
    expect(state.dispose).toHaveBeenCalledOnce();
    state.change("background");
    state.change("active");
    await settle();
    expect(state.initialize).toHaveBeenCalledOnce();
    attachPhoneBrowserHost(null);
  },
);

test.each([false, true])(
  "the next person starts with a browser of their own (signed out between: %s)",
  async (signsOut) => {
    const { attachPhoneBrowserHost, startPhoneBrowserRuntime } = await import("./runtime.js");
    startPhoneBrowserRuntime(platformFixture().platform);
    await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledOnce());
    await settle();
    let user: { id: string } | null = { id: "first" };
    let changed = () => {};
    const hostClient = {
      getSnapshot: () => ({
        deploymentId: "deployment",
        session: user ? "authenticated" : "authentication-required",
        user,
      }),
      subscribe: (listener: () => void) => {
        changed = listener;
        return () => {};
      },
    } as unknown as HostClient;
    attachPhoneBrowserHost({ deploymentId: "deployment", hostClient });
    changed();
    expect(state.bindings).toMatchObject([{ bound: true }]);
    // The same person again, as a reconnect says: their pages stay.
    user = { id: "first" };
    changed();
    expect(state.dispose).not.toHaveBeenCalled();
    if (signsOut) {
      user = null;
      changed();
    }
    user = { id: "second" };
    changed();
    // At once, before anything could be saved or sent as theirs.
    expect(state.dispose).toHaveBeenCalledOnce();
    expect(state.bindings).toMatchObject([{ bound: false }]);
    await vi.waitFor(() => expect(state.bindings).toHaveLength(2));
    await settle();
    const [first, second] = state.bindings;
    expect(second!.bound).toBe(true);
    expect(second!.manager).not.toBe(first!.manager);
    expect(state.initialize).toHaveBeenCalledTimes(2);
    expect(state.dispose).toHaveBeenCalledOnce();
    attachPhoneBrowserHost(null);
  },
);

test("a changed enrollment revokes immediately and waits for disposal before qualifying the next", async () => {
  const initializing = Promise.withResolvers<void>();
  const disposal = Promise.withResolvers<void>();
  state.initialize.mockReturnValueOnce(initializing.promise);
  state.dispose.mockReturnValueOnce(disposal.promise);
  const { startPhoneBrowserRuntime } = await import("./runtime.js");
  const fixture = platformFixture();
  startPhoneBrowserRuntime(fixture.platform);
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledOnce());
  fixture.enroll({ deploymentId: "replacement", runnerId: "new-runner" });
  expect(state.dispose).toHaveBeenCalledOnce();
  await settle();
  expect(state.initialize).toHaveBeenCalledOnce();
  disposal.resolve();
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledTimes(2));
  initializing.resolve();
  await settle();
  fixture.enroll(null);
  expect(state.dispose).toHaveBeenCalledTimes(2);
});

test("erasure revokes synchronously even before enrollment has been removed", async () => {
  const disposal = Promise.withResolvers<void>();
  state.dispose.mockReturnValueOnce(disposal.promise);
  const { startPhoneBrowserRuntime } = await import("./runtime.js");
  const fixture = platformFixture();
  startPhoneBrowserRuntime(fixture.platform);
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledOnce());
  await settle();
  await fixture.erase("unrelated");
  expect(state.dispose).not.toHaveBeenCalled();

  let confirmed = false;
  const retired = fixture.erase("deployment").then(() => {
    confirmed = true;
  });
  expect(state.dispose).toHaveBeenCalledOnce();
  fixture.enroll(null);
  await settle();
  expect(confirmed).toBe(false);
  disposal.resolve();
  await retired;
  expect(state.dispose).toHaveBeenCalledOnce();
  expect(state.initialize).toHaveBeenCalledOnce();
});

test("a browser that failed to start tries again the next time the app opens", async () => {
  state.initialize.mockRejectedValueOnce(new Error("forbidden"));
  const { startPhoneBrowserRuntime, usePhoneBrowserStarting } = await import("./runtime.js");
  const starting = () =>
    renderToStaticMarkup(createElement(() => String(usePhoneBrowserStarting())));
  expect(starting()).toBe("false");
  startPhoneBrowserRuntime(platformFixture().platform);
  expect(starting()).toBe("true");
  await vi.waitFor(() => expect(state.dispose).toHaveBeenCalledOnce());
  await settle();
  // Nothing waits for a browser that isn't coming.
  expect(starting()).toBe("false");
  state.change("background");
  state.change("active");
  expect(starting()).toBe("true");
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledTimes(2));
  await settle();
  expect(starting()).toBe("false");
});

test("a browser that failed to start is not tried again after a sign-out", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  state.initialize.mockRejectedValueOnce(new Error("timeout"));
  const { clearPhoneBrowser, startPhoneBrowserRuntime } = await import("./runtime.js");
  startPhoneBrowserRuntime(platformFixture().platform);
  await vi.waitFor(() => expect(state.dispose).toHaveBeenCalledOnce());
  await settle();
  expect(vi.getTimerCount()).toBe(1);
  clearPhoneBrowser("deployment");
  expect(vi.getTimerCount()).toBe(0);
});

test("a browser that failed to start keeps trying while the app is open", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  state.initialize
    .mockRejectedValueOnce(new Error("timeout"))
    .mockRejectedValueOnce(new Error("timeout"))
    .mockRejectedValueOnce(new Error("timeout"));
  const { startPhoneBrowserRuntime, usePhoneBrowserStarting } = await import("./runtime.js");
  const starting = () =>
    renderToStaticMarkup(createElement(() => String(usePhoneBrowserStarting())));
  const failedTimes = async (times: number) => {
    await vi.waitFor(() => expect(state.dispose).toHaveBeenCalledTimes(times));
    await settle();
  };
  startPhoneBrowserRuntime(platformFixture().platform);
  await failedTimes(1);
  expect(starting()).toBe("false");
  vi.advanceTimersByTime(1_000);
  await failedTimes(2);
  // A retry of its own is quiet: what the screen says does not come and go with each.
  expect(starting()).toBe("false");

  // Nothing starts behind the person's back, and what waited starts when they return.
  state.change("background");
  vi.advanceTimersByTime(60_000);
  await settle();
  expect(state.initialize).toHaveBeenCalledTimes(2);
  state.change("active");
  await failedTimes(3);

  vi.advanceTimersByTime(1_000);
  await vi.waitFor(() => expect(state.initialize).toHaveBeenCalledTimes(4));
  await settle();
  // It started, so nothing is tried again.
  vi.advanceTimersByTime(60_000);
  await settle();
  expect(state.initialize).toHaveBeenCalledTimes(4);
});
