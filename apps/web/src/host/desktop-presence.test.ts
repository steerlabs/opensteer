import { describe, expect, it, vi } from "vitest";
import { desktopPresenceProver } from "./desktop-presence.js";

const deploymentId = "dep_0192f4a1-0000-4000-8000-000000000001";
const ask = {
  sessionId: "ses_1",
  command: "machine.revoke",
  inputDigest: "d".repeat(43),
  reason: "remove Alex's iPhone",
  subject: {
    type: "machine.revoke",
    input: { type: "machine.revoke", idempotencyKey: "k", machineId: "dev_1" },
    names: { dev_1: "Alex's iPhone" },
  },
};
const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "S".repeat(86) };

describe("a window proving the person present", () => {
  it("asks the Mac app, which prompts and signs, with the whole command", async () => {
    const provePresence = vi.fn(async () => ({ status: "proven" as const, proof }));
    const prover = desktopPresenceProver(
      () => ({ provePresence }),
      () => deploymentId,
    );
    await expect(prover(ask)).resolves.toEqual(proof);
    expect(provePresence).toHaveBeenCalledOnce();
    expect(provePresence).toHaveBeenCalledWith({ deploymentId, ...ask });
    // A client that names only the command's type and digest is passed on as it asked.
    const { subject: _subject, ...named } = ask;
    await prover(named);
    expect(provePresence).toHaveBeenLastCalledWith({ deploymentId, ...named });
  });

  it("asks an app older than the whole command as it was asked then", async () => {
    const { subject: _subject, ...asOlder } = ask;
    const provePresence = vi.fn(async (input: { readonly subject?: unknown }) => {
      // An older app's schema refuses a field it does not know, before it asks anything.
      if (input.subject) throw new Error("Unrecognized key: subject");
      return { status: "proven" as const, proof };
    });
    await expect(
      desktopPresenceProver(
        () => ({ provePresence }),
        () => deploymentId,
      )(ask),
    ).resolves.toEqual(proof);
    expect(provePresence.mock.calls.map(([input]) => input)).toEqual([
      { deploymentId, ...ask },
      { deploymentId, ...asOlder },
    ]);
    // An app that read the command and answered is never asked again.
    const refused = vi.fn(async () => ({ status: "unavailable" as const }));
    await expect(
      desktopPresenceProver(
        () => ({ provePresence: refused }),
        () => deploymentId,
      )(ask),
    ).resolves.toBe("unavailable");
    expect(refused).toHaveBeenCalledOnce();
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
