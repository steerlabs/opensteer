import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import {
  accountProofDigest,
  checkComputerProof,
  ComputerProofSchema,
  homeProofDigest,
} from "./computer-proof.js";

// Written by the chip of a machine made for this. It signed 32 random bytes.
const real = {
  key: `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEJywaDKIaR9iBWAlO/u+reGyELuDV
9hTk3nv/gx+2H+3M+B1yyHNfLNsf65vyX4mw9vXZGDxKl5fgxvSUOzOlJg==
-----END PUBLIC KEY-----
`,
  quote:
    "_1RDR4AYACIACxPKvY_s4Z6XXomAeVuo4PHbGj8VR-wALHxDyxwiUTF6ACBSk1FQ5XySwW44CR9KeR3PjRhStseQM9U-Y3DhE9keFgAAAAAABccsAAAABAAAAAEBIBYFEQAWKAAAAAABAAsDAQAAACDVNJaE6RcDeY0DJ-dz9Tgauwnn5GeA6lXJQFM9W2p3lA",
  signature:
    "o5gh1XvCQ_bBpYJgyGQ03rJF-8yXH0kEcIIOdWqHNlsaNoN_Rx4FISJVT_kTkciPdlf2uwBBoGq1syOi45_UPA",
  carries: "UpNRUOV8ksFuOAkfSnkdz40YUrbHkDPVPmNw4RPZHhY",
};
const carries = Buffer.from(real.carries, "base64url");
const home = {
  computerId: "cc_22222222-2222-4222-8222-222222222222",
  number: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  runnerKey: "sha256:9XGqai5pBy8t4HsHIxcu68X4_e4fOg7MYyKYMHc7WPA",
};
const account = {
  computerId: home.computerId,
  number: home.number,
  machine: "18446744073709551614",
  start: "f81e5577-0000-4000-8000-000000000000",
};

/** As a chip builds it. */
function quote(
  digest: Uint8Array,
  { magic = 0xff544347, type = 0x8018, signer = Buffer.alloc(34, 7), rest = Buffer.alloc(60) } = {},
) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(magic);
  head.writeUInt16BE(type, 4);
  head.writeUInt16BE(signer.length, 6);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(digest.length);
  return Buffer.concat([head, signer, size, digest, rest]);
}
const chip = generateKeyPairSync("ec", { namedCurve: "P-256" });
const publicKey = chip.publicKey.export({ type: "spki", format: "pem" }).toString();
const signed = (body: Buffer, key = chip.privateKey) => ({
  quote: body.toString("base64url"),
  signature: sign("sha256", body, { key, dsaEncoding: "ieee-p1363" }).toString("base64url"),
});

it("accepts what a real chip signed, and nothing that was changed", () => {
  expect(checkComputerProof(real, carries, real.key)).toBe(true);
  const body = Buffer.from(real.quote, "base64url");
  for (let at = 0; at < body.length; at += 1) {
    const changed = Buffer.from(body);
    changed[at]! ^= 1;
    expect(
      checkComputerProof({ ...real, quote: changed.toString("base64url") }, carries, real.key),
    ).toBe(false);
  }
  for (let length = 0; length < body.length; length += 1)
    expect(
      checkComputerProof(
        { ...real, quote: body.subarray(0, length).toString("base64url") },
        carries,
        real.key,
      ),
    ).toBe(false);
  expect(checkComputerProof(real, Buffer.alloc(32), real.key)).toBe(false);
  expect(checkComputerProof(real, carries, publicKey)).toBe(false);
});

it("reads the 32 bytes only where the asker puts them, and only from a chip's quote", () => {
  const digest = homeProofDigest(home);
  expect(checkComputerProof(signed(quote(digest)), digest, publicKey)).toBe(true);
  expect(
    checkComputerProof(signed(quote(digest, { signer: Buffer.alloc(0) })), digest, publicKey),
  ).toBe(true);
  const elsewhere = Buffer.concat([Buffer.from([0, 32]), digest]);
  for (const body of [
    quote(Buffer.alloc(32), { signer: elsewhere }),
    quote(Buffer.alloc(32), { rest: elsewhere }),
    quote(digest.subarray(0, 31)),
    quote(Buffer.concat([digest, Buffer.alloc(1)])),
    quote(digest, { magic: 0xff544348 }),
    // What a chip says of a key or of its clock is no quote.
    quote(digest, { type: 0x8017 }),
    quote(digest, { type: 0x8019 }),
    quote(digest, { rest: Buffer.alloc(1_000) }),
    Buffer.from(digest),
  ])
    expect(checkComputerProof(signed(body), digest, publicKey)).toBe(false);
});

it("refuses other keys, and a signature of another form", () => {
  const digest = homeProofDigest(home);
  const proof = signed(quote(digest));
  const other = generateKeyPairSync("ec", { namedCurve: "P-384" });
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  for (const key of [other, rsa])
    expect(
      checkComputerProof(
        proof,
        digest,
        key.publicKey.export({ type: "spki", format: "pem" }).toString(),
      ),
    ).toBe(false);
  for (const signature of ["", proof.signature.slice(2), `${proof.signature}AA`, "not base64url!"])
    expect(checkComputerProof({ ...proof, signature }, digest, publicKey)).toBe(false);
  expect(checkComputerProof(proof, digest, "no key")).toBe(false);
  expect(checkComputerProof(proof, digest.subarray(1), publicKey)).toBe(false);
});

it("takes one text for one proof", () => {
  const proof = { quote: real.quote, signature: real.signature };
  expect(ComputerProofSchema.parse(proof)).toEqual(proof);
  const largest = Buffer.alloc(1_024).toString("base64url");
  expect(ComputerProofSchema.safeParse({ ...proof, quote: largest }).success).toBe(true);
  for (const change of [
    { quote: "" },
    { quote: `${proof.quote}\n` },
    { quote: `!${proof.quote}` },
    { quote: `${proof.quote}=` },
    { quote: Buffer.alloc(1_025).toString("base64url") },
    { signature: proof.signature.slice(1) },
    { signature: `${proof.signature}A` },
    { signature: `${proof.signature}\n` },
    // The same bytes, written in another way.
    { signature: `${proof.signature.slice(0, -1)}B` },
    { more: true },
  ])
    expect(ComputerProofSchema.safeParse({ ...proof, ...change }).success).toBe(false);
});

it("signs one line for each field, the same on every side", () => {
  expect(homeProofDigest(home).toString("base64url")).toBe(
    "0Prtt3Wo0TsdF54h1MOFonMhMG2kzpcocqzlpFUXnVs",
  );
  const all = [
    homeProofDigest(home),
    ...(
      [
        { kind: "report", runnerSigns: true },
        { kind: "report", runnerSigns: false },
        { kind: "permit" },
        { kind: "move", transferId: "one" },
        { kind: "move", transferId: "two" },
      ] as const
    ).map((purpose) => accountProofDigest({ ...account, purpose })),
    accountProofDigest({ ...account, purpose: { kind: "permit" }, machine: "1" }),
  ].map((sum) => sum.toString("hex"));
  expect(new Set(all).size).toBe(all.length);
});

it("refuses a field that could bring a line of its own", () => {
  for (const [field, value] of [
    ["computerId", `${home.computerId}\nhome`],
    ["number", `${home.number}\n`],
    ["number", home.number.slice(1)],
    ["runnerKey", `${home.runnerKey}\n`],
    ["runnerKey", home.runnerKey.slice("sha256:".length)],
  ])
    expect(() => homeProofDigest({ ...home, [field!]: value })).toThrow(TypeError);
  for (const change of [{ machine: "0" }, { machine: "1\n1" }, { start: "f81e5577" }])
    expect(() =>
      accountProofDigest({ ...account, purpose: { kind: "permit" }, ...change }),
    ).toThrow(TypeError);
  for (const transferId of ["", "one\npermit", "a".repeat(129)])
    expect(() => accountProofDigest({ ...account, purpose: { kind: "move", transferId } })).toThrow(
      TypeError,
    );
});
