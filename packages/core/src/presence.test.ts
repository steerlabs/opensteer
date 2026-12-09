import { describe, expect, it } from "vitest";
import { decodePresenceProof, encodePresenceProof } from "./presence.js";

describe("presence header", () => {
  const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "a".repeat(86) };
  it("carries one proof as one token", () => {
    const value = encodePresenceProof(proof);
    expect(value).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(decodePresenceProof(value)).toEqual(proof);
  });
  it("reads anything else as no proof", () => {
    for (const value of [undefined, "", "not-a-proof", ["a", "b"], "x".repeat(600)])
      expect(decodePresenceProof(value)).toBeNull();
    expect(
      decodePresenceProof(
        Buffer.from(JSON.stringify({ ...proof, extra: 1 })).toString("base64url"),
      ),
    ).toBeNull();
  });
});
