// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import * as notifications from "../../../desktop/notifications.js";
import { client, mount } from "../../workspace/workspace.interaction.test-support.js";

it("goes on showing when quiet tasks move to Done, once that is saved", async () => {
  await mount("/settings/general");
  const choice = await vi.waitFor(() => {
    const found = document.querySelector<HTMLSelectElement>("#settings-quiet-tasks select");
    if (!found) throw new Error("The choice never appeared");
    return found;
  });
  expect(choice.value).toBe("3");
  await act(async () => {
    choice.value = "7";
    choice.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(choice.disabled).toBe(false));
  expect(client.getSnapshot().quietTaskDays).toBe(7);
  expect(choice.value).toBe("7");
});

it.each([
  ["granted", "On, while Opensteer is open in this browser"],
  ["prompt", "Replies and requests, while Opensteer is open in this browser"],
] as const)("explains when browser notifications work (%s)", async (availability, detail) => {
  const resolve = vi
    .spyOn(notifications, "resolveNotificationAvailability")
    .mockResolvedValue(availability);
  try {
    await mount("/settings/general");
    await vi.waitFor(() =>
      expect(document.querySelector("#settings-notifications")?.textContent).toContain(detail),
    );
  } finally {
    resolve.mockRestore();
  }
});
