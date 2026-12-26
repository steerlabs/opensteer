import {
  DeploymentIdSchema,
  DeploymentShapeViewSchema,
  HostInstanceIdSchema,
  HostKeyFingerprintSchema,
  isBareOrigin,
  isSecureOrLoopbackOrigin,
} from "@opensteer/core";
// Subpath imports keep this schema surface loadable in sandboxed renderer and preload contexts:
// the deployment-authority barrel re-exports Ed25519 verification, which requires node:crypto.
import { HostDiscoveryEnvelopeSchema } from "@opensteer/deployment-authority/authority";
import { PersonalHostAccessRouteEnvelopeSchema } from "@opensteer/deployment-authority/personal-access-route";
import { z } from "zod";
import { ControlPlaneAccountIdSchema } from "./account-id.js";
import { TransferViewSchema } from "./main-computer.js";
import { MainComputerViewSchema } from "./main-computer-completion.js";

/**
 * The Account's records of an account's Opensteers, and what they're built from. A leaf: the
 * package root re-exports it, and code inside the package that reads these records, such as
 * `destination.ts`, imports it directly.
 */

export const ProjectionGenerationSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export type ProjectionGeneration = z.infer<typeof ProjectionGenerationSchema>;
export const PublishedProjectionGenerationSchema = ProjectionGenerationSchema.min(1);

export const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/**
 * A Host or Connect origin, without a path, query, credentials, or fragment.
 * Production services should additionally require HTTPS; HTTP loopback exists
 * for a native app talking to a Host on the same computer.
 */
export const DeploymentOriginSchema = z
  .url()
  .superRefine((value, context) => {
    if (!isBareOrigin(value)) {
      context.addIssue({ code: "custom", message: "Expected a bare origin" });
    }
    if (!isSecureOrLoopbackOrigin(value)) {
      context.addIssue({ code: "custom", message: "Expected HTTPS or HTTP loopback" });
    }
  })
  .transform((value) => new URL(value).origin);

export const AccountLinkGenerationSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/u)
  .brand<"AccountLinkGeneration">();

export const AccountDeploymentAccessSchema = z.enum(["owner", "member"]);

// Every projection below is an Account answer, never something the Account
// parses as input, so each tolerates fields a newer Account adds.
const AccountDeploymentBaseSchema = z.object({
  // Always emitted as `"owner"` for Stable 0.1.808 apps that require `access`; newer apps ignore it.
  access: AccountDeploymentAccessSchema,
  generation: PublishedProjectionGenerationSchema,
  id: DeploymentIdSchema,
  lifecycle: z.literal("active"),
  name: z.string().trim().min(1).max(120),
  updatedAt: IsoDateTimeSchema,
});

export const AccountDeploymentAccountLinkSchema = z.object({
  generation: AccountLinkGenerationSchema,
  issuer: DeploymentOriginSchema,
  subject: ControlPlaneAccountIdSchema,
});

export const AccountDeploymentConnectResourceStateSchema = z.enum([
  "disabled",
  "provisioning",
  "ready",
  "rotating",
  "revoking",
  "error",
]);

export const AccountDeploymentLivenessObservationSchema = z
  .object({
    expiresAt: IsoDateTimeSchema,
    observedAt: IsoDateTimeSchema,
  })
  .refine((value) => Date.parse(value.expiresAt) > Date.parse(value.observedAt), {
    message: "A route liveness observation must expire after it was observed",
    path: ["expiresAt"],
  });

const AccountDeploymentCanonicalSchema = AccountDeploymentBaseSchema.extend({
  authorityEnvelope: HostDiscoveryEnvelopeSchema,
  canonicalOrigin: DeploymentOriginSchema,
  reachability: z.literal("canonical"),
});

/** A Personal Host is the only deployment whose canonical origin is unreachable from other devices. */
const AccountDeploymentRoutedSchema = AccountDeploymentBaseSchema.extend({
  accountLink: AccountDeploymentAccountLinkSchema,
  authorityEnvelope: HostDiscoveryEnvelopeSchema,
  connectResourceState: AccountDeploymentConnectResourceStateSchema,
  connectRoute: PersonalHostAccessRouteEnvelopeSchema.nullable(),
  lastSeenAt: AccountDeploymentLivenessObservationSchema.nullable(),
  reachability: z.literal("routed"),
});

export const AccountDeploymentActiveSchema = z.discriminatedUnion("reachability", [
  AccountDeploymentCanonicalSchema,
  AccountDeploymentRoutedSchema,
]);

export const AccountDeploymentSchema = AccountDeploymentActiveSchema;
export type AccountDeployment = z.infer<typeof AccountDeploymentSchema>;

/**
 * Protocol-neutral identity pinned by the Account directory.
 *
 * The signed authority artifacts beside this tuple are discovery material, not
 * Account API wire authority. A client must parse and verify those artifacts
 * against its exact runtime protocol independently for each Deployment.
 */
export const AccountDeploymentDirectoryAuthoritySchema = z.object({
  canonicalOrigin: DeploymentOriginSchema,
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  hostKeyFingerprint: HostKeyFingerprintSchema,
});

/**
 * Where this Opensteer runs and how it can move. `epoch` rises by one each time the Account moves
 * it to another computer; `mainComputer` is null until the main computer first renews its lease,
 * or, for a Mac from before leases, until it was not heard for as long as one lasts;
 * `leaseExpired` is the Account's answer to "may it be restored elsewhere without the old main
 * computer" (the 2-minute `lastSeenAt` of a routed Mac is only about reaching it now).
 */
const AccountDeploymentDirectoryMainComputerFields = {
  epoch: z.number().int().min(1),
  mainComputer: MainComputerViewSchema.nullable(),
  leaseExpired: z.boolean(),
  lastBackupAt: IsoDateTimeSchema.nullable(),
  transfer: TransferViewSchema.nullable(),
};

const AccountDeploymentDirectoryCanonicalSchema = AccountDeploymentBaseSchema.extend({
  ...AccountDeploymentDirectoryMainComputerFields,
  authority: AccountDeploymentDirectoryAuthoritySchema,
  // These are bounded JSON artifacts because their document versions belong
  // to the publishing Host. Exact schemas are applied per entry at the live
  // connection boundary, so one historical artifact cannot invalidate the
  // Account's otherwise usable directory.
  authorityEnvelope: z.json(),
  canonicalOrigin: DeploymentOriginSchema,
  reachability: z.literal("canonical"),
});

const AccountDeploymentDirectoryRoutedSchema = AccountDeploymentBaseSchema.extend({
  ...AccountDeploymentDirectoryMainComputerFields,
  accountLink: AccountDeploymentAccountLinkSchema,
  authority: AccountDeploymentDirectoryAuthoritySchema,
  authorityEnvelope: z.json(),
  connectResourceState: AccountDeploymentConnectResourceStateSchema,
  connectRoute: z.json().nullable(),
  lastSeenAt: AccountDeploymentLivenessObservationSchema.nullable(),
  reachability: z.literal("routed"),
});

export const AccountDeploymentDirectoryActiveSchema = z.discriminatedUnion("reachability", [
  AccountDeploymentDirectoryCanonicalSchema,
  AccountDeploymentDirectoryRoutedSchema,
]);

export const AccountDeploymentDirectoryEntrySchema = AccountDeploymentDirectoryActiveSchema;
export type AccountDeploymentDirectoryEntry = z.infer<typeof AccountDeploymentDirectoryEntrySchema>;

/** Whether a directory entry is a personal Home listed at its own address. */
export function isCanonicalPersonalHome(entry: {
  readonly reachability: string;
  readonly authorityEnvelope?: unknown;
}): boolean {
  if (entry.reachability !== "canonical") return false;
  const document = (
    entry.authorityEnvelope as { document?: { deploymentShape?: { kind?: unknown } } }
  )?.document;
  const shape = DeploymentShapeViewSchema.safeParse(document?.deploymentShape);
  return shape.success;
}
