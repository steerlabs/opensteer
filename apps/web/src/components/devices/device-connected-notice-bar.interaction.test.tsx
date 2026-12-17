// @vitest-environment happy-dom
import { hostsDeployment } from "@opensteer/client/computers";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Icon } from "../icon.js";
import { click, client, mount } from "../workspace/workspace.interaction.test-support.js";
import { devicesRoute } from "./device-routes.js";

it("uses the phone icon when a phone joins", async () => {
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

it("says a new device joined on other devices, opens its page from View, and dismisses", async () => {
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
    expect(document.querySelector(".device-finish-bar")?.textContent).toContain(
      `${other.name} joined`,
    );
  });
  // Removing a device belongs to its page, where it says what removing it does.
  expect(
    [...document.querySelectorAll(".device-finish-bar button, .device-finish-bar a")].map(
      (action) => action.textContent?.trim(),
    ),
  ).toEqual(["View", "Dismiss"]);

  const dismissButton = document.querySelector<HTMLButtonElement>(
    `button[aria-label="Dismiss ${other.name} joined notice"]`,
  );
  await click(dismissButton!);
  await vi.waitFor(() => {
    expect(document.querySelector(".device-finish-bar")).toBeNull();
  });
  expect(client.getSnapshot().deviceConnectedNotices).toEqual([]);

  client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name });
  const view = await vi.waitFor(() => {
    const link = document.querySelector<HTMLAnchorElement>(".device-finish-bar a");
    if (!link) throw new Error("No View");
    return link;
  });
  await click(view);
  await vi.waitFor(() => {
    expect(document.querySelector(".device-page__name")?.textContent).toBe(other.name);
    expect(document.querySelector(".device-finish-bar")).toBeNull();
  });
  expect(client.getSnapshot().deviceConnectedNotices).toEqual([]);
});

it("waits while Add a device is open, which says a phone joined itself", async () => {
  await mount(devicesRoute);
  const add = await vi.waitFor(() => {
    const action = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (entry) => entry.textContent?.trim() === "Add a device",
    );
    if (!action) throw new Error("No Add a device");
    return action;
  });
  await click(add);
  const other = client.getSnapshot().machines.find((machine) => !hostsDeployment(machine))!;
  await act(async () =>
    client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name }),
  );
  expect(client.getSnapshot().deviceConnectedNotices).toContainEqual(
    expect.objectContaining({ deviceId: other.id }),
  );
  expect(document.querySelector(".device-finish-bar")).toBeNull();
  const cancel = [...document.querySelectorAll<HTMLButtonElement>(".dialog button")].find(
    (entry) => entry.textContent?.trim() === "Cancel",
  )!;
  await click(cancel);
  await vi.waitFor(() => {
    expect(document.querySelector(".device-finish-bar")?.textContent).toContain(
      `${other.name} joined`,
    );
  });
});
