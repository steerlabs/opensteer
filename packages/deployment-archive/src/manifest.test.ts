import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VerificationKeySchema, maximumVerificationKeys, verificationKeySet } from "./index.js";

const spki = (type: "ed25519" | "x25519" | "ec") =>
  (type === "ec"
    ? generateKeyPairSync("ec", { namedCurve: "P-256" })
    : generateKeyPairSync(type as "ed25519")
  ).publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64url");

describe("verification keys", () => {
  it("accepts an Ed25519 public key", () => {
    expect(
      VerificationKeySchema.safeParse({ algorithm: "Ed25519", spki: spki("ed25519") }).success,
    ).toBe(true);
  });

  it.each([
    ["truncated DER", spki("ed25519").slice(0, 16)],
    ["an X25519 key", spki("x25519")],
    ["a P-256 key", spki("ec")],
  ])("refuses %s", (_name, value) => {
    expect(VerificationKeySchema.safeParse({ algorithm: "Ed25519", spki: value }).success).toBe(
      false,
    );
  });

  it("keeps each key once", () => {
    const key = { algorithm: "Ed25519", spki: spki("ed25519") };
    expect(verificationKeySet([key, key, { ...key }])).toEqual([key]);
  });

  it("refuses a set past its bound, and a malformed member", () => {
    const keys = Array.from({ length: maximumVerificationKeys + 1 }, () => ({
      algorithm: "Ed25519",
      spki: spki("ed25519"),
    }));
    expect(() => verificationKeySet(keys)).toThrow(/at most/u);
    expect(() => verificationKeySet([{ algorithm: "Ed25519", spki: "AAAA" }])).toThrow(
      /not an Ed25519/u,
    );
  });
});
