import type {
  AuthSessionId,
  DeploymentId,
  DeploymentPresentation,
  HostExposure,
  HostInstanceId,
  HostKeyFingerprint,
  NativeOAuthClient,
  UserId,
} from "@opensteer/core";
import { z } from "zod";

const SignupPolicySchema = z.enum(["closed", "invite-only", "open"]);
type SignupPolicy = z.infer<typeof SignupPolicySchema>;

export const OidcProviderConfigurationSchema = z.strictObject({
  allowPrivateNetwork: z.boolean().default(false),
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().min(1).max(8_192),
  discoveryEndpoint: z.url().optional(),
  issuer: z.url(),
  label: z.string().trim().min(1).max(80),
  providerId: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
  trustedOrigins: z.array(z.url()).max(16).default([]),
});
export type OidcProviderConfiguration = z.infer<typeof OidcProviderConfigurationSchema>;

export interface AccountAdoptionAuthority {
  readonly canonicalOrigin: string;
  readonly deploymentId: DeploymentId;
  readonly hostInstanceId: HostInstanceId;
  readonly hostKeyFingerprint: HostKeyFingerprint;
}

export interface AccountAdoptionAccount {
  readonly issuer: string;
  readonly subject: string;
}

export interface IssuedAccountAdoptionProof {
  readonly account: AccountAdoptionAccount;
  readonly deployment: AccountAdoptionAuthority;
  readonly expiresAt: Date;
  readonly proofCredential: string;
  readonly proofId: string;
}

export interface ConsumedAccountAdoptionProof {
  readonly account: AccountAdoptionAccount;
  readonly authorizedBy:
    | { readonly sessionId: AuthSessionId; readonly userId: UserId }
    | { readonly admissionId: import("@opensteer/core").AuthAdmissionId };
  readonly consumedAt: Date;
  readonly deployment: AccountAdoptionAuthority;
  readonly proofId: string;
}

export interface IdentityServiceOptions {
  readonly deployment: DeploymentPresentation;
  /** Actual fingerprint of the Host key loaded by the composition root. */
  readonly hostKeyFingerprint?: HostKeyFingerprint;
  readonly emailDeliveryAvailable?: boolean;
  readonly initialOwnerEnrollment?: {
    readonly expiresAt: Date;
    /**
     * Whether restarting the Host may push the deadline forward.
     *
     * An operator-configured code keeps a fixed deadline, so a leaked value has
     * a bounded life no matter how often the Host restarts. A loopback setup
     * code is renewable instead because an expired value would leave that
     * same-machine owner path permanently unclaimable.
     */
    readonly renewable?: boolean;
    /** `digestSecret` of the setup code: the Host never needs the code itself. */
    readonly tokenDigest: string;
  };
  readonly localPasswordEnabled: boolean;
  /** Called after a durable Host session has ended. */
  readonly onSessionEnded?: (sessionId: AuthSessionId) => void;
  /**
   * Whether a browser's remote session still stands on the Account grant it was exchanged from,
   * asked on every request that session makes. False ends it (the answer's owner ends it): the
   * request is then refused as a session that is gone. A session with no grant is never asked.
   */
  readonly accountGrantHolds?: (grant: {
    readonly sessionId: AuthSessionId;
    readonly grantId: string;
    readonly confirmedAt: Date;
  }) => Promise<boolean>;
  /**
   * Enables the Desktop-owned, passwordless first-owner path for a Host that is
   * reachable only over loopback. The implementation may use a private
   * machine credential internally, but password signup and password login stay
   * disabled in the public identity configuration unless
   * `localPasswordEnabled` is also true.
   */
  /**
   * An Opensteer Cloud Computer's Home: its one owner is created by an
   * Account-bound claim, never by a setup link or a password, and signs in
   * through the named OIDC provider (the Opensteer Account).
   */
  readonly managedOwner?: { readonly providerId: string };
  readonly localMachineOwner?: {
    readonly displayName: string;
    readonly email: string;
  };
  /**
   * Enables the Host's OAuth/OIDC authorization-server surface for native
   * Opensteer clients. Browser sessions and native bearer sessions remain
   * Host-local and are never exchanged for a control-plane bearer token.
   */
  readonly nativeOAuth?: {
    readonly clients: readonly NativeOAuthClient[];
  };
  readonly oidcProviders: readonly OidcProviderConfiguration[];
  /**
   * A `loopback` Host is reachable only from its own machine, so its setup
   * admission is long-lived and reusable. A `networked` Host keeps the short
   * single-use admission an internet-facing claim requires.
   */
  readonly exposure: HostExposure;
  /** What kind of Home this is, when it is one. */
  readonly homeKind?: import("@opensteer/core").HostHomeKind;
  /** Additive desktop Home OS for loopback personal Homes across macOS, Windows and Linux. */
  readonly homePlatform?: import("@opensteer/core").HostHomePlatform;
  /**
   * Apex portal this Deployment belongs to. It is navigation metadata the
   * Deployment's own clients render as a way back, never a trust root, so a
   * Deployment without one simply publishes no portal.
   */
  readonly portalOrigin?: URL;
  readonly publicOrigin: URL;
  readonly secret: string;
  readonly signupPolicy: SignupPolicy;
}
