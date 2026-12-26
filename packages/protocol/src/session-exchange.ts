import {
  AccountHostSessionGrantSchema,
  PersonalHostAccessRouteEnvelopeSchema,
  type AccountHostSessionClientSurface,
} from "@opensteer/control-plane-protocol";
import {
  AuthenticatedSessionViewSchema,
  PersonalRemoteSessionCredentialSchema,
  PersonalRemoteSessionDeliverySchema,
  type PersonalRemoteSessionDelivery,
} from "@opensteer/core";
import { z } from "zod";

/**
 * The one route that turns an externally rooted proof into this Deployment's
 * own Host session. Browser sign-in (Host-native OAuth) and the same-machine
 * owner claim are deliberately not exchanges and keep their own routes: the
 * first mints the Deployment's own identity, and the second provisions the
 * first owner from a process-launch capability.
 */
export const sessionExchangePath = "/v1/auth/session-exchange" as const;

/**
 * What a GET on `sessionExchangePath` says of the sign-in its headers carry: whether it `stands`.
 * One does while it is good here. After Opensteer switched computers the new one can't admit it,
 * yet it stands for as long as it would have been good and nobody ended it. Then, and only then,
 * may an app exchange it for a new one without asking the person.
 */
export const SessionStandingSchema = z.object({ stands: z.boolean() });

/**
 * The same Account signature over a different trust root: a Personal Host's own
 * Account link plus the Host-signed Connect route the client verified. The
 * expected route travels with the credential so a rotated generation fails
 * closed instead of admitting a client that trusts a stale origin.
 */
export const AccountConnectGrantCredentialSchema = z.strictObject({
  expectedRoute: PersonalHostAccessRouteEnvelopeSchema,
  grant: AccountHostSessionGrantSchema,
  kind: z.literal("account-connect-grant"),
});

/**
 * One session, externally rooted proof. Every arm ends in the same Host
 * session; modelling that as a union lets a Deployment that cannot honour an
 * arm say so structurally.
 */
export const SessionExchangeCredentialSchema = z.discriminatedUnion("kind", [
  AccountConnectGrantCredentialSchema,
]);
export type SessionExchangeCredential = z.infer<typeof SessionExchangeCredentialSchema>;

export const SessionExchangeCredentialKindSchema = z.enum(["account-connect-grant"]);
export type SessionExchangeCredentialKind = z.infer<typeof SessionExchangeCredentialKindSchema>;

/**
 * Which delivery an Account grant of this signed surface authorises. Delivery
 * is never the client's to choose: it follows from the surface the Account
 * signed, so a desktop grant can only ever become a cookie and a phone's grant
 * can only ever become a header credential.
 */
export function sessionExchangeDeliveryForClientSurface(
  surface: AccountHostSessionClientSurface,
): PersonalRemoteSessionDelivery {
  return surface === "native" ? "header" : "cookie";
}

export const SessionExchangeRequestSchema = z.strictObject({
  credential: SessionExchangeCredentialSchema,
  credentialDelivery: PersonalRemoteSessionDeliverySchema,
  schemaVersion: z.literal(2),
});
export type SessionExchangeRequest = z.infer<typeof SessionExchangeRequestSchema>;

/**
 * The body carries a token only for header delivery, and then because there is
 * nowhere else to put it. Under cookie delivery the `Set-Cookie` header the
 * Host sets is the only credential a client keeps, so the body stays a
 * description of the session that cannot be replayed.
 *
 * The exchange is spoken between a store-distributed app and a self-hosted
 * Host that upgrade on their own schedules, so — exactly like the rpc graph —
 * a response tolerates fields a newer Host adds. The request above stays
 * strict: what a Host parses as input never widens.
 */
export const SessionExchangeResponseSchema = z.discriminatedUnion("credentialDelivery", [
  z.object({
    credentialDelivery: z.literal("cookie"),
    schemaVersion: z.literal(2),
    session: AuthenticatedSessionViewSchema,
  }),
  z.object({
    credential: z.object({
      absoluteExpiresAt: z.iso.datetime({ offset: true }),
      expiresAt: z.iso.datetime({ offset: true }),
      token: PersonalRemoteSessionCredentialSchema,
    }),
    credentialDelivery: z.literal("header"),
    schemaVersion: z.literal(2),
    session: AuthenticatedSessionViewSchema,
  }),
]);
export type SessionExchangeResponse = z.infer<typeof SessionExchangeResponseSchema>;
