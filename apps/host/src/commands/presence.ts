import {
  OpensteerError,
  decodePresenceProof,
  presenceHeader,
  presenceInputDigest,
  presenceProofLifetimeMs,
  presenceRecentSignInMs,
  presenceRequiredReason,
  type AuthenticatedSession,
} from "@opensteer/core";
import { readPresenceStanding, type DatabaseSchema } from "@opensteer/database";
import type { HostApiServerContext } from "@opensteer/protocol";
import { canonicalRunnerPublicKeyPem, verifyPresenceSignature } from "@opensteer/runner-auth";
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
   * The key of the device it sets up, when the device in your hand setting itself up again needs
   * no prompt: only a session bound to the device with exactly this key is that device.
   */
  readonly unlessOwnKey?: string | null;
  /** Caller's active transaction when checking presence inside a database transaction. */
  readonly database?: Kysely<DatabaseSchema>;
}

/** A command's presence check, invoked under the writer's row lock when a change widens. */
export type PresenceWidensCheck = (database?: Kysely<DatabaseSchema>) => Promise<void>;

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
      const standing = await readPresenceStanding(action.database ?? database, action.session.id);
      if (!standing) throw presenceRequired();
      if (
        standing.deviceId !== null &&
        standing.devicePublicKeyPem !== null &&
        ((action.unlessOwnDevice !== undefined && standing.deviceId === action.unlessOwnDevice) ||
          (action.unlessOwnKey !== undefined &&
            action.unlessOwnKey !== null &&
            sameKey(standing.devicePublicKeyPem, action.unlessOwnKey)))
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

function sameKey(stored: string, offered: string): boolean {
  try {
    return canonicalRunnerPublicKeyPem(stored) === canonicalRunnerPublicKeyPem(offered);
  } catch {
    return false;
  }
}

/**
 * The door's check for one command, as its handler calls it once the change needs it (a row
 * that says `if-the-change-needs-it`), with the command's own input. Without a check to ask it
 * refuses: a widening is never let through for want of one.
 */
export function presenceFor(
  presence: PresenceCheck | undefined,
  session: AuthenticatedSession,
  command: { readonly type: string },
  request: PresenceAction["request"],
): PresenceWidensCheck {
  return (database) =>
    presence
      ? presence.require({
          session,
          name: command.type,
          input: command as unknown as Readonly<Record<string, unknown>>,
          request,
          ...(database ? { database } : {}),
        })
      : Promise.reject(presenceRequired());
}
