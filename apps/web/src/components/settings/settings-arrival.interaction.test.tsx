// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  click,
  element,
  mount,
  typeInto,
} from "../workspace/workspace.interaction.test-support.js";

const arrival = vi.hoisted(() => Promise.withResolvers<never>());
const requested = vi.hoisted(() => vi.fn(() => arrival.promise));
vi.mock("./settings-sections.js", () => requested());

it("answers a search before the section arrives and keeps Settings usable if the download fails", async () => {
  await mount("/settings/general");
  expect(requested).not.toHaveBeenCalled();

  const input = element<HTMLInputElement>('[aria-label="Search settings"]');
  await typeInto(input, "work location");
  await click(element('.settings-navigation__links a[href="/settings/ai"]'));
  expect(requested).toHaveBeenCalledOnce();
  expect(input.value).toBe("");
  expect(element("#settings-title").textContent).toBe("AI");
  expect(element(".settings-content h1").textContent).toBe("AI");

  await act(async () => {
    arrival.reject(new Error("The section file is unavailable"));
    await vi.dynamicImportSettled();
  });
  expect(element(".settings-content [role=alert] button").textContent).toBe("Reload");
  expect(element(".settings-content h1").textContent).toBe("AI");
  await click(element('.settings-navigation__links a[href="/settings/general"]'));
  expect(element(".settings-content h1").textContent).toBe("General");
  expect(document.querySelector(".settings-content [role=alert]")).toBeNull();
});
