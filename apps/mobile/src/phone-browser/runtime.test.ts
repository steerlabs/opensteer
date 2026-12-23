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

test("a browser that failed to start keeps trying while the app is open", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  state.initialize
    .mockRejectedValueOnce(new Error("timeout"))
    .mockRejectedValueOnce(new Error("timeout"))
    .mockRejectedValueOnce(new Error("timeout"));
  const { startPhoneBrowserRuntime, usePhoneBrowserManager, usePhoneBrowserStarting } =
    await import("./runtime.js");
  const seen = () =>
    renderToStaticMarkup(
      createElement(
        () => `${usePhoneBrowserStarting()} ${usePhoneBrowserManager() === null ? "none" : "here"}`,
      ),
    );
  const failedTimes = async (times: number) => {
    await vi.waitFor(() => expect(state.dispose).toHaveBeenCalledTimes(times));
    await settle();
  };
  startPhoneBrowserRuntime(platformFixture().platform);
  await failedTimes(1);
  expect(seen()).toBe("false none");
  vi.advanceTimersByTime(1_000);
  await failedTimes(2);
  // A retry of its own is quiet: what the screen says does not come and go with each.
  expect(seen()).toBe("false none");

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
  expect(seen()).toBe("false here");
  vi.advanceTimersByTime(60_000);
  await settle();
  expect(state.initialize).toHaveBeenCalledTimes(4);
});
