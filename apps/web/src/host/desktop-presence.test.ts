import { describe, expect, it, vi } from "vitest";
import { desktopPresenceProver } from "./desktop-presence.js";

const deploymentId = "dep_0192f4a1-0000-4000-8000-000000000001";
const ask = {
  sessionId: "ses_1",
  command: "machine.revoke",
  inputDigest: "d".repeat(43),
  reason: "remove Alex's iPhone",
};
const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "S".repeat(86) };

describe("a window proving the person present", () => {
  it("asks the Mac app, which prompts and signs", async () => {
    const provePresence = vi.fn(async () => ({ status: "proven" as const, proof }));
    const prover = desktopPresenceProver(
      () => ({ provePresence }),
      () => deploymentId,
    );
    await expect(prover(ask)).resolves.toEqual(proof);
    expect(provePresence).toHaveBeenCalledWith({ deploymentId, ...ask });
  });

  it("passes on a cancel, and anything else becomes Sign in again", async () => {
    const answering = (result: unknown) =>
      desktopPresenceProver(
        () => ({ provePresence: async () => result as never }),
        () => deploymentId,
      )(ask);
    await expect(answering({ status: "cancelled" })).resolves.toBe("cancelled");
    await expect(answering({ status: "unavailable" })).resolves.toBe("unavailable");
    await expect(answering({ status: "signed-in-again" })).resolves.toBe("signed-in-again");
    await expect(
      desktopPresenceProver(
        () => ({ provePresence: async () => Promise.reject(new Error("gone")) }),
        () => deploymentId,
      )(ask),
    ).resolves.toBe("unavailable");
  });

  it("cannot prove anything in a plain browser", async () => {
    await expect(
      desktopPresenceProver(
        () => null,
        () => deploymentId,
      )(ask),
    ).resolves.toBe("unavailable");
    await expect(
      desktopPresenceProver(
        () => ({ provePresence: async () => ({ status: "proven" as const, proof }) }),
        () => null,
      )(ask),
    ).resolves.toBe("unavailable");
  });
});
