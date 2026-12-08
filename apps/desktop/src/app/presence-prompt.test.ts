import { describe, expect, it, vi } from "vitest";
import {
  macHomePresencePrompt,
  macPresencePrompt,
  type MacSignInAgain,
} from "./presence-prompt.js";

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

describe("the Home's Confirm it's you on this Mac", () => {
  const ask = {
    reason: "show an agent's access token",
    deploymentId: "dep_1",
    sessionId: "ses_1",
    canSign: true,
  };
  const touchId = (available: boolean, answer: "confirmed" | "cancelled" = "confirmed") => ({
    system: { canPromptTouchID: () => available },
    prompt: vi.fn(async () => answer),
  });

  it("uses Touch ID where this Mac has it and its key can sign, and never signs in again", async () => {
    const { system, prompt } = touchId(true);
    const signInAgain = vi.fn<MacSignInAgain>(async () => "signed-in");
    const confirm = macHomePresencePrompt(system, prompt, signInAgain);
    expect(await confirm(ask)).toBe("confirmed");
    expect(prompt).toHaveBeenCalledWith(ask.reason);
    expect(signInAgain).not.toHaveBeenCalled();
    // A cancelled Touch ID is cancelled: it does not fall through to a sign-in.
    expect(
      await macHomePresencePrompt(system, touchId(true, "cancelled").prompt, signInAgain)(ask),
    ).toBe("cancelled");
    expect(signInAgain).not.toHaveBeenCalled();
  });

  it("signs in to the account again on a Mac without Touch ID, or a session no key signs for", async () => {
    for (const [available, canSign] of [
      [false, true],
      [true, false],
    ] as const) {
      const { system, prompt } = touchId(available);
      const signInAgain = vi.fn<MacSignInAgain>(async () => "signed-in");
      expect(await macHomePresencePrompt(system, prompt, signInAgain)({ ...ask, canSign })).toBe(
        "signed-in-again",
      );
      expect(signInAgain).toHaveBeenCalledWith({ ...ask, canSign });
      expect(prompt).not.toHaveBeenCalled();
    }
  });

  it("passes on a sign-in the person did not finish, and says unavailable when there is no way", async () => {
    const { system, prompt } = touchId(false);
    expect(await macHomePresencePrompt(system, prompt, async () => "cancelled")(ask)).toBe(
      "cancelled",
    );
    expect(await macHomePresencePrompt(system, prompt, async () => "unavailable")(ask)).toBe(
      "unavailable",
    );
    expect(
      await macHomePresencePrompt(system, prompt, async () => {
        throw new Error("The Home did not answer");
      })(ask),
    ).toBe("unavailable");
    expect(await macHomePresencePrompt(system, prompt)(ask)).toBe("unavailable");
  });
});
