// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { reactNative, primitives } from "../../test-support/settings-screens.js";
vi.mock("react-native", () => ({ ...reactNative, TextInput: () => null }));
vi.mock("../ui/primitives.js", () => ({
  ...primitives,
  SwitchRow: ({
    label,
    value,
    onChange,
  }: {
    label: string;
    value: boolean;
    onChange: (value: boolean) => void;
  }) => (
    <label>
      {label}
      <input type="checkbox" checked={value} onChange={(event) => onChange(event.target.checked)} />
    </label>
  ),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../ui/action-line.js", () => ({
  ActionLine: ({ line }: { line: { text: string } }) => <p>{line.text}</p>,
}));
const { SettingsDeviceCapabilities } = await import("./settings-device-capabilities.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("keeps Main nonremovable and fences folder changes with the read policy revision", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  const machine = {
    ...host.getSnapshot().machines[0]!,
    revocable: false,
    allowedModules: ["shell" as const],
    access: {
      ownerReachAvailable: true,
      revision: 9,
      activeSessions: [],
      policy: {
        commands: false,
        forwarding: false,
        reach: "nobody" as const,
        shares: [{ path: "/work", mode: "read" as const }],
      },
    },
  };
  const dispatch = vi.spyOn(host, "dispatch").mockRejectedValue(new Error("Keep state"));
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SettingsDeviceCapabilities host={host} machine={machine} deploymentId="deployment" />,
      ),
    );
    expect(container.textContent).not.toContain("Remove device");
    // Run commands is on the device page's Allowed list, never a switch here.
    expect(container.textContent).not.toContain("Terminal");
    expect(container.textContent).toContain("Allow changes to /work");
    const writable = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => writable.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "machine.access.update",
        expectedRevision: 9,
        policy: expect.objectContaining({ shares: [{ path: "/work", mode: "read-write" }] }),
      }),
    );
  } finally {
    act(() => root.unmount());
    host.dispose();
  }
});
