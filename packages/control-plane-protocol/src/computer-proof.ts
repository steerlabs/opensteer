import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { CloudComputerIdSchema } from "./cloud-computers.js";

/**
 * How a cloud computer shows which machine it runs on. The security chip of that machine signs a
 * number made for this one question. Its key never leaves the chip, and the maker of the machine
 * names the public half.
 */
const name = "opensteer-computer-proof-v1";

const forms = {
  computerId: { test: (value: string) => CloudComputerIdSchema.safeParse(value).success },
  /** 32 random bytes, base64url, from whoever asks. Good for one question. */
  number: /^[A-Za-z0-9_-]{43}$/u,
  /** As `runnerPublicKeyFingerprint` writes it. */
  runnerKey: /^sha256:[A-Za-z0-9_-]{43}$/u,
  /** The maker's number of the machine. */
  machine: /^[1-9][0-9]{0,19}$/u,
  /** Of a move of the computer's Opensteer. */
  transferId: /^[A-Za-z0-9_-]{1,128}$/u,
  /** The kernel's id of this start of it. */
  start: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u,
} as const;

/** One line for each field. A field that could bring a line of its own is refused before. */
function digest(lines: readonly string[]) {
  return createHash("sha256").update(lines.join("\n")).digest();
}

function field(kind: keyof typeof forms, value: string) {
  if (!forms[kind].test(value)) throw new TypeError(`Invalid ${kind} in a computer's proof`);
  return value;
}

/** What is signed for a Home that is asked to let the computer's Runner in. */
export function homeProofDigest(input: {
  readonly computerId: string;
  readonly number: string;
  readonly runnerKey: string;
}): Buffer {
  return digest([
    name,
    "home",
    field("computerId", input.computerId),
    field("number", input.number),
    field("runnerKey", input.runnerKey),
  ]);
}

export type AccountProofPurpose =
  | { readonly kind: "report"; readonly runnerSigns: boolean }
  | { readonly kind: "permit" }
  | { readonly kind: "move"; readonly transferId: string };

/** What is signed for the Account: for one purpose, from one start of one machine. */
export function accountProofDigest(input: {
  readonly computerId: string;
  readonly number: string;
  readonly purpose: AccountProofPurpose;
  readonly machine: string;
  readonly start: string;
}): Buffer {
  const { purpose } = input;
  return digest([
    name,
    "account",
    field("computerId", input.computerId),
    field("number", input.number),
    purpose.kind === "move" ? `move:${field("transferId", purpose.transferId)}` : purpose.kind,
    field("machine", input.machine),
    field("start", input.start),
    purpose.kind === "report" ? String(purpose.runnerSigns) : "-",
  ]);
}

/** Far above what a chip writes. */
const quoteMaxBytes = 1024;

/** What the machine answers, base64url. One proof has one text, and it is short before it is read. */
const text = (form: RegExp) =>
  z
    .string()
    .regex(form)
    .refine((value) => Buffer.from(value, "base64url").toString("base64url") === value);
export const ComputerProofSchema = z.strictObject({
  quote: text(/^[A-Za-z0-9_-]{1,1366}$/u),
  signature: text(/^[A-Za-z0-9_-]{86}$/u),
});
export type ComputerProof = z.infer<typeof ComputerProofSchema>;

/**
 * Whether the chip with this public key signed exactly this. Read by position: the 32 bytes count
 * only in the one field that the asker fills. False for anything else, whatever its form.
 */
export function checkComputerProof(
  proof: ComputerProof,
  digest: Uint8Array,
  publicKey: string,
): boolean {
  try {
    const quote = Buffer.from(proof.quote, "base64url");
    const signature = Buffer.from(proof.signature, "base64url");
    if (digest.length !== 32 || signature.length !== 64 || quote.length > quoteMaxBytes)
      return false;
    // "Made by a chip", "a quote", then the signer's name with its length.
    if (quote.readUInt32BE(0) !== 0xff544347 || quote.readUInt16BE(4) !== 0x8018) return false;
    const at = 8 + quote.readUInt16BE(6);
    if (at + 34 > quote.length || quote.readUInt16BE(at) !== 32) return false;
    if (!quote.subarray(at + 2, at + 34).equals(digest)) return false;
    const key = createPublicKey(publicKey);
    return (
      key.asymmetricKeyType === "ec" &&
      key.asymmetricKeyDetails?.namedCurve === "prime256v1" &&
      verify("sha256", quote, { key, dsaEncoding: "ieee-p1363" }, signature)
    );
  } catch {
    return false;
  }
}
