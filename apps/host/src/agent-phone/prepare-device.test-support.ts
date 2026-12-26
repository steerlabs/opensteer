import type { AndroidDevice } from "./agent-phone-device.test-support.js";

// Global animation settings persist across reboots. Only change them on the
// emulator we booted, never on a device the caller supplied.
export async function prepareDevice(device: Pick<AndroidDevice, "avd" | "shell">): Promise<void> {
  if (device.avd !== null) {
    for (const scale of [
      "window_animation_scale",
      "transition_animation_scale",
      "animator_duration_scale",
    ]) {
      await device.shell(`settings put global ${scale} 0`);
    }
  }
  await device.shell("input keyevent KEYCODE_WAKEUP");
  await device.shell("input keyevent 82");
}
