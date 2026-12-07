import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { decodeBase64Url, encodeBase64Url } from "@opensteer/shared/base64url";
import { z } from "zod";

/**
 * Presence: the person who owns this Opensteer just proved they are at one of their own devices.
 * A device signs the transcript below with its registered key after its own prompt (Touch ID,
 * Face ID, the device passcode) succeeds; the Home checks the signature. A session bound to no
 * device proves presence by a recent sign-in instead, which the Home reads from its own records.
 */
export const presenceHeader = "x-opensteer-presence";
/** How long a device's proof is good for, either side of its time. */
export const presenceProofLifetimeMs = 2 * 60_000;
/** How recent a sign-in counts as presence for a session bound to no device. */
export const presenceRecentSignInMs = 5 * 60_000;
/** The refusal reason a client answers by proving presence and sending the command once more. */
export const presenceRequiredReason = "presence-required";
/**
 * What a proof for downloading a copy of the whole Opensteer is bound to, in place of a command's
 * type (its input is empty). That route is not a command, so it names its own action.
 */
export const archiveDownloadPresenceAction = "opensteer.archive.download";

export const PresenceProofSchema = z.strictObject({
  issuedAt: z.iso.datetime({ offset: true }),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
});
export type PresenceProof = z.infer<typeof PresenceProofSchema>;

export interface PresenceContext {
  readonly deploymentId: string;
  readonly sessionId: string;
  /** The command's type, as the Home runs it. */
  readonly command: string;
  /** `presenceInputDigest` of the command's input. */
  readonly inputDigest: string;
  readonly issuedAt: string;
}

/** What a device signs: a fixed domain, then the one command, in this session, at this time. */
export function presenceTranscript(input: PresenceContext): readonly string[] {
  return [
    "opensteer-presence-v1",
    input.deploymentId,
    input.sessionId,
    input.command,
    input.inputDigest,
    input.issuedAt,
  ];
}

/** The bytes a device signs. */
export function presenceTranscriptBytes(input: PresenceContext): Uint8Array {
  return new TextEncoder().encode(canonicalJson(presenceTranscript(input)));
}

/**
 * SHA-256 of a command's canonical input: everything but its type (signed on its own) and its
 * idempotency key (a retry of the same change is the same change).
 */
export function presenceInputDigest(command: Readonly<Record<string, unknown>>): string {
  const { type: _type, idempotencyKey: _key, ...input } = command;
  return encodeBase64Url(sha256(new TextEncoder().encode(canonicalJson(input))));
}

/** The header value: the proof as base64url JSON, so it is one plain token. */
export function encodePresenceProof(proof: PresenceProof): string {
  return encodeBase64Url(
    new TextEncoder().encode(JSON.stringify(PresenceProofSchema.parse(proof))),
  );
}

/** The proof a header carries; null for none, or for anything that does not read as one. */
export function decodePresenceProof(
  value: string | readonly string[] | undefined,
): PresenceProof | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return null;
  try {
    const parsed = PresenceProofSchema.safeParse(
      JSON.parse(new TextDecoder().decode(decodeBase64Url(value))),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
