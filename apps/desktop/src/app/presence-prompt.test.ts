import { expect, it, vi } from "vitest";
import { macPresencePrompt } from "./presence-prompt.js";

it("asks Touch ID with the action's own words, and reads a refusal as cancelled", async () => {
  const promptTouchID = vi.fn(async () => undefined);
  const prompt = macPresencePrompt({ canPromptTouchID: () => true, promptTouchID });
  expect(await prompt("remove Tim's iMac")).toBe("confirmed");
  expect(promptTouchID).toHaveBeenCalledWith("remove Tim's iMac");
  promptTouchID.mockRejectedValueOnce(new Error("Cancelled"));
  expect(await prompt("remove Tim's iMac")).toBe("cancelled");
});

it("says a Mac without Touch ID cannot prompt, and never asks it", async () => {
  const promptTouchID = vi.fn(async () => undefined);
  expect(
    await macPresencePrompt({ canPromptTouchID: () => false, promptTouchID })("add a phone"),
  ).toBe("unavailable");
  expect(promptTouchID).not.toHaveBeenCalled();
});
