import { expect, test, vi } from "vitest";
import { FakePhoneBrowserNative } from "./fake-native.test-support.js";
import { composeAndroidBrowserPort } from "./android-port.js";

const lifecycle = vi.hoisted(() => ({ change: (_state: string) => {} }));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_event: string, listener: (state: string) => void) => {
      lifecycle.change = listener;
    },
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
// Loading them takes seconds on a busy machine, which is no part of what the test times.
const [{ startPhoneBrowserRuntime }] = await Promise.all([
  import("./runtime.js"),
  import("./manager.js"),
]);

test("Android waits for native activation and keeps the runtime through background and resume", async () => {
  const native = new FakePhoneBrowserNative("android");
  await native.transition("background");
  const port = composeAndroidBrowserPort(native, native);
  let enrolled = true;
  let changed = () => {};
  const load = vi.fn(async () => port);
  startPhoneBrowserRuntime({
    getEnrollment: () => (enrolled ? { deploymentId: "deployment", runnerId: "runner" } : null),
    subscribeEnrollment: (listener) => {
      changed = listener;
      return () => {};
    },
    loadNativePort: load,
    subscribeErasure: () => () => {},
    retryErasure: async () => {},
  });
  try {
    await vi.waitFor(() =>
      expect(native.calls).toContainEqual({ method: "fence", input: "initialize" }),
    );
    const calls = (name: string) => native.calls.filter(({ method }) => method === name);
    expect(calls("initialize")).toHaveLength(0);
    await native.transition("active");
    await vi.waitFor(() => expect(calls("listProfiles")).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));

    const initializedEpoch = native.epoch;
    lifecycle.change("inactive");
    expect(native.epoch).toBe(initializedEpoch);
    await native.transition("interrupted");
    await native.transition("background");
    lifecycle.change("background");
    expect(native.epoch).toBeGreaterThan(initializedEpoch);
    expect(native.calls).not.toContainEqual({ method: "fence", input: "disposed" });

    const backgroundEpoch = native.epoch;
    await native.transition("active");
    lifecycle.change("active");
    await new Promise((resolve) => setImmediate(resolve));
    expect(native.epoch).toBe(backgroundEpoch);
    expect(load).toHaveBeenCalledOnce();
    expect(calls("initialize")).toHaveLength(2);
    expect(calls("setForeground")).toEqual([]);
  } finally {
    enrolled = false;
    changed();
    expect(native.calls).toContainEqual({ method: "fence", input: "disposed" });
  }
});
