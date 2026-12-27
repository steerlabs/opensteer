// @vitest-environment happy-dom
import { hostsDeployment } from "@opensteer/client/computers";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Icon } from "../icon.js";
import { click, client, mount } from "../workspace/workspace.interaction.test-support.js";
import { devicesRoute } from "./device-routes.js";

const notice = () =>
  [...document.querySelectorAll<HTMLElement>(".pop-up")].find((card) =>
    card.textContent?.includes("was added"),
  ) ?? null;

it("uses the phone icon when a phone joins", async () => {
  await mount("/");
  const phone = client
    .getSnapshot()
    .machines.find((machine) => machine.phoneDisplay && !machine.selfRunnerId);
  if (!phone) throw new Error("The mock Host has no phone");
  client.recordDeviceConnectedNotice({ deviceId: phone.id, name: phone.name });
  const expected = document.createElement("div");
  expected.innerHTML = renderToStaticMarkup(<Icon name="phone" />);
  await vi.waitFor(() => {
    expect(notice()?.textContent).toContain(`${phone.name} was added`);
    expect(notice()?.textContent).not.toContain("signed in");
    expect(notice()?.querySelector("svg")?.innerHTML).toBe(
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
    expect(notice()?.textContent ?? "").toContain(`${other.name} was added`);
  });
  // Removing a device belongs to its page, where it says what removing it does.
  expect(
    [...notice()!.querySelectorAll("button")].map(
      (action) => action.getAttribute("aria-label") ?? action.textContent?.trim(),
    ),
  ).toEqual(["View", "Close"]);

  const dismissButton = notice()!.querySelector<HTMLButtonElement>('[aria-label="Close"]');
  await click(dismissButton!);
  await vi.waitFor(() => {
    expect(notice()).toBeNull();
  });
  expect(client.getSnapshot().deviceConnectedNotices).toEqual([]);

  client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name });
  const view = await vi.waitFor(() => {
    const link = notice()?.querySelector<HTMLButtonElement>(".pop-up__action");
    if (!link) throw new Error("No View");
    return link;
  });
  await click(view);
  await vi.waitFor(() => {
    expect(document.querySelector(".device-page__name")?.textContent).toBe(other.name);
    expect(notice()).toBeNull();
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
  expect(notice()).toBeNull();
  const cancel = [...document.querySelectorAll<HTMLButtonElement>(".dialog button")].find(
    (entry) => entry.textContent?.trim() === "Cancel",
  )!;
  await click(cancel);
  // Devices lists it, so nothing lies over the page to say it again.
  await vi.waitFor(() => expect(client.getSnapshot().deviceConnectedNotices).toEqual([]));
  expect(notice()).toBeNull();
});
