// @vitest-environment happy-dom
import { hostsDeployment } from "@opensteer/client/computers";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Icon } from "../icon.js";
import { click, client, mount } from "../workspace/workspace.interaction.test-support.js";

it("uses the phone icon when a phone connects", async () => {
  await mount("/");
  const phone = client.getSnapshot().machines.find((machine) => machine.device?.form === "phone");
  if (!phone) throw new Error("The mock Host has no phone");
  client.recordDeviceConnectedNotice({ deviceId: phone.id, name: phone.name });
  const expected = document.createElement("div");
  expected.innerHTML = renderToStaticMarkup(<Icon name="phone" />);
  await vi.waitFor(() => {
    expect(document.querySelector(".device-finish-bar svg")?.innerHTML).toBe(
      expected.querySelector("svg")!.innerHTML,
    );
  });
});

it("shows a new device notice on other devices, opens the shared Remove dialog, and dismisses it", async () => {
  await mount("/");
  const other = client
    .getSnapshot()
    .machines.find(
      (machine) =>
        !hostsDeployment(machine) && !machine.phoneDisplay && machine.status === "online",
    );
  if (!other) throw new Error("The mock Host has no other online computer");

  client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name });

  await vi.waitFor(() => {
    const bar = document.querySelector(".device-finish-bar");
    expect(bar?.textContent).toContain(`${other.name} connected`);
  });

  const dismissButton = document.querySelector<HTMLButtonElement>(
    `button[aria-label="Dismiss ${other.name} connected notice"]`,
  );
  expect(dismissButton).not.toBeNull();
  await click(dismissButton!);

  await vi.waitFor(() => {
    expect(document.querySelector(".device-finish-bar")).toBeNull();
  });
  expect(client.getSnapshot().deviceConnectedNotices).toEqual([]);

  // Re-record notice and verify Remove opens the shared device confirmation dialog and removes it.
  client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name });
  await vi.waitFor(() => {
    expect(document.querySelector(".device-finish-bar")?.textContent).toContain(
      `${other.name} connected`,
    );
  });

  const removeTrigger = [
    ...document.querySelectorAll<HTMLButtonElement>(".device-finish-bar button"),
  ].find((button) => button.textContent?.trim() === "Remove");
  expect(removeTrigger).toBeDefined();
  await click(removeTrigger!);

  await vi.waitFor(() => {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(`Remove ${other.name}?`);
  });

  const confirmRemove = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((button) => button.textContent?.trim() === "Remove");
  expect(confirmRemove).toBeDefined();
  await click(confirmRemove!);

  await vi.waitFor(() => {
    expect(client.getSnapshot().machines.some((machine) => machine.id === other.id)).toBe(false);
    expect(document.querySelector(".device-finish-bar")).toBeNull();
  });
  expect(client.getSnapshot().removedDevices?.some((device) => device.id === other.id)).toBe(true);
});
