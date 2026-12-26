import { expect, it, vi } from "vitest";
import { prepareDevice } from "./prepare-device.test-support.js";

it("leaves animation settings alone on a device supplied through ANDROID_SERIAL", async () => {
  const shell = vi.fn(async (_command: string) => "");
  await prepareDevice({ avd: null, shell });
  expect(shell.mock.calls.map(([command]) => command)).toEqual([
    "input keyevent KEYCODE_WAKEUP",
    "input keyevent 82",
  ]);
});
