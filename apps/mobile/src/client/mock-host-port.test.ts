import { mockIphoneRunnerId } from "@opensteer/client/mock";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readMobileConfiguration } from "../config.js";
import { createMockMobileRuntime } from "./mock-host-port.js";
import { mockDeploymentId } from "./mock-mode.js";

vi.mock("../browser/media-host-registry.js", () => ({ registerMobileMockMedia: () => undefined }));
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const scene = (phone?: string) =>
  createMockMobileRuntime({
    configuration: readMobileConfiguration(
      {
        EXPO_PUBLIC_OPENSTEER_MOCK: "1",
        ...(phone ? { EXPO_PUBLIC_OPENSTEER_MOCK_PHONE: phone } : {}),
      },
      { development: true },
    ),
    permissions: {} as never,
    platform: "ios",
  });

it("adds a phone that starts outside the Home as a new device, never as one it already lists", async () => {
  expect(scene().bridge.getSnapshot().enrollment?.runnerId).toBe(mockIphoneRunnerId);
  for (const phone of ["new", "away", "needs-update", "first-run"]) {
    const { bridge } = scene(phone);
    expect(bridge.getSnapshot().enrollment, phone).toBeNull();
    const { runnerId } = await bridge.prepare({ deploymentId: mockDeploymentId });
    expect(runnerId, phone).not.toBe(mockIphoneRunnerId);
  }
});

it("signs in without a browser, and first run arrives at its Home by itself", async () => {
  const client = {
    catalog: { upsertAndSelect: vi.fn(async () => undefined) },
    openDeployment: vi.fn(async () => undefined),
    signIn: vi.fn(async () => {
      throw new Error("no browser answers here");
    }),
  };
  scene("removed").begin(client as never);
  await (client.signIn as (id: string) => Promise<void>)(mockDeploymentId);
  expect(client.openDeployment).toHaveBeenCalledExactlyOnceWith(mockDeploymentId);

  const first = scene("first-run");
  expect(first.seed).toBeUndefined();
  first.begin(client as never);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(client.catalog.upsertAndSelect).toHaveBeenCalledOnce();
  expect(client.openDeployment).toHaveBeenCalledTimes(2);
});
