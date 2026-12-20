import { describe, expect, it, vi } from "vitest";

const authenticateAsync = vi.fn();
vi.mock("expo-local-authentication", () => ({ authenticateAsync }));

const { phonePresenceProver } = await import("./device-presence.js");

const deploymentId = "dep_0192f4a1-0000-4000-8000-000000000001";
const ask = {
  sessionId: "ses_1",
  command: "machine.revoke",
  inputDigest: "d".repeat(43),
  reason: "remove Alex's iMac",
};
const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "S".repeat(86) };

function bridge(
  values: { enrolledIn?: string | null; state?: "pending" | "enrolled"; signs?: boolean } = {},
) {
  const signPresence = vi.fn(async () => proof);
  const enrolledIn = values.enrolledIn === undefined ? deploymentId : values.enrolledIn;
  return {
    signPresence,
    value: {
      ...(values.signs === false ? {} : { signPresence }),
      getSnapshot: () =>
        ({
          enrollment: enrolledIn
            ? { deploymentId: enrolledIn, state: values.state ?? "enrolled" }
            : null,
        }) as never,
    },
  };
}

describe("the phone's presence prompt", () => {
  it("uses the system prompt before signing an older Home’s exact command", async () => {
    const phone = bridge();
    authenticateAsync.mockResolvedValueOnce({ success: true });
    const prover = phonePresenceProver({ deploymentId, bridge: phone.value });
    await expect(prover(ask)).resolves.toEqual(proof);
    expect(authenticateAsync).toHaveBeenCalledExactlyOnceWith({
      promptMessage: "Confirm it’s you to remove Alex's iMac",
      cancelLabel: "Cancel",
      disableDeviceFallback: false,
    });
    expect(phone.signPresence).toHaveBeenCalledWith({
      deploymentId,
      sessionId: "ses_1",
      command: "machine.revoke",
      inputDigest: ask.inputDigest,
    });
  });

  it("signs nothing when the person cancels or the prompt fails", async () => {
    for (const [answer, expected] of [
      ["cancelled", "cancelled"],
      ["failed", "unavailable"],
      ["unavailable", "unavailable"],
    ] as const) {
      const phone = bridge();
      const prover = phonePresenceProver({
        deploymentId,
        bridge: phone.value,
        prompt: async () => answer,
      });
      await expect(prover(ask)).resolves.toBe(expected);
      expect(phone.signPresence).not.toHaveBeenCalled();
    }
  });

  it("does not prompt on a phone that is no device of this Opensteer, or cannot sign", async () => {
    for (const phone of [
      bridge({ enrolledIn: null }),
      bridge({ enrolledIn: "dep_0192f4a1-0000-4000-8000-000000000002" }),
      bridge({ state: "pending" }),
      bridge({ signs: false }),
    ]) {
      const prompt = vi.fn(async () => "confirmed" as const);
      const prover = phonePresenceProver({ deploymentId, bridge: phone.value, prompt });
      await expect(prover(ask)).resolves.toBe("unavailable");
      expect(prompt).not.toHaveBeenCalled();
    }
  });

  it("does not sign when the system prompt is cancelled or unavailable", async () => {
    const phone = bridge();
    const prover = phonePresenceProver({ deploymentId, bridge: phone.value });
    const cases = [
      [{ success: false, error: "user_cancel" }, "cancelled"],
      [{ success: false, error: "system_cancel" }, "cancelled"],
      [{ success: false, error: "not_enrolled" }, "unavailable"],
      [{ success: false, error: "passcode_not_set" }, "unavailable"],
      [{ success: false, error: "lockout" }, "unavailable"],
    ] as const;
    for (const [result, expected] of cases) {
      authenticateAsync.mockResolvedValueOnce(result);
      await expect(prover(ask)).resolves.toBe(expected);
    }
    expect(phone.signPresence).not.toHaveBeenCalled();
  });
});
