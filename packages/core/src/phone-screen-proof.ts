import { canonicalJson } from "@opensteer/shared/canonicalJson";

/**
 * Which phone a cable-connected Android phone is. The Opensteer app on the phone signs this
 * transcript with its runner key when the ADB shell asks it (only the shell may), so screen setup
 * on a computer can name the app's phone without guessing. It grants nothing: it only names a
 * phone the person already has.
 */
export const phoneScreenProofDomain = "opensteer-phone-screen-v1";
/** How far a proof's time may be from the Home's, either side. */
export const phoneScreenProofLifetimeMs = 5 * 60_000;
/** The app's receiver for the proof, as `am broadcast` names it. */
export const phoneScreenProofAction = "com.opensteer.mobile.action.SCREEN_PROOF";
export const phoneScreenProofComponent =
  "com.opensteer.mobile/com.opensteer.phoneconnection.ScreenProofReceiver";

export interface PhoneScreenProofContext {
  readonly deploymentId: string;
  readonly runnerId: string;
  readonly nonce: string;
  /** ISO-8601 UTC with milliseconds, as the app wrote it. */
  readonly issuedAt: string;
}

/** What the app signs: a fixed domain, then the Opensteer, the app's runner, the ask, the time. */
export function phoneScreenProofTranscript(input: PhoneScreenProofContext): readonly string[] {
  return [phoneScreenProofDomain, input.deploymentId, input.runnerId, input.nonce, input.issuedAt];
}

/** The bytes the app signs. */
export function phoneScreenProofTranscriptBytes(input: PhoneScreenProofContext): Uint8Array {
  return new TextEncoder().encode(canonicalJson(phoneScreenProofTranscript(input)));
}
