// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ThisDevice } from "../devices/this-device.js";
import {
  addThisMacAccess,
  addThisMacWish,
  forgetAddThisMac,
  rememberAddThisMac,
} from "./add-this-mac.js";
import { useAddedMacJoins } from "./added-mac-joins.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ada = { issuer: "https://accounts.opensteer.test", subject: "acct_a" };
const bea = { issuer: "https://accounts.opensteer.test", subject: "acct_b" };

beforeEach(() => {
  localStorage.clear();
  forgetAddThisMac();
});

describe("Let agents use this Mac", () => {
  it("off joins with nothing agents can use; on offers what joining a Mac always offered", () => {
    expect(addThisMacAccess(false)).toEqual({
      agents: false,
      apps: false,
      browser: false,
      files: false,
    });
    expect(addThisMacAccess(true)).toEqual({ apps: true, browser: true, files: true });
  });

  it("is remembered for the account that set it, and only that one", () => {
    rememberAddThisMac({ agents: true, deploymentId: "dep_cloud", ...ada });
    expect(addThisMacWish(ada)).toMatchObject({ agents: true, deploymentId: "dep_cloud" });
    expect(addThisMacWish(bea)).toBeNull();
    expect(addThisMacWish(null)).toBeNull();
    forgetAddThisMac();
    expect(addThisMacWish(ada)).toBeNull();
  });
});

describe("joining once the account's Opensteer opens", () => {
  function device(overrides: Partial<ThisDevice> = {}): ThisDevice {
    return {
      computerName: "Studio Mac",
      deploymentId: "dep_cloud",
      goTo: vi.fn(),
      hosting: false,
      setUp: vi.fn(async () => undefined),
      stage: null,
      step: "choose",
      ...overrides,
    } as unknown as ThisDevice;
  }

  async function render(current: ThisDevice | null) {
    const seen: boolean[] = [];
    function Probe({ value }: { readonly value: ThisDevice | null }) {
      seen.push(useAddedMacJoins(value, ada));
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Probe value={current} />));
    return {
      seen,
      rerender: (next: ThisDevice | null) => act(async () => root.render(<Probe value={next} />)),
      unmount: () => act(async () => root.unmount()),
    };
  }

  it("sets this Mac up as a device with the switch's answer, once, and skips the closing step", async () => {
    rememberAddThisMac({ agents: false, deploymentId: "dep_cloud", ...ada });
    const choosing = device();
    const probe = await render(choosing);
    expect(choosing.setUp).toHaveBeenCalledExactlyOnceWith({
      access: addThisMacAccess(false),
      name: "Studio Mac",
      notifications: true,
    });
    expect(probe.seen).toContain(true);
    // Taken once: the wish is gone, and nothing joins twice.
    expect(addThisMacWish(ada)).toBeNull();
    await probe.rerender(device({ setUp: choosing.setUp }));
    expect(choosing.setUp).toHaveBeenCalledTimes(1);
    const ready = device({ step: "ready" as never });
    await probe.rerender(ready);
    expect(ready.goTo).toHaveBeenCalledWith(null);
    await probe.unmount();
  });

  it("leaves every other device setup to the device flow", async () => {
    rememberAddThisMac({ agents: true, deploymentId: "dep_other", ...ada });
    const elsewhere = device();
    const probe = await render(elsewhere);
    expect(elsewhere.setUp).not.toHaveBeenCalled();
    expect(probe.seen.every((joining) => !joining)).toBe(true);
    const hosting = device({ deploymentId: "dep_other", hosting: true });
    await probe.rerender(hosting);
    expect(hosting.setUp).not.toHaveBeenCalled();
    await probe.unmount();
  });
});
