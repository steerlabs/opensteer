import { beforeEach, expect, it, vi } from "vitest";

const expo = vi.hoisted(() => ({
  isEnabled: true,
  channel: "stable" as string | null,
  checkForUpdateAsync: vi.fn(async () => ({ isAvailable: false })),
  fetchUpdateAsync: vi.fn(async () => ({ isNew: true, manifest: { id: "next" } })),
  reloadAsync: vi.fn(async () => undefined),
}));
const native = vi.hoisted(() => ({
  Platform: { OS: "ios" },
  Linking: {
    canOpenURL: vi.fn(async (_url: string) => true),
    openURL: vi.fn(async (_url: string) => undefined),
  },
}));
vi.mock("expo-updates", () => expo);
vi.mock("react-native", () => native);

const { canOpenURL, openURL } = native.Linking;
const hour = 60 * 60 * 1000;
const apple = "https://apps.apple.com/app/id6790934479";
const google = "https://play.google.com/store/apps/details?id=com.opensteer.mobile";
const download = "https://opensteer.com/download";
let updates: typeof import("./app-updates.js");

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  expo.isEnabled = true;
  expo.channel = "stable";
  native.Platform.OS = "ios";
  updates = await import("./app-updates.js");
});

it("downloads quietly and checks at most once an hour, even across simultaneous calls", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  expo.checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: true });
  await Promise.all([updates.checkInBackground(), updates.checkInBackground()]);
  now.mockReturnValue(hour - 1);
  await updates.checkInBackground();
  expect(expo.checkForUpdateAsync).toHaveBeenCalledTimes(1);
  now.mockReturnValue(hour);
  await updates.checkInBackground();
  expect(expo.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  expect(expo.fetchUpdateAsync).toHaveBeenCalledTimes(1);
  expect(expo.reloadAsync).not.toHaveBeenCalled();
  expect(openURL).not.toHaveBeenCalled();
});

it("looks every few minutes, not hourly, while its main computer refuses it", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  await updates.checkInBackground(true);
  now.mockReturnValue(5 * 60 * 1000 - 1);
  await updates.checkInBackground(true);
  expect(expo.checkForUpdateAsync).toHaveBeenCalledTimes(1);
  now.mockReturnValue(5 * 60 * 1000);
  await updates.checkInBackground(true);
  expect(expo.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  await updates.checkInBackground();
  expect(expo.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  expect(openURL).not.toHaveBeenCalled();
});

it("joins a background check and coalesces taps into one fetch and reload", async () => {
  const check = Promise.withResolvers<{ isAvailable: boolean }>();
  expo.checkForUpdateAsync.mockReturnValueOnce(check.promise);
  const background = updates.checkInBackground();
  const action = updates.updateNow();
  expect(updates.updateNow()).toBe(action);
  check.resolve({ isAvailable: true });
  await background;
  await expect(action).resolves.toBe("reloading");
  expect(expo.checkForUpdateAsync).toHaveBeenCalledTimes(1);
  expect(expo.fetchUpdateAsync).toHaveBeenCalledTimes(1);
  expect(expo.reloadAsync).toHaveBeenCalledTimes(1);
  expect(openURL).not.toHaveBeenCalled();
});

it("swallows background errors and lets a tap check again right away", async () => {
  expo.checkForUpdateAsync.mockRejectedValueOnce(new Error("offline"));
  await expect(updates.checkInBackground()).resolves.toBeUndefined();
  expo.checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: true });
  await expect(updates.updateNow()).resolves.toBe("reloading");
  expect(expo.fetchUpdateAsync).toHaveBeenCalledTimes(1);
  expect(expo.reloadAsync).toHaveBeenCalledTimes(1);
  expect(openURL).not.toHaveBeenCalled();
});

it("does nothing else when a background download fails", async () => {
  expo.checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: true });
  expo.fetchUpdateAsync.mockRejectedValueOnce(new Error("offline"));
  await expect(updates.checkInBackground()).resolves.toBeUndefined();
  expect(expo.reloadAsync).not.toHaveBeenCalled();
  expect(openURL).not.toHaveBeenCalled();
});

it.each([
  ["ios", "stable", "itms-apps://apps.apple.com/app/id6790934479", apple],
  ["ios", "beta", "itms-beta://", apple],
  ["android", "stable", "market://details?id=com.opensteer.mobile", google],
  ["android", "beta", "market://details?id=com.opensteer.mobile", google],
] as const)(
  "opens the %s %s store with web fallbacks when no OTA exists",
  async (platform, channel, app, web) => {
    native.Platform.OS = platform;
    expo.channel = channel;
    await expect(updates.updateNow()).resolves.toBe("store");
    canOpenURL.mockResolvedValueOnce(false);
    await expect(updates.updateNow()).resolves.toBe("store");
    openURL
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockRejectedValueOnce(new Error("no browser"));
    await expect(updates.updateNow()).resolves.toBe("download-page");
    expect(openURL.mock.calls).toEqual([[app], [web], [app], [web], [download]]);
    expect(expo.fetchUpdateAsync).not.toHaveBeenCalled();
    expect(expo.reloadAsync).not.toHaveBeenCalled();
  },
);

it("tries TestFlight when iOS disallows querying the scheme", async () => {
  expo.channel = "beta";
  canOpenURL.mockRejectedValueOnce(new Error("scheme not declared"));
  await expect(updates.updateNow()).resolves.toBe("store");
  expect(openURL).toHaveBeenCalledWith("itms-beta://");
});

it("opens the store if the update disappeared between check and fetch", async () => {
  expo.checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: true });
  expo.fetchUpdateAsync.mockResolvedValueOnce({ isNew: false, manifest: { id: "" } });
  await expect(updates.updateNow()).resolves.toBe("store");
  expect(expo.reloadAsync).not.toHaveBeenCalled();
});

it("skips OTA when disabled and reports failure if all handlers fail", async () => {
  expo.isEnabled = false;
  expo.channel = null;
  await updates.checkInBackground();
  expect(openURL).not.toHaveBeenCalled();
  await expect(updates.updateNow()).resolves.toBe("store");
  expect(openURL).toHaveBeenCalledWith("itms-apps://apps.apple.com/app/id6790934479");
  openURL.mockRejectedValue(new Error("unavailable"));
  await expect(updates.updateNow()).resolves.toBe("failed");
  expect(openURL).toHaveBeenLastCalledWith(download);
  expect(expo.checkForUpdateAsync).not.toHaveBeenCalled();
  expect(expo.fetchUpdateAsync).not.toHaveBeenCalled();
  expect(expo.reloadAsync).not.toHaveBeenCalled();
});
