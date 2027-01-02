import type { ColumnType, Generated } from "kysely";
import type {
  CloudComputerDesired,
  CloudComputerId,
  CloudComputerProviderWrite,
  CloudComputerReport,
  GoogleComputeDiskRef,
  GoogleComputeServerRef,
  ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import type { NullableTimestamp, Timestamp } from "../database/schema.js";
import type { CloudComputerConfig } from "./config.js";

export type BillingStatus =
  "active" | "payment_failed" | "past_due" | "unpaid" | "canceled" | "inactive";

export interface CloudComputerTable {
  /** Holds the cloud browser of somebody without a computer; see browser-only.ts. */
  browserOnly: Generated<boolean>;
  accountStopped: Generated<boolean>;
  accessChange: Generated<"cut" | "resume" | null>;
  personalLinux: Generated<boolean>;
  /**
   * It runs its own browser beside its Home, and has none at the browser service. Said once, with its
   * first boot answer, and never taken back: the person's sign-ins are in it.
   */
  ownBrowser: Generated<boolean>;
  /**
   * Given in the preview: it has the browser beside its Home or none, and never one at the browser
   * service. Said when it is made, and never taken back.
   */
  noHostedBrowser: Generated<boolean>;
  timeZone: Generated<string | null>;
  workspaceAllocated: Generated<boolean>;
  diskSnapshots: Generated<boolean>;
  id: CloudComputerId;
  accountId: ControlPlaneAccountId | null;
  generation: number;
  state: CloudComputerDesired["state"];
  hostname: string;
  region: string;
  serverType: string;
  release: ColumnType<CloudComputerConfig["release"], string, string>;
  setupCodeDigest: string | null;
  sealedSetupCode: string | null;
  bootstrapDigest: string | null;
  sealedBootstrapToken: string | null;
  bootstrapExpiresAt: NullableTimestamp;
  backupKeyProject: Generated<string | null>;
  backupKeyVersion: Generated<number | null>;
  bootstrapReceipt: ColumnType<unknown, string | null, string | null>;
  bootstrapReceiptAt: NullableTimestamp;
  oidcClientId: string | null;
  sealedOidcClientSecret: string | null;
  sealedHostCredential: string | null;
  claimError: string | null;
  readinessStartedAt: Timestamp;
  /** An accepted start request, independent of the clock for an outage. */
  startRequestedAt: Generated<Date | null>;
  phase: CloudComputerReport["phase"];
  providerServerId: string | null;
  providerServerRef: Generated<GoogleComputeServerRef | null>;
  bootDiskRef: Generated<GoogleComputeDiskRef | null>;
  ipv4: string | null;
  ipv6: string | null;
  deploymentId: string | null;
  /** The account's Opensteer this computer was bought to take over; set until a move completes. */
  adoptDeploymentId: Generated<string | null>;
  /** When billing stopped being active; a lapse kept 30 days is deleted. */
  billingLapsedAt: Generated<Date | null>;
  /** A renewal failed. Access remains active until Stripe still reports it overdue at this point. */
  billingGraceUntil: Generated<Date | null>;
  /** Keep the failed invoice even when Stripe creates a later draft. */
  billingGraceInvoice: Generated<string | null>;
  /** Paid service on a subscription Stripe already ended. */
  billingPaidUntil: Generated<Date | null>;
  /** Identifies the notice even if payment reached us just before the form did. */
  billingLastGraceUntil: Generated<Date | null>;
  billingRecoveredAt: Generated<Date | null>;
  /** A confirmed request survives a lost Stripe response. */
  billingCancelRequested: Generated<boolean>;
  /** Committed before ending an overdue renewal at Stripe. */
  billingEnding: Generated<boolean>;
  /** Stripe ended collection before our grace deadline. */
  billingEndedEarly: Generated<boolean>;
  /** When its Opensteer moved to another computer: kept from then on as a lapsed one is. */
  leftAt: NullableTimestamp;
  /** When an operator took a given one back: its person can't turn it on again, only `give` can. */
  takenBackAt: NullableTimestamp;
  hostKeyFingerprint: string | null;
  lastError: CloudComputerReport["lastError"];
  operatorSuspension: string | null;
  /** How many cloud browsers the computer may have, its main one included. */
  browserLimit: Generated<number>;
  ownerSuspended: Generated<boolean>;
  stripeCheckoutId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  stripePriceId: string;
  billingCurrency: string;
  billingStatus: BillingStatus;
  renewsAt: Generated<Date | null>;
  revision: Generated<number>;
  everReady: Generated<boolean>;
  generationReady: Generated<boolean>;
  /** When it last became ready; see `report`. A computer with none has never been ready. */
  readyAt: Generated<Date | null>;
  /** When the current outage began; null while it is ready. See `report` and `watch`. */
  downAt: Generated<Date | null>;
  /** When the current run of outages began, kept across short ready spells. See `watch`. */
  unstableSince: Generated<Date | null>;
  /** When it last left active (a Suspend, billing that stopped); null while active. */
  inactiveSince: Generated<Date | null>;
  createAttempted: Generated<boolean>;
  bootCompletedAt: NullableTimestamp;
  completedBootDigest: string | null;
  previousProviderServerId: string | null;
  previousProviderServerRef: Generated<GoogleComputeServerRef | null>;
  restoreSnapshot: string | null;
  deletionRequestedAt: NullableTimestamp;
  /** Set once the billing pass settled this computer's deletion with Stripe; see `reconcileBilling`. */
  billingSettledAt: Generated<Date | null>;
  /** Set when cancelling this deleted computer's subscription first failed; see `#settleDeletion`. */
  cancelFailedAt: Generated<Date | null>;
  vmDestroyedAt: Generated<Date | null>;
  backupsUnreadableAt: Generated<Date | null>;
  backupObjectsRemovedAt: Generated<Date | null>;
  backupCleanupAttemptedAt: Generated<Date | null>;
  ownerAccessAt: Generated<Date | null>;
  pendingProviderWrites: ColumnType<CloudComputerProviderWrite[], string | undefined, string>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  reportedAt: NullableTimestamp;
  deletedAt: NullableTimestamp;
  tombstonedAt: NullableTimestamp;
}

/** The latest health report a Cloud Computer sent; see health-migration.ts. */
export interface CloudComputerHealthTable {
  computerId: CloudComputerId;
  workspaceGeneration: Generated<number | null>;
  receivedAt: Timestamp;
  report: ColumnType<import("@opensteer/protocol/problems").HomeHealthReport, string, string>;
}

/** Releases of the public list this Account looked at; see home-releases.ts. */
export interface HomeReleaseTable {
  /** Last update alarm by computer for this build, kept out of the release itself. */
  updateAlarms: ColumnType<Record<string, string>, string | undefined, string>;
  version: string;
  /** Null for one that is held or refused before it was ever named. */
  release: ColumnType<unknown, string | null, string | null>;
  sourceSha: string | null;
  state: "named" | "held" | "refused";
  /** Why nobody is given it. */
  why: string | null;
  lookedAt: Timestamp;
  namedAt: Timestamp | null;
}

export interface CloudComputerCheckoutTable {
  copyAhead: Generated<boolean>;
  personalLinux: Generated<boolean>;
  timeZone: Generated<string | null>;
  diskSnapshots: Generated<boolean>;
  accountId: ControlPlaneAccountId;
  requestId: string;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  lastStripeAttemptAt: NullableTimestamp;
  targetComputerId: CloudComputerId | null;
  adoptDeploymentId: Generated<string | null>;
  paidAt: Generated<Date | null>;
  /** Once a refund starts, retry it even if the computer can be used again. */
  refundRequested: Generated<boolean>;
  returnUrl: Generated<string | null>;
  stripeSessionId: string | null;
  url: string | null;
  stripePriceId: string;
  currency: string;
  status: "open" | "completed" | "expired" | "refunded";
}

export interface CloudComputerEgressEndpointTable {
  country: Generated<string | null>;
  id: string;
  url: string | null;
  username: string | null;
  sealedUsername: Generated<string | null>;
  sealedPassword: string;
  publicAddress: Generated<string | null>;
  retired: Generated<boolean>;
  needsRotation: Generated<boolean>;
  computerId: CloudComputerId | null;
}

export interface CloudComputerStripeEventTable {
  id: string;
  type: string;
  receivedAt: Timestamp;
  deferredCheckout: ColumnType<unknown, string | null | undefined, string | null>;
}

export interface CloudComputerBackupTargetTable {
  id: string;
  endpoint: string;
  bucket: string;
  prefix: string;
  principalFingerprint: string;
  region: Generated<string>;
  sealedCredentials: string;
  computerId: CloudComputerId | null;
  checkoutKey: string | null;
  purgeComputerId: Generated<CloudComputerId | null>;
  needsRotation: Generated<boolean>;
}

export interface CloudComputerBackupNamespaceTable {
  endpoint: string;
  bucket: string;
  prefix: string;
  principalFingerprint: string;
}

export interface ExitDeviceTable {
  browser: string;
  deviceId: string;
  revision: number;
  registration: string;
  publicKey: string | null;
  state: "pending" | "enabled" | "removing" | "removed";
  seenAt: Generated<Date | null>;
  up: Generated<boolean>;
}
export interface CloudBrowserTable {
  /** The last order given to an issue or a stop; the browser service keeps to it. */
  operationNumber: Generated<string>;
  fleetAcknowledgedVersion: Generated<number | null>;
  claimId: Generated<string | null>;
  claimUntil: Generated<Date | null>;
  browser: string;
  allocation: string;
  computerId: CloudComputerId;
  deploymentId: string;
  /** The one a Home means when it names none. */
  main: Generated<boolean>;
  /** The person's word for its profile. The Home and their own apps keep it here. */
  name: Generated<string | null>;
  /** What whoever asked for a further browser called the request: a repeat makes nothing twice. */
  requestKey: Generated<string | null>;
  createdAt: Generated<Date>;
  state: "first" | "open" | "closing" | "closed";
  endpointId: Generated<string | null>;
  country: Generated<string | null>;
  exitVersion: Generated<number>;
  exitDeviceId: Generated<string | null>;
  exitRevision: Generated<number | null>;
  appliedVersion: Generated<number | null>;
  exitChange: Generated<{
    binding: import("./cloud-browser.js").BrowserExit;
    ifVersion: number;
    acceptedVersion?: number;
    conflict?: true;
    previousDeviceId?: string;
  } | null>;
  startAttempted: Generated<boolean>;
  closeDueAt: Generated<Date | null>;
  closedAt: Generated<Date | null>;
  closeMs: Generated<number | null>;
  /** The last word to the browser service: stopped for good, or going on. See `CloudBrowsers.hold`. */
  stopped: Generated<boolean>;
  stopOrder: Generated<string | null>;
  stopAskedAt: Generated<Date | null>;
  stopDueAt: Generated<Date | null>;
  /** How long it took until no machine ran it any more; null until then. */
  handedBackMs: Generated<string | null>;
}
export interface AccountSignOutTable {
  accountId: ControlPlaneAccountId;
  /** When the person last signed out everywhere. */
  at: Date;
}
export interface CloudBrowserSignInTable {
  browser: string;
  who: string;
  /** Null for an app that signed in before its Opensteer moved here: its Home vouches for it. */
  grantId: string | null;
  expiresAt: Date;
  revokedAt: Generated<Date | null>;
  endDueAt: Generated<Date | null>;
  endOrder: Generated<string | null>;
  resumeAfterEnd: Generated<boolean>;
}
