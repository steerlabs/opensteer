import {
  OpensteerError,
  decodePresenceProof,
  presenceHeader,
  presenceInputDigest,
  presenceProofLifetimeMs,
  presenceRecentSignInMs,
  presenceRequiredReason,
  type AuthSessionId,
  type AuthenticatedSession,
} from "@opensteer/core";
import {
  deviceSignedOutWith,
  readPresenceStanding,
  type DatabaseSchema,
} from "@opensteer/database";
import type { HostApiServerContext } from "@opensteer/protocol";
import { verifyPresenceSignature } from "@opensteer/runner-auth";
import type { Kysely } from "kysely";

/** One action that needs the person present, as the Home is about to do it. */
export interface PresenceAction {
  readonly session: AuthenticatedSession;
  /** The command type, or a route's own action name. */
  readonly name: string;
  /** Its input, exactly as it will act; digested without `type` and `idempotencyKey`. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The request it arrived on: its headers carry the proof. */
  readonly request: Pick<HostApiServerContext, "headers" | "requestId">;
  /** The device it removes, when the device in your hand removing itself needs no prompt. */
  readonly unlessOwnDevice?: string | null;
  /**
   * The session it signs out: presence is needed only when that removes a device, and not when
   * it is the device in your hand.
   */
  readonly signsOut?: AuthSessionId;
}

/**
 * The Home's one check that the person is present: a device's signature over exactly this action,
 * made in the last two minutes by the device this session is bound to while it is still a device
 * here, used once; or, where no device can prompt, a sign-in in the last five minutes.
 * `dispatchCommand` calls it for a command whose row says `presence`, and a route that is not a
 * command calls it the same way. Nothing else checks presence.
 */
export interface PresenceCheck {
  readonly require: (action: PresenceAction) => Promise<void>;
}

export function presenceRequired(): OpensteerError {
  return new OpensteerError({
    code: "forbidden",
    reason: presenceRequiredReason,
    message: "Confirm it’s you to continue.",
  });
}

export function createPresenceCheck(
  database: Kysely<DatabaseSchema>,
  options: { readonly now?: () => number } = {},
): PresenceCheck {
  const now = options.now ?? Date.now;
  /**
   * Proofs already used, until they could no longer verify anyway. The request that used one may
   * read it again (an approval checks before it begins and again as it runs); no other may.
   */
  const used = new Map<string, { readonly until: number; readonly by: string }>();
  return {
    async require(action) {
      const signedOut = action.signsOut
        ? await deviceSignedOutWith(database, action.signsOut, action.session.user.id)
        : undefined;
      // Signing out a session that removes no device is no removal: nothing to confirm.
      if (signedOut === null) return;
      const standing = await readPresenceStanding(database, action.session.id);
      if (!standing) throw presenceRequired();
      const ownDevice = signedOut?.deviceId ?? action.unlessOwnDevice;
      if (
        ownDevice !== undefined &&
        ownDevice !== null &&
        standing.deviceId !== null &&
        standing.devicePublicKeyPem !== null &&
        standing.deviceId === ownDevice
      )
        return;
      const at = now();
      for (const [signature, entry] of used) if (entry.until < at) used.delete(signature);
      const proof = decodePresenceProof(action.request.headers[presenceHeader]);
      if (proof) {
        const earlier = used.get(proof.signature);
        if (
          standing.devicePublicKeyPem !== null &&
          (!earlier || earlier.by === action.request.requestId) &&
          verifyPresenceSignature(
            standing.devicePublicKeyPem,
            {
              deploymentId: standing.deploymentId,
              sessionId: action.session.id,
              command: action.name,
              inputDigest: presenceInputDigest(action.input),
              issuedAt: proof.issuedAt,
              signature: proof.signature,
            },
            at,
          )
        ) {
          used.set(proof.signature, {
            until: Date.parse(proof.issuedAt) + presenceProofLifetimeMs,
            by: action.request.requestId,
          });
          return;
        }
        throw presenceRequired();
      }
      // Without a proof: a sign-in made moments ago, as the Account's grant for this session said.
      const signedInAt = standing.signedInAt?.getTime();
      if (
        signedInAt !== undefined &&
        signedInAt <= at + 60_000 &&
        at - signedInAt <= presenceRecentSignInMs
      )
        return;
      throw presenceRequired();
    },
  };
}
