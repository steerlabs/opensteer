import { FleetEgress } from "./fleet-egress.js";
import type { WorkspaceProvider } from "./workspace-provider.js";
import type {
  LinuxSshWakeRequest,
  LinuxWorkspaceChangeRequest,
  WorkspacePermitCheck,
  WorkspaceWake,
} from "@opensteer/control-plane-protocol";
import { keepsLease } from "../main-computer/lease.js";
import { cancelAndRefundCheckout } from "./checkout-compensation.js";
import {
  CloudComputerCancelledLate,
  CloudComputerDeletionUnsettled,
  type CloudComputerDeletionStep,
} from "./billing-error.js";
import { freeBackupTargets, freeComputerSlots, lockSnapshotCapacity } from "./backup-capacity.js";
import { cloudComputerSetupFailure } from "../server/events.js";
import {
  problemTable,
  type CloudComputerSetupFailure,
  type HomeHealthReport,
  type ProblemCode,
} from "@opensteer/protocol/problems";
import { deletionView } from "./deletion-view.js";
import { SecretManagerBackupKeyVault, type BackupKeyVault } from "./backup-vault.js";
import { purgeBackupObjects, type BackupPurgeStep } from "./backup-purge.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  hostOidcCallbackPath,
  cloudComputerAdoptionCancelledError,
  cloudComputerAdoptionReplacedError,
  cloudComputerOpensteerStaysError,
  cloudComputerSetupIssue,
  cloudWords,
  type CloudComputerTransferNotHoldingRequest,
  type ManagedHomeClaimReceipt,
  CloudComputerBootReleaseSchema,
  type CloudComputerSharedReadiness,
  CloudComputerBrowserPoolNetworkSchema,
  cloudComputerReadinessDeadline,
  CloudComputerBootResponseSchema,
  CloudComputerDesiredSchema,
  CloudComputerTimeZoneSchema,
  LinuxWorkspaceSchema,
  CloudComputerManagedHomeSchema,
  CloudComputerEgressAddressSchema,
  type CloudComputerPreparationStep,
  CloudComputerIdSchema,
  type BrowserPoolHostBootCompleteRequest,
  type BrowserPoolHostBootRequest,
  type BrowserPoolHostCheck,
  type BrowserPoolHostId,
  type BrowserPoolHostReplaceUnreadyRequest,
  type BrowserPoolHostReport,
  type BrowserPoolSlotBumpTermRequest,
  type BrowserPoolSlotCheck,
  type BrowserPoolSlotId,
  type BrowserPoolSlotReport,
  type CloudComputerBootCompleteRequest,
  type CloudComputerCheck,
  type CloudComputerBootRequest,
  type CloudComputerNegotiatedBoot,
  type CloudComputerDesired,
  type CloudComputerId,
  accountOpensteerCapacity,
  type CloudComputerReport,
  type CloudComputerView,
  type ManagedBrowserPoolRegistrationRequest,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import { TransferTargetSchema } from "@opensteer/control-plane-protocol/main-computer";
import { BrowserPoolStore } from "./pool-store.js";
import {
  egressEndpointInvalidReason,
  normalizeEgressEndpoint,
  validateEgressCredential,
  validateEgressUpstreamUrl,
} from "./egress-validation.js";
import { digestSecret, equalSecretDigests } from "@opensteer/shared/secretDigest";
import { z } from "zod";
import { DeploymentIdSchema, HostKeyFingerprintSchema, type DeploymentId } from "@opensteer/core";
import type { HostDiscoveryEnvelope } from "@opensteer/deployment-authority";
import {
  sql,
  type ExpressionBuilder,
  type Kysely,
  type Selectable,
  type Transaction,
  type Updateable,
} from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import type { CloudComputerSecretCipher } from "./secret-cipher.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  accountOpensteerSlots,
  lockAccountDeploymentCapacity,
} from "../account/account-deployment-capacity.js";
import {
  createHostCredential,
  createOAuthClientSecret,
  hashCredential,
} from "../auth/credentials.js";
import { cloudComputerRegion, type CloudComputerConfig } from "./config.js";
import { connectHostname } from "../account/connect-lifecycle.js";
import {
  billingStatus,
  matchesPrice,
  StripePaidCheckoutSchema,
  subscriptionRenewal,
  type StripeBilling,
  type StripeEvent,
} from "./stripe.js";
import type {
  BillingStatus,
  CloudComputerEgressEndpointTable,
  CloudComputerTable,
} from "./tables.js";

type Database = Kysely<ControlPlaneDatabaseSchema>;
type TransactionDb = Transaction<ControlPlaneDatabaseSchema>;
type Computer = Selectable<CloudComputerTable>;
type Mutation =
  "suspend" | "resume" | "delete" | "operator-suspend" | "operator-unsuspend" | "reissue";
const bootstrapLifetimeMs = 20 * 60_000;
const checkoutLifetimeMs = 2 * 60 * 60_000;
const checkoutCreationWindowMs = 31 * 60_000;
const paidFulfillmentDeadlineMs = 15 * 60_000;
/** A deleted Cloud Computer still unsettled with Stripe this long after its request is reported. */
const unsettledDeletionMs = 60 * 60_000;
const emptyDigest = "0".repeat(64);
const claimLeaseMs = 2 * 60_000;
const providerWriteGraceMs = 3 * 60_000;
const dispatchedWriteGraceMs = 15 * 60_000;
/** A pool with fewer free entries than this is about to stop checkout or browsing. */
const lowPoolEntries = 2;
/** How long a computer that was ready before must be down now before it counts as an outage. */
const minimumOutageMs = 2 * 60_000;
/** A ready Cloud Computer reports every 15 minutes; an hour without one is missing. */
const reportMissingMs = 60 * 60_000;

/** One thing the watch found wrong; each is logged as its own stable event. */
export type CloudComputerFinding =
  | {
      readonly event: "account.cloud_computer.not_ready";
      readonly computerId: CloudComputerId;
      readonly phase: "provisioning" | "booting" | "claiming" | "failed";
      readonly minutes: number;
      readonly code?: CloudComputerSetupFailure;
    }
  | {
      readonly event: "account.cloud_computer.report_missing";
      readonly computerId: CloudComputerId;
      readonly minutes: number;
    }
  | {
      readonly event: "account.cloud_computer.unstable";
      readonly computerId: CloudComputerId;
      readonly minutes: number;
    }
  | {
      readonly event: "account.pool.low";
      readonly pool: "backup" | "egress" | "computer";
      readonly free: number;
    };

/** One ready Home the Account is about to claim, as it was when the attempt began. */
export interface CloudComputerClaimJob {
  readonly id: CloudComputerId;
  readonly generation: number;
  readonly accountId: ControlPlaneAccountId;
  readonly hostname: string;
  readonly deploymentId: string;
  readonly hostKeyFingerprint: string;
  readonly attempt: number;
  /** The desired-state revision the attempt was leased at; any change supersedes it. */
  readonly revision: number;
  readonly readinessStartedAt: Date;
}

/** Raised when the row moved on (deleted, reissued, claimed) while an attempt ran. */
export class CloudComputerClaimSupersededError extends Error {}

interface StoreOptions {
  readonly workspaces?: WorkspaceProvider;
  readonly config: CloudComputerConfig;
  readonly accountOrigin: URL;
  /** The account's portal, which every Home it boots links to; sent only when it is HTTPS. */
  readonly portalOrigin?: URL;
  readonly cipher: CloudComputerSecretCipher;
  readonly stripe: StripeBilling;
  readonly now?: () => Date;
  readonly backupKeyVault?: BackupKeyVault;
  readonly purgeBackupStep?: BackupPurgeStep;
  readonly onBillingAttention?: (message: string) => void;
  /** Where Stripe's checkout and billing pages send the person back. */
  readonly returnUrl?: URL;
  /**
   * The managed Connect domain: a ready Cloud Computer's address is its Opensteer's stable
   * Connect address there, never the VM's own hostname (which only its boot, claim and hosted
   * Apps use). Absent only in tests that never show an address.
   */
  readonly connectDomain?: string;
}

export class CloudComputerStore {
  readonly fleetEgress: FleetEgress;
  readonly #db: Database;
  readonly #options: StoreOptions;
  readonly #now: () => Date;
  readonly #pool: BrowserPoolStore;
  #offerValid = false;
  #newPlacements = false;
  #nextWorkspaceWarningAt = 0;

  constructor(database: Database, options: StoreOptions) {
    this.#db = database;
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.fleetEgress = new FleetEgress(database, options.cipher);
    this.#pool = new BrowserPoolStore({
      db: database,
      config: options.config,
      cipher: options.cipher,
      now: this.#now,
      assignEgress: (tx, computerId) => this.#assignEgress(tx, computerId),
      egressCredentials: (endpoint) => this.#egressCredentials(endpoint),
    });
  }

  /** The not-ready limit: also the ready stretch that closes a run of outages. */
  get #stableMs() {
    return this.#options.config.notReadyAfterMinutes * 60_000;
  }

  get plan() {
    const { plan, interval, personalLinux } = this.#options.config;
    return { ...plan, interval, ...(personalLinux ? { personalLinux } : {}) };
  }

  /** The plan a checkout would sell now, or null while Stripe hasn't confirmed the offer. */
  get offer() {
    return this.#offerValid && this.#newPlacements ? this.plan : null;
  }

  #vault(project = this.#options.config.backupKeyProject): BackupKeyVault {
    if (this.#options.backupKeyVault) return this.#options.backupKeyVault;
    if (!project)
      throw new ControlPlaneError(
        "unavailable",
        "Cloud Computer backup key storage is unavailable",
      );
    return new SecretManagerBackupKeyVault(project);
  }

  async #servingSharedHome() {
    const { domain, appsDomain, release } = this.#options.config;
    const profile: CloudComputerSharedReadiness = {
      domain,
      appsDomain: appsDomain ?? null,
      release: { version: release.version, images: release.images },
    };
    const now = this.#now();
    const observed = await sql`select 1 from cloud_computer_provisioner_lease
      where singleton and expires_at > ${now} and pool_network is not null
        and shared_ready_until > ${now} and shared_profile = ${JSON.stringify(profile)}::jsonb`.execute(
      this.#db,
    );
    return observed.rows.length === 1;
  }

  async #canPlacePersonalComputer() {
    const { snapshotCapacity, personalLinux } = this.#options.config;
    if (!personalLinux) return true;
    const provider = this.#options.workspaces;
    if (
      !snapshotCapacity ||
      !provider?.setupPersonalLinux ||
      !provider.verifyPermit ||
      !provider.wake ||
      !(await provider.checkPersonalLinuxCapacity?.(snapshotCapacity)) ||
      !(await this.#servingSharedHome())
    ) {
      return false;
    }
    return true;
  }

  async checkOffer(): Promise<void> {
    try {
      // Snapshot-backed Homes never issue a repository encryption key.
      if (this.#options.config.snapshotCapacity === undefined) this.#vault();
      await this.#options.stripe.validateOffer(this.#options.config.stripePriceId, this.plan);
      await this.#options.stripe.validatePortal(this.#options.config.stripePortalConfigurationId);
      this.#offerValid = true;
      this.#newPlacements = await this.#canPlacePersonalComputer().catch(() => false);
    } catch (error) {
      this.#offerValid = false;
      throw error;
    }
  }

  async checkoutCompleted(accountId: ControlPlaneAccountId, requestId: string): Promise<boolean> {
    const completed = await this.#db
      .selectFrom("cloudComputerCheckouts")
      .select("requestId")
      .where("accountId", "=", accountId)
      .where("requestId", "=", requestId)
      .where("status", "=", "completed")
      .executeTakeFirst();
    return Boolean(completed);
  }

  async checkout(
    accountId: ControlPlaneAccountId,
    requestId: string,
    personalLinux = false,
    timeZone?: string,
  ) {
    if (!this.#offerValid)
      throw new ControlPlaneError(
        "unavailable",
        "Cloud Computer checkout is not available right now",
        { reason: "cloud-computer-sales-not-open" },
      );
    const canPlace = await this.#canPlacePersonalComputer().catch(() => false);
    const previous = await this.#db
      .selectFrom("cloudComputerCheckouts")
      .selectAll()
      .where("accountId", "=", accountId)
      .where("status", "=", "open")
      .executeTakeFirst();
    if (previous && (previous.requestId !== requestId || previous.lastStripeAttemptAt)) {
      await this.#recoverCheckout(this.#db, accountId, previous.requestId);
    }
    const outcome = await this.#db.transaction().execute(async (tx) => {
      const now = this.#now();
      // Acquire both advisory locks before any account row. Hold them through
      // the reservation only, then release them before contacting Stripe.
      const capacity = this.#options.config.snapshotCapacity;
      await lockAccountDeploymentCapacity(tx, accountId);
      if (capacity !== undefined) await lockSnapshotCapacity(tx);
      if (!(await lockOwner(tx, accountId, now))) throw missing();
      const attempts = tx
        .selectFrom("cloudComputerCheckouts")
        .selectAll()
        .where("accountId", "=", accountId);
      const replay = await attempts.where("requestId", "=", requestId).executeTakeFirst();
      if (replay?.status === "expired")
        throw new ControlPlaneError("conflict", "This checkout expired", {
          reason: "cloud-computer-checkout-expired",
        });
      const existing = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("accountId", "=", accountId)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      // Record the product the buyer accepted, including on a payment that
      // finishes after a rollout. A renewal keeps its original architecture.
      const purchaseMode =
        replay?.personalLinux ?? existing?.personalLinux ?? Boolean(this.plan.personalLinux);
      if (purchaseMode !== personalLinux)
        throw new ControlPlaneError(
          "conflict",
          "The Cloud Computer offer changed. Refresh to review it before checkout.",
          {
            reason: "cloud-computer-checkout-unavailable",
          },
        );
      if (replay?.status === "completed" && replay.url && !existing?.deletionRequestedAt)
        return { url: replay.url };
      if (replay?.status === "completed" || replay?.status === "refunded" || replay?.paidAt)
        throw new ControlPlaneError("conflict", "This checkout is complete", {
          reason: "cloud-computer-checkout-complete",
        });
      if (replay?.url && !existing?.deletionRequestedAt) return { url: replay.url };
      const expiresAt = replay?.expiresAt ?? new Date(now.getTime() + checkoutLifetimeMs);
      if (expiresAt.getTime() - now.getTime() < checkoutCreationWindowMs)
        throw new ControlPlaneError("conflict", "Checkout is awaiting confirmation from Stripe", {
          reason: "cloud-computer-checkout-in-progress",
        });
      if (existing && (existing.billingStatus !== "canceled" || existing.deletionRequestedAt))
        throw new ControlPlaneError("conflict", "You already have a Cloud Computer subscription.", {
          reason: "cloud-computer-already-exists",
        });
      if (!replay) {
        if (!existing && !canPlace) throw noComputerCapacity();
        const open = await attempts.where("status", "=", "open").executeTakeFirst();
        if (open)
          throw new ControlPlaneError("conflict", "You already have a checkout in progress.", {
            reason: "cloud-computer-checkout-in-progress",
          });
        const adopts = await requireOpensteerSlotForCloudComputer(
          tx,
          accountId,
          requestId,
          existing,
          now,
        );
        if (!existing && capacity !== undefined) {
          if ((await freeComputerSlots(tx, capacity)) === 0) throw noComputerCapacity();
        } else if (!existing) {
          const target = await freeBackupTargets(tx)
            .select("id")
            .orderBy("id")
            .forNoKeyUpdate()
            .skipLocked()
            .executeTakeFirst();
          if (!target) throw noComputerCapacity();
          await tx
            .updateTable("cloudComputerBackupTargets")
            .set({ checkoutKey: checkoutKey(accountId, requestId) })
            .where("id", "=", target.id)
            .executeTakeFirst();
        }
        await tx
          .insertInto("cloudComputerCheckouts")
          .values({
            accountId,
            requestId,
            stripePriceId: this.#options.config.stripePriceId,
            currency: this.plan.currency,
            status: "open",
            stripeSessionId: null,
            url: null,
            createdAt: now,
            lastStripeAttemptAt: now,
            targetComputerId: existing?.id ?? null,
            personalLinux: purchaseMode,
            // Record a clock only on the original order. Retrying from a different
            // device, renewing or resuming must never change the computer's defaults.
            timeZone:
              purchaseMode && !existing && timeZone
                ? CloudComputerTimeZoneSchema.parse(timeZone)
                : null,
            diskSnapshots: existing?.diskSnapshots ?? capacity !== undefined,
            adoptDeploymentId: adopts ?? null,
            expiresAt,
            returnUrl: this.#options.returnUrl?.toString() ?? null,
          })
          .executeTakeFirst();
      } else {
        if (replay.expiresAt <= now)
          throw new ControlPlaneError("conflict", "This checkout expired", {
            reason: "cloud-computer-checkout-expired",
          });
        await requireOpensteerSlotForCloudComputer(tx, accountId, requestId, existing, now);
        await tx
          .updateTable("cloudComputerCheckouts")
          .where("accountId", "=", accountId)
          .where("requestId", "=", requestId)
          .set({ lastStripeAttemptAt: now })
          .executeTakeFirst();
      }
      return {
        priceId: replay?.stripePriceId ?? this.#options.config.stripePriceId,
        expiresAt,
        returnUrl: replay ? replay.returnUrl : (this.#options.returnUrl?.toString() ?? null),
      };
    });
    if ("url" in outcome) return { url: outcome.url! };

    // The reservation commits before Stripe, so a lost response is discoverable even after a crash.
    const session = await this.#options.stripe.checkout({
      accountId,
      requestId,
      priceId: outcome.priceId,
      expiresAt: outcome.expiresAt,
      ...(outcome.returnUrl ? { returnUrl: new URL(outcome.returnUrl) } : {}),
    });
    const result = await this.#db
      .updateTable("cloudComputerCheckouts")
      .where("accountId", "=", accountId)
      .where("requestId", "=", requestId)
      .where("status", "=", "open")
      .where("paidAt", "is", null)
      .where((eb) =>
        eb.or([eb("stripeSessionId", "is", null), eb("stripeSessionId", "=", session.id)]),
      )
      .set({ stripeSessionId: session.id, url: session.url })
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n)
      throw new ControlPlaneError("conflict", "Checkout is no longer available", {
        reason: "cloud-computer-checkout-unavailable",
      });
    return { url: session.url };
  }

  #billingAttention(message: string) {
    (this.#options.onBillingAttention ?? console.error)(message);
  }

  async #recoverCheckout(db: Database, accountId: ControlPlaneAccountId, requestId: string) {
    const recovered = await db.transaction().execute(async (tx) => {
      const owner = await tx
        .selectFrom("users")
        .select("deletionFencedUntil")
        .where("id", "=", accountId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const row = await tx
        .selectFrom("cloudComputerCheckouts")
        .selectAll()
        .where("accountId", "=", accountId)
        .where("requestId", "=", requestId)
        .where("status", "=", "open")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row) return;
      const deleting = await tx
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", accountId)
        .where("deletionRequestedAt", "is not", null)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      const close = !owner || Boolean(deleting);
      let session = await this.#options.stripe.findCheckout({
        accountId,
        requestId,
        sessionId: row.stripeSessionId,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
      });
      const write = tx
        .updateTable("cloudComputerCheckouts")
        .where("accountId", "=", accountId)
        .where("requestId", "=", requestId);
      if (
        !session &&
        !row.stripeSessionId &&
        !row.paidAt &&
        row.expiresAt.getTime() - this.#now().getTime() >= checkoutCreationWindowMs &&
        (close ||
          this.#now().getTime() - (row.lastStripeAttemptAt ?? row.createdAt).getTime() >= 60_000)
      ) {
        const created = await this.#options.stripe.checkout({
          accountId,
          requestId,
          priceId: row.stripePriceId,
          expiresAt: row.expiresAt,
          ...(row.returnUrl ? { returnUrl: new URL(row.returnUrl) } : {}),
        });
        session = { ...created, status: "open", payment: undefined };
      }
      if (!session) {
        if (row.expiresAt <= this.#now())
          this.#billingAttention(
            "Stripe Checkout is unresolved after its expiry. Its capacity reservation is held.",
          );
        return;
      }
      if (close && session.status === "open")
        session = await this.#options.stripe.expireCheckout(session.id);
      if (session.status === "complete" && !session.payment && !row.paidAt) {
        if (!session.subscription)
          throw new ControlPlaneError(
            "unavailable",
            "Unpaid Stripe Checkout has no subscription to cancel",
          );
        const subscription = await this.#options.stripe.subscription(session.subscription);
        if (subscription.id !== session.subscription)
          throw new ControlPlaneError("unavailable", "Stripe returned another subscription");
        if (billingStatus(subscription) !== "canceled")
          await this.#options.stripe.cancel(session.subscription);
        const confirmed = await this.#options.stripe.findCheckout({
          accountId,
          requestId,
          sessionId: session.id,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
        });
        if (!confirmed || confirmed.status !== "complete")
          throw new ControlPlaneError("unavailable", "Stripe did not confirm the unpaid Checkout");
        session = confirmed;
      }
      if (session.payment) {
        await write
          .set({ stripeSessionId: session.id, paidAt: row.paidAt ?? this.#now() })
          .executeTakeFirst();
        return session.payment;
      }
      if (session.status === "expired" || (session.status === "complete" && !row.paidAt)) {
        await write
          .set({ status: "expired", timeZone: null, stripeSessionId: session.id, url: null })
          .executeTakeFirst();
        await releaseCheckoutTarget(tx, accountId, requestId);
      } else {
        await write
          .set({ stripeSessionId: session.id, url: close || row.paidAt ? null : session.url })
          .executeTakeFirst();
      }
      return undefined;
    });
    if (recovered)
      await this.#applyStripeEvent(db, {
        id: `reconcile_${recovered.id}`,
        type: "checkout.session.completed",
        operation: "completed",
        checkout: recovered,
      });
  }

  async billingPortal(accountId: ControlPlaneAccountId) {
    const billing = await this.#db
      .selectFrom("cloudComputers")
      .select("stripeCustomerId")
      .where("accountId", "=", accountId)
      .orderBy("createdAt", "desc")
      .executeTakeFirst();
    if (!billing) throw missing();
    const { config, returnUrl, stripe } = this.#options;
    await stripe.validatePortal(config.stripePortalConfigurationId);
    return stripe.portal(billing.stripeCustomerId, returnUrl, config.stripePortalConfigurationId);
  }

  async applyStripeEvent(event: StripeEvent): Promise<void> {
    return this.#applyStripeEvent(this.#db, event);
  }

  async #applyStripeEvent(db: Database, event: StripeEvent): Promise<void> {
    await db.transaction().execute(async (tx) => {
      if (
        event.operation !== "ignore" &&
        event.operation !== "billing" &&
        event.checkout.metadata.account_id === event.checkout.client_reference_id
      ) {
        await lockAccountDeploymentCapacity(tx, event.checkout.metadata.account_id);
      }
      const recorded = await tx
        .insertInto("cloudComputerStripeEvents")
        .values({ id: event.id, type: event.type, receivedAt: this.#now() })
        .onConflict((conflict) => conflict.column("id").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (!recorded) {
        const deferred = await tx
          .selectFrom("cloudComputerStripeEvents")
          .select("deferredCheckout")
          .where("id", "=", event.id)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!deferred?.deferredCheckout || event.operation !== "completed") return;
        await tx
          .updateTable("cloudComputerStripeEvents")
          .where("id", "=", event.id)
          .set({ deferredCheckout: null })
          .executeTakeFirst();
      }
      if (event.operation === "ignore") return;
      if (event.operation === "billing") {
        await this.#refreshSubscription(tx, event.subscriptionId);
        return;
      }

      const { checkout } = event;
      const { account_id: accountId, request_id: requestId } = checkout.metadata;
      const paid = event.operation === "completed" ? event.checkout : undefined;
      const defer = () =>
        tx
          .updateTable("cloudComputerStripeEvents")
          .where("id", "=", event.id)
          .set({ deferredCheckout: paid ? JSON.stringify(paid) : null })
          .executeTakeFirst();
      if (accountId !== checkout.client_reference_id) {
        if (paid) await this.#cancelAndRefund(paid, defer);
        return;
      }
      const owner = await tx
        .selectFrom("users")
        .select("deletionFencedUntil")
        .where("id", "=", accountId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const owned =
        owner && paid
          ? await tx
              .selectFrom("deployments")
              .select(["id", "mainComputerKind"])
              .where("ownerAccountId", "=", accountId)
              .orderBy("id", "asc")
              .forKeyShare()
              .executeTakeFirst()
          : undefined;
      const attempt = await tx
        .selectFrom("cloudComputerCheckouts")
        .selectAll()
        .where("accountId", "=", accountId)
        .where("requestId", "=", requestId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!attempt || (attempt.stripeSessionId && attempt.stripeSessionId !== checkout.id)) {
        if (paid) {
          this.#billingAttention(
            "Paid Stripe Checkout could not be matched to its Account attempt.",
          );
          await this.#cancelAndRefund(paid, defer);
        }
        return;
      }
      if (attempt.status === "completed" || attempt.status === "refunded") return;
      const writeAttempt = tx
        .updateTable("cloudComputerCheckouts")
        .where("accountId", "=", accountId)
        .where("requestId", "=", requestId);
      if (event.operation === "expired") {
        if (attempt.paidAt) return;
        await writeAttempt
          .set({ status: "expired", timeZone: null, stripeSessionId: checkout.id, url: null })
          .executeTakeFirst();
        await releaseCheckoutTarget(tx, accountId, requestId);
        return;
      }
      const payment = event.checkout;
      const paidAt = attempt.paidAt ?? this.#now();
      await writeAttempt.set({ paidAt, stripeSessionId: checkout.id }).executeTakeFirst();
      const refund = async () => {
        if (await this.#cancelAndRefund(payment, defer)) {
          await writeAttempt
            .set({ status: "refunded", timeZone: null, url: null })
            .executeTakeFirst();
          await releaseCheckoutTarget(tx, accountId, requestId);
        }
      };
      if (!owner || attempt.status === "expired") {
        await refund();
        return;
      }
      const expired = this.#now().getTime() - paidAt.getTime() >= paidFulfillmentDeadlineMs;
      if (owner.deletionFencedUntil && owner.deletionFencedUntil > this.#now()) {
        if (expired) await refund();
        else await defer();
        return;
      }
      const subscription = await this.#options.stripe
        .subscription(payment.subscription)
        .catch(() => undefined);
      if (!subscription) {
        await defer();
        if (expired)
          this.#billingAttention(
            "Paid Cloud Computer fulfillment timed out. Stripe cancellation and refund are pending.",
          );
        return;
      }
      if (
        subscription.id !== payment.subscription ||
        subscription.customer !== payment.customer ||
        subscription.metadata["account_id"] !== accountId ||
        subscription.metadata["request_id"] !== requestId
      ) {
        this.#billingAttention("Paid Stripe Checkout did not match its subscription.");
        await defer();
        return;
      }
      if (
        !matchesPrice(subscription, attempt.stripePriceId, attempt.currency) ||
        payment.currency !== attempt.currency
      ) {
        await refund();
        return;
      }

      const existing = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("accountId", "=", accountId)
        .where("tombstonedAt", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (expired && existing?.stripeSubscriptionId !== payment.subscription) {
        await refund();
        return;
      }
      if (
        existing?.deletionRequestedAt ||
        (attempt.targetComputerId && existing?.id !== attempt.targetComputerId)
      ) {
        await refund();
        return;
      }
      if (existing) {
        if (existing.stripeSubscriptionId === payment.subscription) return;
        if (existing.billingStatus !== "canceled") {
          if (expired) await refund();
          else await defer();
          return;
        }
        if (!existing.deploymentId && !existing.adoptDeploymentId && owned && !keepsLease(owned)) {
          await refund();
          return;
        }
        const billing = billingStatus(subscription);
        const now = this.#now();
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", existing.id)
          .set({
            ...(!existing.deploymentId && !existing.adoptDeploymentId && owned
              ? { adoptDeploymentId: owned.id }
              : {}),
            stripeCheckoutId: checkout.id,
            stripeCustomerId: payment.customer,
            stripeSubscriptionId: payment.subscription,
            stripePriceId: attempt.stripePriceId,
            billingCurrency: attempt.currency,
            billingStatus: billing,
            billingLapsedAt: billing === "active" ? null : (existing.billingLapsedAt ?? now),
            renewsAt: subscriptionRenewal(subscription, billing),
            ...transition(existing, desiredState(existing, billing), now, this.#stableMs),
            updatedAt: now,
          })
          .executeTakeFirst();
        await writeAttempt
          .set({ status: "completed", timeZone: null, stripeSessionId: checkout.id })
          .executeTakeFirst();
        await releaseCheckoutTarget(tx, accountId, requestId);
        return;
      }
      // An Opensteer that keeps no lease (on the owner's own server) never moves: nothing proves
      // it stopped. Refund rather than adopt it, as the checkout itself would have refused.
      if (owned && !keepsLease(owned)) {
        await refund();
        return;
      }
      const id = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
      const billing = billingStatus(subscription);
      let target: { id: string } | undefined;
      if (!attempt.diskSnapshots) {
        // A legacy session can complete after its original reservation was released.
        target =
          (await tx
            .selectFrom("cloudComputerBackupTargets")
            .select("id")
            .where("checkoutKey", "=", checkoutKey(accountId, requestId))
            .executeTakeFirst()) ??
          (await freeBackupTargets(tx)
            .select("id")
            .orderBy("id")
            .forNoKeyUpdate()
            .skipLocked()
            .executeTakeFirst());
        if (!target) {
          if (expired) await refund();
          else await defer();
          return;
        }
      }
      await this.#createComputer(tx, {
        id,
        personalLinux: attempt.personalLinux,
        timeZone: attempt.timeZone,
        diskSnapshots: attempt.diskSnapshots,
        accountId,
        adoptDeploymentId: owned?.id ?? null,
        billing,
        renewsAt: subscriptionRenewal(subscription, billing),
        stripeCheckoutId: checkout.id,
        stripeCustomerId: payment.customer,
        stripeSubscriptionId: payment.subscription,
        stripePriceId: attempt.stripePriceId,
        billingCurrency: attempt.currency,
      });
      if (target) {
        const assigned = await tx
          .updateTable("cloudComputerBackupTargets")
          .where("id", "=", target.id)
          .where("computerId", "is", null)
          .where("needsRotation", "=", false)
          .where((eb) =>
            eb.or([
              eb("checkoutKey", "is", null),
              eb("checkoutKey", "=", checkoutKey(accountId, requestId)),
            ]),
          )
          .set({ computerId: id, checkoutKey: null })
          .executeTakeFirst();
        if (assigned.numUpdatedRows !== 1n)
          throw new ControlPlaneError("unavailable", "The backup target was reserved concurrently");
      }
      await writeAttempt
        .set({ status: "completed", timeZone: null, stripeSessionId: checkout.id })
        .executeTakeFirst();
    });
  }

  async #cancelAndRefund(
    payment: z.infer<typeof StripePaidCheckoutSchema>,
    defer: () => Promise<unknown>,
  ) {
    this.#billingAttention(
      "Paid Cloud Computer Checkout could not be fulfilled. Cancelling and refunding it.",
    );
    try {
      if (await cancelAndRefundCheckout(this.#options.stripe, payment)) return true;
    } catch {
      this.#billingAttention("Cloud Computer Checkout cancellation or refund is pending.");
    }
    await defer();
    return false;
  }

  async #createComputer(
    tx: TransactionDb,
    paid: {
      id: CloudComputerId;
      personalLinux: boolean;
      timeZone: string | null;
      diskSnapshots: boolean;
      accountId: ControlPlaneAccountId;
      adoptDeploymentId?: string | null;
      billing: BillingStatus;
      renewsAt?: Date | null;
      stripeCheckoutId: string;
      stripeSubscriptionId: string;
      stripeCustomerId: string;
      stripePriceId: string;
      billingCurrency: string;
    },
  ) {
    const now = this.#now();
    const { config, cipher } = this.#options;
    const setupCode = newSecret();
    await tx
      .insertInto("cloudComputers")
      .values({
        id: paid.id,
        accountId: paid.accountId,
        adoptDeploymentId: paid.adoptDeploymentId ?? null,
        stripeCheckoutId: paid.stripeCheckoutId,
        stripeCustomerId: paid.stripeCustomerId,
        stripeSubscriptionId: paid.stripeSubscriptionId,
        stripePriceId: paid.stripePriceId,
        billingCurrency: paid.billingCurrency,
        personalLinux: paid.personalLinux,
        timeZone: paid.timeZone,
        diskSnapshots: paid.diskSnapshots,
        backupKeyProject: paid.diskSnapshots ? null : (config.backupKeyProject ?? null),
        generation: 1,
        state: paid.billing === "active" ? "active" : "suspended",
        hostname: `${paid.id.replace("_", "-")}.${config.domain}`,
        region: config.region,
        serverType: paid.personalLinux ? "shared-host-v1" : config.serverType,
        release: JSON.stringify(config.release),
        setupCodeDigest: digestSecret(setupCode),
        sealedSetupCode: cipher.seal(paid.id, 1, setupCode),
        bootstrapDigest: null,
        sealedBootstrapToken: null,
        bootstrapExpiresAt: null,
        bootstrapReceipt: null,
        bootstrapReceiptAt: null,
        bootCompletedAt: null,
        completedBootDigest: null,
        previousProviderServerId: null,
        restoreSnapshot: null,
        deletionRequestedAt: null,
        ipv6Enabled: config.ipv6Enabled,
        // Its browser runs in the browser pool, never in its own VM.
        browserMode: "pool",
        readinessStartedAt: now,
        phase: "provisioning",
        providerServerId: null,
        ipv4: null,
        ipv6: null,
        deploymentId: null,
        hostKeyFingerprint: null,
        lastError: null,
        operatorSuspension: null,
        billingStatus: paid.billing,
        billingLapsedAt: paid.billing === "active" ? null : now,
        renewsAt: paid.renewsAt ?? null,
        createdAt: now,
        updatedAt: now,
        reportedAt: null,
        deletedAt: null,
        tombstonedAt: null,
      })
      .executeTakeFirst();
    await this.#pool.createSlotForComputer(tx, paid.id, now);
  }

  /**
   * Brings a Cloud Computer's billing up to date with Stripe. A row whose deletion is requested
   * has its subscription cancelled whatever else is open: a checkout keeps its own path.
   */
  async #refreshSubscription(tx: TransactionDb, id: string) {
    const candidate = await tx
      .selectFrom("cloudComputers")
      .select(["id", "adoptDeploymentId"])
      .where("stripeSubscriptionId", "=", id)
      .executeTakeFirst();
    if (!candidate) return;
    const adoptingDeploymentId = candidate.adoptDeploymentId;
    const adoptingTransfers = adoptingDeploymentId
      ? await lockAdoptingTransfers(tx, adoptingDeploymentId)
      : [];
    const row = await tx
      .selectFrom("cloudComputers")
      .selectAll()
      .where("stripeSubscriptionId", "=", id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row || row.tombstonedAt) return;
    const subscription = await this.#options.stripe.subscription(id);
    if (subscription.id !== id || subscription.customer !== row.stripeCustomerId) {
      throw new ControlPlaneError("unavailable", "Stripe returned a different subscription");
    }
    const billing = billingStatus(subscription);
    if (row.deletionRequestedAt) {
      if (row.adoptDeploymentId && row.adoptDeploymentId !== adoptingDeploymentId)
        throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
      if (billing !== "canceled") await this.#options.stripe.cancel(id);
      const now = this.#now();
      if (row.adoptDeploymentId) await cancelComputerTransfers(tx, row.id, adoptingTransfers, now);
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", row.id)
        .set({
          ...transition(row, "deleted", now, this.#stableMs),
          ...clearBootToken,
          billingStatus: "canceled",
          renewsAt: null,
          deletedAt: now,
          timeZone: null,
          sealedSetupCode: null,
          setupCodeDigest: null,
          updatedAt: now,
        })
        .executeTakeFirst();
      await this.#pool.markComputerDeleted(tx, row.id, now);
      return;
    }
    const status =
      billing === "active" && !matchesPrice(subscription, row.stripePriceId, row.billingCurrency)
        ? "inactive"
        : billing;
    const renewsAt = subscriptionRenewal(subscription, status);
    const now = this.#now();
    const nextState = desiredState(row, status);
    if (nextState !== "active" && row.adoptDeploymentId) {
      if (row.adoptDeploymentId !== adoptingDeploymentId)
        throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
      await cancelComputerTransfers(tx, row.id, adoptingTransfers, now);
    }
    const billingLapsedAt =
      status === "active"
        ? null
        : row.billingStatus === "active"
          ? now
          : (row.billingLapsedAt ?? now);
    if (
      status === row.billingStatus &&
      renewsAt?.getTime() === row.renewsAt?.getTime() &&
      billingLapsedAt?.getTime() === row.billingLapsedAt?.getTime()
    )
      return;
    await tx
      .updateTable("cloudComputers")
      .where("id", "=", row.id)
      .set({
        billingStatus: status,
        billingLapsedAt,
        renewsAt,
        ...transition(row, nextState, now, this.#stableMs),
        updatedAt: now,
      })
      .executeTakeFirst();
  }

  async reconcileBilling(
    onError: (error: unknown) => void,
    watch?: {
      /** Each finding of the watch, logged as its stable event; see `watch`. */
      readonly onFinding: (finding: CloudComputerFinding) => void;
      readonly notReadyAfterMs: number;
    },
  ) {
    const run = async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        onError(error);
      }
    };
    return this.#db.connection().execute(async (db) => {
      const acquired = await sql<{ locked: boolean }>`select pg_try_advisory_lock(
        hashtextextended('cloud-computer-billing-reconcile',0)) as locked`.execute(db);
      if (!acquired.rows[0]?.locked) return false;
      try {
        await run(() => this.checkOffer());
        // Every transaction in the pass commits on the session that holds the replica lock.
        await this.#billingPass(db, run, onError);
        // Under the same lock, so one replica reports each finding once a pass.
        if (watch)
          await run(async () => {
            for (const finding of await this.#watch(db, watch.notReadyAfterMs))
              watch.onFinding(finding);
          });
        return true;
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
          db,
        );
      }
    });
  }

  /**
   * What is wrong for paying people now, read from the rows the account already keeps: a
   * person who paid and has no working Cloud Computer (its setup failed, its claim failed, or
   * it is not claimed `notReadyAfterMs` after its readiness began), a ready computer that has
   * reported no backup for 36 hours, and a pool with fewer than two free entries.
   */
  async watch(notReadyAfterMs: number): Promise<CloudComputerFinding[]> {
    return this.#watch(this.#db, notReadyAfterMs);
  }

  async #watch(db: Database, notReadyAfterMs: number): Promise<CloudComputerFinding[]> {
    const now = this.#now().getTime();
    const findings: CloudComputerFinding[] = [];
    const rows = await db
      .selectFrom("cloudComputers")
      .leftJoin("cloudComputerHealth", "cloudComputerHealth.computerId", "cloudComputers.id")
      .select([
        "id",
        "deploymentId",
        "phase",
        "lastError",
        "claimError",
        "readinessStartedAt",
        "bootstrapReceiptAt",
        "bootCompletedAt",
        "adoptDeploymentId",
        "oidcClientId",
        "sealedOidcClientSecret",
        "readyAt",
        "downAt",
        "unstableSince",
        "cloudComputerHealth.receivedAt as healthReceivedAt",
      ])
      .where("state", "=", "active")
      .where("billingStatus", "=", "active")
      .where("accountId", "is not", null)
      .where("deletionRequestedAt", "is", null)
      .where("tombstonedAt", "is", null)
      .orderBy("id")
      .execute();
    const minutesSince = (at: Date) => Math.max(0, Math.floor((now - at.getTime()) / 60_000));
    for (const row of rows) {
      // Waiting to take over the account's Opensteer is not being late to set up.
      if (waitingToAdopt(row)) continue;
      const claim = operatorClaimError(row.claimError);
      const code = cloudComputerSetupFailure(row.lastError, claim);
      const claimed = row.bootstrapReceiptAt !== null;
      // Working means ready and claimed for its buyer. The watch, once, for everything else:
      // - failed, or its claim failed: pages at once (a deadline failure is ten real minutes of
      //   this attempt or outage, `report`; a provider failure is a real failure);
      // - never ready (`ready_at` null), or ready and not yet claimed: pages once its current
      //   attempt's clock, `readiness_started_at`, passes the limit;
      // - ready before and down now: pages once its run of outages, `unstable_since`, has lasted
      //   the limit and this outage, `down_at`, has lasted `minimumOutageMs`. One restart never
      //   pages; a computer that keeps going down, or stays down, does.
      // Every path that takes a computer out of ready starts its outage (`report`, `mutate`,
      // `transition`); a row without one is judged from its attempt's clock.
      const working = row.phase === "ready" && claimed;
      const down = row.phase !== "ready";
      const outageBegan = row.downAt ?? row.readinessStartedAt;
      const runBegan = row.unstableSince ?? outageBegan;
      const wasReady = down && row.readyAt !== null;
      const clock = wasReady ? runBegan : row.readinessStartedAt;
      if (
        row.phase === "failed" ||
        claim !== null ||
        (!working &&
          now - clock.getTime() >= notReadyAfterMs &&
          (!wasReady || now - outageBegan.getTime() >= minimumOutageMs))
      ) {
        findings.push({
          event: "account.cloud_computer.not_ready",
          computerId: row.id,
          phase:
            row.phase === "failed" || claim
              ? "failed"
              : row.phase === "ready"
                ? "claiming"
                : row.phase === "booting"
                  ? "booting"
                  : "provisioning",
          minutes: minutesSince(clock),
          ...(code ? { code } : {}),
        });
        continue;
      }
      // Not paged, for the digest: a run of outages that has lasted the limit (from its first
      // outage to now while down, to the end of its last once ready), none of which is paged now,
      // and still going: down now, or ready again for less than the limit. Many short outages,
      // or one long one that was paged and has ended; nobody is woken for either at night.
      if (row.readyAt !== null && row.unstableSince !== null) {
        const run = (down ? now : row.readyAt.getTime()) - row.unstableSince.getTime();
        if (run >= notReadyAfterMs && (down || now - row.readyAt.getTime() < notReadyAfterMs))
          findings.push({
            event: "account.cloud_computer.unstable",
            computerId: row.id,
            minutes: Math.floor(run / 60_000),
          });
      }
      const reported = row.healthReceivedAt ?? row.bootstrapReceiptAt;
      if (row.phase === "ready" && reported && now - reported.getTime() >= reportMissingMs)
        findings.push({
          event: "account.cloud_computer.report_missing",
          computerId: row.id,
          minutes: minutesSince(reported),
        });
    }
    const capacity = this.#options.config.snapshotCapacity;
    const backup =
      capacity === undefined
        ? await freeBackupTargets(db)
            .select((eb) => eb.fn.countAll<string>().as("free"))
            .executeTakeFirstOrThrow()
        : { free: await freeComputerSlots(db, capacity) };
    const egress = await db
      .selectFrom("cloudComputerEgressEndpoints")
      .where("url", "is not", null)
      .select((eb) => eb.fn.countAll<string>().as("free"))
      .where("computerId", "is", null)
      .where("needsRotation", "=", false)
      .where("retired", "=", false)
      .executeTakeFirstOrThrow();
    for (const [pool, { free }] of [
      [capacity === undefined ? "backup" : "computer", backup],
      ["egress", egress],
    ] as const)
      if (Number(free) < lowPoolEntries)
        findings.push({ event: "account.pool.low", pool, free: Number(free) });
    return findings;
  }

  async #billingPass(
    db: Database,
    run: (action: () => Promise<unknown>) => Promise<void>,
    onError: (error: unknown) => void,
  ) {
    const checkouts = await db
      .selectFrom("cloudComputerCheckouts")
      .select(["accountId", "requestId"])
      .where("status", "=", "open")
      .execute();
    for (const attempt of checkouts)
      await run(() => this.#recoverCheckout(db, attempt.accountId, attempt.requestId));
    const deferred = await this.#deferredCheckouts(db);
    for (const event of deferred)
      await run(async () => {
        await this.#applyStripeEvent(db, {
          id: event.id,
          type: event.type,
          operation: "completed",
          checkout: StripePaidCheckoutSchema.parse(JSON.parse(event.checkoutJson)),
        });
      });
    const rows = await db
      .selectFrom("cloudComputers")
      .select("stripeSubscriptionId")
      .where("tombstonedAt", "is", null)
      .where("state", "!=", "deleted")
      .where("deletionRequestedAt", "is", null)
      .execute();
    for (const row of rows)
      await run(() =>
        db.transaction().execute((tx) => this.#refreshSubscription(tx, row.stripeSubscriptionId)),
      );
    // Lapsed for longer than kept: let the Opensteer go, then delete.
    const lapsed = await db
      .selectFrom("cloudComputers")
      .select("id")
      .where(
        "billingLapsedAt",
        "<=",
        new Date(this.#now().getTime() - billingLapseKeptMilliseconds),
      )
      .where("billingStatus", "!=", "active")
      .where("deletionRequestedAt", "is", null)
      .where("tombstonedAt", "is", null)
      .orderBy("id")
      .execute();
    for (const row of lapsed)
      await run(() => this.#endLapse(db, CloudComputerIdSchema.parse(row.id)));
    // Deleted, not yet settled with Stripe.
    const deleted = await db
      .selectFrom("cloudComputers")
      .select("id")
      .where("deletionRequestedAt", "is not", null)
      .where("billingSettledAt", "is", null)
      .orderBy("id")
      .execute();
    for (const row of deleted)
      await run(() => this.#settleDeletion(db, CloudComputerIdSchema.parse(row.id), onError));
  }

  /**
   * Settles with Stripe a Cloud Computer whose deletion was requested, however it was asked
   * (deleting it, or deleting the Account): its subscription cancelled, then the Stripe customer
   * it belongs to deleted with its saved payment details unless another subscription there is
   * not cancelled. A fixed few Stripe calls, retried each pass. A cancellation confirmed later
   * than the first attempt is reported with how long it took, so a person can look for a renewal
   * charged in that time; a row unsettled an hour after its request is reported with the step.
   */
  async #settleDeletion(db: Database, id: CloudComputerId, onError: (error: unknown) => void) {
    const read = () =>
      db
        .selectFrom("cloudComputers")
        .select([
          "state",
          "deletionRequestedAt",
          "deletedAt",
          "billingSettledAt",
          "cancelFailedAt",
          "stripeSubscriptionId",
        ])
        .where("id", "=", id)
        .executeTakeFirst();
    const row = await read();
    if (!row?.deletionRequestedAt || row.billingSettledAt) return;
    const since = row.deletionRequestedAt;
    let step: CloudComputerDeletionStep = "cancel";
    let failure: unknown;
    try {
      if (row.state !== "deleted") {
        await db
          .transaction()
          .execute((tx) => this.#refreshSubscription(tx, row.stripeSubscriptionId))
          .catch(async (error: unknown) => {
            await this.#cancelFailed(db, id);
            throw error;
          });
        if ((await read())?.state !== "deleted")
          throw new ControlPlaneError("unavailable", "The subscription is not cancelled yet");
      }
      const { stripe } = this.#options;
      const subscription = await stripe.subscription(row.stripeSubscriptionId);
      if (subscription.id !== row.stripeSubscriptionId)
        throw new ControlPlaneError("unavailable", "Stripe returned another subscription");
      if (billingStatus(subscription) !== "canceled") await stripe.cancel(subscription.id);
      step = "customer";
      await stripe.deleteIdleCustomer(subscription.customer);
      step = "record";
      const settled = await db
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .where("billingSettledAt", "is", null)
        .set({ billingSettledAt: this.#now() })
        .returning(["deletedAt", "cancelFailedAt"])
        .executeTakeFirst();
      // Not cancelled at the first attempt: a renewal may have been charged meanwhile.
      if (settled?.cancelFailedAt)
        onError(
          new CloudComputerCancelledLate(
            id,
            (settled.deletedAt ?? this.#now()).getTime() - since.getTime(),
          ),
        );
      return;
    } catch (error) {
      failure = error;
    }
    if (this.#now().getTime() - since.getTime() >= unsettledDeletionMs)
      onError(new CloudComputerDeletionUnsettled(id, step, { cause: failure }));
    else throw failure;
  }

  /**
   * Deletes a Cloud Computer whose billing lapsed longer than it is kept. The account's Opensteer
   * it ran is let go first, not deleted with it: it stays listed, its Host credential replaced so
   * the computer can no longer act for it, and its lease runs out, so the owner can start a new one
   * with "Start new".
   */
  async #endLapse(db: Database, id: CloudComputerId) {
    await db.transaction().execute(async (tx) => {
      const candidate = await tx
        .selectFrom("cloudComputers")
        .select("deploymentId")
        .where("id", "=", id)
        .executeTakeFirst();
      const deploymentId = candidate?.deploymentId
        ? DeploymentIdSchema.parse(candidate.deploymentId)
        : undefined;
      if (deploymentId) {
        await tx
          .selectFrom("deployments")
          .select("id")
          .where("id", "=", deploymentId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        await tx
          .selectFrom("deploymentCredentials")
          .select("deploymentId")
          .where("deploymentId", "=", deploymentId)
          .forNoKeyUpdate()
          .executeTakeFirst();
      }
      const row = await lockedComputer(tx, id);
      const now = this.#now();
      if (
        row.deletionRequestedAt ||
        row.tombstonedAt ||
        row.billingStatus === "active" ||
        !row.billingLapsedAt ||
        row.billingLapsedAt.getTime() + billingLapseKeptMilliseconds > now.getTime() ||
        row.deploymentId !== (deploymentId ?? null)
      )
        return;
      if (deploymentId) {
        await tx
          .updateTable("deployments")
          .set({ oidcClientId: null, updatedAt: now })
          .where("id", "=", deploymentId)
          .where("oidcClientId", "=", row.oidcClientId)
          .execute();
        await tx
          .updateTable("deploymentCredentials")
          .set({ tokenHash: hashCredential(createHostCredential()), rotatedAt: now })
          .where("deploymentId", "=", deploymentId)
          .execute();
      }
      await tx
        .updateTable("cloudComputers")
        .set({
          adoptDeploymentId: null,
          deploymentId: null,
          hostKeyFingerprint: null,
          deletionRequestedAt: now,
          updatedAt: now,
        })
        .where("id", "=", id)
        .execute();
    });
  }

  /** Remembers that cancelling a deleted Cloud Computer's subscription failed at least once. */
  async #cancelFailed(db: Database, id: CloudComputerId) {
    await db
      .updateTable("cloudComputers")
      .where("id", "=", id)
      .where("cancelFailedAt", "is", null)
      .where("deletionRequestedAt", "is not", null)
      .set({ cancelFailedAt: this.#now() })
      .executeTakeFirst()
      .catch(() => undefined);
  }

  #deferredCheckouts(db: Database) {
    // Read Stripe's stored JSON as text to preserve its snake-case wire keys.
    return db
      .selectFrom("cloudComputerStripeEvents")
      .select(["id", "type", "receivedAt", sql<string>`deferred_checkout::text`.as("checkoutJson")])
      .where("deferredCheckout", "is not", null)
      .orderBy("receivedAt")
      .execute();
  }

  async unresolvedCheckouts() {
    const [paidAttempts, events] = await Promise.all([
      this.#db
        .selectFrom("cloudComputerCheckouts")
        .select(["accountId", "requestId", "stripeSessionId", "paidAt", "targetComputerId"])
        .where("status", "=", "open")
        .where("paidAt", "is not", null)
        .orderBy("paidAt")
        .execute(),
      this.#deferredCheckouts(this.#db),
    ]);
    return {
      paidAttempts,
      deferredEvents: events.map(({ id, receivedAt, checkoutJson }) => {
        const parsed = StripePaidCheckoutSchema.safeParse(JSON.parse(checkoutJson));
        if (!parsed.success) return { eventId: id, receivedAt, invalidPayment: true };
        const { id: sessionId, subscription, metadata } = parsed.data;
        return {
          eventId: id,
          receivedAt,
          stripeSessionId: sessionId,
          stripeSubscriptionId: subscription,
          accountId: metadata.account_id,
          requestId: metadata.request_id,
        };
      }),
    };
  }

  async provisionerLease() {
    const result = await sql<{ holder: string; expiresAt: Date }>`
      select holder, expires_at as "expiresAt" from cloud_computer_provisioner_lease where singleton
    `.execute(this.#db);
    const lease = result.rows[0];
    return lease ? { ...lease, expired: lease.expiresAt <= this.#now() } : null;
  }

  async releaseProvisionerLease(holder: string) {
    const result = await sql`
      delete from cloud_computer_provisioner_lease
      where singleton and holder = ${holder}::uuid and expires_at <= ${this.#now()}
      returning holder
    `.execute(this.#db);
    if (result.rows.length !== 1)
      throw new ControlPlaneError("conflict", "The holder does not have an expired lease");
  }

  /** Ends a lease its holder gives back; its pool network stays for the next holder's Homes. */
  async giveBackLease(holder: string): Promise<boolean> {
    const now = this.#now();
    const result = await sql`
      update cloud_computer_provisioner_lease set expires_at = ${now}
      where singleton and holder = ${holder}::uuid and expires_at > ${now}
      returning holder
    `.execute(this.#db);
    return result.rows.length === 1;
  }

  async lease(
    holder: string,
    acquire: boolean,
    poolNetwork?: string,
    sharedReady?: CloudComputerSharedReadiness,
  ): Promise<boolean> {
    const now = this.#now();
    const expires = new Date(now.getTime() + 10 * 60_000);
    const network = poolNetwork ?? null;
    // A successful shared reconciliation is deliberately much shorter-lived
    // than the controller lease. A failed rollout must not keep selling.
    const readyUntil = sharedReady ? new Date(now.getTime() + 120_000) : null;
    const profile = sharedReady ? JSON.stringify(sharedReady) : null;
    const result = acquire
      ? await sql`
          insert into cloud_computer_provisioner_lease
            (singleton, holder, expires_at, pool_network, shared_ready_until, shared_profile)
          values (true, ${holder}::uuid, ${expires}, ${network}::cidr, ${readyUntil}::timestamptz, ${profile}::jsonb)
          on conflict (singleton) do update set
            shared_ready_until = case
              when excluded.shared_ready_until is not null then excluded.shared_ready_until
              when cloud_computer_provisioner_lease.holder = excluded.holder
                and cloud_computer_provisioner_lease.expires_at > ${now}
                and (excluded.pool_network is null or excluded.pool_network = cloud_computer_provisioner_lease.pool_network)
              then cloud_computer_provisioner_lease.shared_ready_until end,
            shared_profile = case
              when excluded.shared_profile is not null then excluded.shared_profile
              when cloud_computer_provisioner_lease.holder = excluded.holder then cloud_computer_provisioner_lease.shared_profile end,
            holder = excluded.holder,
            expires_at = excluded.expires_at,
            pool_network = case
              when ${network}::cidr is not null then ${network}::cidr
              when cloud_computer_provisioner_lease.holder = excluded.holder then cloud_computer_provisioner_lease.pool_network
              else null
            end
          where cloud_computer_provisioner_lease.expires_at <= ${now}
             or cloud_computer_provisioner_lease.holder = excluded.holder
          returning holder
        `.execute(this.#db)
      : await sql`
          update cloud_computer_provisioner_lease set expires_at = ${expires}
          where singleton and holder = ${holder}::uuid and expires_at > ${now} returning holder
        `.execute(this.#db);
    return result.rows.length === 1;
  }

  async check(id: CloudComputerId, check: CloudComputerCheck): Promise<boolean> {
    return this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (check.operation === "orphan") return !row || row.tombstonedAt !== null;
      if (row?.personalLinux || check.operation === "shared") {
        return Boolean(
          check.operation === "shared" &&
          row?.personalLinux &&
          row.revision === check.revision &&
          row.generation === check.generation &&
          row.sharedVolumeId === check.volumeId &&
          !row.tombstonedAt &&
          !(row.deletionRequestedAt && row.state === "active"),
        );
      }
      if (check.operation === "finish-provider-write") {
        if (!row || row.tombstonedAt) return false;
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({
            pendingProviderWrites: JSON.stringify(
              row.pendingProviderWrites.filter(({ token }) => token !== check.token),
            ),
          })
          .executeTakeFirst();
        return true;
      }
      if (
        !row ||
        row.revision !== check.revision ||
        row.tombstonedAt !== null ||
        (row.deletionRequestedAt && row.state === "active")
      )
        return false;
      if (
        check.operation === "recover-provider-write" ||
        check.operation === "send-provider-write"
      ) {
        const write = row.pendingProviderWrites.find(({ token }) => token === check.token);
        if (!write) return check.operation === "recover-provider-write";
        const expired =
          !!write.recoverAfter && Date.parse(write.recoverAfter) <= this.#now().getTime();
        if (check.operation === "send-provider-write") {
          if (row.state !== "active" || expired) return false;
          if (!write.dispatched) {
            await tx
              .updateTable("cloudComputers")
              .where("id", "=", id)
              .set({
                pendingProviderWrites: JSON.stringify(
                  row.pendingProviderWrites.map((entry) =>
                    entry.token === write.token
                      ? {
                          ...entry,
                          dispatched: true,
                          recoverAfter: new Date(
                            this.#now().getTime() + dispatchedWriteGraceMs,
                          ).toISOString(),
                        }
                      : entry,
                  ),
                ),
              })
              .executeTakeFirstOrThrow();
          }
          return true;
        }
        if (!expired) return false;
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({
            pendingProviderWrites: JSON.stringify(
              row.pendingProviderWrites.filter(({ token }) => token !== check.token),
            ),
          })
          .executeTakeFirstOrThrow();
        return true;
      }
      if (check.operation === "create") return needsVm(row) && Boolean(row.bootstrapDigest);
      if (check.operation === "begin-provider-write") {
        const { write } = check;
        if (
          row.state !== "active" ||
          write.generation !== row.generation ||
          row.pendingProviderWrites.some(({ kind }) => kind === write.kind) ||
          // A rebuild is bound to the last observed VM and a verified disk.
          // It must never mint a fresh bootstrap or rescue an unclaimed generation.
          (write.kind === "create" &&
            (write.serverRef
              ? write.serverRef !== row.providerServerRef ||
                !row.bootDiskRef ||
                !row.bootCompletedAt ||
                !row.deploymentId ||
                row.dnsQuarantined
              : !needsVm(row) || !row.bootstrapDigest)) ||
          (write.kind === "power-on" &&
            (write.serverRef
              ? write.serverRef !== row.providerServerRef
              : String(write.serverId) !== row.providerServerId))
        )
          return false;
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({
            pendingProviderWrites: JSON.stringify([
              ...row.pendingProviderWrites,
              {
                ...write,
                dispatched: false,
                recoverAfter: new Date(this.#now().getTime() + providerWriteGraceMs).toISOString(),
              },
            ]),
            ...(write.kind === "create" ? { createAttempted: true } : {}),
          })
          .executeTakeFirst();
      }
      return true;
    });
  }

  async bootComplete(id: CloudComputerId, input: CloudComputerBootCompleteRequest): Promise<void> {
    await this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const replay = equalSecretDigests(
        bootDigest(row ?? { id, generation: 0 }, input.bootstrapToken),
        row?.completedBootDigest ?? emptyDigest,
      );
      if (
        row?.bootCompletedAt &&
        replay &&
        row.hostname === input.hostname &&
        row.state === "active" &&
        row.deploymentId === input.identity.deploymentId &&
        row.hostKeyFingerprint === input.identity.hostKeyFingerprint
      )
        return;
      if (!validBoot(row, id, input, this.#now())) throw invalidBoot();
      // A computer taking over the account's Opensteer makes none of its own: it adopts by a move.
      if (row.adoptDeploymentId)
        throw new ControlPlaneError(
          "conflict",
          "This Cloud Computer adopts an existing Opensteer",
          {
            reason: "main-computer-target-unavailable",
          },
        );
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({
          ...clearBootToken,
          completedBootDigest: row.bootstrapDigest,
          bootCompletedAt: this.#now(),
          deploymentId: input.identity.deploymentId,
          hostKeyFingerprint: input.identity.hostKeyFingerprint,
        })
        .executeTakeFirst();
    });
  }

  async desired(after?: CloudComputerId, limit = 100, provider?: "google" | "shared-v1") {
    let query = this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("tombstonedAt", "is", null)
      .orderBy("id")
      .limit(limit + 1);
    if (after) query = query.where("id", ">", after);
    const rows = await query.execute();
    const page = rows.slice(0, limit);
    // Older reconcilers strip unknown fields and would try to start a
    // dedicated VM. Never return an ambiguous or incomplete inventory.
    if (provider !== "shared-v1" && page.some((row) => row.personalLinux))
      throw new ControlPlaneError(
        "conflict",
        "This deployment requires a shared Home provisioner.",
      );
    const computers = await Promise.all(
      page.map(async (snapshot) => {
        let row = snapshot;
        if (needsVm(row) && !row.bootstrapDigest) {
          row = await this.#db.transaction().execute(async (tx) => {
            const current = await lockedComputer(tx, snapshot.id);
            if (!needsVm(current) || current.bootstrapDigest) return current;
            const token = newSecret();
            return tx
              .updateTable("cloudComputers")
              .where("id", "=", current.id)
              .set({
                bootstrapDigest: bootDigest(current, token),
                sealedBootstrapToken: this.#options.cipher.seal(
                  `boot:${current.id}`,
                  current.generation,
                  token,
                ),
                bootstrapExpiresAt: null,
              })
              .returningAll()
              .executeTakeFirstOrThrow();
          });
        }
        const token =
          needsVm(row) &&
          row.sealedBootstrapToken &&
          (!row.bootstrapExpiresAt || row.bootstrapExpiresAt > this.#now())
            ? this.#options.cipher.open(`boot:${row.id}`, row.generation, row.sealedBootstrapToken)
            : undefined;
        return CloudComputerDesiredSchema.parse({
          id: row.id,
          generation: row.generation,
          revision: row.revision,
          providerServerId: row.providerServerId ? Number(row.providerServerId) : undefined,
          previousProviderServerId: row.previousProviderServerId
            ? Number(row.previousProviderServerId)
            : undefined,
          ...(row.personalLinux
            ? {
                ...(row.timeZone ? { timeZone: row.timeZone } : {}),
                shared: {
                  volumeId: row.sharedVolumeId,
                  release: { version: row.release.version, images: row.release.images },
                  ...(row.adoptDeploymentId ? { adoptsDeploymentId: row.adoptDeploymentId } : {}),
                },
                bootstrapReceiptRecorded: row.bootstrapReceiptAt !== null,
              }
            : provider
              ? {
                  providerServerRef: row.providerServerRef ?? undefined,
                  previousProviderServerRef: row.previousProviderServerRef ?? undefined,
                  bootstrapReceiptRecorded: row.bootstrapReceiptAt !== null,
                  ...(row.diskSnapshots ? { bootDiskRef: row.bootDiskRef } : {}),
                }
              : {}),
          ipv6Enabled: row.ipv6Enabled,
          bootCompleted: row.bootCompletedAt !== null,
          ...(waitingToAdopt(row) ? { waitingToAdopt: true } : {}),
          ...(row.dnsQuarantined ? { dnsQuarantined: true } : {}),
          ...(row.pendingProviderWrites.length
            ? {
                pendingProviderWrites: provider
                  ? row.pendingProviderWrites
                  : row.pendingProviderWrites.map((write) => {
                      const legacy = { ...write };
                      delete legacy.serverRef;
                      return legacy;
                    }),
              }
            : {}),
          state: row.state,
          hostname: row.hostname,
          ...(this.#appHostSuffix(row) !== null
            ? { appHostSuffix: this.#appHostSuffix(row)! }
            : {}),
          region: row.region,
          serverType: provider && row.serverType === "default" ? null : row.serverType,
          release: row.release,
          readinessStartedAt: row.readinessStartedAt.toISOString(),
          ...(row.deploymentId
            ? {
                observedIdentity: {
                  deploymentId: row.deploymentId,
                  hostKeyFingerprint: row.hostKeyFingerprint,
                },
              }
            : {}),
          ...(token ? { bootstrapToken: token } : {}),
        });
      }),
    );
    return { computers, ...(rows.length > limit ? { next: page.at(-1)!.id } : {}) };
  }

  async report(report: CloudComputerReport) {
    const result = await this.#db.transaction().execute(async (tx) => {
      const forgotten =
        report.phase === "deleted" ? await lockHomeReferences(tx, report.id) : undefined;
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", report.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (
        !row ||
        (forgotten && !sameHomeReferences(forgotten, row)) ||
        row.revision !== report.revision ||
        row.generation !== report.generation ||
        row.tombstonedAt !== null ||
        !phaseMatchesState(row.state, report.phase) ||
        row.personalLinux !== Boolean(report.shared) ||
        (row.personalLinux &&
          (report.providerServerId !== null ||
            report.providerServerRef ||
            report.bootDiskRef ||
            (report.phase !== "deleted" &&
              report.shared?.volumeId !== row.sharedVolumeId &&
              (row.sharedVolumeId ||
                report.phase !== "booting" ||
                !row.bootstrapDigest ||
                row.deletionRequestedAt ||
                row.bootCompletedAt)) ||
            (report.phase === "ready" && (!row.sharedVolumeId || row.dnsQuarantined)))) ||
        ((report.phase === "deleted" || report.phase === "suspended") &&
          row.pendingProviderWrites.length !== 0) ||
        (report.phase === "ready" &&
          (!row.bootCompletedAt ||
            !report.observedIdentity ||
            (row.diskSnapshots && !row.personalLinux && !report.bootDiskRef))) ||
        (report.bootDiskRef !== undefined &&
          (!row.diskSnapshots ||
            // Readiness may establish the first pin. Replacing it requires
            // an explicit, revision-fenced recovery while the Home is stopped.
            (row.bootDiskRef !== null && report.bootDiskRef !== row.bootDiskRef) ||
            !report.providerServerRef ||
            report.providerServerRef !== row.providerServerRef))
      ) {
        return { recorded: false, kick: false, newlyFailed: false };
      }
      const identity = report.observedIdentity;
      if (
        row.deploymentId &&
        identity &&
        (identity.deploymentId !== row.deploymentId ||
          identity.hostKeyFingerprint !== row.hostKeyFingerprint)
      ) {
        throw new ControlPlaneError("conflict", "Cloud Computer Home identity changed");
      }
      const now = this.#now();
      // A deadline failure is about the attempt it judged (`judgedReadinessStartedAt`, the clock
      // the provisioner read in the desired state). One that names any attempt but the row's
      // current one is about an attempt that is over: it changes nothing, whatever the row's phase
      // (a retried copy, one judged before a Resume, a replacement or the outage after it). One
      // that names the current attempt of a row still ready is the first news of an outage: the
      // provisioner read the clock while the row was ready, so it is recorded as booting, and the
      // outage and a new attempt begin; any later copy of it names a past attempt. One for a row
      // already waiting to adopt is likewise stale (it raced with `/boot`, or came from an older
      // provisioner): waiting to adopt has no readiness deadline, so it stays booting without an
      // error. One that names the current attempt of any other row already down is accepted:
      // failed. The account owns the clock, so this is decided here, under the row lock.
      const deadline = report.lastError === cloudComputerReadinessDeadline;
      const judged = report.judgedReadinessStartedAt;
      const current =
        judged !== undefined && Date.parse(judged) === row.readinessStartedAt.getTime();
      if (deadline && !current) return { recorded: true, kick: false, newlyFailed: false };
      const stale = deadline && (row.phase === "ready" || waitingToAdopt(row));
      const phase = stale ? "booting" : report.phase;
      const lastError = stale ? null : report.lastError;
      const ready = phase === "ready";
      const deleted = phase === "deleted";
      // Out of ready while active: an outage begins, and the attempt's clock starts again.
      const outageBegins =
        row.state === "active" &&
        row.phase === "ready" &&
        (phase === "booting" || phase === "failed" || phase === "provisioning");
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", row.id)
        .set({
          phase: deleted ? "deleting" : phase,
          ipv4: report.ipv4,
          ipv6: report.ipv6,
          // Retain the last server observation through transient provider failures.
          providerServerId: deleted
            ? null
            : (report.providerServerId?.toString() ?? row.providerServerId),
          providerServerRef: deleted ? null : (report.providerServerRef ?? row.providerServerRef),
          bootDiskRef: deleted ? null : (report.bootDiskRef ?? row.bootDiskRef),
          sharedVolumeId: deleted ? null : (report.shared?.volumeId ?? row.sharedVolumeId),
          lastError,
          reportedAt: now,
          updatedAt: now,
          ...(ready ? { everReady: true, generationReady: true, dnsQuarantined: false } : {}),
          ...(ready && (row.phase !== "ready" || row.readyAt === null) ? { readyAt: now } : {}),
          // When the current outage began: kept while it stays down, cleared once it is ready.
          downAt: ready ? null : (row.downAt ?? now),
          ...(lastError ===
          "The Cloud Computer reported a different Home identity for this generation."
            ? { dnsQuarantined: true }
            : {}),
          ...(deleted ? clearBootToken : {}),
          ...(row.bootstrapDigest &&
          !row.bootstrapExpiresAt &&
          (report.providerServerId || report.providerServerRef || report.shared?.volumeId)
            ? {
                bootstrapExpiresAt: new Date(now.getTime() + bootstrapLifetimeMs),
                readinessStartedAt: now,
              }
            : {}),
          ...(outageBegins
            ? {
                readinessStartedAt: now,
                ...outageBegin(row, now, this.#stableMs),
              }
            : {}),
          ...(deleted
            ? {
                vmDestroyedAt: row.vmDestroyedAt ?? now,
                deploymentId: null,
                hostKeyFingerprint: null,
              }
            : {}),
        })
        .executeTakeFirst();
      if (deleted) {
        await forgetHome(tx, row, true);
        await tx
          .updateTable("cloudComputerEgressEndpoints")
          .set({ computerId: null, needsRotation: true })
          .where("computerId", "=", row.id)
          .executeTakeFirst();
        await tx
          .updateTable("cloudComputerBackupTargets")
          .set({ computerId: null, purgeComputerId: row.id, needsRotation: true })
          .where("computerId", "=", row.id)
          .executeTakeFirst();
      }
      return {
        recorded: true,
        kick: ready && row.bootstrapReceiptAt === null,
        setup:
          ready && row.personalLinux && !row.workspaceAllocated && row.bootstrapReceiptAt !== null,
        // Said once, as the setup turns failed; the watch keeps saying it while it stays so.
        newlyFailed: phase === "failed" && row.phase !== "failed",
      };
    });
    if (result.setup) await this.#ensurePrimaryComputer(report.id);
    if (result.recorded && report.phase === "deleted") {
      await this.#eraseBackupKey(report.id).catch(() =>
        this.#billingAttention("Cloud Computer backup key destruction is pending."),
      );
    }
    return result;
  }

  async #eraseBackupKey(id: CloudComputerId) {
    await this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .select([
          "vmDestroyedAt",
          "backupsUnreadableAt",
          "backupKeyProject",
          "browserSlotErasedAt",
          "workspaceAllocated",
          "diskSnapshots",
        ])
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row?.vmDestroyedAt || row.backupsUnreadableAt || row.workspaceAllocated) return;
      // A snapshot Home reaches vmDestroyedAt only after the provider has removed
      // every instance, disk and snapshot. It never had a repository or vault key.
      if (!row.diskSnapshots) await this.#vault(row.backupKeyProject ?? undefined).destroy(id);
      const now = this.#now();
      const settled = row.browserSlotErasedAt !== null;
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({
          backupKeyVersion: null,
          backupsUnreadableAt: now,
          ...(row.diskSnapshots ? { backupObjectsRemovedAt: now } : {}),
          updatedAt: now,
          ...(settled ? { phase: "deleted", tombstonedAt: now } : {}),
        })
        .executeTakeFirstOrThrow();
    });
  }

  async reconcileBackupErasure(onError: () => void) {
    const due = await this.#db
      .selectFrom("cloudComputers")
      .select("id")
      .where("vmDestroyedAt", "is not", null)
      .where("backupObjectsRemovedAt", "is", null)
      .orderBy(sql`backup_cleanup_attempted_at asc nulls first`)
      .orderBy("id")
      .limit(8)
      .execute();
    for (const { id } of due) {
      await this.#db
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ backupCleanupAttemptedAt: this.#now() })
        .executeTakeFirst();
      try {
        await this.#eraseBackupKey(id);
        await this.#purgeOneBackupPage(id);
      } catch {
        onError();
      }
    }
  }

  async #purgeOneBackupPage(id: CloudComputerId) {
    await this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .select("id")
        .where("id", "=", id)
        .where("backupsUnreadableAt", "is not", null)
        .where("backupObjectsRemovedAt", "is", null)
        .forNoKeyUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!row) return;

      const target = await tx
        .selectFrom("cloudComputerBackupTargets")
        .selectAll()
        .where("purgeComputerId", "=", id)
        .orderBy("id")
        .limit(1)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (target) {
        const { endpoint, bucket, prefix, region } = target;
        const { cipher } = this.#options;
        const [accessKey, secret] = target.sealedCredentials.split(":");
        const purge = this.#options.purgeBackupStep ?? purgeBackupObjects;
        if (
          !(await purge({
            endpoint,
            bucket,
            prefix,
            region,
            accessKeyId: cipher.open(`backup-access:${target.id}`, 1, accessKey!),
            secretAccessKey: cipher.open(`backup-secret:${target.id}`, 1, secret!),
          }))
        )
          return;
        await tx
          .updateTable("cloudComputerBackupTargets")
          .where("id", "=", target.id)
          .set({ purgeComputerId: null, sealedCredentials: "" })
          .executeTakeFirstOrThrow();
      }
      const remaining = await tx
        .selectFrom("cloudComputerBackupTargets")
        .select("id")
        .where("purgeComputerId", "=", id)
        .executeTakeFirst();
      if (!remaining) {
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({ backupObjectsRemovedAt: this.#now() })
          .executeTakeFirstOrThrow();
      }
    });
  }

  async boot(
    id: CloudComputerId,
    input: CloudComputerBootRequest,
    acceptsSnapshots = false,
  ): Promise<CloudComputerNegotiatedBoot> {
    return this.#db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`cloud-computer-boot:${id}`},0))`.execute(
        tx,
      );
      // Locks in the declared order (owner, then OAuth client, then the Cloud
      // Computer), as Account deletion takes them: the client written below is
      // the owner's, and taking the computer first would wait on them reversed.
      const locked = await tx
        .selectFrom("cloudComputers")
        .select("accountId")
        .where("id", "=", id)
        .executeTakeFirst();
      if (locked?.accountId)
        await tx
          .selectFrom("users")
          .select("id")
          .where("id", "=", locked.accountId)
          .forKeyShare()
          .executeTakeFirst();
      await tx
        .selectFrom("oauthClients")
        .select("id")
        .where("clientId", "=", `occ_${id.slice("cc_".length)}`)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const snapshot = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!validBoot(snapshot, id, input, this.#now()) || !snapshot.setupCodeDigest)
        throw invalidBoot();
      if (snapshot.diskSnapshots && !acceptsSnapshots)
        throw new ControlPlaneError(
          "conflict",
          "Update the Home installer before booting this disk",
        );
      const owner = snapshot.accountId;
      if (!owner || owner !== locked?.accountId) throw invalidBoot();
      // Review C1: without it this Home would have no path to its browser, for good. The
      // installer retries a 503 until the provisioner's lease names the pool network. Decided
      // before any credential is prepared or the backup key vault is written, so a retry writes
      // nothing.
      const poolNetwork = await this.#poolNetwork(tx);
      if (!poolNetwork)
        throw new ControlPlaneError(
          "unavailable",
          "The browser pool's network is not known yet; the Cloud Computer will boot once it is",
        );
      const { managedHome, credentials } = await this.#prepareManagedHome(tx, snapshot, owner);
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (
        !validBoot(row, id, input, this.#now()) ||
        !row.setupCodeDigest ||
        row.revision !== snapshot.revision ||
        row.oidcClientId !== snapshot.oidcClientId
      )
        throw invalidBoot();
      if (credentials) {
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set(credentials)
          .executeTakeFirstOrThrow();
      }
      return {
        managedHome,
        ...(row.adoptDeploymentId
          ? { adoptsDeploymentId: DeploymentIdSchema.parse(row.adoptDeploymentId) }
          : {}),
        ipv6Enabled: row.ipv6Enabled,
        hostname: row.hostname,
        appHostSuffix: this.#appHostSuffix(row),
        accountOrigin: this.#options.accountOrigin.origin,
        ...this.#portal(),
        setupCodeDigest: row.setupCodeDigest,
        release: CloudComputerBootReleaseSchema.parse({
          version: row.release.version,
          images: row.release.images,
        }),
        releaseManifestUrl: this.#options.config.releaseManifestUrl,
        // Its browser runs on a pool host, which alone holds its egress password (T9).
        browserPool: true as const,
        // The pool network its firewall may reach, and nothing else private.
        browserPoolNetwork: poolNetwork,
        ...(row.diskSnapshots
          ? { storage: "disk-snapshots" as const }
          : { backup: await this.#repositoryCredentials(tx, row) }),
      };
    });
  }

  async #repositoryCredentials(tx: TransactionDb, row: Computer) {
    const { id } = row;
    const { cipher } = this.#options;
    const backup = await tx
      .selectFrom("cloudComputerBackupTargets")
      .selectAll()
      .where("computerId", "=", id)
      .executeTakeFirst();
    if (!backup)
      throw new ControlPlaneError("unavailable", "A backup target has not been assigned");
    const accessKeyId = cipher.open(
      `backup-access:${backup.id}`,
      1,
      backup.sealedCredentials.split(":")[0]!,
    );
    const secretAccessKey = cipher.open(
      `backup-secret:${backup.id}`,
      1,
      backup.sealedCredentials.split(":")[1]!,
    );
    const vault = this.#vault(row.backupKeyProject ?? undefined);
    const password = row.backupKeyVersion
      ? await vault.read(id, row.backupKeyVersion)
      : newSecret();
    if (!row.backupKeyVersion) {
      const backupKeyVersion = await vault.issue(id, password);
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ backupKeyVersion })
        .executeTakeFirstOrThrow();
    }
    const { endpoint: backupEndpoint, bucket, prefix } = backup;
    return {
      endpoint: backupEndpoint,
      bucket,
      prefix,
      accessKeyId,
      secretAccessKey,
      repository: `s3:${backupEndpoint}/${bucket}/${prefix}`,
      password,
    };
  }

  /**
   * The network the provisioner holding the lease creates pool hosts in, with the ports this
   * account publishes in each Home's pool target: one source for each.
   */
  async #poolNetwork(tx: TransactionDb) {
    const result = await sql<{ poolNetwork: string | null }>`
      select host(pool_network) || '/' || masklen(pool_network) as "poolNetwork"
        from cloud_computer_provisioner_lease where singleton
    `.execute(tx);
    const cidr = result.rows[0]?.poolNetwork;
    if (!cidr) return undefined;
    const { agentPort, relayPort } = this.#options.config.browserPool;
    return CloudComputerBrowserPoolNetworkSchema.parse({ cidr, agentPort, relayPort });
  }

  #egressCredentials(endpoint: Selectable<CloudComputerEgressEndpointTable>) {
    if (endpoint.url === null || endpoint.username === null) return;
    const password = this.#options.cipher.open(`egress:${endpoint.id}`, 1, endpoint.sealedPassword);
    const normalized = normalizeEgressEndpoint({
      url: endpoint.url,
      username: endpoint.username,
      password,
    });
    return normalized.ok ? normalized.value : undefined;
  }

  async #assignEgress(tx: TransactionDb, id: CloudComputerId) {
    const endpoints = tx.selectFrom("cloudComputerEgressEndpoints").selectAll();
    const assigned = await endpoints.where("computerId", "=", id).executeTakeFirst();
    let endpoint: Selectable<CloudComputerEgressEndpointTable> | undefined;
    if (assigned) {
      // Y6: never serve an already-assigned row that fails the strict egress rule.
      endpoint = this.#egressCredentials(assigned) ? assigned : undefined;
    } else {
      // Y6: scan free rows in id order with skipLocked and skip any legacy invalid row without assigning it.
      let afterId: string | undefined;
      while (!endpoint) {
        let query = endpoints
          .where("url", "is not", null)
          .where("computerId", "is", null)
          .where("needsRotation", "=", false)
          .orderBy("id")
          .forNoKeyUpdate()
          .skipLocked()
          .limit(1);
        if (afterId !== undefined) query = query.where("id", ">", afterId);
        const candidate = await query.executeTakeFirst();
        if (!candidate) break;
        afterId = candidate.id;
        if (this.#egressCredentials(candidate)) {
          await tx
            .updateTable("cloudComputerEgressEndpoints")
            .set({ computerId: id })
            .where("id", "=", candidate.id)
            .executeTakeFirst();
          endpoint = candidate;
        }
      }
    }
    await tx
      .updateTable("cloudComputers")
      .set({ egressUnavailable: !endpoint })
      .where("id", "=", id)
      .where("egressUnavailable", "!=", !endpoint)
      .executeTakeFirst();
    return endpoint;
  }

  async assignEgress(id: CloudComputerId) {
    return this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row) throw missing();
      if (
        row.state !== "active" ||
        row.deletionRequestedAt ||
        !row.bootCompletedAt ||
        !row.accountId
      )
        throw new ControlPlaneError("conflict", "The Cloud Computer must be active and booted");
      const endpoint = await this.#assignEgress(tx, id);
      if (!endpoint)
        throw new ControlPlaneError("unavailable", "No browser egress endpoint is available");
      return { endpointId: endpoint.id, publicAddress: endpoint.publicAddress };
    });
  }

  async #requireBootedHome(
    tx: Database,
    id: CloudComputerId,
    authorization: string | undefined,
    lock: "share" | "read",
  ) {
    const basic = /^Basic ([A-Za-z0-9+/]{1,256}={0,2})$/iu.exec(authorization ?? "");
    const [clientId, clientSecret, extra] = basic
      ? Buffer.from(basic[1]!, "base64").toString("utf8").split(":")
      : [];
    const credentials =
      extra === undefined
        ? CloudComputerManagedHomeSchema.shape.oidc.safeParse({ clientId, clientSecret })
        : undefined;
    const unauthorized = () => new ControlPlaneError("unauthorized", "Invalid Home credentials");
    if (!credentials?.success) throw unauthorized();
    const query = tx.selectFrom("cloudComputers").selectAll().where("id", "=", id);
    const row = await (lock === "read" ? query : query.forShare()).executeTakeFirst();
    const expected = row?.sealedOidcClientSecret
      ? digestSecret(
          this.#options.cipher.open(`oidc:${id}`, row.generation, row.sealedOidcClientSecret),
        )
      : emptyDigest;
    const valid = equalSecretDigests(digestSecret(credentials.data.clientSecret), expected);
    if (
      !valid ||
      !row?.bootCompletedAt ||
      row.deletionRequestedAt ||
      row.state !== "active" ||
      row.oidcClientId !== credentials.data.clientId ||
      !row.accountId
    )
      throw unauthorized();
    return row;
  }

  #verifyHomeOidcCredentials(
    id: CloudComputerId,
    row: Computer | undefined,
    authorization: string | undefined,
  ): {
    readonly accountId: ControlPlaneAccountId;
    readonly claimantKey: string;
    readonly row: Computer;
  } {
    const basic = /^Basic ([A-Za-z0-9+/]{1,256}={0,2})$/iu.exec(authorization ?? "");
    const [clientId, clientSecret, extra] = basic
      ? Buffer.from(basic[1]!, "base64").toString("utf8").split(":")
      : [];
    const credentials =
      extra === undefined
        ? CloudComputerManagedHomeSchema.shape.oidc.safeParse({ clientId, clientSecret })
        : undefined;
    const unauthorized = () => new ControlPlaneError("unauthorized", "Invalid Home credentials");
    if (!credentials?.success) throw unauthorized();
    const expected = row?.sealedOidcClientSecret
      ? digestSecret(
          this.#options.cipher.open(`oidc:${id}`, row.generation, row.sealedOidcClientSecret),
        )
      : emptyDigest;
    if (
      !row ||
      !equalSecretDigests(digestSecret(credentials.data.clientSecret), expected) ||
      row.deletionRequestedAt ||
      row.tombstonedAt ||
      row.state !== "active" ||
      row.billingStatus !== "active" ||
      row.oidcClientId !== credentials.data.clientId ||
      !row.accountId
    )
      throw unauthorized();
    return {
      accountId: row.accountId,
      claimantKey: cloudComputerClaimantKey(row.generation, credentials.data.clientSecret),
      row,
    };
  }

  /**
   * The Home on a computer waiting to take over the account's Opensteer, by the same OIDC client
   * credentials its other calls present; it has not finished booting a Home of its own. Its
   * claimant key is derived from that secret, so its retries are recognised as the same claimer.
   */
  async adoptingHome(id: CloudComputerId, authorization: string | undefined) {
    return this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      const verified = this.#verifyHomeOidcCredentials(id, row, authorization);
      return {
        accountId: verified.accountId,
        deploymentId: verified.row.adoptDeploymentId
          ? DeploymentIdSchema.parse(verified.row.adoptDeploymentId)
          : null,
        claimantKey: verified.claimantKey,
      };
    });
  }

  /**
   * Authenticates an adopted Cloud Computer checking its transfer status, including after a flip
   * has moved `adoptDeploymentId` onto `deploymentId` so a winning target still learns it won.
   */
  async transferStatusHome(id: CloudComputerId, authorization: string | undefined) {
    return this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      const verified = this.#verifyHomeOidcCredentials(id, row, authorization);
      const targetDeploymentId = verified.row.adoptDeploymentId ?? verified.row.deploymentId;
      return {
        accountId: verified.accountId,
        deploymentId: targetDeploymentId ? DeploymentIdSchema.parse(targetDeploymentId) : null,
        claimantKey: verified.claimantKey,
      };
    });
  }

  /**
   * Marks an adopting Cloud Computer as needing attention because its transfer was cancelled or
   * taken over by another computer, after the controller has stopped waiting and cleared its local
   * attempt volumes. Re-verifies the transfer state under lock so a computer holding Opensteer can
   * never mark itself as not holding it.
   */
  async recordAdoptionNotHolding(
    id: CloudComputerId,
    authorization: string | undefined,
    input: CloudComputerTransferNotHoldingRequest,
  ): Promise<{ readonly recorded: true; readonly waiting?: true }> {
    const candidate = await this.#db
      .selectFrom("cloudComputers")
      .select(["adoptDeploymentId", "deploymentId"])
      .where("id", "=", id)
      .executeTakeFirst();
    const lockDeploymentId = candidate?.adoptDeploymentId ?? candidate?.deploymentId ?? null;
    return this.#db.transaction().execute(async (tx) => {
      if (lockDeploymentId) {
        await tx
          .selectFrom("deployments")
          .select("id")
          .where("id", "=", lockDeploymentId as never)
          .forNoKeyUpdate()
          .executeTakeFirst();
      }
      const transfer = lockDeploymentId
        ? await tx
            .selectFrom("deploymentTransfers")
            .select([
              "id",
              "deploymentId",
              "state",
              "claimerKind",
              "claimerComputerId",
              "claimantHash",
            ])
            .where("id", "=", input.transferId)
            .where("deploymentId", "=", lockDeploymentId as never)
            .forNoKeyUpdate()
            .executeTakeFirst()
        : undefined;
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const verified = this.#verifyHomeOidcCredentials(id, row, authorization);
      if (
        verified.row.adoptDeploymentId === null &&
        verified.row.deploymentId === null &&
        (verified.row.claimError === cloudComputerAdoptionReplacedError ||
          verified.row.claimError === cloudComputerAdoptionCancelledError)
      ) {
        return { recorded: true as const };
      }
      if (verified.row.deploymentId !== null) {
        throw new ControlPlaneError("conflict", "This Cloud Computer already holds Opensteer");
      }
      if (
        !verified.row.adoptDeploymentId ||
        !transfer ||
        transfer.deploymentId !== verified.row.adoptDeploymentId
      ) {
        throw new ControlPlaneError("not_found", "Transfer not found");
      }
      const expectedClaimantHash = createHash("sha256")
        .update(`cloud-computer\0${verified.claimantKey}`)
        .digest("base64url");
      const holdsCurrentClaim =
        transfer.claimerKind === "cloud-computer" &&
        transfer.claimerComputerId === id &&
        transfer.claimantHash !== null &&
        equalSecretDigests(digestSecret(transfer.claimantHash), digestSecret(expectedClaimantHash));
      // A late report for a transfer another has replaced (the source cancelled it and began a new
      // one for this computer): this computer still waits.
      // Asked before the report itself is judged, so a report whose reason is out of date by now
      // (the transfer it names was cancelled since) still sends the computer back to waiting.
      const open = await tx
        .selectFrom("deploymentTransfers")
        .select("target")
        .where("deploymentId", "=", verified.row.adoptDeploymentId as never)
        .where("id", "!=", transfer.id)
        .where("state", "in", ["preparing", "ready"])
        .execute();
      if (
        open.some((other) => {
          const target = TransferTargetSchema.safeParse(other.target);
          return (
            target.success && target.data.kind === "cloud-computer" && target.data.computerId === id
          );
        })
      )
        return { recorded: true as const, waiting: true as const };
      // This computer still holds the claim of a transfer that is still open, so what it kept of
      // that claim is out of date (its own late request replaced the token it saved, or it
      // reported too soon). It is still the computer Opensteer moves to: it waits and claims again.
      if (holdsCurrentClaim && (transfer.state === "preparing" || transfer.state === "ready"))
        return { recorded: true as const, waiting: true as const };
      // What the transfer is now decides, not the reason the computer recorded when it stopped:
      // it does not hold a cancelled transfer, nor one that is ready or completed under another
      // claim.
      const notHolding =
        transfer.state === "cancelled" ||
        ((transfer.state === "ready" || transfer.state === "completed") && !holdsCurrentClaim);
      if (!notHolding) {
        throw new ControlPlaneError(
          "conflict",
          "This Cloud Computer's transfer state does not match the reported reason",
        );
      }
      const now = this.#now();
      await tx
        .updateTable("cloudComputers")
        .set({
          adoptDeploymentId: null,
          claimError:
            transfer.state === "cancelled"
              ? cloudComputerAdoptionCancelledError
              : cloudComputerAdoptionReplacedError,
          claimNextAt: null,
          updatedAt: now,
        })
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      return { recorded: true as const };
    });
  }

  async egressForHome(id: CloudComputerId, authorization: string | undefined) {
    return this.#db.transaction().execute(async (tx) => {
      await this.#requireBootedHome(tx, id, authorization, "share");
      // T9: A Cloud Computer's egress password is held only by its pool host, never its Home.
      return {};
    });
  }

  /** The ports every Home's Host reaches its pool host on. */
  get poolPorts() {
    const { agentPort, relayPort } = this.#options.config.browserPool;
    return { agentPort, relayPort };
  }

  /** The pool network now, to a booted Home that proves its credentials (review S2). */
  async poolNetworkForHome(id: CloudComputerId, authorization: string | undefined) {
    return this.#db.transaction().execute(async (tx) => {
      await this.#requireBootedHome(tx, id, authorization, "share");
      const browserPoolNetwork = await this.#poolNetwork(tx);
      if (!browserPoolNetwork)
        throw new ControlPlaneError("unavailable", "The browser pool's network is not known yet");
      return { browserPoolNetwork };
    });
  }

  /** The account's portal for a Home's answers, when it has an HTTPS one. */
  #portal(): { portalOrigin?: string } {
    const portal = this.#options.portalOrigin;
    return portal?.protocol === "https:" ? { portalOrigin: portal.origin } : {};
  }

  /**
   * Derives a managed Home's app host suffix once from its stored identity and deployment config:
   * `<cc-label>.<appsDomain>` when a separate apps base domain is configured, or `null` when app
   * addresses are disabled (never defaulting to the Home's own domain).
   */
  #appHostSuffix(row: Pick<Computer, "id">): string | null {
    const { appsDomain } = this.#options.config;
    return appsDomain ? `${row.id.replace("_", "-")}.${appsDomain}` : null;
  }

  /** The feed this account gives now, to a booted Home that proves its credentials. */
  async releaseFeedForHome(id: CloudComputerId, authorization: string | undefined) {
    return this.#db.transaction().execute(async (tx) => {
      const row = await this.#requireBootedHome(tx, id, authorization, "share");
      const { installerSha256, installerUrl } = this.#options.config.release;
      return {
        releaseManifestUrl: this.#options.config.releaseManifestUrl,
        ...this.#portal(),
        appHostSuffix: this.#appHostSuffix(row),
        recipe: { url: installerUrl, sha256: installerSha256 },
      };
    });
  }

  /**
   * Keeps a Cloud Computer's latest health report, sent with the Home's OIDC credentials, in
   * place of the one before. Returns the codes in it that need someone now.
   */
  async reportHealthForHome(
    id: CloudComputerId,
    authorization: string | undefined,
    report: HomeHealthReport,
    supportsWorkspace = false,
  ): Promise<ProblemCode[]> {
    // Reject bad credentials without a transaction. Recheck under the row
    // lock so rotation or deletion between the read and write wins.
    await this.#requireBootedHome(this.#db, id, authorization, "read");
    const setup = await this.#db.transaction().execute(async (tx) => {
      const home = await this.#requireBootedHome(tx, id, authorization, "share");
      const workspaceGeneration = supportsWorkspace ? home.generation : null;
      const receivedAt = this.#now();
      await tx
        .insertInto("cloudComputerHealth")
        .values({ computerId: id, receivedAt, workspaceGeneration, report: JSON.stringify(report) })
        .onConflict((conflict) =>
          conflict
            .column("computerId")
            .doUpdateSet({ receivedAt, workspaceGeneration, report: JSON.stringify(report) }),
        )
        .execute();
      return (
        supportsWorkspace &&
        home.personalLinux &&
        !home.workspaceAllocated &&
        home.bootstrapReceiptAt
      );
    });
    if (setup) await this.#ensurePrimaryComputer(id);
    return [
      ...new Set(
        report.problems
          .filter(({ code }) => problemTable[code].severity === "needs-you")
          .map(({ code }) => code),
      ),
    ];
  }

  async setupCodeForReadyHome(
    id: CloudComputerId,
    generation: number,
  ): Promise<string | undefined> {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .select(["sealedSetupCode", "generation"])
      .where("id", "=", id)
      .where("generation", "=", generation)
      .where("state", "=", "active")
      .where("phase", "=", "ready")
      .where("bootstrapReceiptAt", "is", null)
      .executeTakeFirst();
    return row?.sealedSetupCode
      ? this.#options.cipher.open(id, row.generation, row.sealedSetupCode)
      : undefined;
  }

  /**
   * The managed Home's OIDC client and link credential, minted once per
   * generation inside the boot exchange so every retry hands out the same ones.
   */
  async #prepareManagedHome(tx: TransactionDb, row: Computer, owner: ControlPlaneAccountId) {
    const { cipher } = this.#options;
    let credentials:
      | Pick<Computer, "oidcClientId" | "sealedOidcClientSecret" | "sealedHostCredential">
      | undefined;
    const clientId = row.oidcClientId ?? `occ_${row.id.slice("cc_".length)}`;
    let secret = row.sealedOidcClientSecret
      ? cipher.open(`oidc:${row.id}`, row.generation, row.sealedOidcClientSecret)
      : undefined;
    if (!secret || !row.sealedHostCredential) {
      secret = createOAuthClientSecret();
      const now = this.#now();
      const registration = {
        clientSecret: hashCredential(secret),
        redirectUris: JSON.stringify([
          new URL(hostOidcCallbackPath, `https://${row.hostname}`).toString(),
        ]),
        userId: owner,
        updatedAt: now,
      };
      const updated = await tx
        .updateTable("oauthClients")
        .set(registration)
        .where("clientId", "=", clientId)
        .executeTakeFirst();
      if (updated.numUpdatedRows === 0n)
        await tx
          .insertInto("oauthClients")
          .values({
            ...registration,
            id: `oac_${randomUUID()}`,
            clientId,
            disabled: false,
            skipConsent: true,
            enableEndSession: false,
            subjectType: "public",
            scopes: JSON.stringify(["openid", "profile", "email"]),
            createdAt: now,
            name: "Opensteer Cloud Computer",
            uri: `https://${row.hostname}`,
            icon: null,
            contacts: null,
            tos: null,
            policy: null,
            softwareId: "opensteer-host",
            softwareVersion: null,
            softwareStatement: null,
            postLogoutRedirectUris: null,
            tokenEndpointAuthMethod: "client_secret_basic",
            grantTypes: JSON.stringify(["authorization_code"]),
            responseTypes: JSON.stringify(["code"]),
            applicationType: "web",
            requirePkce: true,
            referenceId: `cloud-computer:${row.id}`,
            metadata: { managedBy: "opensteer-control-plane", cloudComputerId: row.id },
          })
          .executeTakeFirstOrThrow();
      credentials = {
        oidcClientId: clientId,
        sealedOidcClientSecret: cipher.seal(`oidc:${row.id}`, row.generation, secret),
        sealedHostCredential: cipher.seal(
          `host-credential:${row.id}`,
          row.generation,
          createHostCredential(),
        ),
      };
    }
    return {
      credentials,
      managedHome: {
        cloudComputerId: row.id,
        generation: row.generation,
        oidc: { clientId, clientSecret: secret },
      },
    };
  }

  /** Leases the next ready Home whose claim is due; none when nothing is. */
  async claimDue(): Promise<CloudComputerClaimJob | undefined> {
    return this.#db.transaction().execute(async (tx) => {
      const now = this.#now();
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("state", "=", "active")
        .where("phase", "=", "ready")
        .where("bootstrapReceiptAt", "is", null)
        .where("claimError", "is", null)
        .where("tombstonedAt", "is", null)
        .where("deletionRequestedAt", "is", null)
        .where("deploymentId", "is not", null)
        .where("accountId", "is not", null)
        .where("adoptDeploymentId", "is", null)
        .where((eb) => eb.or([eb("claimNextAt", "is", null), eb("claimNextAt", "<=", now)]))
        .orderBy("readinessStartedAt")
        .limit(1)
        .forNoKeyUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!row) return undefined;
      const owner = row.accountId;
      if (!owner) return undefined;
      await tx
        .updateTable("cloudComputers")
        .set({
          claimAttempt: row.claimAttempt + 1,
          claimNextAt: new Date(now.getTime() + claimLeaseMs),
        })
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
      return {
        id: row.id,
        generation: row.generation,
        accountId: owner,
        hostname: row.hostname,
        deploymentId: row.deploymentId!,
        hostKeyFingerprint: row.hostKeyFingerprint!,
        attempt: row.claimAttempt + 1,
        revision: row.revision,
        readinessStartedAt: row.readinessStartedAt,
      };
    });
  }

  /** What the claim carries: the sealed setup code and link credential, and who the owner is. */
  async claimMaterial(job: CloudComputerClaimJob) {
    const computer = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where((eb) => claimFence(eb, job))
      .where("state", "=", "active")
      .executeTakeFirst();
    if (!computer || computer.accountId !== job.accountId)
      throw new CloudComputerClaimSupersededError();
    const owner = await this.#db
      .selectFrom("users")
      .select(["displayName", "email", "emailVerified"])
      .where("id", "=", job.accountId)
      .executeTakeFirst();
    const setupCode = await this.setupCodeForReadyHome(job.id, job.generation);
    if (!computer.sealedHostCredential || !owner || !setupCode)
      throw new CloudComputerClaimSupersededError();
    return {
      setupCode,
      hostCredential: this.#options.cipher.open(
        `host-credential:${job.id}`,
        job.generation,
        computer.sealedHostCredential,
      ),
      linkGeneration: managedHomeLinkGeneration(job),
      owner,
    };
  }

  async deferClaim(job: CloudComputerClaimJob, at: Date): Promise<void> {
    await this.#claimRow(job).set({ claimNextAt: at }).executeTakeFirst();
  }

  async failClaim(job: CloudComputerClaimJob, reason: string): Promise<void> {
    await this.#claimRow(job)
      .set({ claimError: reason.slice(0, 1000), claimNextAt: null, updatedAt: this.#now() })
      .executeTakeFirst();
  }

  #claimRow(job: CloudComputerClaimJob) {
    return this.#db
      .updateTable("cloudComputers")
      .where((eb) => claimFence(eb, job))
      .where("bootstrapReceiptAt", "is", null);
  }

  /**
   * Records the Home's signed receipt and lists the Home for its owner, in one
   * transaction. Idempotent: a receipt already recorded is
   * left as it is.
   */
  async recordClaim(
    job: CloudComputerClaimJob,
    receipt: ManagedHomeClaimReceipt,
    authorityEnvelope: HostDiscoveryEnvelope,
  ): Promise<void> {
    const setup = await this.#db.transaction().execute(async (tx) => {
      await lockAccountDeploymentCapacity(tx, job.accountId);
      await tx
        .selectFrom("users")
        .select("id")
        .where("id", "=", job.accountId)
        .forKeyShare()
        .executeTakeFirst();
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", job.id)
        .executeTakeFirst();
      if (
        !row ||
        row.generation !== job.generation ||
        row.claimAttempt !== job.attempt ||
        row.revision !== job.revision ||
        row.state !== "active" ||
        row.deletionRequestedAt !== null ||
        row.hostKeyFingerprint !== job.hostKeyFingerprint ||
        row.deploymentId !== job.deploymentId ||
        row.accountId !== job.accountId ||
        row.tombstonedAt !== null ||
        row.adoptDeploymentId !== null ||
        !row.sealedHostCredential
      )
        throw new CloudComputerClaimSupersededError();
      if (row.bootstrapReceiptAt) return;
      const now = this.#now();
      const deploymentId = DeploymentIdSchema.parse(job.deploymentId);
      const matching = await tx
        .selectFrom("deployments")
        .select([
          "id",
          "canonicalOrigin",
          "hostKeyFingerprint",
          "ownerAccountId",
          "mainComputerKind",
        ])
        .where((eb) =>
          eb.or([eb("id", "=", deploymentId), eb("ownerAccountId", "=", job.accountId)]),
        )
        .orderBy("id", "asc")
        .forNoKeyUpdate()
        .execute();
      const listed = matching.find((candidate) => candidate.id === deploymentId);
      const existingOther = matching.find(
        (candidate) => candidate.ownerAccountId === job.accountId && candidate.id !== deploymentId,
      );
      if (listed && listed.ownerAccountId !== job.accountId)
        throw new ControlPlaneError("conflict", "This Home is already listed for another Account");
      // The owner's own listing is accepted only as this very Home with this very credential.
      if (listed) {
        const credential = await tx
          .selectFrom("deploymentCredentials")
          .select("tokenHash")
          .where("deploymentId", "=", deploymentId)
          .executeTakeFirst();
        if (
          listed.hostKeyFingerprint !== job.hostKeyFingerprint ||
          listed.canonicalOrigin !== receipt.document.authority.canonicalOrigin ||
          credential?.tokenHash !==
            hashCredential(
              this.#options.cipher.open(
                `host-credential:${row.id}`,
                row.generation,
                row.sealedHostCredential,
              ),
            )
        )
          throw new ControlPlaneError("conflict", "This Home is already listed as another Home");
      }
      if (!listed && existingOther && !keepsLease(existingOther)) {
        // The account's Opensteer keeps no lease (it runs on the owner's own server), so it is
        // never moved onto this computer and no second one is listed beside it. The claim stops
        // here with a reason the person sees; that Opensteer and its data stay as they are.
        await tx
          .updateTable("cloudComputers")
          .where((eb) => claimFence(eb, job))
          .where("bootstrapReceiptAt", "is", null)
          .set({ claimError: cloudComputerOpensteerStaysError, claimNextAt: null, updatedAt: now })
          .executeTakeFirst();
        return;
      }
      if (!listed && !existingOther) {
        await tx
          .insertInto("deployments")
          .values({
            activeHostInstanceId: receipt.document.authority.hostInstanceId,
            accountLink: {
              generation: receipt.document.linkGeneration,
              issuer: receipt.document.account.issuer,
              subject: receipt.document.account.subject,
            },
            authorityEnvelope,
            canonicalOrigin: receipt.document.authority.canonicalOrigin,
            createdAt: now,
            directoryGeneration: 1,
            hostKeyFingerprint: HostKeyFingerprintSchema.parse(job.hostKeyFingerprint),
            // Reached at its one stable Connect address, like every main computer.
            reachability: "routed",
            id: deploymentId,
            lifecycle: "active",
            name: "Cloud Computer",
            oidcClientId: row.oidcClientId,
            ownerAccountId: job.accountId,
            updatedAt: now,
            // A Cloud Computer keeps a lease (`keepsLease`), from its claim on.
            mainComputerKind: "cloud-computer",
            mainComputerName: "Cloud Computer",
            mainComputerSeenAt: now,
          })
          .executeTakeFirstOrThrow();
        await tx
          .insertInto("deploymentCredentials")
          .values({
            createdAt: now,
            deploymentId,
            rotatedAt: now,
            tokenHash: hashCredential(
              this.#options.cipher.open(
                `host-credential:${row.id}`,
                row.generation,
                row.sealedHostCredential,
              ),
            ),
          })
          .executeTakeFirstOrThrow();
        await tx
          .insertInto("deploymentConnect")
          .values({
            accessRoute: null,
            deploymentId,
            generation: 0,
            observedAt: null,
            origin: null,
            state: "disabled",
            updatedAt: now,
          })
          .executeTakeFirstOrThrow();
      }
      if (!listed && existingOther && row.oidcClientId) {
        await tx
          .selectFrom("oauthClients")
          .select("id")
          .where("clientId", "=", row.oidcClientId)
          // FOR UPDATE: lock the OAuth client before revoking it for a fresh adoption generation.
          .forUpdate()
          .executeTakeFirst();
      }
      const pinned = await lockedComputer(tx, job.id);
      if (
        pinned.generation !== job.generation ||
        pinned.claimAttempt !== job.attempt ||
        pinned.revision !== job.revision ||
        pinned.state !== "active" ||
        pinned.deletionRequestedAt ||
        pinned.tombstonedAt ||
        pinned.adoptDeploymentId !== null ||
        pinned.deploymentId !== job.deploymentId ||
        pinned.hostKeyFingerprint !== job.hostKeyFingerprint ||
        pinned.sealedHostCredential !== row.sealedHostCredential ||
        pinned.oidcClientId !== row.oidcClientId
      )
        throw new CloudComputerClaimSupersededError();
      if (pinned.bootstrapReceiptAt) return;
      if (!listed && existingOther) {
        // The account already owns an Opensteer: rebuild onto a fresh VM generation in adoption
        // mode so the replacement boots into the adoption controller instead of reusing a fresh
        // install whose boot marker skips adoption.
        const generation = pinned.generation + 1;
        const setupCode = newSecret();
        await tx
          .updateTable("cloudComputers")
          .set({
            ...clearBootToken,
            generation,
            generationReady: false,
            dnsQuarantined: false,
            adoptDeploymentId: existingOther.id,
            deploymentId: null,
            hostKeyFingerprint: null,
            previousProviderServerId: pinned.providerServerId ?? pinned.previousProviderServerId,
            previousProviderServerRef: pinned.providerServerRef ?? pinned.previousProviderServerRef,
            providerServerId: null,
            providerServerRef: null,
            bootDiskRef: null,
            sharedVolumeId: null,
            ipv4: null,
            ipv6: null,
            bootCompletedAt: null,
            completedBootDigest: null,
            createAttempted: false,
            bootstrapReceipt: null,
            bootstrapReceiptAt: null,
            restoreSnapshot: null,
            ownerAccessAt: null,
            phase: "provisioning",
            readinessStartedAt: now,
            ...outageBegin(pinned, now, this.#stableMs),
            reportedAt: null,
            setupCodeDigest: digestSecret(setupCode),
            sealedSetupCode: this.#options.cipher.seal(pinned.id, generation, setupCode),
            egressUnavailable: false,
            oidcClientId: null,
            sealedOidcClientSecret: null,
            sealedHostCredential: null,
            claimAttempt: 0,
            claimNextAt: null,
            claimError: null,
            lastError: null,
            updatedAt: now,
          })
          .where("id", "=", row.id)
          .executeTakeFirstOrThrow();
        if (pinned.oidcClientId)
          await tx
            .deleteFrom("oauthClients")
            .where("clientId", "=", pinned.oidcClientId)
            .executeTakeFirst();
        return;
      }
      await tx
        .updateTable("cloudComputers")
        .set({
          bootstrapReceipt: JSON.stringify(receipt),
          bootstrapReceiptAt: now,
          claimNextAt: null,
          updatedAt: now,
        })
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
      return pinned.personalLinux && !pinned.workspaceAllocated;
    });
    if (setup) await this.#ensurePrimaryComputer(job.id);
  }

  // Health, the signed claim, and readiness may arrive in any order. Each
  // notification can finish enrollment. Use a fresh transaction so waiting
  // on compute cannot roll back the claim, or upgrade a shared row lock.
  async #ensurePrimaryComputer(id: CloudComputerId) {
    const provider = this.#options.workspaces;
    if (!provider?.setupPersonalLinux || !provider.verifyPermit || !provider.wake) return;
    try {
      await this.#db.transaction().execute(async (tx) => {
        const row = await lockedComputer(tx, id);
        if (
          !row.personalLinux ||
          row.workspaceAllocated ||
          !row.accountId ||
          !row.bootCompletedAt ||
          !row.bootstrapReceiptAt ||
          !row.sharedVolumeId ||
          row.state !== "active" ||
          row.phase !== "ready" ||
          row.tombstonedAt ||
          row.deletionRequestedAt ||
          row.dnsQuarantined ||
          row.adoptDeploymentId
        )
          return;
        const supported = await tx
          .selectFrom("cloudComputerHealth")
          .select("computerId")
          .where("computerId", "=", id)
          .where("workspaceGeneration", "=", row.generation)
          .executeTakeFirst();
        if (!supported || !(await provider.setupPersonalLinux!(tx, id))) return;
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({ workspaceAllocated: true })
          .executeTakeFirstOrThrow();
      });
    } catch {
      // Future health and readiness notifications retry a failed reservation.
      // Never include database or provider data in the public diagnostic.
      console.warn("account.cloud_computer.personal_setup_pending");
    }
  }

  async listForAccount(accountId: ControlPlaneAccountId): Promise<CloudComputerView[]> {
    return this.#views(await this.#accountRows(accountId), "read");
  }

  /**
   * The account's Cloud Computers as its directory lists them, which apps read often: without
   * the workspace display data, so listing them never asks the workspace provider.
   */
  async listForDirectory(accountId: ControlPlaneAccountId): Promise<CloudComputerView[]> {
    return this.#views(await this.#accountRows(accountId), "directory");
  }

  #accountRows(accountId: ControlPlaneAccountId) {
    return this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("accountId", "=", accountId)
      .orderBy("createdAt", "desc")
      .execute();
  }

  async show(id: CloudComputerId, accountId?: ControlPlaneAccountId): Promise<CloudComputerView> {
    return this.#show(id, accountId, "read");
  }

  async #show(
    id: CloudComputerId,
    accountId: ControlPlaneAccountId | undefined,
    purpose: "read" | "mutation",
  ): Promise<CloudComputerView> {
    let query = this.#db.selectFrom("cloudComputers").selectAll().where("id", "=", id);
    if (accountId) query = query.where("accountId", "=", accountId);
    const row = await query.executeTakeFirst();
    if (!row) throw missing();
    return (await this.#views([row], purpose))[0]!;
  }

  async operatorList() {
    const rows = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .orderBy("createdAt", "desc")
      .execute();
    return Promise.all(rows.map((row) => this.#operatorView(row)));
  }

  async operatorShow(id: CloudComputerId) {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw missing();
    return this.#operatorView(row);
  }

  async #operatorView(row: Computer) {
    return {
      id: row.id,
      accountId: row.accountId,
      state: row.state,
      phase: row.phase,
      generation: row.generation,
      revision: row.revision,
      hostname: row.hostname,
      providerServerId: row.providerServerId,
      previousProviderServerId: row.previousProviderServerId,
      ...(row.personalLinux ? { sharedVolumeId: row.sharedVolumeId } : {}),
      ...(row.diskSnapshots && !row.personalLinux ? { bootDiskRef: row.bootDiskRef } : {}),
      ...(row.providerServerRef ? { providerServerRef: row.providerServerRef } : {}),
      ...(row.previousProviderServerRef
        ? { previousProviderServerRef: row.previousProviderServerRef }
        : {}),
      ipv4: row.ipv4,
      ipv6: row.ipv6,
      deploymentId: row.deploymentId,
      hostKeyFingerprint: row.hostKeyFingerprint,
      bootstrapExpiresAt: row.bootstrapExpiresAt,
      bootCompletedAt: row.bootCompletedAt,
      readinessStartedAt: row.readinessStartedAt,
      generationReady: row.generationReady,
      everReady: row.everReady,
      deletionRequestedAt: row.deletionRequestedAt,
      deletion: deletionView(row),
      tombstonedAt: row.tombstonedAt,
      billingStatus: row.billingStatus,
      egressUnavailable: row.egressUnavailable,
      claim: {
        attempt: row.claimAttempt,
        nextAt: row.claimNextAt,
        receiptAt: row.bootstrapReceiptAt,
        error: operatorClaimError(row.claimError),
      },
      lastError: row.lastError,
      updatedAt: row.updatedAt,
      health:
        (await this.#db
          .selectFrom("cloudComputerHealth")
          .select(["receivedAt", "report"])
          .where("computerId", "=", row.id)
          .executeTakeFirst()) ?? null,
    };
  }

  async retryClaim(id: CloudComputerId) {
    return this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row) throw missing();
      if (
        row.state !== "active" ||
        row.phase !== "ready" ||
        !row.deploymentId ||
        !row.claimError ||
        row.bootstrapReceiptAt ||
        row.deletionRequestedAt ||
        row.tombstonedAt ||
        !row.accountId
      )
        throw new ControlPlaneError("conflict", "The Cloud Computer has no eligible failed claim");
      const now = this.#now();
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({
          claimError: null,
          claimNextAt: null,
          claimAttempt: row.claimAttempt + 1,
          readinessStartedAt: now,
          updatedAt: now,
        })
        .executeTakeFirstOrThrow();
    });
  }

  async #views(rows: readonly Computer[], purpose: "directory" | "read" | "mutation") {
    if (rows.length === 0) return [];
    const endpoints = await this.#db
      .selectFrom("cloudComputerEgressEndpoints")
      .select(["computerId", "publicAddress"])
      .where(
        "computerId",
        "in",
        rows.map(({ id }) => id),
      )
      .execute();
    const assigned = new Map(endpoints.map((endpoint) => [endpoint.computerId, endpoint]));
    const now = this.#now();
    const views = rows.map((row) => view(row, assigned.get(row.id), this.#options, now));
    const provider = this.#options.workspaces;
    if (!provider || purpose === "directory") return views;
    const eligible = views.filter((v) => v.status === "ready").map((v) => v.id);
    if (!eligible.length) return views;
    // Only the optional display data can fail open. An owner must still see
    // their Home, but a failed read after a change cannot confirm its result.
    try {
      return await this.#workspaceViews(provider, views, eligible);
    } catch {
      // Provider exceptions and validation errors can contain private values.
      const at = this.#now().getTime();
      if (at >= this.#nextWorkspaceWarningAt) {
        this.#nextWorkspaceWarningAt = at + 60_000;
        console.warn("account.cloud_computer.workspace_view_unavailable");
      }
      if (purpose === "mutation")
        throw new ControlPlaneError(
          "unavailable",
          "Couldn't confirm the result of your change. Refresh your Cloud Computer to check.",
        );
      return views;
    }
  }

  async #workspaceViews(
    provider: WorkspaceProvider,
    views: readonly CloudComputerView[],
    eligible: readonly CloudComputerId[],
  ) {
    const [workspaces, supported] = await Promise.all([
      provider.views(eligible),
      this.#db
        .selectFrom("cloudComputerHealth")
        .innerJoin("cloudComputers", "cloudComputers.id", "cloudComputerHealth.computerId")
        .select("cloudComputerHealth.computerId")
        .where("cloudComputerHealth.computerId", "in", eligible)
        .whereRef("cloudComputerHealth.workspaceGeneration", "=", "cloudComputers.generation")
        .execute(),
    ]);
    const connected = new Set(supported.map((x) => x.computerId));
    return views.map((v): CloudComputerView => {
      if (v.status !== "ready" || !workspaces.has(v.id)) return v;
      const workspace = LinuxWorkspaceSchema.parse(workspaces.get(v.id));
      const { device, autoWake, connectionPendingUpdate: _pending, ...sshOnly } = workspace;
      if (!provider.sshWake || !provider.wake || !provider.verifyPermit) delete sshOnly.sshWake;
      if (!provider.verifyPermit) return { ...v, workspace: sshOnly };
      if (!connected.has(v.id))
        return { ...v, workspace: { ...sshOnly, connectionPendingUpdate: true } };
      return {
        ...v,
        workspace: {
          ...sshOnly,
          ...(device ? { device } : {}),
          ...(autoWake && provider.wake ? { autoWake } : {}),
        },
      };
    });
  }

  get workspaces() {
    return this.#options.workspaces;
  }

  async #workspaceHome(
    tx: TransactionDb,
    id: CloudComputerId,
    authorization: string | undefined,
    input: WorkspaceWake | WorkspacePermitCheck,
  ) {
    const row = await this.#requireBootedHome(tx, id, authorization, "share");
    const denied = () =>
      new ControlPlaneError("forbidden", "This workspace connection is no longer available.");
    if (
      !row.accountId ||
      !row.bootstrapReceiptAt ||
      !row.workspaceAllocated ||
      row.dnsQuarantined ||
      row.tombstonedAt ||
      row.generation !== input.generation ||
      row.deploymentId !== input.authority.deploymentId ||
      row.hostKeyFingerprint !== input.authority.hostKeyFingerprint ||
      input.authority.canonicalOrigin !== "https://" + row.hostname
    )
      throw denied();
    if (row.phase !== "ready") {
      // A recovering Home can renew its lease before the next readiness report.
      // Let it recheck queued work and active watches. Never retry a permit here.
      if (
        "requestId" in input &&
        row.generationReady &&
        (row.phase === "booting" ||
          row.phase === "provisioning" ||
          (row.phase === "failed" && row.lastError === cloudComputerReadinessDeadline))
      )
        throw new ControlPlaneError("unavailable", "This Home is starting. Try again shortly.");
      throw denied();
    }
    return { subject: row.accountId, generation: row.generation, personalLinux: row.personalLinux };
  }

  async wakeWorkspace(
    id: CloudComputerId,
    authorization: string | undefined,
    input: WorkspaceWake,
  ) {
    return this.#db.transaction().execute(async (tx) => {
      await this.#workspaceHome(tx, id, authorization, input);
      await this.#options.workspaces?.wake?.(tx, id, input.requestId);
    });
  }

  async sshWake(id: CloudComputerId, input: LinuxSshWakeRequest) {
    const provider = this.#options.workspaces;
    if (!provider?.sshWake || !provider.wake || !provider.verifyPermit) throw missing();
    return this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .select([
          "accountId",
          "state",
          "phase",
          "workspaceAllocated",
          "generation",
          "deletionRequestedAt",
          "tombstonedAt",
          "dnsQuarantined",
          "bootCompletedAt",
          "bootstrapReceiptAt",
        ])
        .where("id", "=", id)
        .forShare()
        .executeTakeFirst();
      if (
        !row?.accountId ||
        row.state !== "active" ||
        row.phase !== "ready" ||
        !row.workspaceAllocated ||
        !row.bootCompletedAt ||
        !row.bootstrapReceiptAt ||
        row.deletionRequestedAt ||
        row.tombstonedAt ||
        row.dnsQuarantined ||
        !(await tx
          .selectFrom("cloudComputerHealth")
          .select("computerId")
          .where("computerId", "=", id)
          .where("workspaceGeneration", "=", row.generation)
          .executeTakeFirst())
      )
        throw missing();
      return provider.sshWake!(tx, id, input);
    });
  }

  async verifyWorkspacePermit(
    id: CloudComputerId,
    authorization: string | undefined,
    input: WorkspacePermitCheck,
  ) {
    return this.#db.transaction().execute(async (tx) => {
      const row = await this.#workspaceHome(tx, id, authorization, input);
      const verified = await this.#options.workspaces?.verifyPermit?.(
        tx,
        id,
        row.generation,
        input.permit,
      );
      if (verified !== true) {
        throw new ControlPlaneError(
          "forbidden",
          "This workspace connection is no longer available.",
        );
      }
      return {
        requestId: input.permit.requestId,
        subject: row.subject,
        ...(row.personalLinux ? { personalLinux: true as const } : {}),
      };
    });
  }

  async changeWorkspace(
    id: CloudComputerId,
    accountId: ControlPlaneAccountId,
    request: LinuxWorkspaceChangeRequest,
  ) {
    const provider = this.#options.workspaces;
    if (!provider) throw missing();
    await this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .where("accountId", "=", accountId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row) throw missing();
      if (
        row.state !== "active" ||
        row.phase !== "ready" ||
        row.deletionRequestedAt ||
        row.tombstonedAt ||
        row.dnsQuarantined ||
        !row.bootCompletedAt ||
        !row.bootstrapReceiptAt
      )
        throw new ControlPlaneError("conflict", "Wait until your Cloud Computer is ready.");
      if (row.personalLinux && !row.workspaceAllocated)
        throw new ControlPlaneError("conflict", "Your Cloud Computer is still being set up.");
      if (
        request.change.kind === "ssh-wake" &&
        (!provider.sshWake || !provider.wake || !provider.verifyPermit || !row.workspaceAllocated)
      )
        throw new ControlPlaneError(
          "conflict",
          "Wake over SSH is unavailable. Refresh and try again.",
        );
      if (
        request.change.kind === "connect" ||
        (request.change.kind === "ssh-wake" && request.change.enabled)
      ) {
        const supported =
          provider.verifyPermit &&
          (await tx
            .selectFrom("cloudComputerHealth")
            .select("computerId")
            .where("computerId", "=", row.id)
            .where("workspaceGeneration", "=", row.generation)
            .executeTakeFirst());
        if (!supported)
          throw new ControlPlaneError(
            "conflict",
            "Wait for your Cloud Computer to update and confirm Linux support.",
          );
      }
      await provider.change(tx, id, request);
      if (!row.workspaceAllocated)
        await tx
          .updateTable("cloudComputers")
          .set({ workspaceAllocated: true })
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
    });
    return this.#show(id, accountId, "mutation");
  }

  async mutate(
    id: CloudComputerId,
    action: Mutation,
    accountId?: ControlPlaneAccountId,
    reason?: string,
  ) {
    const subscription = await this.#db.transaction().execute(async (tx) => {
      let adoptingTransfers: readonly OpenTransferRow[] = [];
      let adoptingDeploymentId: string | null = null;
      if (action === "delete" || action === "suspend" || action === "operator-suspend") {
        const target = await tx
          .selectFrom("cloudComputers")
          .select(["accountId", "adoptDeploymentId"])
          .where("id", "=", id)
          .executeTakeFirst();
        if (action === "delete" && target?.accountId)
          await tx
            .selectFrom("users")
            .select("id")
            .where("id", "=", target.accountId)
            .forNoKeyUpdate()
            .executeTakeFirst();
        if (target?.adoptDeploymentId) {
          adoptingDeploymentId = target.adoptDeploymentId;
          adoptingTransfers = await lockAdoptingTransfers(tx, target.adoptDeploymentId);
        }
      }
      let reissueState:
        | {
            readonly adoptDeploymentId: string | null;
            readonly deploymentId: string | null;
            readonly oidcClientId: string | null;
          }
        | undefined;
      if (action === "reissue") {
        const target = await tx
          .selectFrom("cloudComputers")
          .select(["adoptDeploymentId", "deploymentId", "oidcClientId"])
          .where("id", "=", id)
          .executeTakeFirst();
        if (target && !target.adoptDeploymentId && target.deploymentId) {
          await tx
            .selectFrom("deployments")
            .select("id")
            .where("id", "=", DeploymentIdSchema.parse(target.deploymentId))
            // FOR UPDATE: lock the fresh Home's deployment before forgetHome deletes it.
            .forUpdate()
            .executeTakeFirst();
        }
        if (target?.oidcClientId) {
          await tx
            .selectFrom("oauthClients")
            .select("id")
            .where("clientId", "=", target.oidcClientId)
            // FOR UPDATE: lock the OAuth client before revoking it.
            .forUpdate()
            .executeTakeFirst();
        }
        reissueState = target;
      }
      const row = await lockedComputer(tx, id);
      if (
        reissueState &&
        (!sameHomeReferences(reissueState, row) ||
          reissueState.adoptDeploymentId !== row.adoptDeploymentId)
      )
        throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
      if (accountId && row.accountId !== accountId) throw missing();
      if (row.state === "deleted") {
        if (action === "delete") return undefined;
        throw new ControlPlaneError("conflict", "This Cloud Computer is deleted", {
          reason: "cloud-computer-deleted",
        });
      }

      const now = this.#now();
      let changes: Updateable<CloudComputerTable>;
      if (action === "delete") {
        // Cancelling an adopting Cloud Computer also cancels any open move targeting it so the
        // Mac learns on its next lease renewal and unseals back to normal.
        if (row.adoptDeploymentId) {
          if (row.adoptDeploymentId !== adoptingDeploymentId)
            throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
          await cancelComputerTransfers(tx, id, adoptingTransfers, now);
        }
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({ deletionRequestedAt: row.deletionRequestedAt ?? now, updatedAt: now })
          .executeTakeFirst();
        return row.stripeSubscriptionId;
      } else if (action === "reissue" && row.generationReady) {
        throw new ControlPlaneError(
          "conflict",
          "A Cloud Computer that is still working cannot be reissued",
        );
      } else if (
        action === "reissue" &&
        !row.providerServerId &&
        !row.providerServerRef &&
        !row.sharedVolumeId &&
        !row.createAttempted &&
        !row.bootCompletedAt &&
        !row.sealedHostCredential
      ) {
        if (row.state !== "active")
          throw new ControlPlaneError("conflict", "Resume before reissuing bootstrap");
        changes = {
          ...clearBootToken,
          phase: "provisioning",
          lastError: null,
          readinessStartedAt: now,
          ...outageBegin(row, now, this.#stableMs),
        };
      } else if (action === "reissue") {
        if (row.state !== "active")
          throw new ControlPlaneError("conflict", "Resume the Cloud Computer before rebuilding");
        const credentialsIssued = Boolean(row.sealedHostCredential);
        const generation = row.generation + 1;
        const setupCode = newSecret();
        changes = {
          ...clearBootToken,
          generation,
          generationReady: false,
          dnsQuarantined: false,
          bootCompletedAt: null,
          completedBootDigest: null,
          createAttempted: false,
          previousProviderServerId: row.providerServerId ?? row.previousProviderServerId,
          previousProviderServerRef: row.providerServerRef ?? row.previousProviderServerRef,
          restoreSnapshot: null,
          ownerAccessAt: null,
          phase: "provisioning",
          readinessStartedAt: now,
          ...outageBegin(row, now, this.#stableMs),
          reportedAt: null,
          setupCodeDigest: digestSecret(setupCode),
          sealedSetupCode: this.#options.cipher.seal(id, generation, setupCode),
          providerServerId: null,
          providerServerRef: null,
          bootDiskRef: null,
          sharedVolumeId: null,
          ipv4: null,
          ipv6: null,
          deploymentId: null,
          hostKeyFingerprint: null,
          lastError: null,
          bootstrapReceipt: null,
          bootstrapReceiptAt: null,
          egressUnavailable: false,
          oidcClientId: null,
          sealedOidcClientSecret: null,
          sealedHostCredential: null,
          claimAttempt: 0,
          claimNextAt: null,
          claimError: null,
        };
        if (!row.adoptDeploymentId) {
          // A fresh Home that never became ready is forgotten and its browser slot is retired.
          await forgetHome(tx, row, true);
          await this.#pool.retireSlotForFreshHome(tx, id, now);
        }
        if (credentialsIssued) {
          await tx
            .updateTable("cloudComputerEgressEndpoints")
            .where("computerId", "=", id)
            .set({ computerId: null, needsRotation: true })
            .executeTakeFirst();
        }
        if (credentialsIssued && !row.diskSnapshots) {
          const candidate = await freeBackupTargets(tx)
            .select("id")
            .orderBy("id")
            .limit(1)
            .executeTakeFirst();
          const locked = candidate
            ? await tx
                .selectFrom("cloudComputerBackupTargets")
                .select(["id", "computerId", "checkoutKey", "needsRotation", "purgeComputerId"])
                .where((eb) => eb.or([eb("computerId", "=", id), eb("id", "=", candidate.id)]))
                .orderBy("id")
                .forNoKeyUpdate()
                .skipLocked()
                .execute()
            : [];
          const retiring = locked.find((target) => target.computerId === id);
          const replacement = locked.find(
            (target) =>
              target.id === candidate?.id &&
              !target.computerId &&
              !target.checkoutKey &&
              !target.needsRotation &&
              !target.purgeComputerId,
          );
          if (!retiring || !replacement)
            throw new ControlPlaneError(
              "unavailable",
              "A fresh backup target is required to reissue bootstrap",
            );
          await tx
            .updateTable("cloudComputerBackupTargets")
            .where("id", "=", retiring.id)
            .set({ computerId: null, purgeComputerId: id, needsRotation: true })
            .executeTakeFirstOrThrow();
          await tx
            .updateTable("cloudComputerBackupTargets")
            .where("id", "=", replacement.id)
            .set({ computerId: id })
            .executeTakeFirst();
          changes.backupKeyVersion = null;
        }
      } else {
        const ownerSuspended = action === "suspend" || (action !== "resume" && row.ownerSuspended);
        const operatorSuspension =
          action === "operator-suspend"
            ? (reason ?? "Suspended by Opensteer.")
            : action === "operator-unsuspend"
              ? null
              : row.operatorSuspension;
        const nextState = desiredState(
          { ...row, operatorSuspension, ownerSuspended },
          row.billingStatus,
        );
        if (nextState !== "active" && row.adoptDeploymentId) {
          if (row.adoptDeploymentId !== adoptingDeploymentId)
            throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
          await cancelComputerTransfers(tx, id, adoptingTransfers, now);
        }
        changes = {
          ownerSuspended,
          operatorSuspension,
          ...transition(row, nextState, now, this.#stableMs),
        };
      }
      await tx
        .updateTable("cloudComputers")
        .set({ ...changes, updatedAt: now })
        .where("id", "=", id)
        .executeTakeFirst();
      if (row.oidcClientId && action === "reissue" && row.adoptDeploymentId !== null) {
        await tx
          .deleteFrom("oauthClients")
          .where("clientId", "=", row.oidcClientId)
          .executeTakeFirst();
      }
      return undefined;
    });
    if (subscription) {
      try {
        const target = await this.#db
          .selectFrom("cloudComputers")
          .select("accountId")
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        const attempts = await this.#db
          .selectFrom("cloudComputerCheckouts")
          .select(["accountId", "requestId"])
          .where("status", "=", "open")
          .where((eb) =>
            eb.or([
              eb("targetComputerId", "=", id),
              ...(target.accountId ? [eb("accountId", "=", target.accountId)] : []),
            ]),
          )
          .execute();
        // Cancelled first, whatever happens to a checkout: each keeps its own path.
        await this.#db
          .transaction()
          .execute((tx) => this.#refreshSubscription(tx, subscription))
          .catch(() => this.#cancelFailed(this.#db, id));
        for (const attempt of attempts)
          await this.#recoverCheckout(this.#db, attempt.accountId, attempt.requestId);
      } catch {
        // Keep the durable request for the next billing pass.
      }
    }
    return this.#show(id, accountId, "mutation");
  }

  async addEgressEndpoint(endpoint: {
    url: string;
    username: string;
    password: string;
    publicAddress?: string;
  }): Promise<string> {
    const validatedUrl = validateEgressUpstreamUrl(endpoint.url);
    if (!validatedUrl.ok) throw new ControlPlaneError("bad_request", validatedUrl.reason);
    const validatedUsername = validateEgressCredential(endpoint.username, "username");
    if (!validatedUsername.ok) throw new ControlPlaneError("bad_request", validatedUsername.reason);
    const validatedPassword = validateEgressCredential(endpoint.password, "password");
    if (!validatedPassword.ok) throw new ControlPlaneError("bad_request", validatedPassword.reason);
    const parsedAddress = CloudComputerEgressAddressSchema.optional().safeParse(
      endpoint.publicAddress,
    );
    if (!parsedAddress.success)
      throw new ControlPlaneError("bad_request", "Invalid browser egress address");
    const url = validatedUrl.value;
    const username = validatedUsername.value;
    const password = validatedPassword.value;
    const publicAddress = parsedAddress.data;
    const cipher = this.#options.cipher;
    return this.#db.transaction().execute(async (tx) => {
      const id = randomUUID();
      const row = await tx
        .insertInto("cloudComputerEgressEndpoints")
        .values({
          id,
          url,
          username,
          publicAddress: publicAddress ?? null,
          computerId: null,
          sealedPassword: cipher.seal(`egress:${id}`, 1, password),
          needsRotation: false,
        })
        .onConflict((conflict) => conflict.column("url").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (row) return row.id;
      const retired = await tx
        .selectFrom("cloudComputerEgressEndpoints")
        .select(["id", "sealedPassword"])
        .where("url", "=", url)
        .where("retired", "=", true)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!retired)
        throw new ControlPlaneError("conflict", "Browser egress endpoint already exists");
      const context = `egress:${retired.id}`;
      if (cipher.open(context, 1, retired.sealedPassword) === password)
        throw new ControlPlaneError(
          "conflict",
          "A retired egress endpoint requires a new password",
        );
      await tx
        .updateTable("cloudComputerEgressEndpoints")
        .where("id", "=", retired.id)
        .set({
          username,
          publicAddress: publicAddress ?? null,
          sealedPassword: cipher.seal(context, 1, password),
          needsRotation: false,
          retired: false,
        })
        .executeTakeFirstOrThrow();
      return retired.id;
    });
  }

  async setEgressAddress(id: string, address: string | null): Promise<void> {
    const parsed = CloudComputerEgressAddressSchema.nullable().safeParse(address);
    if (!parsed.success) {
      throw new ControlPlaneError("bad_request", "Invalid browser egress address");
    }
    const updated = await this.#db
      .updateTable("cloudComputerEgressEndpoints")
      .where("id", "=", id)
      .where("retired", "=", false)
      .where("url", "is not", null)
      .set({ publicAddress: parsed.data })
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) {
      throw new ControlPlaneError("not_found", "Browser egress endpoint was not found");
    }
  }

  async removeEgressEndpoint(id: string): Promise<void> {
    const result = await this.#db
      .updateTable("cloudComputerEgressEndpoints")
      .where("id", "=", id)
      .where("computerId", "is", null)
      .where("retired", "=", false)
      .set({ needsRotation: true, retired: true, publicAddress: null })
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n) {
      throw new ControlPlaneError(
        "conflict",
        "Browser egress endpoint is assigned or does not exist",
      );
    }
  }

  async rotateEgressEndpoint(id: string, credentials: { username: string; password: string }) {
    const validatedUsername = validateEgressCredential(credentials.username, "username");
    if (!validatedUsername.ok) throw new ControlPlaneError("bad_request", validatedUsername.reason);
    const validatedPassword = validateEgressCredential(credentials.password, "password");
    if (!validatedPassword.ok) throw new ControlPlaneError("bad_request", validatedPassword.reason);
    const row = await this.#db
      .selectFrom("cloudComputerEgressEndpoints")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (
      !row ||
      row.url === null ||
      row.computerId ||
      !row.needsRotation ||
      row.retired ||
      this.#options.cipher.open(`egress:${id}`, 1, row.sealedPassword) === validatedPassword.value
    ) {
      throw new ControlPlaneError(
        "conflict",
        "This endpoint requires a new password and must be awaiting rotation",
      );
    }
    const result = await this.#db
      .updateTable("cloudComputerEgressEndpoints")
      .where("id", "=", id)
      .where("needsRotation", "=", true)
      .where("retired", "=", false)
      .where("sealedPassword", "=", row.sealedPassword)
      .set({
        username: validatedUsername.value,
        sealedPassword: this.#options.cipher.seal(`egress:${id}`, 1, validatedPassword.value),
        needsRotation: false,
      })
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n)
      throw new ControlPlaneError("conflict", "The browser egress endpoint changed");
  }

  async addBackupTarget(input: unknown) {
    const target = backupTargetSchema.safeParse(input);
    if (!target.success) throw new ControlPlaneError("bad_request", "Invalid backup target");
    const { accessKeyId, secretAccessKey, ...location } = target.data;
    const id = randomUUID();
    return this.#db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended('cloud-computer-backup-pool',0))`.execute(
        tx,
      );
      await reserveBackupNamespace(tx, location, digestSecret(accessKeyId));
      const inserted = await tx
        .insertInto("cloudComputerBackupTargets")
        .values({
          id,
          ...location,
          principalFingerprint: digestSecret(accessKeyId),
          sealedCredentials: this.#sealBackup(id, accessKeyId, secretAccessKey),
          computerId: null,
          checkoutKey: null,
        })
        .onConflict((conflict) => conflict.column("principalFingerprint").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (!inserted)
        throw new ControlPlaneError("conflict", "This storage principal is already registered");
      return inserted.id;
    });
  }

  async rotateBackupTarget(id: string, input: unknown) {
    const parsed = backupTargetSchema
      .pick({ prefix: true, accessKeyId: true, secretAccessKey: true })
      .safeParse(input);
    if (!parsed.success)
      throw new ControlPlaneError(
        "bad_request",
        "A new backup prefix and credentials are required",
      );
    const { prefix, accessKeyId, secretAccessKey } = parsed.data;
    const fingerprint = digestSecret(accessKeyId);
    await this.#db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended('cloud-computer-backup-pool',0))`.execute(
        tx,
      );
      const target = await tx
        .selectFrom("cloudComputerBackupTargets")
        .select(["endpoint", "bucket"])
        .where("id", "=", id)
        .where("computerId", "is", null)
        .where("checkoutKey", "is", null)
        .where("purgeComputerId", "is", null)
        .where("needsRotation", "=", true)
        .where("principalFingerprint", "!=", fingerprint)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!target)
        throw new ControlPlaneError(
          "conflict",
          "This backup target needs a new storage principal and must be awaiting rotation",
        );
      await reserveBackupNamespace(tx, { ...target, prefix }, fingerprint);
      await tx
        .updateTable("cloudComputerBackupTargets")
        .where("id", "=", id)
        .set({
          prefix,
          principalFingerprint: fingerprint,
          sealedCredentials: this.#sealBackup(id, accessKeyId, secretAccessKey),
          needsRotation: false,
        })
        .executeTakeFirst();
    });
  }

  #sealBackup(id: string, accessKey: string, secretKey: string) {
    const { cipher } = this.#options;
    return (
      cipher.seal(`backup-access:${id}`, 1, accessKey) +
      ":" +
      cipher.seal(`backup-secret:${id}`, 1, secretKey)
    );
  }

  async listBackupTargets() {
    const rows = await this.#db
      .selectFrom("cloudComputerBackupTargets as target")
      .leftJoin("cloudComputerCheckouts as attempt", (join) =>
        join
          .onRef(
            "target.checkoutKey",
            "=",
            sql<string>`attempt.account_id || '/' || attempt.request_id`,
          )
          .on("attempt.status", "=", "open"),
      )
      .select([
        "target.id",
        "target.endpoint",
        "target.bucket",
        "target.prefix",
        "target.computerId",
        "target.needsRotation",
        "target.checkoutKey",
        "target.purgeComputerId",
        "attempt.accountId",
        "attempt.requestId",
        "attempt.stripeSessionId",
        "attempt.expiresAt",
        "attempt.paidAt",
      ])
      .orderBy("target.id")
      .execute();
    return rows.map(
      ({ checkoutKey, accountId, requestId, stripeSessionId, expiresAt, paidAt, ...target }) => ({
        ...target,
        reserved: checkoutKey !== null,
        reservation: accountId
          ? { accountId, requestId, stripeSessionId, expiresAt, paidAt }
          : null,
      }),
    );
  }

  async removeBackupTarget(id: string) {
    const result = await this.#db
      .deleteFrom("cloudComputerBackupTargets")
      .where("id", "=", id)
      .where("computerId", "is", null)
      .where("checkoutKey", "is", null)
      .where("purgeComputerId", "is", null)
      .executeTakeFirst();
    if (result.numDeletedRows !== 1n)
      throw new ControlPlaneError(
        "conflict",
        "Backup target is reserved, assigned or does not exist",
      );
  }

  async listEgressEndpoints() {
    const rows = await this.#db
      .selectFrom("cloudComputerEgressEndpoints")
      .select([
        "country",
        "requiresCleartextAuth",
        "consentAt",
        "id",
        "url",
        "username",
        "sealedPassword",
        "computerId",
        "needsRotation",
        "publicAddress",
      ])
      .where("retired", "=", false)
      .orderBy("id")
      .execute();
    return rows.map(({ sealedPassword, username, ...row }) => {
      if (row.url === null || username === null)
        return { ...row, kind: "fleet" as const, invalidReason: undefined };
      const password = this.#options.cipher.open(`egress:${row.id}`, 1, sealedPassword);
      const invalidReason = egressEndpointInvalidReason({
        url: row.url,
        username,
        password,
      });
      return {
        ...row,
        ...(invalidReason ? { invalidReason } : {}),
      };
    });
  }

  desiredPoolHosts(after?: BrowserPoolHostId, limit?: number) {
    return this.#pool.desiredHosts(after, limit);
  }

  checkPoolHost(id: BrowserPoolHostId, check: BrowserPoolHostCheck) {
    return this.#pool.checkPoolHost(id, check);
  }

  reportPoolHost(report: BrowserPoolHostReport) {
    return this.#pool.reportPoolHost(report);
  }

  replaceUnenrolledPoolHost(id: BrowserPoolHostId, input: BrowserPoolHostReplaceUnreadyRequest) {
    return this.#pool.replaceUnenrolledHost(id, input);
  }

  bootPoolHost(id: BrowserPoolHostId, input: BrowserPoolHostBootRequest) {
    return this.#pool.bootPoolHost(id, input);
  }

  bootCompletePoolHost(id: BrowserPoolHostId, input: BrowserPoolHostBootCompleteRequest) {
    return this.#pool.bootCompletePoolHost(id, input);
  }

  egressForPoolHost(
    hostId: string,
    body: unknown,
    checkVerifiedSlotRateLimit?: (hostId: BrowserPoolHostId, slotId: BrowserPoolSlotId) => boolean,
  ) {
    return this.#pool.egressForPoolHost(hostId, body, checkVerifiedSlotRateLimit);
  }

  desiredPoolSlots(after?: BrowserPoolSlotId, limit?: number) {
    return this.#pool.desiredSlots(after, limit);
  }

  checkPoolSlot(slotId: BrowserPoolSlotId, check: BrowserPoolSlotCheck) {
    return this.#pool.checkPoolSlot(slotId, check);
  }

  bumpPoolSlotTerm(slotId: BrowserPoolSlotId, input: BrowserPoolSlotBumpTermRequest) {
    return this.#pool.bumpPoolSlotTerm(slotId, input);
  }

  reportPoolSlot(report: BrowserPoolSlotReport) {
    return this.#pool.reportPoolSlot(report);
  }

  registerHomeBrowserPoolKeys(
    deploymentId: DeploymentId,
    input: ManagedBrowserPoolRegistrationRequest,
  ) {
    return this.#pool.registerHomeBrowserPoolKeys(deploymentId, input);
  }

  browserPoolTargetForHome(deploymentId: DeploymentId) {
    return this.#pool.browserPoolTargetForHome(deploymentId);
  }

  operatorListPoolHosts() {
    return this.#pool.operatorListHosts();
  }

  operatorShowPoolHost(id: BrowserPoolHostId) {
    return this.#pool.operatorShowHost(id);
  }

  operatorDrainPoolHost(id: BrowserPoolHostId) {
    return this.#pool.operatorDrainHost(id);
  }

  operatorReplacePoolHost(id: BrowserPoolHostId) {
    return this.#pool.operatorReplaceHost(id);
  }

  operatorDeletePoolHost(id: BrowserPoolHostId) {
    return this.#pool.operatorDeleteHost(id);
  }

  operatorListPoolSlots() {
    return this.#pool.operatorListSlots();
  }

  operatorShowPoolSlot(slotId: BrowserPoolSlotId) {
    return this.#pool.operatorShowSlot(slotId);
  }

  operatorRetryPoolSlot(slotId: BrowserPoolSlotId) {
    return this.#pool.operatorRetrySlot(slotId);
  }
}

function operatorClaimError(reason: string | null) {
  if (!reason) return null;
  if (reason === "Your Cloud Computer took too long to set up. Contact support.") return "timeout";
  if (reason === "Your Cloud Computer couldn’t be set up for your Account. Contact support.")
    return "setup-failed";
  return "claim-failed";
}

const backupTargetSchema = z.strictObject({
  ...CloudComputerBootResponseSchema.shape.backup.pick({
    endpoint: true,
    bucket: true,
    prefix: true,
    accessKeyId: true,
    secretAccessKey: true,
  }).shape,
  region: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,62}$/u)
    .optional(),
  accessKeyId: CloudComputerBootResponseSchema.shape.backup.shape.accessKeyId.max(255),
  secretAccessKey: CloudComputerBootResponseSchema.shape.backup.shape.secretAccessKey.max(255),
});

function checkoutKey(account: ControlPlaneAccountId, request: string) {
  return `${account}/${request}`;
}

async function reserveBackupNamespace(
  tx: TransactionDb,
  namespace: { endpoint: string; bucket: string; prefix: string },
  principalFingerprint: string,
) {
  const existing = await tx
    .selectFrom("cloudComputerBackupNamespaces")
    .select("prefix")
    .where("endpoint", "=", namespace.endpoint)
    .where("bucket", "=", namespace.bucket)
    .execute();
  if (
    existing.some(
      ({ prefix }) =>
        prefix === namespace.prefix ||
        prefix.startsWith(namespace.prefix + "/") ||
        namespace.prefix.startsWith(prefix + "/"),
    )
  ) {
    throw new ControlPlaneError(
      "conflict",
      "This backup prefix overlaps a current or retired target",
    );
  }
  const reserved = await tx
    .insertInto("cloudComputerBackupNamespaces")
    .values({ ...namespace, principalFingerprint })
    .onConflict((conflict) => conflict.column("principalFingerprint").doNothing())
    .returning("prefix")
    .executeTakeFirst();
  if (!reserved)
    throw new ControlPlaneError("conflict", "This storage principal is already registered");
}

async function releaseCheckoutTarget(
  tx: TransactionDb,
  account: ControlPlaneAccountId,
  request: string,
) {
  await tx
    .updateTable("cloudComputerBackupTargets")
    .where("checkoutKey", "=", checkoutKey(account, request))
    .set({ checkoutKey: null })
    .executeTakeFirst();
}

const clearBootToken = {
  bootstrapDigest: null,
  sealedBootstrapToken: null,
  bootstrapExpiresAt: null,
};

/** The Account link's generation for one claim: the same on every retry. */
export function managedHomeLinkGeneration(job: Pick<CloudComputerClaimJob, "id" | "generation">) {
  return createHash("sha256")
    .update(`opensteer-managed-home-link\0${job.id}\0${job.generation}`)
    .digest("base64url");
}

/** Stable transfer claimant key bound to one Cloud Computer generation and its OIDC secret. */
export function cloudComputerClaimantKey(generation: number, clientSecret: string): string {
  return createHash("sha256")
    .update(`opensteer-cloud-computer-claimant-v1\0${generation}\0${clientSecret}`)
    .digest("base64url");
}

interface OpenTransferRow {
  readonly id: string;
  readonly target: unknown;
  readonly claimerKind: "mac" | "cloud-computer" | null;
  readonly claimerComputerId: string | null;
}

async function lockAdoptingTransfers(
  tx: TransactionDb,
  adoptDeploymentId: string,
): Promise<readonly OpenTransferRow[]> {
  await tx
    .selectFrom("deployments")
    .select("id")
    .where("id", "=", adoptDeploymentId as never)
    .forNoKeyUpdate()
    .executeTakeFirst();
  return tx
    .selectFrom("deploymentTransfers")
    .select(["id", "target", "claimerKind", "claimerComputerId"])
    .where("deploymentId", "=", adoptDeploymentId as never)
    .where("state", "in", ["preparing", "ready"])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

async function cancelComputerTransfers(
  tx: TransactionDb,
  computerId: CloudComputerId,
  transfers: readonly OpenTransferRow[],
  now: Date,
): Promise<void> {
  for (const transfer of transfers) {
    const target =
      transfer.target && typeof transfer.target === "object"
        ? (transfer.target as { kind?: unknown; computerId?: unknown })
        : null;
    if (
      (target?.kind === "cloud-computer" && target.computerId === computerId) ||
      (transfer.claimerKind === "cloud-computer" && transfer.claimerComputerId === computerId)
    ) {
      await tx
        .updateTable("deploymentTransfers")
        .set({ state: "cancelled", cancelledAt: now, sealedArchive: null })
        .where("id", "=", transfer.id)
        .execute();
    }
  }
}

async function lockHomeReferences(tx: TransactionDb, id: CloudComputerId) {
  const row = await tx
    .selectFrom("cloudComputers")
    .select(["deploymentId", "oidcClientId"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (row?.deploymentId) {
    await tx
      .selectFrom("deployments")
      .select("id")
      .where("id", "=", DeploymentIdSchema.parse(row.deploymentId))
      // FOR UPDATE: lock the deployment before forgetHome deletes it.
      .forUpdate()
      .executeTakeFirst();
  }
  if (row?.oidcClientId) {
    await tx
      .selectFrom("oauthClients")
      .select("id")
      .where("clientId", "=", row.oidcClientId)
      // FOR UPDATE: lock the OAuth client before forgetHome deletes it.
      .forUpdate()
      .executeTakeFirst();
  }
  return row;
}

function sameHomeReferences(
  before: Pick<Computer, "deploymentId" | "oidcClientId">,
  after: Pick<Computer, "deploymentId" | "oidcClientId">,
) {
  return before.deploymentId === after.deploymentId && before.oidcClientId === after.oidcClientId;
}

/** The Account's listing and OIDC client for a Home that no longer exists. */
async function forgetHome(tx: TransactionDb, row: Computer, client: boolean) {
  const owner = row.accountId;
  if (row.deploymentId && owner)
    await tx
      .deleteFrom("deployments")
      .where("id", "=", DeploymentIdSchema.parse(row.deploymentId))
      .where("ownerAccountId", "=", owner)
      .where("oidcClientId", "=", row.oidcClientId)
      .executeTakeFirst();
  if (client && row.oidcClientId) {
    await tx
      .updateTable("cloudComputers")
      .set({ oidcClientId: null })
      .where("id", "=", row.id)
      .executeTakeFirst();
    await tx.deleteFrom("oauthClients").where("clientId", "=", row.oidcClientId).executeTakeFirst();
  }
}

function newSecret() {
  return randomBytes(32).toString("base64url");
}

function bootDigest(row: Pick<Computer, "id" | "generation">, token: string) {
  return digestSecret(`${row.id}\0${row.generation}\0${token}`);
}

function validBoot(
  row: Computer | undefined,
  id: CloudComputerId,
  input: CloudComputerBootRequest,
  now: Date,
): row is Computer {
  const valid = equalSecretDigests(
    bootDigest(row ?? { id, generation: 0 }, input.bootstrapToken),
    row?.bootstrapDigest ?? emptyDigest,
  );
  return Boolean(
    row &&
    valid &&
    row.hostname === input.hostname &&
    row.state === "active" &&
    !row.deletionRequestedAt &&
    row.bootstrapExpiresAt &&
    row.bootstrapExpiresAt > now &&
    !row.bootCompletedAt,
  );
}

function invalidBoot() {
  return new ControlPlaneError("unauthorized", "Invalid or expired Cloud Computer bootstrap token");
}

function needsVm(row: Computer) {
  return (
    row.state === "active" &&
    !row.deletionRequestedAt &&
    !row.providerServerId &&
    !row.providerServerRef &&
    !row.bootCompletedAt &&
    !row.deploymentId
  );
}

/** Booted on this generation and waiting for the account's Opensteer to move onto it. */
function waitingToAdopt(
  row: Pick<
    Computer,
    "adoptDeploymentId" | "oidcClientId" | "sealedOidcClientSecret" | "bootCompletedAt"
  >,
) {
  return Boolean(
    row.adoptDeploymentId && row.oidcClientId && row.sealedOidcClientSecret && !row.bootCompletedAt,
  );
}

/**
 * Refuses a checkout when the Account's one Opensteer is something other than this Account's own
 * Cloud Computer or this very checkout. Holding the capacity lock, the open checkout it leaves
 * behind is the slot, so a Personal link cannot take it while payment is pending.
 */
async function requireOpensteerSlotForCloudComputer(
  tx: TransactionDb,
  accountId: ControlPlaneAccountId,
  requestId: string,
  existing: Pick<Computer, "id" | "deploymentId"> | undefined,
  now: Date,
) {
  // Buying a Cloud Computer while Opensteer runs on a Mac means moving it there: same one slot.
  const movable = existing?.deploymentId ? undefined : await movableDeployment(tx, accountId);
  const held = await accountOpensteerSlots(tx, accountId, {
    excludingCheckoutRequestId: requestId,
    ...(existing
      ? {
          excludingCloudComputerId: existing.id,
          ...(existing.deploymentId ? { excludingDeploymentId: existing.deploymentId } : {}),
        }
      : {}),
    ...(movable ? { excludingDeploymentId: movable } : {}),
    now,
  });
  if (held >= accountOpensteerCapacity)
    throw new ControlPlaneError(
      "conflict",
      `${cloudWords("cloud.reason.account-opensteer-exists")} ${cloudWords("cloud.next.account-opensteer-exists")}`,
      { reason: "account-opensteer-exists" },
    );
  return movable;
}

/**
 * The account's Opensteer when it runs on a Mac: anywhere but one of its Cloud Computers, and
 * keeping a lease (a self-hosted Home never moves).
 */
async function movableDeployment(
  tx: TransactionDb,
  accountId: ControlPlaneAccountId,
): Promise<string | undefined> {
  const row = await tx
    .selectFrom("deployments")
    .select(["id", "mainComputerKind"])
    .where("ownerAccountId", "=", accountId)
    .where("oidcClientId", "is", null)
    .orderBy("id")
    .executeTakeFirst();
  return row && keepsLease(row) ? row.id : undefined;
}

async function lockOwner(tx: TransactionDb, accountId: ControlPlaneAccountId, now: Date) {
  const owner = await tx
    .selectFrom("users")
    .select(["id", "deletionFencedUntil"])
    .where("id", "=", accountId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  return (
    owner !== undefined && (owner.deletionFencedUntil === null || owner.deletionFencedUntil <= now)
  );
}

async function lockedComputer(tx: TransactionDb, id: CloudComputerId) {
  const row = await tx
    .selectFrom("cloudComputers")
    .selectAll()
    .where("id", "=", id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!row) throw missing();
  return row;
}

function phaseMatchesState(
  state: CloudComputerDesired["state"],
  phase: CloudComputerReport["phase"],
) {
  if (phase === "failed" || phase === "provisioning")
    return state !== "deleted" || phase === "failed";
  if (state === "deleted") return phase === "deleted" || phase === "deleting";
  if (state === "suspended") return phase === "suspended";
  return phase === "booting" || phase === "ready";
}

function desiredState(
  row: Pick<Computer, "state" | "ownerSuspended" | "operatorSuspension">,
  billing: BillingStatus,
): Computer["state"] {
  if (row.state === "deleted") return "deleted";
  return row.ownerSuspended || row.operatorSuspension || billing !== "active"
    ? "suspended"
    : "active";
}

function transition(
  row: Computer,
  next: Computer["state"],
  now: Date,
  stableMs: number,
): Updateable<CloudComputerTable> {
  if (row.state === next) return {};
  // Time not active never counts toward a run of outages, and never erases one. Leaving active,
  // it records when; a run a ready stretch of the limit has closed ends there, one still open is
  // kept. Back to active (a Resume, an operator's unsuspend, billing that recovered): a new
  // attempt and a new outage, and the open run moved forward by the time it was not active, so
  // it counts active time only; with none open, a run begins now.
  const leaving = row.state === "active";
  const closed =
    row.phase === "ready" &&
    row.downAt === null &&
    row.readyAt !== null &&
    now.getTime() - row.readyAt.getTime() >= stableMs;
  return {
    state: next,
    phase: next === "deleted" ? "deleting" : "provisioning",
    lastError: null,
    ...(leaving ? { inactiveSince: now, ...(closed ? { unstableSince: null } : {}) } : {}),
    ...(next === "active"
      ? {
          readinessStartedAt: new Date(
            Math.max(now.getTime(), row.readinessStartedAt.getTime() + 1),
          ),
          downAt: now,
          unstableSince:
            row.unstableSince && row.inactiveSince
              ? new Date(
                  row.unstableSince.getTime() + (now.getTime() - row.inactiveSince.getTime()),
                )
              : now,
          inactiveSince: null,
        }
      : {}),
  };
}

/**
 * The outage a computer leaving ready, or put back to provisioning, is in: when it began, and when
 * its run of outages began. One already under way is kept. A new one starts a new run if the
 * computer had stayed ready for the stable period (the not-ready limit) before it, or was never
 * ready; one sooner keeps its run's start, so a computer that keeps going down pages once the run
 * passes the limit (`watch`).
 */
function outageBegin(
  row: Pick<Computer, "readyAt" | "downAt" | "unstableSince">,
  now: Date,
  stableMs: number,
): { downAt: Date; unstableSince: Date } {
  if (row.downAt) return { downAt: row.downAt, unstableSince: row.unstableSince ?? row.downAt };
  const newRun =
    row.unstableSince === null ||
    row.readyAt === null ||
    now.getTime() - row.readyAt.getTime() >= stableMs;
  return { downAt: now, unstableSince: newRun ? now : row.unstableSince! };
}

function preparationSteps(row: Computer): CloudComputerPreparationStep[] {
  const machineSeen =
    row.sharedVolumeId != null ||
    row.providerServerId !== null ||
    row.providerServerRef !== null ||
    row.phase === "ready";
  const opensteerReady = row.phase === "ready";
  return [
    { id: "payment", state: "done" },
    { id: "machine", state: machineSeen ? "done" : "current" },
    { id: "opensteer", state: opensteerReady ? "done" : machineSeen ? "current" : "pending" },
    {
      id: "claim",
      state: row.bootstrapReceiptAt ? "done" : opensteerReady ? "current" : "pending",
    },
  ];
}

function view(
  row: Computer,
  assigned: { publicAddress: string | null } | undefined,
  options: Pick<StoreOptions, "config" | "connectDomain">,
  now: Date,
): CloudComputerView {
  const config = options.config;
  const egress = assigned ? "assigned" : row.egressUnavailable ? "unavailable" : "pending";
  const region = cloudComputerRegion(row.region, config);
  const deletion = deletionView(row);
  const base = {
    id: row.id,
    ...(row.personalLinux ? { personalLinux: true as const } : {}),
    ...(row.billingStatus === "canceled" &&
    !row.deletionRequestedAt &&
    !row.tombstonedAt &&
    row.state !== "deleted"
      ? { canResubscribe: true as const }
      : {}),
    ...(deletion ? { deletion } : {}),
    egress,
    ...(row.deploymentId && row.hostKeyFingerprint
      ? { deploymentId: DeploymentIdSchema.parse(row.deploymentId) }
      : {}),
    ...(region ? { region } : {}),
    ...(row.adoptDeploymentId
      ? { adoptsDeploymentId: DeploymentIdSchema.parse(row.adoptDeploymentId) }
      : {}),
    ...(row.billingLapsedAt && !row.deletionRequestedAt && row.state !== "deleted"
      ? {
          lapseDeletesAt: new Date(
            row.billingLapsedAt.getTime() + billingLapseKeptMilliseconds,
          ).toISOString(),
        }
      : {}),
    ...(assigned?.publicAddress ? { egressAddress: assigned.publicAddress } : {}),
    ...(row.state !== "deleted" && !row.deletionRequestedAt && row.renewsAt && row.renewsAt > now
      ? { renewsAt: row.renewsAt.toISOString() }
      : {}),
  } as const;
  if (row.tombstonedAt) return { ...base, status: "deleted" };
  if (row.state === "deleted" || row.deletionRequestedAt)
    return {
      ...base,
      status: "needs_attention",
      reason:
        row.state === "deleted"
          ? "Cloud Computer deletion is in progress."
          : "Deletion is waiting for Stripe cancellation.",
      reasonCode: "cloud-computer-deletion-pending",
    };
  if (row.state === "suspended") {
    if (row.operatorSuspension)
      return {
        ...base,
        status: "suspended",
        reason: row.operatorSuspension,
        reasonCode: "cloud-computer-operator-suspended",
      };
    if (row.ownerSuspended)
      return {
        ...base,
        status: "suspended",
        reason: cloudWords("cloud.reason.owner-suspended"),
        reasonCode: "cloud-computer-owner-suspended",
      };
    return {
      ...base,
      status: "suspended",
      reason:
        row.billingStatus === "canceled"
          ? "Your subscription ended."
          : "Your subscription needs attention.",
      reasonCode: "cloud-computer-billing-problem",
    };
  }
  // Waiting for the account's Opensteer to move onto it.
  if (row.adoptDeploymentId) {
    if (row.phase === "failed")
      return {
        ...base,
        status: "needs_attention",
        reason: cloudComputerSetupIssue(row.lastError),
        reasonCode: "cloud-computer-provisioning-failed",
      };
    if (waitingToAdopt(row))
      return {
        ...base,
        status: "waiting-for-opensteer",
        adoptsDeploymentId: DeploymentIdSchema.parse(row.adoptDeploymentId),
      };
    if (row.bootstrapExpiresAt && row.bootstrapExpiresAt <= now)
      return {
        ...base,
        status: "needs_attention",
        reason: cloudWords("cloud.reason.bootstrap-expired"),
        reasonCode: "cloud-computer-bootstrap-expired",
      };
    return { ...base, status: "preparing", steps: preparationSteps(row) };
  }
  // Ready means claimed for its Account.
  if (row.phase === "ready" && row.bootstrapReceiptAt)
    return {
      ...base,
      status: "ready",
      address:
        options.connectDomain && row.deploymentId
          ? `https://${connectHostname(DeploymentIdSchema.parse(row.deploymentId), options.connectDomain)}`
          : `https://${row.hostname}`,
    };
  if (row.claimError)
    return {
      ...base,
      status: "needs_attention",
      reason: cloudComputerSetupIssue(row.claimError),
      reasonCode: "cloud-computer-claim-failed",
    };
  if (row.bootstrapExpiresAt && row.bootstrapExpiresAt <= now) {
    return {
      ...base,
      status: "needs_attention",
      reason: cloudWords("cloud.reason.bootstrap-expired"),
      reasonCode: "cloud-computer-bootstrap-expired",
    };
  }
  if (row.phase === "failed")
    return {
      ...base,
      status: "needs_attention",
      reason: cloudComputerSetupIssue(row.lastError),
      reasonCode: "cloud-computer-provisioning-failed",
    };
  return { ...base, status: "preparing", steps: preparationSteps(row) };
}

/** How long a Cloud Computer whose billing lapsed is kept before it is deleted. */
export const billingLapseKeptMilliseconds = 30 * 24 * 60 * 60 * 1_000;

function missing() {
  return new ControlPlaneError("not_found", "Cloud Computer was not found", {
    reason: "cloud-computer-not-found",
  });
}

/** The row exactly as a claim attempt leased it: a later attempt, edit, delete or re-pin wins. */
function claimFence(
  eb: ExpressionBuilder<ControlPlaneDatabaseSchema, "cloudComputers">,
  job: CloudComputerClaimJob,
) {
  return eb.and([
    eb("id", "=", job.id),
    eb("generation", "=", job.generation),
    eb("claimAttempt", "=", job.attempt),
    eb("revision", "=", job.revision),
    eb("deploymentId", "=", job.deploymentId),
    eb("hostKeyFingerprint", "=", job.hostKeyFingerprint),
    eb("deletionRequestedAt", "is", null),
    eb("tombstonedAt", "is", null),
  ]);
}

function noComputerCapacity() {
  return new ControlPlaneError(
    "unavailable",
    "Cloud Computer checkout is not available right now",
    {
      reason: "cloud-computer-no-capacity",
    },
  );
}
