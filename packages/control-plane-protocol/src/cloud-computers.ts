import { CloudComputerDeletionSchema } from "./cloud-computer-deletion.js";
import {
  DeploymentIdSchema,
  HostInstanceIdSchema,
  HostKeyFingerprintSchema,
  TimeZoneSchema,
} from "@opensteer/core";
import { HostDiscoveryEnvelopeSchema } from "@opensteer/deployment-authority/authority";
import { z } from "zod";
import { ControlPlaneAccountIdSchema, prefixedIdSchema } from "./account-id.js";

export const CloudComputerIdSchema = prefixedIdSchema("cc")
  .refine((id) => id === id.toLowerCase())
  .brand<"CloudComputerId">();
export type CloudComputerId = z.infer<typeof CloudComputerIdSchema>;

export const CloudComputerHostnameSchema = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);
/** Lowercase DNS suffix for per-app origins (`<26-char-appkey>.<suffix>` <= 253 chars). */
export const CloudComputerAppHostSuffixSchema = CloudComputerHostnameSchema.max(226);
export const CloudComputerLocationSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
export const CloudComputerGenerationSchema = z.number().int().positive();
export const CloudComputerBootstrapTokenSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,2048}$/u);
export const CloudComputerInstallerUrlSchema = z
  .url({ abort: true, protocol: /^https$/u })
  .max(2048)
  .refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !/[?#]/u.test(value);
  });
export const CloudComputerInstallerSha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

export const CloudComputerReleaseSchema = z.object({
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/u),
  installerUrl: CloudComputerInstallerUrlSchema,
  installerSha256: CloudComputerInstallerSha256Schema,
});
export type CloudComputerRelease = z.infer<typeof CloudComputerReleaseSchema>;

export const CloudComputerIdentitySchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostKeyFingerprint: HostKeyFingerprintSchema,
});
export type CloudComputerIdentity = z.infer<typeof CloudComputerIdentitySchema>;

export const CloudComputerSnapshotSchema = z.string().regex(/^[0-9a-f]{8,64}$/u);
export const CloudComputerDesiredRevisionSchema = z.number().int().positive();

const googleResourceRef = z
  .string()
  .regex(/^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?\/[1-9][0-9]{0,19}$/u)
  .pipe(
    z
      .string()
      .refine((ref) => BigInt(ref.slice(ref.indexOf("/") + 1)) <= 18_446_744_073_709_551_615n),
  );
export const GoogleComputeServerRefSchema = googleResourceRef.brand<"GoogleComputeServerRef">();
export const GoogleComputeDiskRefSchema = googleResourceRef.brand<"GoogleComputeDiskRef">();
export type GoogleComputeDiskRef = z.infer<typeof GoogleComputeDiskRefSchema>;
export type GoogleComputeServerRef = z.infer<typeof GoogleComputeServerRefSchema>;

export const CloudComputerProviderWriteSchema = z
  .strictObject({
    token: z.uuid(),
    kind: z.enum(["create", "power-on"]),
    generation: CloudComputerGenerationSchema,
    serverId: z.number().int().positive().optional(),
    serverRef: GoogleComputeServerRefSchema.optional(),
    recoverAfter: z.iso.datetime().optional(),
    dispatched: z.boolean().optional(),
  })
  .refine(({ serverId, serverRef }) => serverId === undefined || serverRef === undefined);
export type CloudComputerProviderWrite = z.infer<typeof CloudComputerProviderWriteSchema>;

const pinnedImage = z
  .string()
  .max(512)
  .regex(/^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}(?![\s\S])/u);

export const CloudComputerBootReleaseSchema = z.strictObject({
  version: z
    .string()
    .max(79)
    .regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?![\s\S])/u)
    .refine((value) => value !== "0.0.0"),
  images: z.strictObject({
    host: pinnedImage,
    runner: pinnedImage,
    "browser-runtime": pinnedImage,
    "browser-egress": pinnedImage,
    "channel-runtime": pinnedImage,
    gateway: pinnedImage,
  }),
});

// A stable, named zone for new personal schedules. Fixed offsets accepted by
// some Intl versions are not portable TZ values and lose daylight saving time.
const portableTimeZone = z
  .string()
  .max(64)
  .regex(/^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)(?![\s\S])/u);
export const CloudComputerTimeZoneSchema = portableTimeZone.pipe(TimeZoneSchema);

export const CloudComputerDesiredSchema = z
  .object({
    id: CloudComputerIdSchema,
    generation: CloudComputerGenerationSchema,
    revision: CloudComputerDesiredRevisionSchema,
    state: z.enum(["active", "suspended", "deleted"]),
    // The Home's name in its own signed identity. It is reached over its Connect tunnel, so nothing
    // publishes or resolves this name.
    hostname: CloudComputerHostnameSchema,
    // Null selects the provisioner's configured default.
    region: CloudComputerLocationSchema.nullable(),
    serverType: CloudComputerLocationSchema.nullable(),
    release: CloudComputerReleaseSchema,
    // Account checks Intl support at purchase. An older controller's ICU
    // must not invalidate the whole inventory for one newly named zone.
    // This top-level addition also stays readable by older controllers.
    timeZone: portableTimeZone.optional(),
    bootstrapToken: CloudComputerBootstrapTokenSchema.optional(),
    providerServerId: z.number().int().positive().optional(),
    previousProviderServerId: z.number().int().positive().optional(),
    providerServerRef: GoogleComputeServerRefSchema.optional(),
    previousProviderServerRef: GoogleComputeServerRefSchema.optional(),
    // Null requests a verified boot disk before first readiness. Missing retains
    // the legacy contract. A pinned disk is the only one eligible for recovery.
    bootDiskRef: GoogleComputeDiskRefSchema.nullable().optional(),
    restoreSnapshot: CloudComputerSnapshotSchema.optional(),
    bootCompleted: z.boolean().optional(),
    // Booted far enough to wait for an Opensteer transfer; no readiness deadline while waiting.
    waitingToAdopt: z.boolean().optional(),
    bootstrapReceiptRecorded: z.boolean().optional(),
    replacementVerified: z.boolean().optional(),
    pendingProviderWrites: z.array(CloudComputerProviderWriteSchema).max(4).optional(),
    // Account sets this on activation and generation bumps to preserve the initial deadline.
    readinessStartedAt: z.iso.datetime({ offset: true }).optional(),
    // Account echoes the first accepted identity for this generation across provisioner restarts.
    observedIdentity: CloudComputerIdentitySchema.optional(),
  })
  .refine((value) => value.state === "active" || value.bootstrapToken === undefined, {
    path: ["bootstrapToken"],
    message: "Only an active Cloud Computer can have a bootstrap token",
  });
export type CloudComputerDesired = z.infer<typeof CloudComputerDesiredSchema>;

export const CloudComputerDesiredPageSchema = z.object({
  after: CloudComputerIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  provider: z.literal("google").optional(),
});
export const CloudComputerDesiredResponseSchema = z.object({
  next: CloudComputerIdSchema.optional(),
  computers: z
    .array(CloudComputerDesiredSchema)
    .max(10_000)
    .refine(
      (computers) =>
        new Set(computers.map(({ id }) => id)).size === computers.length &&
        new Set(computers.map(({ hostname }) => hostname)).size === computers.length,
      { message: "Cloud Computer IDs and hostnames must be unique" },
    ),
});
export type CloudComputerDesiredResponse = z.infer<typeof CloudComputerDesiredResponseSchema>;

export const CloudComputerPhaseSchema = z.enum([
  "provisioning",
  "booting",
  "ready",
  "suspended",
  "deleting",
  "deleted",
  "failed",
]);

/** Why a Cloud Computer's setup failed, as the provisioner reports it. */
export const CloudComputerFailureSchema = z.enum([
  "A bootstrap token is required to create this Cloud Computer.",
  "The provider has a newer Cloud Computer generation.",
  "The Cloud Computer has more than one server for this generation.",
  "The Cloud Computer did not become ready before its deadline.",
  "The Cloud Computer reported a different Home identity for this generation.",
  "The Cloud Computer provider operation failed.",
  "The Cloud Computer DNS operation failed.",
]);
/** The failure that is a deadline: it names the attempt it judged (`judgedReadinessStartedAt`). */
export const cloudComputerReadinessDeadline =
  CloudComputerFailureSchema.enum["The Cloud Computer did not become ready before its deadline."];

export const CloudComputerReportSchema = z
  .strictObject({
    id: CloudComputerIdSchema,
    generation: CloudComputerGenerationSchema,
    revision: CloudComputerDesiredRevisionSchema,
    phase: CloudComputerPhaseSchema,
    providerServerId: z.number().int().positive().nullable(),
    providerServerRef: GoogleComputeServerRefSchema.optional(),
    bootDiskRef: GoogleComputeDiskRefSchema.optional(),
    ipv4: z.ipv4().nullable(),
    ipv6: z.ipv6().nullable(),
    observedIdentity: CloudComputerIdentitySchema.nullable(),
    lastError: CloudComputerFailureSchema.nullable(),
    /**
     * With a deadline failure, and only then: the attempt it judged, the `readinessStartedAt` the
     * provisioner read in the desired state. The account accepts the failure only for its current
     * attempt; one judged against an attempt before it is stale.
     */
    judgedReadinessStartedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .superRefine((report, context) => {
    if (
      report.bootDiskRef !== undefined &&
      (!report.providerServerRef || report.phase !== "ready")
    ) {
      context.addIssue({ code: "custom", message: "Only a ready Google Home can pin its disk" });
    }
    const hasServer = report.providerServerId !== null || report.providerServerRef !== undefined;
    if (report.providerServerId !== null && report.providerServerRef !== undefined) {
      context.addIssue({
        code: "custom",
        message: "A report can have only one provider server ID",
      });
    }
    if (report.phase === "ready" && (!hasServer || !report.observedIdentity)) {
      context.addIssue({
        code: "custom",
        message: "A ready Cloud Computer requires a server and a Home identity",
      });
    }
    if (
      report.phase === "deleted" &&
      (hasServer || report.ipv4 || report.ipv6 || report.observedIdentity)
    ) {
      context.addIssue({
        code: "custom",
        message: "A deleted Cloud Computer cannot have server details",
      });
    }
    if (
      (report.lastError === cloudComputerReadinessDeadline) !==
      (report.judgedReadinessStartedAt !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["judgedReadinessStartedAt"],
        message: "A deadline failure, and only one, names the attempt it judged",
      });
    }
    if ((report.phase === "failed") !== (report.lastError !== null)) {
      context.addIssue({
        code: "custom",
        path: ["lastError"],
        message: "Only failed reports carry an error",
      });
    }
  });
export type CloudComputerReport = z.infer<typeof CloudComputerReportSchema>;

export const CloudComputerReportResponseSchema = z.object({ recorded: z.boolean() });
export type CloudComputerReportResponse = z.infer<typeof CloudComputerReportResponseSchema>;

export const CloudComputerLeaseSchema = z.strictObject({ holder: z.uuid() });
export const CloudComputerCheckSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("orphan") }),
  z.strictObject({
    operation: z.literal("begin-provider-write"),
    revision: CloudComputerDesiredRevisionSchema,
    write: CloudComputerProviderWriteSchema,
  }),
  z.strictObject({ operation: z.literal("finish-provider-write"), token: z.uuid() }),
  z.strictObject({
    operation: z.enum(["recover-provider-write", "send-provider-write"]),
    revision: CloudComputerDesiredRevisionSchema,
    token: z.uuid(),
  }),
  z.strictObject({
    operation: z.enum(["mutate", "create"]),
    revision: CloudComputerDesiredRevisionSchema,
  }),
]);
export type CloudComputerCheck = z.infer<typeof CloudComputerCheckSchema>;
export const CloudComputerCheckResponseSchema = z.object({ allowed: z.boolean() });
export const cloudComputerLeaseHeader = "x-opensteer-provisioner-lease";
export const cloudComputerLeasePath = "/v1/cloud-computers/lease";
export const cloudComputerCheckPath = (id: CloudComputerId) => `/v1/cloud-computers/${id}/check`;

export const cloudComputersDesiredPath = "/v1/cloud-computers/desired";
// Account checks that the URL ID matches the body and fences writes on the current generation.
export const cloudComputerStatusPath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${encodeURIComponent(id)}/status`;

const httpsUrl = z
  .url({ abort: true, protocol: /^https$/u })
  .max(2048)
  .refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password;
  });
const secret = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => !/\p{Cc}/u.test(value));

/**
 * The account's portal, where its person manages their account and gets the apps: a Home's own
 * pages link to it (Add a device's "Get Opensteer for Mac"). Navigation, not trust material.
 */
export const CloudComputerPortalOriginSchema = httpsUrl.refine(
  (value) => new URL(value).origin === value,
);

/**
 * The release a booted Home is to run now, whole. A managed Home runs exactly this and takes no
 * other word for it.
 */
export const CloudComputerReleaseFeedResponseSchema = z.strictObject({
  /** Its version and image digests, as at boot. */
  release: CloudComputerBootReleaseSchema,
  /** The account's portal, as at boot: a Home made before it was in its boot answer gets it here. */
  portalOrigin: CloudComputerPortalOriginSchema.optional(),
  /** The Home's app host suffix (`<appkey>.<appHostSuffix>`), or null when app addresses are off. */
  appHostSuffix: CloudComputerAppHostSuffixSchema.nullable().optional(),
  /**
   * The Home's recipe (its scripts and Compose files) for the account's current release: the
   * standalone installer and its SHA-256, pinned in the account's own release config.
   */
  recipe: z.strictObject({
    url: CloudComputerInstallerUrlSchema,
    sha256: CloudComputerInstallerSha256Schema,
  }),
});
export type CloudComputerReleaseFeedResponse = z.infer<
  typeof CloudComputerReleaseFeedResponseSchema
>;
export const cloudComputerReleaseFeedPath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${id}/release-feed`;

export const CloudComputerBootRequestSchema = z.strictObject({
  hostname: CloudComputerHostnameSchema,
  bootstrapToken: CloudComputerBootstrapTokenSchema,
});
export type CloudComputerBootRequest = z.infer<typeof CloudComputerBootRequestSchema>;
export const CloudComputerBootCompleteRequestSchema = CloudComputerBootRequestSchema.extend({
  identity: CloudComputerIdentitySchema,
});
export type CloudComputerBootCompleteRequest = z.infer<
  typeof CloudComputerBootCompleteRequestSchema
>;
export const CloudComputerBootCompleteResponseSchema = z.strictObject({
  completed: z.literal(true),
});
export const cloudComputerBootCompletePath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${id}/boot-complete`;

/**
 * What a managed Home needs to accept its Account-bound claim and to sign its
 * owner in with the Opensteer Account: which claim it is, and the OIDC client
 * the Account registered for its address. Optional so an older Account still
 * boots an older installer.
 */
export const CloudComputerManagedHomeSchema = z.strictObject({
  cloudComputerId: CloudComputerIdSchema,
  generation: CloudComputerGenerationSchema,
  oidc: z.strictObject({
    clientId: z.string().regex(/^occ_[0-9a-f-]{36}$/u),
    clientSecret: z.string().regex(/^ocs_[A-Za-z0-9_-]{43}$/u),
  }),
  /** Its agents run on the owner's own Linux computer, so this Home starts no Runner. */
  personalLinux: z.literal(true).optional(),
  /** This Home runs its own browser beside it, and has none at the hosted browser service. */
  ownBrowser: z.literal(true).optional(),
});
export type CloudComputerManagedHome = z.infer<typeof CloudComputerManagedHomeSchema>;

export const CloudComputerBootResponseSchema = z.strictObject({
  hostname: CloudComputerHostnameSchema,
  appHostSuffix: CloudComputerAppHostSuffixSchema.nullable().optional(),
  accountOrigin: httpsUrl.refine((value) => new URL(value).origin === value),
  portalOrigin: CloudComputerPortalOriginSchema.optional(),
  setupCodeDigest: CloudComputerInstallerSha256Schema,
  release: CloudComputerBootReleaseSchema,
  managedHome: CloudComputerManagedHomeSchema.optional(),
  restoreSnapshot: CloudComputerSnapshotSchema.optional(),
  /**
   * Set when this computer was bought to move the account's existing Opensteer onto it: it runs no
   * Home of its own and waits for a transfer (`cloudComputerTransferClaimPath`), then adopts it.
   */
  adoptsDeploymentId: DeploymentIdSchema.optional(),
  backup: z.strictObject({
    endpoint: httpsUrl.refine((value) => new URL(value).origin === value),
    bucket: z
      .string()
      .min(3)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/u),
    prefix: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/u),
    repository: z.string().startsWith("s3:https://").max(4096),
    accessKeyId: secret,
    secretAccessKey: secret,
    password: secret,
  }),
});
// A managed snapshot Home never receives a repository password. Its installer must
// understand this variant before the operator opens capacity. Keep the legacy wire intact.
export const CloudComputerSnapshotBootSchema = CloudComputerBootResponseSchema.omit({
  backup: true,
  restoreSnapshot: true,
}).extend({
  storage: z.literal("disk-snapshots"),
  managedHome: CloudComputerManagedHomeSchema,
});
export type CloudComputerBootResponse = z.infer<typeof CloudComputerBootResponseSchema>;
export type CloudComputerNegotiatedBoot =
  CloudComputerBootResponse | z.infer<typeof CloudComputerSnapshotBootSchema>;
export const cloudComputerBootPath = (id: CloudComputerId) => `/v1/cloud-computers/${id}/boot`;

export const CloudComputerPlanSchema = z.object({
  personalLinux: z.literal(true).optional(),
  /** On an offer: the computer sold now gets a browser. An earlier Account leaves it out. */
  browser: z.literal(true).optional(),
  name: z.string().trim().min(1).max(120),
  currency: z.string().regex(/^[a-z]{3}$/u),
  amountMinor: z.number().int().positive(),
  interval: z.enum(["day", "week", "month", "year"]).optional(),
});

/**
 * The public offer: what a Cloud Computer costs now, from the account service's own plan, for
 * the website to say before anyone signs in. Null while checkout isn't ready, when the site
 * says only that it is paid monthly. It names nothing about whoever asked.
 */
export const cloudComputerOfferPath = "/v1/cloud-computers/offer";
export const CloudComputerOfferResponseSchema = z.strictObject({
  plan: CloudComputerPlanSchema.nullable(),
});
export type CloudComputerOfferResponse = z.infer<typeof CloudComputerOfferResponseSchema>;

export const CloudComputerReasonCodeSchema = z.enum([
  "cloud-computer-already-exists",
  "account-opensteer-exists",
  "cloud-computer-no-capacity",
  "cloud-computer-sales-not-open",
  "cloud-computer-billing-problem",
  "cloud-computer-checkout-expired",
  "cloud-computer-checkout-complete",
  "cloud-computer-checkout-in-progress",
  "cloud-computer-checkout-unavailable",
  "cloud-computer-billing-web-only",
  "cloud-computer-delete-confirmation-required",
  "cloud-computer-not-found",
  "cloud-computer-deleted",
  "cloud-computer-owner-suspended",
  "cloud-computer-operator-suspended",
  "cloud-computer-deletion-pending",
  "cloud-computer-claim-failed",
  "cloud-computer-bootstrap-expired",
  "cloud-computer-provisioning-failed",
]);
export type CloudComputerReasonCode = z.infer<typeof CloudComputerReasonCodeSchema>;

export const CloudComputerRegionSchema = z.object({
  id: CloudComputerLocationSchema,
  label: z.string().trim().min(1).max(120),
});
export const CloudComputerEgressAddressSchema = z.union([z.ipv4(), z.ipv6()]);
export const CloudComputerPreparationStepSchema = z.object({
  id: z.enum(["payment", "machine", "opensteer", "claim"]),
  state: z.enum(["done", "current", "pending", "failed"]),
});
export type CloudComputerPreparationStep = z.infer<typeof CloudComputerPreparationStepSchema>;

// Only public keys cross the Account API. Comments and authorized_keys
// options are deliberately absent from the wire.
export const LinuxPublicKeySchema = z
  .string()
  .regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42}$/u);
const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u);
const bareHttpsOrigin = httpsUrl.refine((value) => new URL(value).origin === value);
const sshChallenge = z
  .string()
  .min(64)
  .max(256)
  .regex(/^[A-Za-z0-9_.-]+$/u);
// No Account session or private SSH material enters the proxy. A grant
// identifies an owner's approval. Only a signature can exercise it.
export const LinuxSshWakeRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("challenge"), grantId: z.uuid() }),
  z.strictObject({
    kind: z.literal("connect"),
    grantId: z.uuid(),
    challenge: sshChallenge,
    signature: z
      .string()
      .min(128)
      .max(512)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  }),
]);
export type LinuxSshWakeRequest = z.infer<typeof LinuxSshWakeRequestSchema>;
export const LinuxSshWakeResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("challenge"), challenge: sshChallenge }),
  z.strictObject({ state: z.enum(["starting", "ready"]) }),
]);
export type LinuxSshWakeResponse = z.infer<typeof LinuxSshWakeResponseSchema>;
export const LinuxWorkspaceChangeRequestSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  change: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("authorize"), publicKey: LinuxPublicKeySchema }),
    z.strictObject({ kind: z.literal("revoke"), fingerprint }),
    z.strictObject({
      kind: z.literal("ssh-wake"),
      fingerprint,
      enabled: z.boolean(),
      accessRevision: z.number().int().nonnegative(),
    }),
    z.strictObject({ kind: z.literal("start") }),
    z.strictObject({ kind: z.literal("stop") }),
    z.strictObject({ kind: z.literal("availability"), alwaysOn: z.boolean() }),
    z.strictObject({
      kind: z.literal("allow-workers"),
      accessRevision: z.number().int().nonnegative(),
      limit: z.number().int().min(1).max(64),
      durationHours: z.union([z.literal(1), z.literal(8), z.literal(24), z.null()]),
    }),
    z.strictObject({
      kind: z.literal("stop-worker"),
      accessRevision: z.number().int().nonnegative(),
      workerId: z.uuid(),
    }),
    z.strictObject({
      kind: z.literal("stop-workers"),
      accessRevision: z.number().int().nonnegative(),
    }),
    z.strictObject({ kind: z.literal("connect") }),
    // What the extra computers may cost a day.
    z.strictObject({ kind: z.literal("worker-day"), usd: z.number().int().min(1).max(1000) }),
    // The owner's leave for the two largest sizes. It changes no computer by itself.
    z.strictObject({ kind: z.literal("growth"), big: z.boolean() }),
    // Ends what runs there and starts Linux again in the size it wishes.
    z.strictObject({ kind: z.literal("resize") }),
    // Forgets that wish.
    z.strictObject({ kind: z.literal("keep-size") }),
  ]),
});
export type LinuxWorkspaceChangeRequest = z.infer<typeof LinuxWorkspaceChangeRequestSchema>;

// Only a broad observation may leave Linux, and beside "program" that program's plain name. No
// argument, path, terminal address, project, container identifier or task information.
export const LinuxProgramNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._+'-]{0,31}$/u);
export const LinuxIdleBlockerSchema = z.enum([
  "ssh",
  "program",
  "container",
  "keep-running",
  "opensteer",
  "unconfirmed",
]);

/** A size of the computer, and about what an hour awake costs in it. */
const linuxSize = z.object({
  memoryGiB: z.number().int().positive(),
  processors: z.number().int().positive(),
  usdPerHour: z.number().positive(),
});

/** One sandbox on a computer with a monthly plan. Never carries dollars. */
export const LinuxSandboxSchema = z.object({
  name: z.string().min(1).max(40),
  state: z.enum(["starting", "running", "resting", "paused", "ended", "lost"]),
  cpus: z.number().int().positive(),
  memoryGiB: z.number().int().positive(),
  purpose: z.string().max(100).optional(),
  since: z.iso.datetime().optional(),
  resumesAt: z.iso.datetime().optional(),
  filesUntil: z.iso.datetime().optional(),
});
export type LinuxSandbox = z.infer<typeof LinuxSandboxSchema>;

/** A size of the computer on a monthly plan, without hourly prices. */
const linuxPlanSize = z.object({
  memoryGiB: z.number().int().positive(),
  processors: z.number().int().positive(),
});

/** Included monthly-plan numbers and sandboxes. Absent for computers without a plan. */
export const LinuxPlanSchema = z.object({
  size: z
    .object({
      now: linuxPlanSize,
      next: linuxPlanSize.optional(),
    })
    .optional(),
  diskGb: z.number().int().positive().optional(),
  nextDiskGb: z.number().int().positive().optional(),
  /** Owner's IANA time zone (from the computer's Home), for server-rendered notices. */
  timeZone: portableTimeZone.optional(),
  sandbox: z.object({
    usedCpuSeconds: z.number().int().nonnegative(),
    included: z.number().int().nonnegative(),
    dailyIncluded: z.number().int().positive().optional(),
    resetsAt: z.iso.datetime(),
    pausedUntil: z.iso.datetime().optional(),
  }),
  alone: z.object({
    usedSeconds: z.number().int().nonnegative(),
    included: z.number().int().nonnegative(),
    resetsAt: z.iso.datetime(),
    awakeSeconds: z.number().int().nonnegative(),
  }),
  sandboxes: z.array(LinuxSandboxSchema).max(64).optional(),
});
export type LinuxPlan = z.infer<typeof LinuxPlanSchema>;

export const LinuxWorkspaceSchema = z.object({
  revision: z.number().int().nonnegative(),
  state: z.enum(["available", "starting", "running", "stopping", "stopped", "failed"]),
  alwaysOn: z.boolean(),
  /** Its owner can't keep it running, so apps offer no such switch. An earlier Account says nothing. */
  keepRunningOff: z.literal(true).optional().catch(undefined),
  /** This month's hours of running with nobody there are used up, until then. Nothing but its person and agents keeps it awake. */
  aloneUsedUpUntil: z.iso.datetime().optional().catch(undefined),
  /** Flat monthly plan usage, disk size and sandboxes. Absent when there is no plan. */
  plan: LinuxPlanSchema.optional().catch(undefined),
  autoWake: z.literal(true).optional(),
  /** On a failed start, the computer is off and the provider is retrying for capacity. */
  noMachine: z.literal(true).optional().catch(undefined),
  restartNeeded: z.literal(true).optional().catch(undefined),
  trafficNotice: z.string().min(1).optional().catch(undefined),
  trafficToday: z
    .object({
      gb: z.number().nonnegative(),
      limitGb: z.number().positive(),
      until: z.iso.datetime(),
      rest: z.enum(["person", "home", "project"]).optional(),
    })
    .optional()
    .catch(undefined),
  // It slept, and its memory is lost or cannot be woken: it starts without what was open.
  startsAnew: z.literal(true).optional(),
  sshDelayed: z.literal(true).optional(),
  connectionPendingUpdate: z.literal(true).optional(),
  keys: z.array(fingerprint).max(32),
  sshWake: z
    .object({
      origin: bareHttpsOrigin,
      revision: z.number().int().nonnegative(),
      grants: z.array(z.object({ fingerprint, id: z.uuid() })).max(32),
    })
    .optional(),
  device: z.enum(["available", "connecting", "online", "offline", "expired"]).optional(),
  idleMinutes: z.number().int().positive().optional(),
  // Earliest idle check while a recent guest report still applies. A new
  // task or missing heartbeat can keep Linux awake past this time.
  idleCheckAt: z.iso.datetime().optional(),
  // A recent observation can explain why the idle timer hasn't started.
  // Optional for existing Accounts and guests. Never authorizes a power change.
  idleBlocker: LinuxIdleBlockerSchema.optional(),
  // The last reported folder fault. Null means verified recovery, omission means unknown.
  sharedFolder: z
    .object({
      state: z.enum(["stopped", "down", "silent"]),
      since: z.iso.datetime({ precision: 3 }),
    })
    .nullable()
    .optional()
    .catch(undefined),
  // What that "program" is called, where the computer knows it. Display only.
  idleProgram: LinuxProgramNameSchema.optional().catch(undefined),
  /**
   * Its size now, the one it takes at its next stop, the largest it may wish, and the first
   * and the largest of those that need its owner's leave.
   */
  size: z
    .object({
      now: linuxSize,
      next: linuxSize.optional(),
      big: linuxSize.optional(),
      larger: linuxSize.optional(),
      largest: linuxSize.optional(),
      mayGrowBig: z.boolean(),
    })
    .optional()
    .catch(undefined),
  activeWorkers: z.number().int().nonnegative(),
  workerLimit: z.number().int().nonnegative(),
  // Only opaque IDs and status cross the wire.
  workers: z
    .array(
      z.object({
        id: z.uuid(),
        startedAt: z.iso.datetime(),
        state: z.enum(["starting", "running", "unavailable"]),
      }),
    )
    .max(64)
    .refine((workers) => workers.length === new Set(workers.map((worker) => worker.id)).size)
    .optional(),
  /** What the temporary computers have cost since midnight in the owner's time zone. */
  workersTodayUsd: z.number().nonnegative().optional(),
  /** No further extra computer starts once the day would cost more than about this. */
  workerDayUsd: z.number().int().positive().optional().catch(undefined),
  workerDayMostUsd: z.number().int().positive().optional().catch(undefined),
  // Owners can still revoke access when the provider ceiling drops to zero.
  workerAccess: z
    .object({
      revision: z.number().int().nonnegative(),
      limit: z.number().int().min(0).max(64),
      expiresAt: z.iso.datetime().optional(),
    })
    .optional(),
  ssh: z
    .object({
      address: z.ipv4(),
      port: z.number().int().min(1).max(65535),
      user: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u),
      hostKey: LinuxPublicKeySchema,
      fingerprint,
    })
    .optional(),
});
export type LinuxWorkspace = z.infer<typeof LinuxWorkspaceSchema>;
/** On the Account's answer to a wake, as `startsAnew` in its view of the computer. */
export const workspaceStartsAnewHeader = "x-opensteer-starts-anew";

const cloudComputerViewFields = {
  canResubscribe: z.literal(true).optional(),
  /** Given, and off only because Opensteer moved off it: its person can resume it. */
  canReturn: z.literal(true).optional(),
  /** An operator gave it: there is nothing to pay. */
  given: z.literal(true).optional(),
  personalLinux: z.literal(true).optional(),
  /** Its Home runs its own browser, which ends when Opensteer moves off it. */
  ownBrowser: z.literal(true).optional(),
  /** It gets no browser, now or later, so apps show nothing that waits for one. */
  noBrowser: z.literal(true).optional(),
  /** Given, and an Opensteer has run on it, also where `deploymentId` no longer says so. */
  ranBefore: z.literal(true).optional(),
  id: CloudComputerIdSchema,
  egress: z.enum(["pending", "assigned", "unavailable"]),
  deploymentId: DeploymentIdSchema.optional(),
  region: CloudComputerRegionSchema.optional(),
  /** Read by apps already installed. No Account sends it any more. */
  egressAddress: CloudComputerEgressAddressSchema.optional(),
  renewsAt: z.iso.datetime().optional(),
  /** A renewal failed. With a deadline, the computer can still be used until then. */
  renewalFailed: z.literal(true).optional(),
  billingGraceUntil: z.iso.datetime().optional(),
  lastBackupAt: z.iso.datetime().optional(),
  deletion: CloudComputerDeletionSchema.optional(),
  /** Bought to take over this Opensteer; it runs no Home until a transfer to it completes. */
  adoptsDeploymentId: DeploymentIdSchema.optional(),
  /** Suspended for billing: deleted on this date unless billing recovers first. */
  lapseDeletesAt: z.iso.datetime().optional(),
  /** Suspended because Opensteer moved off it: kept until `lapseDeletesAt`, in case it returns. */
  left: z.literal(true).optional(),
};
const cloudComputerReasonFields = {
  reason: z.string().min(1).max(1000),
  reasonCode: CloudComputerReasonCodeSchema.optional(),
};
export const CloudComputerViewSchema = z.discriminatedUnion("status", [
  z.object({
    ...cloudComputerViewFields,
    status: z.literal("preparing"),
    steps: z.array(CloudComputerPreparationStepSchema).optional(),
  }),
  z.object({
    ...cloudComputerViewFields,
    status: z.literal("waiting-for-opensteer"),
    adoptsDeploymentId: DeploymentIdSchema,
  }),
  z.object({
    ...cloudComputerViewFields,
    status: z.literal("ready"),
    address: httpsUrl,
    /** Its Home was heard before and isn't now. Apps that can't read this judge it by its route. */
    silent: z.literal(true).optional(),
    workspace: LinuxWorkspaceSchema.optional(),
  }),
  z.object({
    ...cloudComputerViewFields,
    ...cloudComputerReasonFields,
    status: z.literal("needs_attention"),
  }),
  z.object({
    ...cloudComputerViewFields,
    ...cloudComputerReasonFields,
    status: z.literal("suspended"),
  }),
  z.object({ ...cloudComputerViewFields, status: z.literal("deleted") }),
]);
export type CloudComputerView = z.infer<typeof CloudComputerViewSchema>;

export const CloudComputerListResponseSchema = z.object({
  computers: z.array(CloudComputerViewSchema),
  /** The plan a Cloud Computer is on: what its status page shows. */
  plan: CloudComputerPlanSchema,
  /**
   * What checkout sells this person now: null until the payment provider has confirmed it, and
   * while only invited people can buy and this one is not. A client shows a price for buying only from this; an older
   * account service leaves it out, and then nothing is offered for sale.
   */
  offer: CloudComputerPlanSchema.nullable().optional(),
});
export type CloudComputerListResponse = z.infer<typeof CloudComputerListResponseSchema>;

export const CloudComputerCheckoutRequestSchema = z.strictObject({
  requestId: z.uuid(),
  timeZone: CloudComputerTimeZoneSchema.optional(),
  personalLinux: z.literal(true).optional(),
});
export type CloudComputerCheckoutRequest = z.infer<typeof CloudComputerCheckoutRequestSchema>;
export const CloudComputerBillingUrlResponseSchema = z.object({ url: httpsUrl });
export type CloudComputerBillingUrlResponse = z.infer<typeof CloudComputerBillingUrlResponseSchema>;
export const CloudComputerDeleteRequestSchema = z.strictObject({
  confirmation: z.templateLiteral(["DELETE:", CloudComputerIdSchema]),
});
export type CloudComputerDeleteRequest = z.infer<typeof CloudComputerDeleteRequestSchema>;
export const cloudComputerDeleteConfirmation = (id: CloudComputerId) => `DELETE:${id}` as const;

export const accountCloudComputersPath = "/v1/account/cloud-computers";
export const accountCloudComputerCheckoutPath = `${accountCloudComputersPath}/checkout`;
export const accountCloudComputerBillingPortalPath = `${accountCloudComputersPath}/billing-portal`;
export const accountCloudComputerPath = (id: CloudComputerId) =>
  `${accountCloudComputersPath}/${id}`;
export const cloudComputerStripeWebhookPath = "/v1/cloud-computers/stripe-webhook";

export const accountCloudComputerWorkspacePath = (id: CloudComputerId) =>
  `${accountCloudComputerPath(id)}/workspace`;
export const linuxSshWakePath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${id}/workspace/ssh-wake`;
export const accountCloudComputerSuspendPath = (id: CloudComputerId) =>
  `${accountCloudComputerPath(id)}/suspend`;
export const accountCloudComputerResumePath = (id: CloudComputerId) =>
  `${accountCloudComputerPath(id)}/resume`;

const base64Url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

/** The exact Home a claim is for: what the Account pinned when the Home reported ready. */
export const ManagedHomeClaimAuthoritySchema = z.strictObject({
  canonicalOrigin: bareHttpsOrigin,
  deploymentId: DeploymentIdSchema,
  hostKeyFingerprint: HostKeyFingerprintSchema,
});
export type ManagedHomeClaimAuthority = z.infer<typeof ManagedHomeClaimAuthoritySchema>;

// The Account issues a temporary permit after the owner explicitly asks to
// link Linux. The Home exchanges it for its usual one-use Runner enrollment.
// Neither proof nor enrollment token belongs in any Account view.
// A Home advertises support on its authenticated health report. Old Accounts
// ignore this optional header and old Homes keep the SSH-only experience.
export const managedWorkspaceHeader = "x-opensteer-workspace-version";
export const managedWorkspaceEnrollmentPath = "/v1/managed-home/workspace";
export const managedWorkspaceCheckPath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${id}/workspace/check`;
/** A read only. In particular this path must never fall back to a wake at an older Account. */
export const managedWorkspaceStatusPath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${id}/workspace/status`;
export const workspacePowerHeader = "x-opensteer-workspace-power";
/** Confirmed daily traffic pause, on a status read or an unavailable wake. */
export const workspaceTrafficRestHeader = "x-opensteer-workspace-traffic-rest-until";
export const managedWorkspaceWakePath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${id}/workspace/wake`;
export const WorkspaceWakeSchema = z.strictObject({
  authority: z.strictObject(ManagedHomeClaimAuthoritySchema.shape),
  generation: CloudComputerGenerationSchema,
  // The ID of the original owner-approved enrollment, never an arbitrary VM address.
  requestId: z.uuid(),
});
export type WorkspaceWake = z.infer<typeof WorkspaceWakeSchema>;
const machineNumber = z.string().regex(/^[1-9][0-9]{0,19}$/u);
/** Which machine the computer runs on now. It names no enrollment. */
export const managedWorkspaceMachinePath = (id: CloudComputerId) =>
  `/v1/cloud-computers/${id}/workspace/machine`;
export const WorkspaceMachineQuestionSchema = z.strictObject({
  authority: z.strictObject(ManagedHomeClaimAuthoritySchema.shape),
  generation: CloudComputerGenerationSchema,
  /**
   * How it went when the Home asked a Runner on its open line, once for each new line. Only for an
   * Account that has said `watch`. An earlier one refuses it.
   */
  watched: z
    .strictObject({ machine: machineNumber, result: z.enum(["right", "wrong", "none"]) })
    .optional(),
});
export type WorkspaceMachineQuestion = z.infer<typeof WorkspaceMachineQuestionSchema>;
export const WorkspaceMachineSchema = z.object({
  /** The maker's number of it. Null while it is being replaced. */
  machine: machineNumber.nullable(),
  /** The public key of its security chip, PEM. Null until it is known. */
  key: z.string().min(1).max(1_000).nullable(),
  /** Whether the Runner there can have the chip sign. Null until the machine has said so itself. */
  runnerSigns: z.boolean().nullable(),
  /** The Runner there could have the chip sign: ask it on its open line. Nothing depends on it yet. */
  watch: z.literal(true).optional(),
});
export type WorkspaceMachine = z.infer<typeof WorkspaceMachineSchema>;
export const WorkspacePermitSchema = z.strictObject({ requestId: z.uuid(), proof: base64Url43 });
export type WorkspacePermit = z.infer<typeof WorkspacePermitSchema>;
export const WorkspacePermitCheckSchema = z.strictObject({
  // Preserve the standalone claim authority as an independent wire document.
  authority: z.strictObject(ManagedHomeClaimAuthoritySchema.shape),
  generation: CloudComputerGenerationSchema,
  permit: WorkspacePermitSchema,
});
export type WorkspacePermitCheck = z.infer<typeof WorkspacePermitCheckSchema>;
export const WorkspacePermitReceiptSchema = z.strictObject({
  personalLinux: z.literal(true).optional(),
  requestId: z.uuid(),
  subject: ControlPlaneAccountIdSchema,
});

const ManagedHomeClaimTargetSchema = z.strictObject({
  cloudComputerId: CloudComputerIdSchema,
  generation: CloudComputerGenerationSchema,
});

/**
 * Account-signed (EdDSA, the Account's JWKS) statement of who owns this Home.
 * It names the owner subject, binds the Home's identity, canonical origin and
 * claim generation, and pins the link credential that travels beside it.
 */
export const ManagedHomeClaimClaimsSchema = z
  .strictObject({
    tokenUse: z.literal("opensteer-managed-home-claim"),
    iss: bareHttpsOrigin,
    aud: bareHttpsOrigin,
    sub: ControlPlaneAccountIdSchema,
    iat: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    exp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    jti: prefixedIdSchema("mhc"),
    // The installation that answered the discovery this claim was built from.
    authority: ManagedHomeClaimAuthoritySchema.extend({ hostInstanceId: HostInstanceIdSchema }),
    claim: ManagedHomeClaimTargetSchema,
    owner: z.strictObject({
      email: z.email().max(320),
      displayName: z.string().trim().min(1).max(120),
      emailVerified: z.literal(true),
    }),
    link: z.strictObject({ generation: base64Url43, hostCredentialSha256: base64Url43 }),
  })
  .superRefine((claims, context) => {
    if (claims.exp <= claims.iat || claims.exp - claims.iat > 5 * 60) {
      context.addIssue({
        code: "custom",
        message: "A managed Home claim may live for at most five minutes",
        path: ["exp"],
      });
    }
    if (claims.aud !== claims.authority.canonicalOrigin) {
      context.addIssue({
        code: "custom",
        message: "A managed Home claim's audience is the Home's canonical origin",
        path: ["aud"],
      });
    }
  });
export type ManagedHomeClaimClaims = z.infer<typeof ManagedHomeClaimClaimsSchema>;

export const ManagedHomeClaimRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  setupCode: z.string().min(32).max(4096),
  assertion: z
    .string()
    .min(64)
    .max(16_384)
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u),
  hostCredential: z.string().regex(/^osc_[A-Za-z0-9_-]{43}$/u),
});
export type ManagedHomeClaimRequest = z.infer<typeof ManagedHomeClaimRequestSchema>;

export const ManagedHomeClaimReceiptDocumentSchema = z.strictObject({
  purpose: z.literal("opensteer-managed-home-claim-receipt"),
  documentVersion: z.literal(1),
  account: z.strictObject({ issuer: bareHttpsOrigin, subject: ControlPlaneAccountIdSchema }),
  authority: ManagedHomeClaimAuthoritySchema.extend({ hostInstanceId: HostInstanceIdSchema }),
  claim: ManagedHomeClaimTargetSchema,
  linkGeneration: base64Url43,
  /** The digest of the Account link credential the Home committed with this claim. */
  hostCredentialSha256: base64Url43,
  claimedAt: z.iso.datetime({ offset: true }),
});
export type ManagedHomeClaimReceiptDocument = z.infer<typeof ManagedHomeClaimReceiptDocumentSchema>;

/** Signed by the Home's own Host key, so Account can trust it read back from the Home. */
export const ManagedHomeClaimReceiptSchema = z.strictObject({
  document: ManagedHomeClaimReceiptDocumentSchema,
  publicKey: z.strictObject({
    algorithm: z.literal("Ed25519"),
    spki: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
  }),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
});
export type ManagedHomeClaimReceipt = z.infer<typeof ManagedHomeClaimReceiptSchema>;

/**
 * A booted Home asks its Account whom it belongs to, with its own client credentials and its signed
 * discovery, and answers with its receipt. It always dials out: nothing has to reach it.
 */
export const cloudComputerClaimPath = (id: CloudComputerId) => `/v1/cloud-computers/${id}/claim`;
export const cloudComputerClaimReceiptPath = (id: CloudComputerId) =>
  `${cloudComputerClaimPath(id)}/receipt`;
export const CloudComputerClaimRequestSchema = z.strictObject({
  authorityEnvelope: HostDiscoveryEnvelopeSchema,
});
export const CloudComputerClaimResponseSchema = z.strictObject({
  /** Null once the Account has the Home's receipt: nothing is left to do. */
  claim: ManagedHomeClaimRequestSchema.nullable(),
});
export const CloudComputerClaimReceiptRequestSchema = z.strictObject({
  authorityEnvelope: HostDiscoveryEnvelopeSchema,
  receipt: ManagedHomeClaimReceiptSchema,
});
export const CloudComputerClaimReceiptResponseSchema = z.strictObject({
  recorded: z.literal(true),
});

/** Exact bytes the Home signs, in a fixed field order every runtime agrees on. */
export function managedHomeClaimReceiptSigningBytes(
  documentInput: ManagedHomeClaimReceiptDocument,
): Uint8Array {
  const document = ManagedHomeClaimReceiptDocumentSchema.parse(documentInput);
  return new TextEncoder().encode(
    `opensteer-managed-home-claim-receipt-v1\0${JSON.stringify({
      account: { issuer: document.account.issuer, subject: document.account.subject },
      authority: {
        canonicalOrigin: document.authority.canonicalOrigin,
        deploymentId: document.authority.deploymentId,
        hostInstanceId: document.authority.hostInstanceId,
        hostKeyFingerprint: document.authority.hostKeyFingerprint,
      },
      claim: {
        cloudComputerId: document.claim.cloudComputerId,
        generation: document.claim.generation,
      },
      claimedAt: document.claimedAt,
      documentVersion: document.documentVersion,
      hostCredentialSha256: document.hostCredentialSha256,
      linkGeneration: document.linkGeneration,
      purpose: document.purpose,
    })}`,
  );
}
