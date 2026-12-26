// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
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
