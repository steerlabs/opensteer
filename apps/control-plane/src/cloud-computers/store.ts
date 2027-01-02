import { lockBrowserLogout } from "./cloud-browser-grant.js";
import { deleteAccountCodes, endAccountSessions } from "../database/store.js";
import { cloudArrivalRefusal } from "./arrivals.js";
import { syncComputerAccess } from "./access.js";
import { requireDeploymentAddress } from "../database/deployment-addresses.js";
import { BrowserOnly } from "./browser-only.js";
import {
  CloudBrowsers,
  browserErased,
  hadCloudBrowser,
  issueCloudBrowser,
} from "./cloud-browser.js";
import { firstFleet, secondFleet, type BrowserFleet } from "./browser-fleet.js";
import { FleetEgress } from "./fleet-egress.js";
import {
  currentHomeRelease,
  findHomeRelease,
  endHomeReleaseHold,
  holdHomeRelease,
  homeReleaseHeld,
  homeReleaseOffers,
  ownBrowserStanding,
  listHomeReleases,
  longTrialWait,
  longUpdateWait,
  newerVersion,
  type HomeRelease,
  type HomeTrialWait,
  type HomeUpdateFailure,
} from "./home-releases.js";
import { includedEnd } from "./included-ai.js";
import { givenBilling, givenSubscription, isGiven } from "./given.js";
import { CloudComputerInvitations } from "./invitations.js";
import { provenDeployment } from "./proven-opensteer.js";
import type { WorkspaceProvider } from "./workspace-provider.js";
import type {
  LinuxSshWakeRequest,
  LinuxWorkspaceChangeRequest,
  WorkspaceMachineQuestion,
  WorkspacePermitCheck,
  WorkspaceWake,
} from "@opensteer/control-plane-protocol";
import { connectLastSeen } from "../account/connect-last-seen.js";
import { homeMayStartWork, keepsLease, leaseRunOut } from "../main-computer/lease.js";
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
  cloudComputerReadinessDeadline,
  CloudComputerBootResponseSchema,
  CloudComputerDesiredSchema,
  CloudComputerTimeZoneSchema,
  LinuxWorkspaceSchema,
  CloudComputerManagedHomeSchema,
  type CloudComputerPreparationStep,
  CloudComputerIdSchema,
  type CloudComputerBootCompleteRequest,
  type CloudComputerCheck,
  type CloudComputerBootRequest,
  type CloudComputerNegotiatedBoot,
  type CloudComputerDesired,
  type CloudComputerDesiredResponse,
  type CloudComputerId,
  type CloudComputerReleaseFeedResponse,
  accountOpensteerCapacity,
  type CloudComputerReport,
  type CloudComputerView,
  type ControlPlaneAccountId,
  PersonalHostAccessRouteEnvelopeSchema,
} from "@opensteer/control-plane-protocol";
import { TransferTargetSchema } from "@opensteer/control-plane-protocol/main-computer";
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
import { Billing } from "../billing/billing.js";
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
import { cloudComputerRegion, ownBrowserMachines, type CloudComputerConfig } from "./config.js";
import {
  billingStatus,
  matchesPrice,
  StripePaidCheckoutSchema,
  subscriptionRenewal,
  type StripeBilling,
  type StripeEvent,
  type StripeInvoice,
  type StripeSubscription,
} from "./stripe.js";
import type { BillingStatus, CloudComputerTable } from "./tables.js";

type Database = Kysely<ControlPlaneDatabaseSchema>;
type TransactionDb = Transaction<ControlPlaneDatabaseSchema>;
type Computer = Selectable<CloudComputerTable>;
type Mutation =
  "suspend" | "resume" | "delete" | "operator-suspend" | "operator-unsuspend" | "reissue";
const bootstrapLifetimeMs = 20 * 60_000;
// Hold the place from reservation. Stripe needs at least 30 minutes from creation,
// even on a retry, so its own later expiry is a fallback if the pass is down.
const reservationMs = 30 * 60_000;
const checkoutLifetimeMs = 40 * 60_000;
const checkoutCreationWindowMs = 31 * 60_000;
const paidFulfillmentDeadlineMs = 15 * 60_000;
// A paid webhook may have beaten the confirmation posted at the deadline.
const renewalConfirmationMs = 5 * 60_000;
/** A deleted Cloud Computer still unsettled with Stripe this long after its request is reported. */
const unsettledDeletionMs = 60 * 60_000;
const emptyDigest = "0".repeat(64);
/** Past this after its Home was asked for, an unclaimed Cloud Computer needs a person. */
const claimDeadlineMs = 60 * 60_000;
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
  | ({ readonly event: "account.browser_signup.counts" } & NonNullable<
      Awaited<ReturnType<BrowserOnly["counts"]>>
    >)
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
      /** Its lapse is over, and has been for these minutes. It is kept; see `deletesLapsed`. */
      readonly event: "account.cloud_computer.deletion_due";
      readonly computerId: CloudComputerId;
      readonly minutes: number;
    }
  | {
      readonly event: "account.pool.low";
      readonly pool: "backup" | "egress" | "computer";
      readonly free: number;
    };

/** One booted Home that asks for its owner, as its row was then. */
export interface CloudComputerClaimJob {
  readonly id: CloudComputerId;
  readonly generation: number;
  readonly accountId: ControlPlaneAccountId;
  readonly hostname: string;
  readonly deploymentId: string;
  readonly hostKeyFingerprint: string;
  /** The desired-state revision it had; any change supersedes the exchange. */
  readonly revision: number;
}

/** The row moved on (deleted, reissued, claimed) meanwhile. The Home asks again. */
function claimSuperseded() {
  return new ControlPlaneError("conflict", "This Cloud Computer changed; ask again");
}

export interface StoreOptions {
  readonly workspaces?: WorkspaceProvider;
  /** Connections of its own for the second browser service's calls (`BrowserOperations`). */
  readonly secondDatabase?: Database | undefined;
  readonly publicDatabase?: Database | undefined;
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
   * Whether the end of a lapse deletes the Cloud Computer. The service leaves it off, since that
   * can still erase one that was paid for: the watch reports each that is due. Tests turn it on.
   */
  readonly deletesLapsed?: boolean;
}

function updateTarget(home: Pick<Computer, "id" | "ownBrowser">) {
  return { ownBrowser: home.ownBrowser, updateFor: home.id };
}

export function releaseFeedTag(feed: CloudComputerReleaseFeedResponse) {
  return `"${createHash("sha256").update(JSON.stringify(feed)).digest("hex")}"`;
}

export class CloudComputerStore {
  readonly browsers: CloudBrowsers;
  readonly fleetEgress: FleetEgress;
  readonly secondEgress: FleetEgress;
  readonly invitations: CloudComputerInvitations;
  readonly billing: Billing;
  readonly browserOnly: BrowserOnly;
  readonly #db: Database;
  readonly #options: StoreOptions;
  readonly #now: () => Date;
  #offerValid = false;
  /** Whether a computer sold now would run its own browser, as `checkOffer` last saw it. */
  #offerOwnBrowser = false;
  #newPlacements = false;
  #nextWorkspaceWarningAt = 0;

  constructor(database: Database, options: StoreOptions) {
    this.#db = database;
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.fleetEgress = new FleetEgress(database, options.cipher);
    this.secondEgress = new FleetEgress(database, options.cipher, secondFleet);
    this.invitations = new CloudComputerInvitations(database, options.config.sales);
    this.billing = new Billing(database, {
      plans: options.config.billing.plans,
      stripe: options.stripe,
      now: this.#now,
    });
    this.browsers = new CloudBrowsers(database, {
      heldDeployment: (accountId) => this.heldDeployment(accountId),
      now: this.#now,
      who: (id) => options.cipher.browserSignIn(id),
      controller: options.workspaces?.browserController,
      secondController: options.workspaces?.secondBrowserController,
      secondDatabase: options.secondDatabase,
      publicController: options.workspaces?.publicBrowserController,
      publicDatabase: options.publicDatabase,
      browserSourceOwner: options.workspaces?.browserSourceOwner?.bind(options.workspaces),
      ...this.#portal(),
      deviceExit: options.workspaces?.deviceExit === true,
      proxy: (tx, id, checkOnly, fleet = firstFleet) =>
        this.egressOf(fleet).login(tx, id, checkOnly),
      hasWayOut: (tx, id) => this.fleetEgress.hasWayOut(tx, id),
    });
    this.browserOnly = new BrowserOnly(database, {
      browsers: this.browsers,
      waitingLimit: options.config.browserWaitingLimit,
      now: this.#now,
      keyed: (text) => options.cipher.browserSignIn(`person:${text}`),
    });
  }

  /** The exits that this browser service knows. */
  egressOf(fleet: BrowserFleet) {
    if (fleet === firstFleet) return this.fleetEgress;
    if (fleet === secondFleet) return this.secondEgress;
    throw new ControlPlaneError("unavailable", "This service manages its own exits");
  }

  /** The not-ready limit: also the ready stretch that closes a run of outages. */
  get #stableMs() {
    return this.#options.config.notReadyAfterMinutes * 60_000;
  }

  get plan() {
    const { plan, interval, personalLinux } = this.#options.config;
    return { ...plan, interval, ...(personalLinux ? { personalLinux } : {}) };
  }

  /** Accounts permitted to use `/stop`, from `OPENSTEER_CLOUD_COMPUTER_BROWSER_STOP_BY`. */
  get browserStopBy() {
    return this.#options.config.browserStopBy;
  }

  /** The store's clock, shared by `/stop` session recency and refusal-log throttling. */
  get now() {
    return this.#now;
  }

  get #sellable() {
    if (!this.#offerValid || !this.#newPlacements) return null;
    // A paid computer runs its own browser where it can, or gets a hosted one.
    const browser =
      this.#options.workspaces?.browserController !== undefined || this.#offerOwnBrowser;
    return { ...this.plan, ...(browser ? { browser: true as const } : {}) };
  }

  /** The plan a checkout would sell to anybody now: null while Stripe hasn't confirmed it, and
   * while only invited people can buy. */
  get offer() {
    return this.invitations.open ? this.#sellable : null;
  }

  /** Whether nobody can buy, invited or not: an operator may still give one. */
  get salesClosed() {
    return this.#options.config.sales === "closed";
  }

  /** Until when a Cloud Computer costs nothing, and what is in it; null while none is given away. */
  get preview() {
    return this.#options.config.preview ?? null;
  }

  /**
   * The same for one computer, until the day that is its person's own where they have one; null for
   * one made before that began. Whatever names somebody's day asks here.
   */
  async previewOf(id: CloudComputerId) {
    const { preview } = this;
    if (!preview) return null;
    const made = await this.#db
      .selectFrom("cloudComputers")
      .select(["accountId", "createdAt", "ownBrowser"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!made || made.createdAt < new Date(preview.from)) return null;
    const own = made.accountId ? await this.browserOnly.computerEndsAt(made.accountId) : null;
    const ai = this.#options.config.includedAi;
    const end = ai ? includedEnd(ai.until, own) : own;
    // The browser was decided when this computer was given. The AI offer can change later.
    return {
      ...preview,
      ownBrowser: made.ownBrowser,
      freeUntil: end?.toISOString() ?? preview.freeUntil,
    };
  }

  /**
   * Where a person stands with the text in front of the Cloud Computer they were given
   * (`agreementFor`), or null where there is none: nobody is given one now, theirs was made
   * before that began or paid for, or their Opensteer runs elsewhere. With a Deployment, only for
   * that one.
   */
  async beforeStart(accountId: ControlPlaneAccountId, deploymentId?: DeploymentId) {
    return this.#beforeStart(accountId, deploymentId, true);
  }

  async #beforeStart(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId | undefined,
    liveOnly: boolean,
  ) {
    const { preview } = this;
    if (!preview) return null;
    const row = await this.#db
      .selectFrom("cloudComputers")
      .select(["createdAt", "deploymentId", "id", "ownBrowser", "stripeSubscriptionId"])
      .where("accountId", "=", accountId)
      .where("browserOnly", "=", false)
      .where("createdAt", ">=", new Date(preview.from))
      .where("adoptDeploymentId", "is", null)
      .where("leftAt", "is", null)
      .where("deletionRequestedAt", "is", null)
      .where("tombstonedAt", "is", null)
      .$if(liveOnly, (query) =>
        query
          .where("takenBackAt", "is", null)
          .where("billingStatus", "=", "active")
          .where("operatorSuspension", "is", null),
      )
      .$if(deploymentId !== undefined, (query) => query.where("deploymentId", "=", deploymentId!))
      .orderBy("createdAt", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!row || !isGiven(row.stripeSubscriptionId)) return null;
    const agreed = await this.browserOnly.agreed(accountId);
    const { createdAt: given, deploymentId: home, id, ownBrowser } = row;
    // Only a first agreement holds the computer. A revised one holds only the new AI.
    return { agreedTo: agreed?.terms ?? null, deploymentId: home, given, id, ownBrowser };
  }

  /**
   * The Opensteer this person can't go into yet, as they have agreed to nothing. The apps' list
   * leaves it out, and says of its computer what to do (`#saysToAgree`): an app that knew it would
   * try to open it, and could say only that it doesn't answer.
   */
  async heldDeployment(accountId: ControlPlaneAccountId) {
    const standing = await this.#beforeStart(accountId, undefined, false);
    return standing?.agreedTo === null ? standing.deploymentId : null;
  }
  /** Every app, earlier ones too, shows such a computer's reason and a way to the website. */
  async #saysToAgree(
    accountId: ControlPlaneAccountId | null,
    views: readonly CloudComputerView[],
  ): Promise<CloudComputerView[]> {
    const standing = accountId ? await this.beforeStart(accountId) : null;
    return views.map((one): CloudComputerView =>
      standing?.agreedTo === null &&
      one.id === standing.id &&
      (one.status === "preparing" || one.status === "ready")
        ? {
            egress: one.egress,
            given: true,
            id: one.id,
            ...(one.deploymentId ? { deploymentId: one.deploymentId } : {}),
            ...(one.personalLinux ? { personalLinux: true } : {}),
            ...(one.ownBrowser ? { ownBrowser: true } : {}),
            ...(one.noBrowser ? { noBrowser: true } : {}),
            ...(one.ranBefore ? { ranBefore: true } : {}),
            ...(one.region ? { region: one.region } : {}),
            status: "needs_attention",
            reason: cloudWords("cloud.agreeFirst"),
          }
        : one,
    );
  }

  /**
   * Refuses every way into a computer whose person has agreed to nothing yet. An app can't show the
   * text, so it says where to. One who agreed to an earlier version goes on in their apps, and is
   * asked again on the website.
   */
  async requireAgreed(accountId: ControlPlaneAccountId, deploymentId: DeploymentId) {
    const standing = await this.#beforeStart(accountId, deploymentId, false);
    if (standing && standing.agreedTo === null)
      throw new ControlPlaneError(
        "conflict",
        "Open the Opensteer website first and agree to a few points before you start.",
      );
  }

  /**
   * The given computer nobody may enter or change yet, as its person has agreed to nothing: by its
   * own number, or by the client its Home signs people in with.
   */
  async unagreed(
    by: "id" | "oidcClientId",
    value: string,
  ): Promise<{
    readonly accountId: ControlPlaneAccountId;
    readonly id: CloudComputerId;
  } | null> {
    const { preview } = this;
    if (!preview) return null;
    const row = await this.#db
      .selectFrom("cloudComputers")
      .select(["accountId", "id", "stripeSubscriptionId"])
      .where(by, "=", value)
      .where("browserOnly", "=", false)
      .where("createdAt", ">=", new Date(preview.from))
      .where("adoptDeploymentId", "is", null)
      .where("leftAt", "is", null)
      .where("deletionRequestedAt", "is", null)
      .where("tombstonedAt", "is", null)
      .executeTakeFirst();
    if (!row?.accountId || !isGiven(row.stripeSubscriptionId)) return null;
    if ((await this.browserOnly.agreed(row.accountId)) !== null) return null;
    return { accountId: row.accountId, id: row.id };
  }

  /** The plan a checkout would sell to this person now. */
  async offerFor(accountId: ControlPlaneAccountId) {
    const plan = this.#sellable;
    if (!plan || (await this.billing.salesStopped("computer"))) return null;
    return (await this.invitations.allows(accountId)) ? plan : null;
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

  /** Whether a controller holds the lease now, and so would build what is sold. */
  async #controllerServes() {
    const { rows } = await sql`select 1 from cloud_computer_provisioner_lease
      where singleton and expires_at > ${this.#now()}`.execute(this.#db);
    return rows.length === 1;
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
      !(await this.#controllerServes())
    ) {
      return false;
    }
    return true;
  }

  /**
   * Refuses to serve without Stripe's settings while Stripe is still needed: for a computer that
   * was paid for and isn't settled, or a checkout that is open or waits to be fulfilled.
   */
  async requirePayments(): Promise<void> {
    const { payments, stripePriceId } = this.#options.config;
    if (payments && stripePriceId !== "unset") return;
    const computers = await this.#db
      .selectFrom("cloudComputers")
      .select("stripeSubscriptionId")
      .where("billingSettledAt", "is", null)
      .execute();
    const { rows } = await sql`select 1 from billing_customers where not ${payments}
      union all select 1 from cloud_computer_checkouts where status = 'open'
      union all select 1 from cloud_computer_stripe_events where deferred_checkout is not null
      limit 1`.execute(this.#db);
    if (rows.length || computers.some((row) => !isGiven(row.stripeSubscriptionId)))
      throw new ControlPlaneError(
        "unavailable",
        "Somebody has paid for a Cloud Computer, or is about to. Set the Cloud Computer STRIPE settings and a computer plan.",
      );
  }

  /**
   * Refuses to serve without the workspace provider while a computer still has a Linux machine or
   * is to get one, an open checkout for one included: nothing else could let it in, wake it, stop
   * it or erase it. The provider clears `workspaceAllocated` once machine and disk are gone.
   */
  async requireWorkspaces(): Promise<void> {
    if (this.#options.workspaces) return;
    // Purchases first: one that another pod completes meanwhile is a computer by the second look.
    const buying = await this.#db
      .selectFrom("cloudComputerCheckouts")
      .select("requestId")
      .where("status", "=", "open")
      .where("personalLinux", "=", true)
      .limit(1)
      .executeTakeFirst();
    const computer = await this.#db
      .selectFrom("cloudComputers")
      .select("id")
      .where((eb) =>
        eb.or([
          eb("workspaceAllocated", "=", true),
          eb.and([eb("personalLinux", "=", true), eb("state", "!=", "deleted")]),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    if (computer || buying)
      throw new ControlPlaneError(
        "unavailable",
        "Somebody has a Cloud Computer with Linux, or is about to. Keep the Account's workspace extension.",
      );
  }

  async checkOffer(): Promise<void> {
    // Nothing is for sale: there is nothing to confirm with Stripe, and nobody can check out.
    if (this.salesClosed) return;
    try {
      // Snapshot-backed Homes never issue a repository encryption key.
      if (this.#options.config.snapshotCapacity === undefined) this.#vault();
      await this.#options.stripe.validateOffer(this.#options.config.stripePriceId, this.plan);
      await this.#options.stripe.validatePortal(this.#options.config.stripePortalConfigurationId);
      const { config } = this.#options;
      // Its machine needs the room for it, and the release it would be given has to know it.
      this.#offerOwnBrowser =
        config.ownBrowser === true &&
        ownBrowserMachines.has(config.serverType) &&
        (await findHomeRelease(this.#db, config))?.ownBrowser === true;
      this.#offerValid = true;
      this.#newPlacements = await this.#canPlacePersonalComputer().catch(() => false);
    } catch (error) {
      this.#offerValid = false;
      throw error;
    }
  }

  async checkoutStatus(accountId: ControlPlaneAccountId, requestId: string) {
    // Only the computer this checkout first set up can open after it. An old
    // receipt, renewal or move never chooses a destination for the person.
    return this.#db
      .selectFrom("cloudComputerCheckouts as purchase")
      .leftJoin("cloudComputers as computer", (join) =>
        join
          .onRef("purchase.stripeSessionId", "=", "computer.stripeCheckoutId")
          .onRef("purchase.accountId", "=", "computer.accountId")
          .on("purchase.targetComputerId", "is", null)
          .on("purchase.adoptDeploymentId", "is", null)
          .on("computer.adoptDeploymentId", "is", null),
      )
      .select(["purchase.status", "computer.id as setupId"])
      .where("purchase.accountId", "=", accountId)
      .where("purchase.requestId", "=", requestId)
      .executeTakeFirst();
  }

  async checkout(
    accountId: ControlPlaneAccountId,
    requestId: string,
    personalLinux = false,
    timeZone?: string,
    copyAhead = false,
  ) {
    if (await this.browserOnly.isStopped(accountId))
      throw new ControlPlaneError("forbidden", "This Account is stopped");
    if (!this.#offerValid) throw salesNotOpen();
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
      if (await this.browserOnly.isStopped(accountId, tx))
        throw new ControlPlaneError("forbidden", "This Account is stopped");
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
      if (existing?.operatorSuspension || existing?.accountStopped)
        throw new ControlPlaneError("forbidden", "This Cloud Computer is suspended.", {
          reason: "cloud-computer-operator-suspended",
        });
      if (!existing && !(await this.invitations.allows(accountId, tx))) throw salesNotOpen();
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
      if (replay?.url && !existing?.deletionRequestedAt && +now < +replay.createdAt + reservationMs)
        return { url: replay.url };
      const expiresAt = replay?.expiresAt ?? new Date(now.getTime() + checkoutLifetimeMs);
      if (expiresAt.getTime() - now.getTime() < checkoutCreationWindowMs)
        throw new ControlPlaneError("conflict", "Checkout is awaiting confirmation from Stripe", {
          reason: "cloud-computer-checkout-in-progress",
        });
      if (existing && (!canBuyAgain(existing) || existing.deletionRequestedAt))
        throw new ControlPlaneError("conflict", "You already have a Cloud Computer subscription.", {
          reason: "cloud-computer-already-exists",
        });
      if (!replay) {
        if (!existing && !canPlace) throw noComputerCapacity();
        // It could not be made after the payment either.
        if ((!existing || existing.leftAt) && !(await findHomeRelease(tx, this.#options.config)))
          throw noComputerCapacity();
        const open = await attempts.where("status", "=", "open").executeTakeFirst();
        // Back from the card page, or in a second tab: the same page, if it still says the same.
        if (
          open?.url &&
          !open.paidAt &&
          open.expiresAt > now &&
          +now < +open.createdAt + reservationMs &&
          open.personalLinux === purchaseMode &&
          open.stripePriceId === this.#options.config.stripePriceId &&
          open.targetComputerId === (existing?.id ?? null)
        )
          return { url: open.url };
        if (open)
          throw new ControlPlaneError("conflict", "You already have a checkout in progress.", {
            reason: "cloud-computer-checkout-in-progress",
          });
        const asked = await tx
          .selectFrom("cloudComputerCheckouts")
          .select("createdAt")
          .where("accountId", "=", accountId)
          .where("createdAt", ">", new Date(+now - 24 * 60 * 60_000))
          .where("paidAt", "is", null)
          .execute();
        const admitted = await this.billing.admitOrder(tx, "computer", {
          // The first payment for one that was given is a new sale.
          renews: existing !== undefined && !isGiven(existing.stripeSubscriptionId),
          asked: asked.map(({ createdAt }) => createdAt),
        });
        if (admitted === "stopped") throw salesNotOpen();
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
            // Keep what the buyer saw on the original order, also across payment retries.
            copyAhead: !existing && copyAhead,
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
        // Everybody who orders waits for this transaction, so it doesn't wait long for Stripe, which
        // may be deleting this person's old customer.
        await sql`set local lock_timeout = '1s'`.execute(tx);
        await this.billing.reserveCustomer(tx, accountId).catch((error: unknown) => {
          throw error instanceof Error && "code" in error && error.code === "55P03"
            ? new ControlPlaneError("unavailable", "Please try again in a moment.", {
                cause: error,
              })
            : error;
        });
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
      customer: await this.billing.customer(accountId),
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

  async #recoverCheckout(
    db: Database,
    accountId: ControlPlaneAccountId,
    requestId: string,
    /** Looked at just now, outside the transaction below. */
    customer?: string,
  ): Promise<void> {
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
      const target = row.targetComputerId
        ? await tx
            .selectFrom("cloudComputers")
            .select(["stripeSubscriptionId", "operatorSuspension"])
            .where("id", "=", row.targetComputerId)
            .executeTakeFirst()
        : undefined;
      const close =
        !owner ||
        +this.#now() >= +row.createdAt + reservationMs ||
        Boolean(deleting) ||
        Boolean(target?.operatorSuspension) ||
        ((!target || isGiven(target.stripeSubscriptionId)) &&
          (await this.billing.salesStopped("computer", tx)));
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
      const givenUp = async () => {
        await write.set({ status: "expired", timeZone: null, url: null }).executeTakeFirst();
        await releaseCheckoutTarget(tx, accountId, requestId);
      };
      const left = row.expiresAt.getTime() - this.#now().getTime();
      if (
        !session &&
        !row.stripeSessionId &&
        !row.paidAt &&
        left >= checkoutCreationWindowMs &&
        (close ||
          this.#now().getTime() - (row.lastStripeAttemptAt ?? row.createdAt).getTime() >= 60_000)
      ) {
        if (!close && !customer) return "customer";
        const pays = customer ?? (await this.billing.knownCustomer(accountId, tx));
        // Without a customer there never was a card page, so there is none to close.
        if (!pays) return givenUp();
        const created = await this.#options.stripe.checkout({
          accountId,
          requestId,
          customer: pays,
          priceId: row.stripePriceId,
          expiresAt: row.expiresAt,
          ...(row.returnUrl ? { returnUrl: new URL(row.returnUrl) } : {}),
        });
        session = { ...created, status: "open", payment: undefined };
      }
      if (!session) {
        // Too late to make a card page, and the last request for one is over. None was ever shown:
        // its address is stored first. So the place is free again, and the person can start anew.
        if (!row.stripeSessionId && !row.paidAt && left < checkoutCreationWindowMs - 60_000)
          await givenUp();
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
    if (recovered === "customer") {
      const checked = await this.billing.customer(accountId, db);
      return this.#recoverCheckout(db, accountId, requestId, checked);
    }
    if (recovered)
      await this.#applyStripeEvent(db, {
        id: `reconcile_${recovered.id}`,
        type: "checkout.session.completed",
        operation: "completed",
        checkout: recovered,
      });
  }

  async cancelRenewal(accountId: ControlPlaneAccountId, id: CloudComputerId, until: Date) {
    // Commit the request before contacting Stripe. Only this lapse on this purchase can
    // be cancelled, even if the form arrives just after an invoice.paid webhook.
    const pending = await this.#db
      .updateTable("cloudComputers")
      .set({ billingCancelRequested: true })
      .where("accountId", "=", accountId)
      .where("id", "=", id)
      .where("billingLastGraceUntil", "=", until)
      .where("operatorSuspension", "is", null)
      .where("accountStopped", "=", false)
      .where((eb) =>
        eb.or([
          eb("billingGraceUntil", "=", until),
          eb("billingRecoveredAt", ">", new Date(+this.#now() - renewalConfirmationMs)),
        ]),
      )
      .where("billingStatus", "=", "active")
      .where("leftAt", "is", null)
      .where("deletionRequestedAt", "is", null)
      .where("tombstonedAt", "is", null)
      .returning("stripeSubscriptionId")
      .executeTakeFirst();
    if (!pending)
      throw new ControlPlaneError("conflict", "This renewal has changed. Check your subscription.");
    try {
      await this.#db
        .transaction()
        .execute((tx) => this.#refreshSubscription(tx, pending.stripeSubscriptionId));
      await syncComputerAccess(this.#db, id);
      return "finished" as const;
    } catch {
      this.#billingAttention(`Cancellation pending for Cloud Computer ${id}`);
      return "pending" as const;
    }
  }

  async billingPortal(accountId: ControlPlaneAccountId) {
    const billing = await this.#db
      .selectFrom("cloudComputers")
      .select("stripeCustomerId")
      .where("accountId", "=", accountId)
      .where("browserOnly", "=", false)
      .orderBy("createdAt", "desc")
      .executeTakeFirst();
    if (!billing) throw missing();
    if (isGiven(billing.stripeCustomerId))
      throw new ControlPlaneError("conflict", cloudWords("cloud.given"));
    const { config, returnUrl, stripe } = this.#options;
    await stripe.validatePortal(config.stripePortalConfigurationId);
    return stripe.portal(billing.stripeCustomerId, returnUrl, config.stripePortalConfigurationId);
  }

  async applyStripeEvent(event: StripeEvent): Promise<void> {
    return this.#applyStripeEvent(this.#db, event);
  }

  async #applyStripeEvent(db: Database, event: StripeEvent): Promise<void> {
    const due = await db.transaction().execute(async (tx) => {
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
        return this.#refreshSubscription(tx, event.subscriptionId);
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
        .select(["deletionFencedUntil", "cloudStopped"])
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
        } else {
          await writeAttempt.set({ refundRequested: true, url: null }).executeTakeFirst();
        }
      };
      if (
        attempt.refundRequested ||
        !owner ||
        attempt.status === "expired" ||
        owner.cloudStopped ||
        (await this.browserOnly.isStopped(accountId, tx))
      ) {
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
        existing?.operatorSuspension ||
        existing?.accountStopped ||
        (attempt.targetComputerId && existing?.id !== attempt.targetComputerId)
      ) {
        await refund();
        return;
      }
      if (existing) {
        if (existing.stripeSubscriptionId === payment.subscription) return;
        if (!canBuyAgain(existing)) {
          if (expired) await refund();
          else await defer();
          return;
        }
        if (!existing.deploymentId && !existing.adoptDeploymentId && owned && !keepsLease(owned)) {
          await refund();
          return;
        }
        // Moving away marks the computer canceled before Stripe confirms it. Keep the old
        // subscription ID until we know Stripe can no longer bill it.
        try {
          const previous = await this.#storedSubscription(existing);
          if (billingStatus(previous) !== "canceled")
            await this.#options.stripe.cancel(previous.id);
          if (!isGiven(previous.id)) {
            const paid = existing.billingGraceUntil
              ? await this.#settleRenewalInvoices(previous, existing.billingGraceInvoice)
              : [];
            paid.push(
              ...(await this.#voidOpenInvoices(
                existing.id,
                previous.id,
                existing.billingGraceInvoice,
              )),
            );
            const until = paidThrough(previous, paid);
            const now = this.#now();
            if (until && until > now && !existing.leftAt) {
              // The old renewal won. Keep that period and return the overlapping purchase.
              await tx
                .updateTable("cloudComputers")
                .where("id", "=", existing.id)
                .set({
                  billingStatus: "active",
                  billingPaidUntil: until,
                  billingGraceUntil: null,
                  billingLastGraceUntil: null,
                  billingGraceInvoice: null,
                  billingEndedEarly: false,
                  billingLapsedAt: null,
                  ownerSuspended: false,
                  renewsAt: null,
                  ...transition(
                    existing,
                    desiredState({ ...existing, ownerSuspended: false }, "active"),
                    now,
                    this.#stableMs,
                  ),
                  updatedAt: now,
                })
                .execute();
              await refund();
              return;
            }
          }
        } catch {
          await defer();
          return;
        }
        const billing = billingStatus(subscription);
        const now = this.#now();
        // Its last Home was superseded when Opensteer left. A new one takes Opensteer back; the
        // Linux computer and the browser are still this computer's.
        const returning = existing.leftAt !== null;
        const release = returning
          ? await findHomeRelease(tx, this.#options.config, existing)
          : undefined;
        if (
          returning &&
          (!release || (!existing.diskSnapshots && !(await replaceBackupTarget(tx, existing.id))))
        ) {
          if (expired) await refund();
          else await defer();
          return;
        }
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", existing.id)
          .set({
            ...(release
              ? {
                  ...this.#nextGeneration(existing, now, release),
                  backupKeyVersion: null,
                  leftAt: null,
                }
              : {}),
            ...(!existing.deploymentId && !existing.adoptDeploymentId && owned
              ? { adoptDeploymentId: owned.id }
              : {}),
            stripeCheckoutId: checkout.id,
            stripeCustomerId: payment.customer,
            stripeSubscriptionId: payment.subscription,
            stripePriceId: attempt.stripePriceId,
            billingCurrency: attempt.currency,
            billingStatus: billing,
            billingGraceUntil: null,
            billingLastGraceUntil: null,
            billingRecoveredAt: null,
            billingGraceInvoice: null,
            billingPaidUntil: null,
            billingCancelRequested: false,
            billingEnding: false,
            billingEndedEarly: false,
            billingLapsedAt: billing === "active" ? null : (existing.billingLapsedAt ?? now),
            renewsAt: subscriptionRenewal(subscription, billing),
            // Buying again asks to turn this computer on. An automatic retry never does.
            ownerSuspended: false,
            ...transition(
              existing,
              desiredState({ ...existing, ownerSuspended: false }, billing),
              now,
              this.#stableMs,
            ),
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
      const release = await findHomeRelease(tx, this.#options.config);
      if (!release) {
        if (expired) await refund();
        else await defer();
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
        release,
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
      return undefined;
    });
    if (due) await db.transaction().execute((tx) => this.#refreshSubscription(tx, due));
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
      release: HomeRelease;
      personalLinux: boolean;
      timeZone: string | null;
      diskSnapshots: boolean;
      accountId: ControlPlaneAccountId;
      adoptDeploymentId?: string | null;
      ownBrowser?: boolean;
      noHostedBrowser?: boolean;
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
        ownBrowser: paid.ownBrowser ?? false,
        noHostedBrowser: paid.noHostedBrowser ?? false,
        timeZone: paid.timeZone,
        diskSnapshots: paid.diskSnapshots,
        backupKeyProject: paid.diskSnapshots ? null : (config.backupKeyProject ?? null),
        generation: 1,
        state: paid.billing === "active" ? "active" : "suspended",
        hostname: `${paid.id.replace("_", "-")}.${config.domain}`,
        region: config.region,
        serverType: config.serverType,
        release: JSON.stringify(paid.release),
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
  }

  /**
   * Gives a person a Cloud Computer without payment, under the same limits as a sale: one
   * Opensteer for each person, room in the pool, a controller that will build it. One that was
   * given before and has ended comes back with its browser and files, as a renewal's does.
   * With the address named again, it may be somebody who has not signed in yet. `beside` names old
   * entries of theirs that do not count this time (`oldEntriesBeside`). In the preview a new one
   * runs its own browser, or has none where the settings give none to anybody: what people agree to
   * is one text for all of them, so one that could not have it is not made.
   */
  async give(
    person: string,
    {
      again,
      forTheirOpensteer,
      beside: named = [],
    }: {
      again?: string | undefined;
      forTheirOpensteer?: boolean;
      beside?: readonly DeploymentId[];
    } = {},
  ) {
    const { config } = this.#options;
    if (config.snapshotCapacity === undefined)
      throw new ControlPlaneError("conflict", "Set the snapshot capacity before giving a computer");
    const canPlace = await this.#canPlacePersonalComputer();
    const result = await this.#db.transaction().execute(async (tx) => {
      const now = this.#now();
      const accountId =
        again === undefined
          ? await this.invitations.account(person, tx)
          : await this.invitations.accountAhead(tx, person, again);
      await lockGiving(tx, accountId, now);
      if (await this.browserOnly.isStopped(accountId, tx))
        throw new ControlPlaneError("forbidden", "This Account is stopped");
      const beside = await oldEntriesBeside(tx, accountId, named, now);
      await this.browserOnly.recordGift(tx, accountId, now, config.includedAi?.until);
      const existing = await lockedComputerOf(tx, accountId);
      if (
        existing &&
        (existing.billingStatus !== "canceled" ||
          existing.deletionRequestedAt ||
          !isGiven(existing.stripeSubscriptionId))
      )
        throw new ControlPlaneError("conflict", "This person already has a Cloud Computer");
      if (!existing && (!canPlace || (await freeComputerSlots(tx, config.snapshotCapacity!)) === 0))
        throw noComputerCapacity();
      // An open checkout holds the one place a person has, so this refuses beside it.
      const adopts = await requireOpensteerSlotForCloudComputer(
        tx,
        accountId,
        randomUUID(),
        existing,
        now,
        beside,
      );
      // Somebody's Opensteer is only offered this computer when the operator knows it is there.
      if (adopts && !forTheirOpensteer)
        throw new ControlPlaneError(
          "conflict",
          "This person already has an Opensteer. To give a computer it can move to, add --for-their-opensteer",
        );
      const billing = { ...givenBilling(), billingCurrency: config.plan.currency };
      if (!existing) {
        const id = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
        const guest = config.preview !== undefined && now >= new Date(config.preview.from);
        const ownBrowser = guest && config.ownBrowser === true;
        if (ownBrowser && !ownBrowserMachines.has(config.serverType))
          throw new ControlPlaneError(
            "conflict",
            `Nothing was made: ${config.serverType} has no room for the computer's own browser. Set SERVER_TYPE to ${[...ownBrowserMachines].join(", ")}`,
          );
        await this.#createComputer(tx, {
          ...billing,
          id,
          ownBrowser,
          noHostedBrowser: guest,
          release: await currentHomeRelease(tx, config, { ownBrowser }),
          accountId,
          personalLinux: config.personalLinux === true,
          timeZone: null,
          diskSnapshots: true,
          adoptDeploymentId: adopts ?? null,
          billing: "active",
        });
        return { id, given: true };
      }
      await this.#giveAgain(tx, existing, adopts, now);
      return { id: existing.id, given: true };
    });
    await syncComputerAccess(this.#db, result.id);
    return result;
  }

  /** One that was given before and has ended goes on, with its browser and files. */
  async #giveAgain(tx: TransactionDb, existing: Computer, adopts: string | undefined, now: Date) {
    const { config } = this.#options;
    const release = existing.leftAt ? await currentHomeRelease(tx, config, existing) : undefined;
    await tx
      .updateTable("cloudComputers")
      .where("id", "=", existing.id)
      .set({
        ...givenBilling(),
        billingCurrency: config.plan.currency,
        ...(release ? { ...this.#nextGeneration(existing, now, release), leftAt: null } : {}),
        ...(adopts && !existing.adoptDeploymentId ? { adoptDeploymentId: adopts } : {}),
        billingStatus: "active",
        billingGraceUntil: null,
        billingLapsedAt: null,
        takenBackAt: null,
        ...transition(existing, desiredState(existing, "active"), now, this.#stableMs),
        updatedAt: now,
      })
      .execute();
  }

  /**
   * Its person turns on a given one again that Opensteer left. Anything else is left as it is, and
   * takes no lock: what is read again under the locks decides, so a second press finds it on.
   */
  async #returnToGiven(id: CloudComputerId, accountId: ControlPlaneAccountId) {
    const seen = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .where("accountId", "=", accountId)
      .executeTakeFirst();
    if (!seen || !returnsByItsPerson(seen)) return;
    await this.#db.transaction().execute(async (tx) => {
      const now = this.#now();
      await lockGiving(tx, accountId, now);
      if (await this.browserOnly.isStopped(accountId, tx)) return;
      const existing = await lockedComputerOf(tx, accountId);
      if (existing?.id !== id || !returnsByItsPerson(existing)) return;
      const refusal = await cloudArrivalRefusal(tx, this.#options.config.arrivalsFrom, existing);
      if (refusal)
        throw new ControlPlaneError("conflict", refusal, {
          reason: "main-computer-target-unavailable",
        });
      const adopts = await requireOpensteerSlotForCloudComputer(
        tx,
        accountId,
        randomUUID(),
        existing,
        now,
      );
      await this.#giveAgain(tx, existing, adopts, now);
    });
  }

  /**
   * Ends a given Cloud Computer. It is kept as long as one whose payment lapsed, then deleted. The
   * word is kept beside it, so it holds wherever its Opensteer is now, or goes while this is said.
   */
  async takeBack(id: CloudComputerId) {
    const result = await this.#db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("cloudComputers")
        .select("stripeSubscriptionId")
        .where("id", "=", id)
        .where("browserOnly", "=", false)
        .executeTakeFirst();
      if (!row) throw missing();
      if (!isGiven(row.stripeSubscriptionId))
        throw new ControlPlaneError(
          "conflict",
          "This Cloud Computer was not given: it is paid for",
        );
      await this.#refreshSubscription(tx, row.stripeSubscriptionId, true);
      // Whoever gave it again or resumed it meanwhile gave it another id: that word came later.
      const taken = await tx
        .updateTable("cloudComputers")
        // Repeating the command must not move the end of free use.
        .set({ takenBackAt: sql<Date>`coalesce(taken_back_at, ${this.#now()})` })
        .where("id", "=", id)
        .where("stripeSubscriptionId", "=", row.stripeSubscriptionId)
        .returning("id")
        .executeTakeFirst();
      if (!taken) throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
      return { id, given: false };
    });
    await syncComputerAccess(this.#db, id);
    return result;
  }

  async #storedSubscription(row: Computer, ended = false) {
    if (isGiven(row.stripeSubscriptionId)) return givenSubscription(row, ended);
    const subscription = await this.#options.stripe.subscription(row.stripeSubscriptionId);
    if (
      subscription.id !== row.stripeSubscriptionId ||
      subscription.customer !== row.stripeCustomerId
    ) {
      throw new ControlPlaneError("unavailable", "Stripe returned a different subscription");
    }
    return subscription;
  }

  /**
   * Brings a Cloud Computer's billing up to date with Stripe. A row whose deletion is requested
   * has its subscription cancelled whatever else is open: a checkout keeps its own path.
   */
  async #refreshSubscription(
    tx: TransactionDb,
    id: string,
    ended = false,
  ): Promise<string | undefined> {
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
    // Leave billing alone during an operator stop. Deletion and moving away
    // still end the subscription independently of renewal.
    if (
      (row.operatorSuspension || row.accountStopped) &&
      !row.leftAt &&
      !row.deletionRequestedAt &&
      !isGiven(id)
    )
      return;
    const subscription = await this.#storedSubscription(row, ended);
    const billing = billingStatus(subscription);
    // Nobody pays for a computer Opensteer left. The row says so already.
    if (row.leftAt && !row.deletionRequestedAt) {
      if (billing !== "canceled") await this.#options.stripe.cancel(id);
      if (row.billingGraceUntil) {
        await this.#voidOpenInvoices(row.id, id);
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", row.id)
          .set({
            billingGraceUntil: null,
            billingGraceInvoice: null,
            billingCancelRequested: false,
            billingEnding: false,
            billingEndedEarly: false,
          })
          .execute();
      }
      return;
    }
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
          // Keep the grace deadline until settlement so a refused void cannot hold up deletion.
          billingGraceInvoice: null,
          billingCancelRequested: false,
          billingEnding: false,
          billingEndedEarly: false,
          renewsAt: null,
          deletedAt: now,
          timeZone: null,
          sealedSetupCode: null,
          setupCodeDigest: null,
          updatedAt: now,
        })
        .executeTakeFirst();
      return;
    }
    const now = this.#now();
    const matches = matchesPrice(subscription, row.stripePriceId, row.billingCurrency);
    const pause = subscription.status_details?.paused?.subscription?.type;
    const failed =
      billing === "past_due" ||
      billing === "unpaid" ||
      (billing === "canceled" && subscription.cancellation_details?.reason === "payment_failed") ||
      (subscription.status === "paused" &&
        (pause === "first_payment_failure" || pause === "final_payment_failure"));
    const samePlan = matches && !subscription.pause_collection;
    const eligible =
      row.billingStatus === "active" ||
      row.billingStatus === "past_due" ||
      row.billingStatus === "unpaid" ||
      row.billingGraceUntil;
    const deadline =
      failed && eligible && !row.billingPaidUntil
        ? (row.billingGraceUntil ?? (await this.billing.graceUntil(tx, "computer", now)))
        : null;
    const invoiceId =
      row.billingGraceInvoice ??
      (subscription.latest_invoice?.status === "open" ||
      subscription.latest_invoice?.status === "uncollectible"
        ? subscription.latest_invoice.id
        : null) ??
      null;
    let status: BillingStatus = samePlan || billing === "canceled" ? billing : "inactive";
    let billingPaidUntil = row.billingPaidUntil;
    let billingGraceUntil = deadline;
    // A void can restore active status. Commit our intent first so a lost
    // response can be retried without mistaking a Dashboard void for ours.
    const ending = row.billingCancelRequested || row.billingEnding;
    const due =
      !ending &&
      Boolean(
        (deadline && deadline <= now) ||
        (row.billingGraceUntil && !deadline && billing === "canceled"),
      );
    if (billingPaidUntil) {
      status = billingPaidUntil > now ? (samePlan ? "active" : "inactive") : "canceled";
    } else if (ending) {
      const result = await this.#finishRenewal(row, subscription, invoiceId, now);
      status = result.status === "active" && !samePlan ? "inactive" : result.status;
      billingPaidUntil = result.paidUntil;
      billingGraceUntil = null;
    } else if (deadline || due) {
      billingGraceUntil ??= row.billingGraceUntil;
      status = samePlan ? "active" : "inactive";
    } else if (
      status === "active" &&
      row.billingGraceInvoice &&
      subscription.latest_invoice?.status === "paid" &&
      row.billingGraceInvoice !== subscription.latest_invoice.id
    ) {
      // Stripe can restore service on the most recent invoice alone.
      // Close the earlier debt before clearing its ID.
      await this.#settleRenewalInvoices(subscription, row.billingGraceInvoice);
    }
    const billingEndedEarly = Boolean(
      billingGraceUntil && billing === "canceled" && subscription.latest_invoice?.status !== "paid",
    );
    const billingRecoveredAt =
      status === "active" && !billingGraceUntil && !row.billingCancelRequested && !billingPaidUntil
        ? row.billingGraceUntil
          ? now
          : row.billingRecoveredAt
        : null;
    const billingLastGraceUntil =
      billingGraceUntil ??
      (billingRecoveredAt ||
      (status === "canceled" && (row.billingGraceUntil || row.billingStatus === "canceled"))
        ? row.billingLastGraceUntil
        : null);
    const billingGraceInvoice = billingGraceUntil ? invoiceId : null;
    const renewsAt =
      billingGraceUntil || billingPaidUntil || row.billingCancelRequested
        ? null
        : subscriptionRenewal(subscription, status);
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
      !ending &&
      !due &&
      billingEndedEarly === row.billingEndedEarly &&
      billingRecoveredAt?.getTime() === row.billingRecoveredAt?.getTime() &&
      billingLastGraceUntil?.getTime() === row.billingLastGraceUntil?.getTime() &&
      billingPaidUntil?.getTime() === row.billingPaidUntil?.getTime() &&
      billingGraceInvoice === row.billingGraceInvoice &&
      status === row.billingStatus &&
      billingGraceUntil?.getTime() === row.billingGraceUntil?.getTime() &&
      renewsAt?.getTime() === row.renewsAt?.getTime() &&
      billingLapsedAt?.getTime() === row.billingLapsedAt?.getTime()
    )
      return;
    await tx
      .updateTable("cloudComputers")
      .where("id", "=", row.id)
      .set({
        billingStatus: status,
        billingGraceUntil,
        billingLastGraceUntil,
        billingRecoveredAt,
        billingGraceInvoice,
        billingPaidUntil,
        billingCancelRequested: false,
        billingEnding: due,
        billingEndedEarly,
        billingLapsedAt,
        renewsAt,
        ...transition(row, nextState, now, this.#stableMs),
        updatedAt: now,
      })
      .executeTakeFirst();
    return due ? id : undefined;
  }

  async #voidOpenInvoices(computer: CloudComputerId, subscription: string, first?: string | null) {
    try {
      return await this.#options.stripe.voidOpenInvoices(subscription, first);
    } catch (error) {
      this.#billingAttention(`Invoice void pending for Cloud Computer ${computer}`);
      throw error;
    }
  }

  /** Check both ends of a lapse: either invoice can have been paid before
   * it would appear in a list of open invoices. */
  async #settleRenewalInvoices(subscription: StripeSubscription, original: string | null) {
    const stripe = this.#options.stripe;
    const latest = subscription.latest_invoice;
    const invoices = [latest];
    if (original && original !== latest?.id) invoices.unshift(await stripe.invoice(original));
    const paid: StripeInvoice[] = [];
    for (const invoice of invoices) {
      if (!invoice) continue;
      if (
        invoice.status === "paid" &&
        (invoice.id === original ||
          invoice.billing_reason === "subscription_cycle" ||
          subscription.status === "active")
      )
        paid.push(invoice);
      if (invoice.status !== "open" && invoice.status !== "uncollectible") continue;
      if (!invoice.id) throw new ControlPlaneError("unavailable", "Missing renewal invoice ID");
      const settled = await stripe.voidInvoice(invoice.id);
      if (settled !== "void") paid.push(settled);
    }
    return paid;
  }

  /** Under the same lock as the Stripe read. A payment may beat the void even if
   * Stripe hasn't delivered the paid event, or has already stopped the subscription. */
  async #finishRenewal(
    row: Computer,
    subscription: StripeSubscription,
    invoiceId: string | null,
    now: Date,
  ): Promise<{ status: BillingStatus; paidUntil: Date | null }> {
    const stripe = this.#options.stripe;
    const id = subscription.id;
    let paid: StripeInvoice[];
    try {
      paid = await this.#settleRenewalInvoices(subscription, invoiceId);
    } catch (error) {
      // Cancellation disables automatic collection even when a void is
      // refused. The committed decision remains for a later pass to finish.
      this.#billingAttention(`Invoice void pending for Cloud Computer ${row.id}`);
      if (billingStatus(subscription) !== "canceled") await stripe.cancel(id);
      throw error;
    }
    if (paid.length) {
      subscription = await this.#storedSubscription(row);
      if (subscription.status === "active") {
        if (row.billingCancelRequested && !subscription.cancel_at_period_end)
          await stripe.cancelAtPeriodEnd(id);
        return { status: "active", paidUntil: null };
      }
    }
    if (billingStatus(subscription) !== "canceled") await stripe.cancel(id);
    paid.push(...(await this.#voidOpenInvoices(row.id, id, invoiceId)));
    const paidUntil = paidThrough(subscription, paid);
    return { status: paidUntil && paidUntil > now ? "active" : "canceled", paidUntil };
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
    // Each replica sells by what it confirmed itself, so each asks, whoever does the pass.
    await run(() => this.checkOffer());
    await run(() => this.billing.checkPlans());
    return this.#db.connection().execute(async (db) => {
      const acquired = await sql<{ locked: boolean }>`select pg_try_advisory_lock(
        hashtextextended('cloud-computer-billing-reconcile',0)) as locked`.execute(db);
      if (!acquired.rows[0]?.locked) return false;
      try {
        // Every transaction in the pass commits on the session that holds the replica lock.
        await this.#billingPass(db, run, onError);
        // Under the same lock, so one replica reports each finding once a pass.
        if (watch) {
          await run(async () => {
            for (const finding of await this.#watch(db, watch.notReadyAfterMs))
              watch.onFinding(finding);
          });
          await run(async () => {
            const counts = await this.browserOnly.counts(db);
            if (counts) watch.onFinding({ event: "account.browser_signup.counts", ...counts });
          });
        }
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
      const claim =
        operatorClaimError(row.claimError) ?? (claimOverdue(row, now) ? "timeout" : null);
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
    if (!this.#options.deletesLapsed)
      for (const { id, deleteAt } of await this.#lapsesOver(db))
        findings.push({
          event: "account.cloud_computer.deletion_due",
          computerId: id,
          minutes: minutesSince(deleteAt),
        });
    // Room is counted for the next buyer. With nothing for sale there is none.
    if (this.salesClosed) return findings;
    const capacity = this.#options.config.snapshotCapacity;
    const backup =
      capacity === undefined
        ? await freeBackupTargets(db)
            .select((eb) => eb.fn.countAll<string>().as("free"))
            .executeTakeFirstOrThrow()
        : { free: await freeComputerSlots(db, capacity) };
    const egress = await this.fleetEgress.count(db);
    for (const [pool, { free }] of [
      [capacity === undefined ? "backup" : "computer", backup],
      // With none registered, people reach the web through a computer of their own.
      ...(egress.registered ? [["egress", egress] as const] : []),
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
    for (const { id } of await this.#neverStarted(db).select("cloudComputers.id").execute())
      await run(() => this.#giveUpUnstarted(db, CloudComputerIdSchema.parse(id)));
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
      await run(async () => {
        const due = await db
          .transaction()
          .execute((tx) => this.#refreshSubscription(tx, row.stripeSubscriptionId));
        if (due) await db.transaction().execute((tx) => this.#refreshSubscription(tx, due));
      });
    await run(() => this.browserOnly.sweep(db));
    await run(() => this.browserOnly.sweepSignup(db));
    await run(() => this.browserOnly.promote(db));
    // Lapsed for longer than kept: let the Opensteer go, then delete.
    if (this.#options.deletesLapsed)
      for (const row of await this.#lapsesOver(db))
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
    await run(() => this.billing.sweepCustomers(db, run));
  }

  /**
   * The switch for new sales. Stopping them also closes the card pages of people who have no
   * computer yet; whoever has paid by then gets theirs, and whoever pays already notices nothing.
   */
  async setSales(stopped: boolean, tries?: { readonly perHour: number; readonly perDay: number }) {
    const settings = await this.billing.setSales("computer", stopped, tries);
    const open = async () => {
      const rows = await this.#db
        .selectFrom("cloudComputerCheckouts as o")
        .leftJoin("cloudComputers as c", "c.id", "o.targetComputerId")
        .select(["o.accountId", "o.requestId", "c.stripeSubscriptionId"])
        .where("o.status", "=", "open")
        .where("o.paidAt", "is", null)
        .execute();
      return rows.filter((row) => !row.stripeSubscriptionId || isGiven(row.stripeSubscriptionId));
    };
    if (stopped)
      for (const { accountId, requestId } of await open())
        await this.#recoverCheckout(this.#db, accountId, requestId).catch(() =>
          this.#billingAttention("A card page is still open. The billing pass closes it."),
        );
    return { ...settings, stillOpen: stopped ? (await open()).length : undefined };
  }

  /**
   * Paid for as long ago as an order may take, and never started. Only a first generation without a
   * boot has certainly never run or held anything. One that takes over an Opensteer is a move, which
   * nobody but its owner ends (`view` tells them), and a given one has no order to pay back.
   */
  #neverStarted(db: Database) {
    return db
      .selectFrom("cloudComputers")
      .innerJoin("cloudComputerCheckouts", (join) =>
        join
          .onRef("cloudComputerCheckouts.stripeSessionId", "=", "cloudComputers.stripeCheckoutId")
          .onRef("cloudComputerCheckouts.accountId", "=", "cloudComputers.accountId"),
      )
      .where("cloudComputerCheckouts.status", "=", "completed")
      .where(
        "cloudComputerCheckouts.paidAt",
        "<=",
        new Date(this.#now().getTime() - paidFulfillmentDeadlineMs),
      )
      .where("cloudComputers.generation", "=", 1)
      .where("cloudComputers.adoptDeploymentId", "is", null)
      .where("cloudComputers.state", "=", "active")
      .where("cloudComputers.deletionRequestedAt", "is", null)
      .where("cloudComputers.deploymentId", "is", null)
      .where("cloudComputers.bootCompletedAt", "is", null)
      .where("cloudComputers.sealedHostCredential", "is", null);
  }

  /**
   * No release to start it with in the time a paid order has: it ends as an order that could not be
   * fulfilled. The order counted as done once the computer was made, so it is opened again and the
   * computer given up; from there `#applyStripeEvent` cancels and refunds, and tries again until
   * Stripe has.
   */
  async #giveUpUnstarted(db: Database, id: CloudComputerId) {
    await db.transaction().execute(async (tx) => {
      const order = await this.#neverStarted(tx)
        .select(["cloudComputerCheckouts.accountId", "cloudComputerCheckouts.requestId"])
        .where("cloudComputers.id", "=", id)
        .executeTakeFirst();
      if (!order) return;
      const { accountId, requestId } = order;
      await lockAccountDeploymentCapacity(tx, accountId);
      await tx
        .selectFrom("cloudComputerCheckouts")
        .select("requestId")
        .where("accountId", "=", accountId)
        .where("requestId", "=", requestId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const row = await lockedComputer(tx, id);
      // It may have been given a release, started or deleted meanwhile.
      if (
        !(await this.#neverStarted(tx)
          .select("cloudComputers.id")
          .where("cloudComputers.id", "=", id)
          .executeTakeFirst()) ||
        !(await needsFirstRelease(tx, row)) ||
        (await findHomeRelease(tx, this.#options.config, row))
      )
        return;
      const now = this.#now();
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ ...clearBootToken, deletionRequestedAt: now, updatedAt: now })
        .execute();
      await tx
        .updateTable("cloudComputerCheckouts")
        .where("accountId", "=", accountId)
        .where("requestId", "=", requestId)
        .set({ status: "open" })
        .execute();
      const paid = StripePaidCheckoutSchema.parse({
        id: row.stripeCheckoutId,
        mode: "subscription",
        client_reference_id: accountId,
        metadata: { account_id: accountId, request_id: requestId },
        customer: row.stripeCustomerId,
        subscription: row.stripeSubscriptionId,
        currency: row.billingCurrency,
        payment_status: "paid",
      });
      await tx
        .insertInto("cloudComputerStripeEvents")
        .values({
          id: `unstarted_${id}`,
          type: "checkout.session.completed",
          receivedAt: now,
          deferredCheckout: JSON.stringify(paid),
        })
        .execute();
    });
  }

  /** The Cloud Computers whose billing lapsed longer than they are kept. */
  async #lapsesOver(db: Database) {
    const now = this.#now();
    // A lapse alone can rule a computer out. A gift may have a later deadline.
    const rows = await db
      .selectFrom("cloudComputers")
      .select(["id", "accountId", "stripeSubscriptionId", "billingLapsedAt", "takenBackAt"])
      .where("billingLapsedAt", "<=", new Date(+now - billingLapseKeptMilliseconds))
      .where("billingStatus", "!=", "active")
      .where("deletionRequestedAt", "is", null)
      .where("tombstonedAt", "is", null)
      .orderBy("id")
      .execute();
    const ends = await giftEnds(db, rows);
    return rows.flatMap((row) => {
      const deleteAt = dueAfterLapse(row, ends, now);
      return deleteAt ? [{ id: row.id, deleteAt }] : [];
    });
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
          "billingGraceUntil",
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
      if (!isGiven(row.stripeSubscriptionId)) {
        const { stripe } = this.#options;
        const subscription = await stripe.subscription(row.stripeSubscriptionId);
        if (subscription.id !== row.stripeSubscriptionId)
          throw new ControlPlaneError("unavailable", "Stripe returned another subscription");
        if (billingStatus(subscription) !== "canceled") await stripe.cancel(subscription.id);
        if (row.billingGraceUntil) await this.#voidOpenInvoices(id, subscription.id);
        step = "customer";
        await this.billing.deleteIdleCustomer(subscription.customer, db);
      }
      step = "record";
      const settled = await db
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .where("billingSettledAt", "is", null)
        .set({ billingSettledAt: this.#now(), billingGraceUntil: null })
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
        .select(["deploymentId", "bootstrapReceiptAt", "accountId", "stripeSubscriptionId"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!candidate) return;
      const deploymentId = provenDeployment(candidate);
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
      // As in give, lock the admission before the computer. An extension since the scan wins.
      const ends = await giftEnds(tx, [candidate], true);
      const row = await lockedComputer(tx, id);
      const now = this.#now();
      if (
        row.deletionRequestedAt ||
        row.tombstonedAt ||
        row.billingStatus === "active" ||
        row.accountId !== candidate.accountId ||
        row.stripeSubscriptionId !== candidate.stripeSubscriptionId ||
        !dueAfterLapse(row, ends, now) ||
        provenDeployment(row) !== deploymentId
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

  /** Ends a lease its holder gives back. */
  async giveBackLease(holder: string): Promise<boolean> {
    const now = this.#now();
    const result = await sql`
      update cloud_computer_provisioner_lease set expires_at = ${now}
      where singleton and holder = ${holder}::uuid and expires_at > ${now}
      returning holder
    `.execute(this.#db);
    return result.rows.length === 1;
  }

  async lease(holder: string, acquire: boolean): Promise<boolean> {
    const now = this.#now();
    const expires = new Date(now.getTime() + 10 * 60_000);
    const result = acquire
      ? await sql`
          insert into cloud_computer_provisioner_lease (singleton, holder, expires_at)
          values (true, ${holder}::uuid, ${expires})
          on conflict (singleton) do update set
            holder = excluded.holder,
            expires_at = excluded.expires_at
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
      // Only a record can say that a computer is gone.
      if (check.operation === "orphan") return !!row && row.tombstonedAt !== null;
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
                !row.deploymentId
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
      // Lock any live browser's Opensteer before locking the Cloud Computer (`databaseLockOrder`).
      const browserDeployments = (
        await tx
          .selectFrom("cloudComputerBrowsers")
          .select("deploymentId")
          .distinct()
          .where("computerId", "=", id)
          .where("state", "in", ["first", "open"])
          .where("deploymentId", "!=", input.identity.deploymentId)
          .orderBy("deploymentId", "asc")
          .execute()
      ).map((entry) => entry.deploymentId);
      const liveBrowserDeployments = browserDeployments.length
        ? await tx
            .selectFrom("deployments")
            .select(["id", "ownerAccountId"])
            .where("id", "in", browserDeployments as never)
            .orderBy("id", "asc")
            .forShare()
            .execute()
        : [];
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
      // A computer that still keeps a browser for an Opensteer this account owns cannot take on a
      // different Opensteer at boot (writing another id would retire that browser).
      const keptBrowsers = await tx
        .selectFrom("cloudComputerBrowsers")
        .select("deploymentId")
        .distinct()
        .where("computerId", "=", id)
        .where("state", "in", ["first", "open"])
        .where("deploymentId", "!=", input.identity.deploymentId)
        .execute();
      if (keptBrowsers.length > 0) {
        const checked = new Set(browserDeployments);
        if (keptBrowsers.some((entry) => !checked.has(entry.deploymentId)))
          throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
        const liveOwners = new Map(
          liveBrowserDeployments.map((entry) => [entry.id as string, entry.ownerAccountId]),
        );
        if (
          row.accountId !== null &&
          keptBrowsers.some((entry) => liveOwners.get(entry.deploymentId) === row.accountId)
        )
          throw new ControlPlaneError(
            "conflict",
            "This Cloud Computer keeps a browser for another Opensteer",
            {
              reason: "main-computer-target-unavailable",
            },
          );
      }
      // A new Home makes an Opensteer of its own. One that names somebody else's is refused before
      // its word is written down.
      await requireDeploymentAddress(tx, input.identity.deploymentId, row.accountId);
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

  /** First handoff, or its replacement after a hold. The computer is locked and has never
   * received its boot answer. A VM already requested may have the old installer on its disk. */
  async #issueFirstBoot(tx: TransactionDb, row: Computer) {
    const release = await findHomeRelease(tx, this.#options.config, row);
    if (!release) {
      // Even if the same release comes back, do not leave it with an expired token.
      if (row.bootstrapDigest)
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", row.id)
          .set(clearBootToken)
          .execute();
      return undefined;
    }
    const replace = row.createAttempted || !needsVm(row);
    const generation = replace ? row.generation + 1 : row.generation;
    const token = newSecret();
    return tx
      .updateTable("cloudComputers")
      .where("id", "=", row.id)
      .set({
        ...(replace
          ? this.#nextGeneration(row, this.#now(), release)
          : // It may have waited for this one: its time to get ready begins now.
            { release: JSON.stringify(release), readinessStartedAt: this.#now() }),
        bootstrapDigest: bootDigest({ id: row.id, generation }, token),
        sealedBootstrapToken: this.#options.cipher.seal(`boot:${row.id}`, generation, token),
        bootstrapExpiresAt: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async desired(
    after?: CloudComputerId,
    limit = 100,
    provider?: "google",
  ): Promise<CloudComputerDesiredResponse> {
    let query = this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("tombstonedAt", "is", null)
      .orderBy("id")
      .limit(limit + 1);
    if (after) query = query.where("id", ">", after);
    const rows = await query.execute();
    const page = rows.slice(0, limit);
    async function finishPage<T>(work: Promise<T>[]) {
      try {
        return await Promise.all(work);
      } catch (error) {
        // Keep the first rejection while the remaining first-boot transactions finish.
        await Promise.allSettled(work);
        throw error;
      }
    }
    const computers = await finishPage(
      page.map(async (snapshot) => {
        let row = snapshot;
        if (awaitsFirstBoot(row)) {
          const issued = await this.#db.transaction().execute(async (tx) => {
            const current = await lockedComputer(tx, snapshot.id);
            if (!(await needsFirstRelease(tx, current))) return current;
            return this.#issueFirstBoot(tx, current);
          });
          if (!issued) return undefined;
          row = issued;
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
          ...(row.timeZone ? { timeZone: row.timeZone } : {}),
          ...(provider
            ? {
                providerServerRef: row.providerServerRef ?? undefined,
                previousProviderServerRef: row.previousProviderServerRef ?? undefined,
                bootstrapReceiptRecorded: row.bootstrapReceiptAt !== null,
                ...(row.diskSnapshots ? { bootDiskRef: row.bootDiskRef } : {}),
              }
            : {}),
          bootCompleted: row.bootCompletedAt !== null,
          ...(waitingToAdopt(row) ? { waitingToAdopt: true } : {}),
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
    const listed = computers.filter((computer) => computer !== undefined);
    if (rows.length <= limit) return { computers: listed };
    // The provisioner checks the cursor against the last computer it saw. Skip a whole
    // page that waits for a release here, and never give it a cursor it cannot check.
    const last = listed.at(-1);
    return last
      ? { computers: listed, next: last.id }
      : this.desired(page.at(-1)!.id, limit, provider);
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
        ((report.phase === "deleted" || report.phase === "suspended") &&
          row.pendingProviderWrites.length !== 0) ||
        (report.phase === "ready" &&
          (!row.bootCompletedAt ||
            !report.observedIdentity ||
            (row.diskSnapshots && !report.bootDiskRef))) ||
        (report.bootDiskRef !== undefined &&
          (!row.diskSnapshots ||
            // Readiness may establish the first pin. Replacing it requires
            // an explicit, revision-fenced recovery while the Home is stopped.
            (row.bootDiskRef !== null && report.bootDiskRef !== row.bootDiskRef) ||
            !report.providerServerRef ||
            report.providerServerRef !== row.providerServerRef))
      ) {
        return { recorded: false, newlyFailed: false };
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
      if (deadline && !current) return { recorded: true, newlyFailed: false };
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
          lastError,
          reportedAt: now,
          updatedAt: now,
          ...(ready ? { everReady: true, generationReady: true } : {}),
          ...(ready && (row.phase !== "ready" || row.readyAt === null) ? { readyAt: now } : {}),
          // When the current outage began: kept while it stays down, cleared once it is ready.
          downAt: ready ? null : (row.downAt ?? now),
          ...(deleted ? clearBootToken : {}),
          ...(row.bootstrapDigest &&
          !row.bootstrapExpiresAt &&
          (report.providerServerId || report.providerServerRef)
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
      const settled = await browserErased(tx, id);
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
    const answer = await this.#db.transaction().execute(async (tx) => {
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
      if (awaitsFirstBoot(snapshot) && (await homeReleaseHeld(tx, snapshot.release.version))) {
        const current = await lockedComputer(tx, id);
        if (current.revision !== snapshot.revision || !awaitsFirstBoot(current))
          throw invalidBoot();
        return (await this.#issueFirstBoot(tx, current))
          ? new ControlPlaneError("conflict", "This Home installer was replaced.")
          : new ControlPlaneError("unavailable", "This Home release is held for now.");
      }
      const { managedHome, credentials } = await this.#prepareManagedHome(tx, snapshot, owner);
      const ownBrowser = await this.#startsWithOwnBrowser(tx, snapshot);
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
      if (credentials || ownBrowser !== row.ownBrowser) {
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({ ...credentials, ownBrowser })
          .executeTakeFirstOrThrow();
      }
      return {
        managedHome: { ...managedHome, ...(ownBrowser ? { ownBrowser: true as const } : {}) },
        ...(row.adoptDeploymentId
          ? { adoptsDeploymentId: DeploymentIdSchema.parse(row.adoptDeploymentId) }
          : {}),
        hostname: row.hostname,
        appHostSuffix: this.#appHostSuffix(row),
        accountOrigin: this.#options.accountOrigin.origin,
        ...this.#portal(),
        setupCodeDigest: row.setupCodeDigest,
        release: CloudComputerBootReleaseSchema.parse({
          version: row.release.version,
          images: row.release.images,
        }),
        ...(row.diskSnapshots
          ? { storage: "disk-snapshots" as const }
          : { backup: await this.#repositoryCredentials(tx, row) }),
      };
    });
    // Commit the replacement or the cleared token even if no provisioner saw the hold.
    if (answer instanceof ControlPlaneError) throw answer;
    return answer;
  }

  /**
   * Whether the Home that boots now runs its own browser. Decided with the first boot answer, or when
   * it was given in the preview (`give`), kept from then on, and read again by the claim, so that no
   * change of a setting or a release between the two leaves a computer with two browsers or with
   * none. Only with a release that knows the word, on a machine with room for it, and never for one
   * whose sign-ins are at the browser service.
   */
  async #startsWithOwnBrowser(tx: TransactionDb, row: Computer): Promise<boolean> {
    const { config } = this.#options;
    // One given in the preview was made with it or without, as its person agreed to.
    if (row.ownBrowser || row.noHostedBrowser || row.sealedHostCredential) return row.ownBrowser;
    return (
      config.ownBrowser === true &&
      row.personalLinux &&
      ownBrowserMachines.has(row.serverType) &&
      row.release.ownBrowser === true &&
      !(await hadCloudBrowser(tx, row.id))
    );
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
   * A waiting Home can claim only the Opensteer it was bought to adopt. After the flip it
   * can still learn that it won, using the same credentials and its proven Deployment.
   */
  async transferHome(
    id: CloudComputerId,
    authorization: string | undefined,
    purpose: "claim" | "status",
  ) {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    const verified = this.#verifyHomeOidcCredentials(id, row, authorization);
    const target =
      verified.row.adoptDeploymentId ??
      (purpose === "status" ? provenDeployment(verified.row) : null);
    return {
      accountId: verified.accountId,
      deploymentId: target ? DeploymentIdSchema.parse(target) : null,
      claimantKey: verified.claimantKey,
    };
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
      .select(["adoptDeploymentId", "deploymentId", "bootstrapReceiptAt"])
      .where("id", "=", id)
      .executeTakeFirst();
    const lockDeploymentId = candidate?.adoptDeploymentId ?? provenDeployment(candidate) ?? null;
    return this.#db.transaction().execute(async (tx) => {
      const deployment = lockDeploymentId
        ? await tx
            .selectFrom("deployments")
            .select(["id", "ownerAccountId"])
            .where("id", "=", lockDeploymentId as never)
            .forNoKeyUpdate()
            .executeTakeFirst()
        : undefined;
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
      // While this account still owns the Opensteer, a cancelled or expired move keeps the
      // computer waiting for the next switch. A computer that also holds a live browser for that
      // Opensteer stays waiting after a replaced move too, so its browser stays with it.
      const accountStillOwnsAdopted =
        deployment !== undefined &&
        verified.row.accountId !== null &&
        deployment.ownerAccountId === verified.row.accountId;
      if (accountStillOwnsAdopted) {
        if (transfer.state === "cancelled") {
          return { recorded: true as const, waiting: true as const };
        }
        const keepsAdoptedBrowser = await tx
          .selectFrom("cloudComputerBrowsers")
          .select("browser")
          .where("computerId", "=", id)
          .where("deploymentId", "=", verified.row.adoptDeploymentId)
          .where("state", "in", ["first", "open"])
          .executeTakeFirst();
        if (keepsAdoptedBrowser) {
          return { recorded: true as const, waiting: true as const };
        }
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
          updatedAt: now,
        })
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      return { recorded: true as const };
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

  /** Show both the common offer and any staged offer, including a fallback to the common pin. */
  async operatorHomeReleases() {
    const { config } = this.#options;
    const offers = await homeReleaseOffers(this.#db, config);
    const ownBrowser =
      (await ownBrowserStanding(this.#db, config, offers)) ??
      (config.preview && !config.ownBrowser
        ? "Cloud Computers given now have no browser: OWN_BROWSER is off."
        : undefined);
    const result = {
      given: offers.given?.version ?? null,
      ...(ownBrowser ? { ownBrowser } : {}),
      releases: await listHomeReleases(this.#db),
    };
    const first = config.firstRelease;
    if (!first) return result;
    return {
      ...result,
      configured: config.release.version,
      first: {
        computerIds: first.computerIds,
        configured: first.release.version,
        given: offers.first?.version ?? null,
      },
    };
  }

  /** Stops a release for every Home that does not run it yet. */
  async holdHomeRelease(version: string, why: string) {
    await holdHomeRelease(this.#db, version, why, this.#now());
    return this.operatorHomeReleases();
  }

  async endHomeReleaseHold(version: string) {
    const { release, firstRelease } = this.#options.config;
    const configured = firstRelease?.release.version === version ? firstRelease.release : release;
    await endHomeReleaseHold(this.#db, version, configured, this.#now());
    return this.operatorHomeReleases();
  }

  #homeFeed(row: Computer, { images, installerSha256, installerUrl, version }: HomeRelease) {
    return {
      release: { version, images },
      ...this.#portal(),
      appHostSuffix: this.#appHostSuffix(row),
      recipe: { url: installerUrl, sha256: installerSha256 },
    };
  }

  // A cached decision may save a check, never authorize an update. Share that one read across
  // Homes for a second. Each still proves its own credentials, without a transaction or row lock.
  readonly #feedChecks = new Map<
    boolean,
    { readonly until: number; readonly release: Promise<HomeRelease | undefined> }
  >();
  async releaseFeedUnchanged(id: CloudComputerId, authorization: string | undefined, tag: string) {
    const row = await this.#requireBootedHome(this.#db, id, authorization, "read");
    // A listed Home never reads or populates the common one-second cache.
    if (this.#options.config.firstRelease?.computerIds.includes(id)) {
      const release = await findHomeRelease(this.#db, this.#options.config, updateTarget(row));
      return !!release && releaseFeedTag(this.#homeFeed(row, release)) === tag;
    }
    const now = this.#now().getTime();
    // Homes that run their own browser can be given another release than the rest.
    let check = this.#feedChecks.get(row.ownBrowser);
    if (!check || check.until <= now) {
      const asked = findHomeRelease(this.#db, this.#options.config, row).catch((error: unknown) => {
        if (this.#feedChecks.get(row.ownBrowser)?.release === asked)
          this.#feedChecks.delete(row.ownBrowser);
        throw error;
      });
      check = { until: now + 1_000, release: asked };
      this.#feedChecks.set(row.ownBrowser, check);
    }
    const release = await check.release;
    return !!release && releaseFeedTag(this.#homeFeed(row, release)) === tag;
  }

  /** The feed this account gives now, to a booted Home that proves its credentials. */
  async releaseFeedForHome(id: CloudComputerId, authorization: string | undefined) {
    return this.#db.transaction().execute(async (tx) => {
      const row = await this.#requireBootedHome(tx, id, authorization, "share");
      return this.#homeFeed(
        row,
        await currentHomeRelease(tx, this.#options.config, updateTarget(row)),
      );
    });
  }

  /**
   * Keeps a Cloud Computer's latest health report, sent with the Home's OIDC credentials, in
   * place of the one before. Returns the codes in it that need someone now.
   */
  async reportHealthForHome(
    id: CloudComputerId,
    authorization: string | undefined,
    report:
      | HomeHealthReport
      | {
          lastUpdate: NonNullable<HomeHealthReport["lastUpdate"]>;
          updateFailure?: HomeUpdateFailure | undefined;
        }
      | {
          lastUpdate: NonNullable<HomeHealthReport["lastUpdate"]>;
          trialWait: HomeTrialWait;
        },
    supportsWorkspace = false,
  ) {
    // Reject bad credentials without a transaction. Recheck under the row
    // lock so rotation or deletion between the read and write wins.
    await this.#requireBootedHome(this.#db, id, authorization, "read");
    const { setup, update, repeated } = await this.#db.transaction().execute(async (tx) => {
      const home = await this.#requireBootedHome(tx, id, authorization, "share");
      const receivedAt = this.#now();
      // Only a full Host report replaces health. Lock that row before the release row.
      const fullReport = "schema" in report;
      if (fullReport) {
        const workspaceGeneration = supportsWorkspace ? home.generation : null;
        const values = { receivedAt, workspaceGeneration, report: JSON.stringify(report) };
        await tx
          .insertInto("cloudComputerHealth")
          .values({ computerId: id, ...values })
          .onConflict((conflict) => conflict.column("computerId").doUpdateSet(values))
          .execute();
      }
      // A running Host also includes the same update in its regular health reports.
      const last = report.lastUpdate;
      const repeated =
        fullReport &&
        this.#options.config.releaseHolders !== undefined &&
        last?.toVersion &&
        last.result !== "waiting" &&
        last.result !== "updated" &&
        report.problems.some(isHomeUpdateFailure) &&
        (await repeatedHostAlarm(tx, id, last.toVersion));
      return {
        repeated,
        update: fullReport
          ? undefined
          : "trialWait" in report
            ? await this.#waitingUpdate(tx, home, report, receivedAt)
            : await this.#countFailedUpdate(tx, home, report, receivedAt),
        setup:
          fullReport &&
          supportsWorkspace &&
          home.personalLinux &&
          !home.workspaceAllocated &&
          home.bootstrapReceiptAt,
      };
    });
    if (setup) await this.#ensurePrimaryComputer(id);
    const problems = "schema" in report ? report.problems : [];
    const codes = new Set<ProblemCode>(
      problems
        .filter((problem) => !repeated || !isHomeUpdateFailure(problem))
        .filter(({ code }) => problemTable[code].severity === "needs-you")
        // A Home whose update waits runs what it has. It needs someone once that lasts a day.
        .filter(
          ({ fields, firstSeenAt }) =>
            fields.updateResult !== "waiting" || longUpdateWait(firstSeenAt, this.#now()),
        )
        .map(({ code }) => code),
    );
    return { codes: [...codes], update };
  }

  /** What the operator hears of a Home that cannot try its release for a day. It never counts as a failure. */
  async #waitingUpdate(
    tx: TransactionDb,
    home: Pick<Computer, "id" | "ownBrowser">,
    report: {
      readonly lastUpdate: NonNullable<HomeHealthReport["lastUpdate"]>;
      readonly trialWait: HomeTrialWait;
    },
    now: Date,
  ) {
    const { at, toVersion: version } = report.lastUpdate;
    // A wait for one that is no longer given out is over.
    if (
      !version ||
      (await findHomeRelease(tx, this.#options.config, updateTarget(home)))?.version !== version
    )
      return;
    const message = longTrialWait(version, at, report.trialWait, now);
    return message ? { held: false, version, message } : undefined;
  }

  // Two different Homes can hold a release. With a list, both must be on it now.
  // A manual hold and its lifting have their own path.
  async #countFailedUpdate(
    tx: TransactionDb,
    home: Pick<Computer, "id" | "ownBrowser">,
    report: {
      readonly lastUpdate: NonNullable<HomeHealthReport["lastUpdate"]>;
      readonly updateFailure?: HomeUpdateFailure | undefined;
    },
    now: Date,
  ) {
    const { config } = this.#options;
    const { id } = home;
    // The update into the release that taught Homes to say why is still reported without it.
    const { lastUpdate: update, updateFailure: failure = "unconfirmed" } = report;
    const holders = config.releaseHolders && new Set<string>(config.releaseHolders);
    if ((!holders && failure === "local") || !update.fromVersion || !update.toVersion) return;
    const { fromVersion: from, toVersion: version } = update;
    if (!config.restoreRead && config.firstRelease?.release.version !== version) return;
    const at = Date.parse(update.at);
    if (
      !Number.isFinite(at) ||
      at > now.getTime() ||
      newerVersion(from, version) ||
      (await findHomeRelease(tx, config, updateTarget(home)))?.version !== version
    )
      return;
    // A Home only updates to its own number when the build behind it is another one. Which build
    // failed is told by when: `namedAt` begins with the one given out now.
    const what = from === version ? `to another build of ${version}` : `from ${from} to ${version}`;
    const given = await tx
      .selectFrom("homeReleases")
      .select(sql<string | null>`release->>'wentBack'`.as("wentBack"))
      .select(lastUpdateAlarm(id))
      .where("version", "=", version)
      .where("state", "!=", "held")
      // The reporter truncates to a minute.
      .where("namedAt", "<", new Date(at + 60_000))
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!given) return;
    if (!holders && given.wentBack === id) return;
    // A Home that goes back says so. This one took the release and could not start it.
    const down = update.result === "failed" && failure === "unconfirmed";
    // A repeated check is not another failure. Still count a newly eligible holder
    // and always announce a hold, even when the first alarm was already heard.
    const cause = down ? "down" : failure;
    const previous = given.lastAlarm;
    const changed =
      !previous || previous === "host" || (update.result !== "not-retried" && previous !== cause);
    if (holders && changed) await rememberUpdateAlarm(tx, id, version, cause);
    const repeat = holders && (!changed || previous === "host");
    const reason =
      failure === "local"
        ? ", and reports a local problem"
        : failure === "release"
          ? ", and says that the release itself is at fault"
          : down
            ? ", and may still be down"
            : "";
    if (
      holders &&
      (holders.size < 2 || !holders.has(id) || failure === "local" || given.wentBack === id)
    )
      return repeat
        ? undefined
        : { held: false, version, message: `A Home failed to update ${what}${reason}.` };
    const change = tx.updateTable("homeReleases").where("version", "=", version);
    if (!given.wentBack || (holders && !holders.has(given.wentBack))) {
      await change
        .set({ release: sql<string>`jsonb_set(release, '{wentBack}', to_jsonb(${id}::text))` })
        .execute();
      const message = `A Home failed to update ${what}${reason}. A second one would hold this release.`;
      return repeat ? undefined : { held: false, version, message };
    }
    const why = `A second Home failed to update ${what}${reason}.`;
    await change.set({ state: "held", why, lookedAt: now }).execute();
    const next = await findHomeRelease(tx, config);
    const message = [
      why,
      version === config.release.version || version === config.firstRelease?.release.version
        ? "This release, the one named in the settings, is held."
        : "This release is held.",
      next
        ? `Homes are given ${next.version} meanwhile.`
        : "There is no other one: a new Cloud Computer waits.",
    ].join(" ");
    return { held: true, version, message };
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
        ...(row.personalLinux ? { personalLinux: true as const } : {}),
      },
    };
  }

  /**
   * The claim a booted Home asks for, or undefined once its receipt is recorded or while it takes
   * an existing Opensteer instead. It never waits for the machine to be reported ready.
   */
  async claimForHome(
    id: CloudComputerId,
    authorization: string | undefined,
  ): Promise<CloudComputerClaimJob | undefined> {
    const row = await this.#requireBootedHome(this.#db, id, authorization, "read");
    if (row.bootstrapReceiptAt || row.adoptDeploymentId) return undefined;
    // A claim that failed stays failed until an operator looked at it.
    if (row.claimError || !row.deploymentId || !row.hostKeyFingerprint) throw claimSuperseded();
    return {
      id: row.id,
      generation: row.generation,
      accountId: row.accountId!,
      hostname: row.hostname,
      deploymentId: row.deploymentId,
      hostKeyFingerprint: row.hostKeyFingerprint,
      revision: row.revision,
    };
  }

  /** What the claim carries: the sealed setup code and link credential, and who the owner is. */
  async claimMaterial(job: CloudComputerClaimJob) {
    const computer = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where((eb) => claimFence(eb, job))
      .where("state", "=", "active")
      .executeTakeFirst();
    if (!computer || computer.accountId !== job.accountId) throw claimSuperseded();
    const owner = await this.#db
      .selectFrom("users")
      .select(["displayName", "email", "emailVerified"])
      .where("id", "=", job.accountId)
      .executeTakeFirst();
    if (!computer.sealedHostCredential || !computer.sealedSetupCode || !owner)
      throw claimSuperseded();
    return {
      setupCode: this.#options.cipher.open(job.id, job.generation, computer.sealedSetupCode),
      hostCredential: this.#options.cipher.open(
        `host-credential:${job.id}`,
        job.generation,
        computer.sealedHostCredential,
      ),
      linkGeneration: managedHomeLinkGeneration(job),
      owner,
    };
  }

  /**
   * Records the Home's signed receipt and lists the Home for its owner, in one
   * transaction. Idempotent: a receipt already recorded is left as it is. False when this Home
   * gets no owner now: the row says why, and what follows.
   */
  async recordClaim(
    job: CloudComputerClaimJob,
    receipt: ManagedHomeClaimReceipt,
    authorityEnvelope: HostDiscoveryEnvelope,
  ): Promise<boolean> {
    const { recorded, setup } = await this.#db.transaction().execute(async (tx) => {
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
        throw claimSuperseded();
      if (row.bootstrapReceiptAt) return { recorded: true, setup: false };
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
          .set({ claimError: cloudComputerOpensteerStaysError, updatedAt: now })
          .executeTakeFirst();
        return { recorded: false, setup: false };
      }
      if (!listed && !existingOther) {
        await requireDeploymentAddress(tx, deploymentId, job.accountId);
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
        throw claimSuperseded();
      if (pinned.bootstrapReceiptAt) return { recorded: true, setup: false };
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
            release: JSON.stringify(await currentHomeRelease(tx, this.#options.config, pinned)),
            generationReady: false,
            adoptDeploymentId: existingOther.id,
            deploymentId: null,
            hostKeyFingerprint: null,
            previousProviderServerId: pinned.providerServerId ?? pinned.previousProviderServerId,
            previousProviderServerRef: pinned.providerServerRef ?? pinned.previousProviderServerRef,
            providerServerId: null,
            providerServerRef: null,
            bootDiskRef: null,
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
            oidcClientId: null,
            sealedOidcClientSecret: null,
            sealedHostCredential: null,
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
        return { recorded: false, setup: false };
      }
      await tx
        .updateTable("cloudComputers")
        .set({
          bootstrapReceipt: JSON.stringify(receipt),
          bootstrapReceiptAt: now,
          updatedAt: now,
        })
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
      // Not at boot: until this receipt, the Opensteer is only the booted Home's own word.
      await issueCloudBrowser(tx, job.id, deploymentId);
      return { recorded: true, setup: pinned.personalLinux && !pinned.workspaceAllocated };
    });
    if (setup) await this.#ensurePrimaryComputer(job.id);
    return recorded;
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
          row.state !== "active" ||
          row.phase !== "ready" ||
          row.tombstonedAt ||
          row.deletionRequestedAt ||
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

  /**
   * Makes the Linux computer of a Cloud Computer an Opensteer is about to move to, so that Agent
   * home can go there while everybody still works. False when it cannot be made, or brings no copy.
   */
  async prepareCopies(id: CloudComputerId): Promise<boolean> {
    const provider = this.#options.workspaces;
    if (!provider?.arrivePersonalLinux || !provider.verifyPermit || !provider.wake) return false;
    return this.#db.transaction().execute(async (tx) => {
      const row = await lockedComputer(tx, id);
      if (
        !row.personalLinux ||
        !row.accountId ||
        !row.adoptDeploymentId ||
        row.state !== "active" ||
        row.tombstonedAt ||
        row.deletionRequestedAt ||
        !(await provider.arrivePersonalLinux!(tx, id))
      )
        return false;
      if (!row.workspaceAllocated)
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", id)
          .set({ workspaceAllocated: true })
          .executeTakeFirstOrThrow();
      return true;
    });
  }

  /**
   * When this person pressed Resume and no answer has been seen since; with `made`, also when a new
   * Home signed that it took its owner. Never told from an outage.
   */
  async startRequestedAt(
    accountId: ControlPlaneAccountId,
    id: CloudComputerId,
    made = false,
  ): Promise<Date | null> {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .select(["startRequestedAt", "bootstrapReceiptAt"])
      .where("id", "=", id)
      .where("accountId", "=", accountId)
      .where("state", "=", "active")
      .executeTakeFirst();
    return row?.startRequestedAt ?? (made ? (row?.bootstrapReceiptAt ?? null) : null);
  }

  /** Its Home answered: that start is over. A later one stays. */
  async finishStart(accountId: ControlPlaneAccountId, id: CloudComputerId, requestedAt: Date) {
    await this.#db
      .updateTable("cloudComputers")
      .set({ startRequestedAt: null })
      .where("id", "=", id)
      .where("accountId", "=", accountId)
      .where("startRequestedAt", "=", requestedAt)
      .execute();
  }

  async listForAccount(accountId: ControlPlaneAccountId): Promise<CloudComputerView[]> {
    return this.#saysToAgree(
      accountId,
      await this.#views(await this.#accountRows(accountId), "read"),
    );
  }

  /**
   * The account's Cloud Computers as its directory lists them, which apps read often: without
   * the workspace display data, so listing them never asks the workspace provider.
   */
  async listForDirectory(accountId: ControlPlaneAccountId): Promise<CloudComputerView[]> {
    return this.#saysToAgree(
      accountId,
      await this.#views(await this.#accountRows(accountId), "directory"),
    );
  }

  #accountRows(accountId: ControlPlaneAccountId) {
    return this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("accountId", "=", accountId)
      .where("browserOnly", "=", false)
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
    let query = this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .where("browserOnly", "=", false);
    if (accountId) query = query.where("accountId", "=", accountId);
    const row = await query.executeTakeFirst();
    if (!row) throw missing();
    return (await this.#saysToAgree(row.accountId, await this.#views([row], purpose)))[0]!;
  }

  async operatorList() {
    const rows = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("browserOnly", "=", false)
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
    const agreed = row.accountId ? await this.browserOnly.agreed(row.accountId) : null;
    return { ...(await this.#operatorView(row)), ...(agreed ? { agreed } : {}) };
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
      ...(row.diskSnapshots ? { bootDiskRef: row.bootDiskRef } : {}),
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
      ...(row.billingGraceUntil ? { billingGraceUntil: row.billingGraceUntil } : {}),
      leftAt: row.leftAt,
      claim: {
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
          readinessStartedAt: now,
          updatedAt: now,
        })
        .executeTakeFirstOrThrow();
    });
  }

  async #views(rows: readonly Computer[], purpose: "directory" | "read" | "mutation") {
    if (rows.length === 0) return [];
    const assigned = await this.fleetEgress.assigned(rows.map(({ id }) => id));
    const ends = await giftEnds(
      this.#db,
      rows.filter((row) => row.billingLapsedAt),
    );
    const now = this.#now();
    const claimed = rows.flatMap((row) => provenDeployment(row) ?? []);
    const heard = new Map<string, HomeHeard | null>(
      claimed.length === 0
        ? []
        : (
            await this.#db
              .selectFrom("deploymentConnect")
              .select([
                "deploymentId",
                "accessRoute as connectAccessRoute",
                "observedAt as connectObservedAt",
              ])
              .where("deploymentId", "in", claimed)
              .execute()
          ).map((home) => [home.deploymentId, homeHeard(home)] as const),
    );
    const views = await Promise.all(
      rows.map(async (row): Promise<CloudComputerView> => {
        const home = provenDeployment(row);
        const allowReturn =
          !returnsByItsPerson(row) ||
          !(await cloudArrivalRefusal(this.#db, this.#options.config.arrivalsFrom, row));
        const current = view(
          row,
          assigned.has(row.id),
          this.#options,
          now,
          (home && heard.get(home)) || null,
          this.#options.deletesLapsed || isGiven(row.stripeSubscriptionId) || row.leftAt
            ? computerLapseDeletesAt(row, ends)
            : null,
          allowReturn,
        );
        if (current.status !== "waiting-for-opensteer") return current;
        const reason = await cloudArrivalRefusal(this.#db, this.#options.config.arrivalsFrom, row);
        return reason ? { ...current, status: "needs_attention", reason } : current;
      }),
    );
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
    input: WorkspaceMachineQuestion | WorkspaceWake | WorkspacePermitCheck,
  ) {
    const row = await this.#requireBootedHome(tx, id, authorization, "share");
    const denied = () =>
      new ControlPlaneError("forbidden", "This workspace connection is no longer available.");
    if (
      !row.accountId ||
      !row.bootstrapReceiptAt ||
      !row.workspaceAllocated ||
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
        !("permit" in input) &&
        row.generationReady &&
        (row.phase === "booting" ||
          row.phase === "provisioning" ||
          (row.phase === "failed" && row.lastError === cloudComputerReadinessDeadline))
      )
        throw new ControlPlaneError("unavailable", "This Home is starting. Try again shortly.");
      throw denied();
    }
    // Its main computer comes in, and is woken, only for a Home that may start work: not for one
    // that waits for its owner after a restore, nor for a copy that lost the lease.
    if (row.personalLinux && !(await homeMayStartWork(tx, { computerId: id, now: this.#now() })))
      throw new ControlPlaneError("unavailable", "This Home is starting. Try again shortly.");
    return { subject: row.accountId, generation: row.generation, personalLinux: row.personalLinux };
  }

  /** Only positive power and traffic observations, never keys, addresses, workers or a wake. */
  async workspacePower(
    id: CloudComputerId,
    authorization: string | undefined,
    input: WorkspaceWake,
  ) {
    await this.#db.transaction().execute((tx) => this.#workspaceHome(tx, id, authorization, input));
    const workspace = (await this.#options.workspaces?.views([id]))?.get(id);
    const traffic = LinuxWorkspaceSchema.shape.trafficToday.parse(workspace?.trafficToday);
    return {
      power:
        workspace?.state === "running" || workspace?.state === "starting"
          ? workspace.state
          : undefined,
      trafficRestUntil:
        traffic?.rest && Date.parse(traffic.until) > this.#now().getTime()
          ? traffic.until
          : undefined,
    };
  }

  async wakeWorkspace(
    id: CloudComputerId,
    authorization: string | undefined,
    input: WorkspaceWake,
  ) {
    await this.#db.transaction().execute(async (tx) => {
      await this.#workspaceHome(tx, id, authorization, input);
      await this.#options.workspaces?.wake?.(tx, id, input.requestId);
    });
    const { startsAnew } = (await this.#options.workspaces?.views([id]))?.get(id) ?? {};
    return { startsAnew };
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

  /** Which machine this Home's own computer runs on. Only that Home hears it. */
  async workspaceMachine(
    id: CloudComputerId,
    authorization: string | undefined,
    input: WorkspaceMachineQuestion,
  ) {
    const provider = this.#options.workspaces;
    if (!provider?.machine) throw missing();
    return this.#db.transaction().execute(async (tx) => {
      await this.#workspaceHome(tx, id, authorization, input);
      return provider.machine!(tx, id, input.watched);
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
    if ((await this.unagreed("id", id))?.accountId === accountId)
      throw new ControlPlaneError(
        "conflict",
        "Open the Opensteer website first and agree to a few points before you start.",
      );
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

  async arrivals(person: string, allowed: boolean) {
    const accountId = await this.invitations.account(person);
    return this.#db.transaction().execute(async (tx) => {
      await lockAccountDeploymentCapacity(tx, accountId);
      if (allowed) {
        await tx
          .insertInto("cloudComputerArrivals")
          .values({ accountId })
          .onConflict((conflict) => conflict.column("accountId").doNothing())
          .execute();
        return { accountId, arrivals: allowed };
      }

      const from = this.#options.config.arrivalsFrom;
      let cancelled = 0;
      if (from) {
        const target = await tx
          .selectFrom("cloudComputers")
          .select(["id", "adoptDeploymentId"])
          .where("accountId", "=", accountId)
          .where("tombstonedAt", "is", null)
          .where("createdAt", ">=", from)
          .executeTakeFirst();
        if (target?.adoptDeploymentId) {
          // Begin and archive acceptance take this same Deployment lock. An
          // advance copy is still preparing, even when sealedArchive is set.
          const open = await lockAdoptingTransfers(tx, target.adoptDeploymentId, "preparing");
          cancelled = await cancelComputerTransfers(tx, target.id, open, this.#now());
        }
      }
      await tx.deleteFrom("cloudComputerArrivals").where("accountId", "=", accountId).execute();
      return {
        accountId,
        arrivals: allowed,
        cancelled,
        message: from
          ? `For Cloud Computers created on or after ${from.toISOString()}, new arrivals are off and moves still in preparation are cancelled. Moves with an accepted archive can finish.`
          : "Exception removed. Arrivals remain open for everyone.",
      };
    });
  }

  /** One transaction for the stop, session revocation and the provider's durable request. */
  async setAccountStopped(accountId: ControlPlaneAccountId, stopped: boolean) {
    const incomplete = () =>
      new ControlPlaneError("unavailable", "Account change incomplete. Retry the Linux request.");
    const result = await this.#db.transaction().execute(async (tx) => {
      await lockAccountDeploymentCapacity(tx, accountId);
      const account = tx
        .selectFrom("users")
        .select(["cloudStopped", "cloudStopOwned"])
        .where("id", "=", accountId);
      // Sweep again on a real unstop for codes issued while stop was taking the Account lock.
      if (stopped || (await account.executeTakeFirst())?.cloudStopped)
        await deleteAccountCodes(tx, accountId);
      const settings = await this.browserOnly.holdStops(tx);
      const owner = await account
        // FOR UPDATE: serialize with new sessions and tokens taking KEY SHARE.
        .forUpdate()
        .executeTakeFirst();
      if (!owner) throw missing();
      if (!stopped && !owner.cloudStopped) return { id: undefined, stopped, workspace: "none" };
      const ownsStop = owner.cloudStopped
        ? owner.cloudStopOwned
        : !(await this.browserOnly.isStopped(accountId, tx));
      await tx
        .updateTable("users")
        .set({ cloudStopped: stopped, cloudStopOwned: stopped && ownsStop })
        .where("id", "=", accountId)
        .execute();
      const candidate = await tx
        .selectFrom("cloudComputers")
        .select(["id", "adoptDeploymentId"])
        .where("accountId", "=", accountId)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      const provider = this.#options.workspaces;
      const status: { workspace: "none" | "requested" | "unavailable" } = { workspace: "none" };
      const change = async () => {
        const transfers =
          stopped && candidate?.adoptDeploymentId
            ? await lockAdoptingTransfers(tx, candidate.adoptDeploymentId)
            : [];
        if (stopped || ownsStop) await this.browserOnly.stop(accountId, stopped, undefined, tx);
        const rows = await tx
          .selectFrom("cloudComputers")
          .selectAll()
          .where("accountId", "=", accountId)
          .orderBy("id")
          // FOR UPDATE: match the sign-in exclusion in lockBrowserLogout.
          .forUpdate()
          .execute();
        const browser = rows.find((one) => one.browserOnly && !one.deletionRequestedAt);
        if (stopped) await lockBrowserLogout(tx, accountId, true);
        if (browser && ownsStop)
          await this.browserOnly.holdBrowser(tx, browser, stopped, settings.paused);
        if (!candidate) return;
        const row = rows.find(({ id }) => id === candidate.id);
        if (!row || row.tombstonedAt) throw missing();
        if (row.accountId !== accountId || row.adoptDeploymentId !== candidate.adoptDeploymentId)
          throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
        if (!stopped && (row.deletionRequestedAt || row.state === "deleted" || !row.accountStopped))
          return;
        const now = this.#now();
        if (stopped) await cancelComputerTransfers(tx, row.id, transfers, now);
        const next = desiredState({ ...row, accountStopped: stopped }, row.billingStatus);
        await tx
          .updateTable("cloudComputers")
          .set({
            accountStopped: stopped,
            ...transition(row, next, now, this.#stableMs),
            updatedAt: now,
          })
          .where("id", "=", row.id)
          .execute();
        // A failed Linux request must leave a stop in force. Release only on success.
        status.workspace = "unavailable";
        if (provider?.setAccountStopped) {
          await sql`savepoint linux_request`.execute(tx);
          try {
            await provider.setAccountStopped(tx, row.id, stopped);
            status.workspace = "requested";
          } catch {
            await sql`rollback to savepoint linux_request`.execute(tx);
          }
          await sql`release savepoint linux_request`.execute(tx);
        }
        if (!stopped && status.workspace === "unavailable") throw incomplete();
      };
      if (stopped) await endAccountSessions(tx, accountId, change);
      else await change();
      return { id: candidate?.id, stopped, ...status };
    });
    if (result.id) await syncComputerAccess(this.#db, result.id);
    if (result.workspace === "unavailable") throw incomplete();
    return result;
  }

  async mutate(
    id: CloudComputerId,
    action: Mutation,
    accountId?: ControlPlaneAccountId,
    reason?: string,
  ) {
    if (action === "resume" && accountId) await this.#returnToGiven(id, accountId);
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
            readonly bootstrapReceiptAt: Date | null;
            readonly oidcClientId: string | null;
          }
        | undefined;
      if (action === "reissue") {
        const target = await tx
          .selectFrom("cloudComputers")
          .select(["adoptDeploymentId", "deploymentId", "bootstrapReceiptAt", "oidcClientId"])
          .where("id", "=", id)
          .where("browserOnly", "=", false)
          .executeTakeFirst();
        const listed = provenDeployment(target);
        if (listed && !target?.adoptDeploymentId) {
          await tx
            .selectFrom("deployments")
            .select("id")
            .where("id", "=", listed)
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
        changes = this.#nextGeneration(
          row,
          now,
          await currentHomeRelease(tx, this.#options.config, row),
        );
        if (!row.adoptDeploymentId) {
          // A fresh Home that never became ready is forgotten. The next one's claim retires its
          // browser (`cloud_browser_retire`).
          await forgetHome(tx, row, true);
        }
        if (credentialsIssued && !row.diskSnapshots) {
          if (!(await replaceBackupTarget(tx, id)))
            throw new ControlPlaneError(
              "unavailable",
              "A fresh backup target is required to reissue bootstrap",
            );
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
          ...(action === "resume" &&
          row.state === "suspended" &&
          nextState === "active" &&
          row.bootstrapReceiptAt
            ? { startRequestedAt: now }
            : {}),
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
    if (action !== "reissue") await syncComputerAccess(this.#db, id);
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

  /** A new Home for this computer, with nothing of the last one's: machine, identity or secrets. */
  #nextGeneration(row: Computer, now: Date, release: HomeRelease): Updateable<CloudComputerTable> {
    const generation = row.generation + 1;
    const setupCode = newSecret();
    return {
      ...clearBootToken,
      generation,
      // What is given out now, not what its first Home was made with: Opensteer has been updated
      // since, and an older Home refuses a newer one's data.
      release: JSON.stringify(release),
      generationReady: false,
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
      sealedSetupCode: this.#options.cipher.seal(row.id, generation, setupCode),
      providerServerId: null,
      providerServerRef: null,
      bootDiskRef: null,
      ipv4: null,
      ipv6: null,
      deploymentId: null,
      hostKeyFingerprint: null,
      lastError: null,
      bootstrapReceipt: null,
      bootstrapReceiptAt: null,
      oidcClientId: null,
      sealedOidcClientSecret: null,
      sealedHostCredential: null,
      claimError: null,
    };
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

function isHomeUpdateFailure({ code, fields }: HomeHealthReport["problems"][number]) {
  return (
    code === "update.failed" && fields.updateTarget === "home" && fields.updateResult !== "waiting"
  );
}

const lastUpdateAlarm = (id: CloudComputerId) =>
  sql<string | null>`update_alarms ->> ${id}::text`.as("lastAlarm");

// Both paths hold the release row. Keep one cause per computer, never report times.
async function rememberUpdateAlarm(
  tx: TransactionDb,
  id: CloudComputerId,
  version: string,
  cause: string,
) {
  await tx
    .updateTable("homeReleases")
    .set({
      updateAlarms: sql<string>`update_alarms || jsonb_build_object(${id}::text, ${cause}::text)`,
    })
    .where("version", "=", version)
    .execute();
}

async function repeatedHostAlarm(tx: TransactionDb, id: CloudComputerId, version: string) {
  const release = await tx
    .selectFrom("homeReleases")
    .select(lastUpdateAlarm(id))
    .where("version", "=", version)
    .where("namedAt", "is not", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!release) return false;
  if (release.lastAlarm) return true;
  await rememberUpdateAlarm(tx, id, version, "host");
  return false;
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
  scope: "preparing" | "all" = "all",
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
    .where("state", "in", scope === "preparing" ? ["preparing"] : ["preparing", "ready"])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

async function cancelComputerTransfers(
  tx: TransactionDb,
  computerId: CloudComputerId,
  transfers: readonly OpenTransferRow[],
  now: Date,
): Promise<number> {
  let cancelled = 0;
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
      cancelled++;
    }
  }
  return cancelled;
}

/**
 * Gives a computer whose backups go to a repository an unused one for its next Home. The last
 * Home's is erased and rotated. False while none is free.
 */
async function replaceBackupTarget(tx: TransactionDb, id: CloudComputerId) {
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
  if (!retiring || !replacement) return false;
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
  return true;
}

async function lockHomeReferences(tx: TransactionDb, id: CloudComputerId) {
  const row = await tx
    .selectFrom("cloudComputers")
    .select(["deploymentId", "bootstrapReceiptAt", "oidcClientId"])
    .where("id", "=", id)
    .executeTakeFirst();
  const listed = provenDeployment(row);
  if (listed) {
    await tx
      .selectFrom("deployments")
      .select("id")
      .where("id", "=", listed)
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

type HomeReferences = Pick<Computer, "deploymentId" | "bootstrapReceiptAt" | "oidcClientId">;

/** Whether what was locked before the computer's row is still what `forgetHome` deletes. */
function sameHomeReferences(before: HomeReferences, after: HomeReferences) {
  return (
    before.deploymentId === after.deploymentId &&
    provenDeployment(before) === provenDeployment(after) &&
    before.oidcClientId === after.oidcClientId
  );
}

/** The Account's listing and OIDC client for a Home that no longer exists. */
async function forgetHome(tx: TransactionDb, row: Computer, client: boolean) {
  const owner = row.accountId;
  const listed = provenDeployment(row);
  if (listed && owner)
    await tx
      .deleteFrom("deployments")
      .where("id", "=", listed)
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

function awaitsFirstBoot(row: Computer) {
  return (
    row.state === "active" &&
    !row.deletionRequestedAt &&
    !row.deploymentId &&
    !row.bootCompletedAt &&
    !row.sealedHostCredential
  );
}

/** It has not booted, and has been given no release to boot, or one that is held now. */
async function needsFirstRelease(tx: TransactionDb, row: Computer) {
  return (
    awaitsFirstBoot(row) &&
    (!row.bootstrapDigest || (await homeReleaseHeld(tx, row.release.version)))
  );
}

/** Still nothing to start it with after the time a paid order has. Someone has to look at it. */
function startOverdue(row: Computer, now: Date) {
  return (
    awaitsFirstBoot(row) &&
    !row.bootstrapDigest &&
    now.getTime() - row.readinessStartedAt.getTime() >= paidFulfillmentDeadlineMs
  );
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

const claimTookTooLong = "Your Cloud Computer took too long to set up. Contact support.";

/** Booted, and its Home has not taken its owner in all the time that is allowed. */
function claimOverdue(
  row: Pick<
    Computer,
    "adoptDeploymentId" | "bootCompletedAt" | "bootstrapReceiptAt" | "readinessStartedAt"
  >,
  now: number,
) {
  return (
    row.bootCompletedAt !== null &&
    row.bootstrapReceiptAt === null &&
    !row.adoptDeploymentId &&
    now - row.readinessStartedAt.getTime() > claimDeadlineMs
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
  beside: readonly DeploymentId[] = [],
) {
  // Buying a Cloud Computer while Opensteer runs on a Mac means moving it there: same one slot.
  const movable = existing?.deploymentId
    ? undefined
    : await movableDeployment(tx, accountId, beside);
  const held = await accountOpensteerSlots(tx, accountId, {
    besideDeploymentIds: beside,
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
 * The entries an operator says are old, once nothing speaks against it: each belongs to this
 * Account, never kept a lease, its first time is over, and neither a Connect address nor a Cloud
 * Computer hangs on it. Locked, so one whose Host comes back in this moment is seen as living.
 * They stay as they are. One that comes back later lives as a second Opensteer, as any would.
 */
async function oldEntriesBeside(
  tx: TransactionDb,
  accountId: ControlPlaneAccountId,
  named: readonly DeploymentId[],
  now: Date,
): Promise<readonly DeploymentId[]> {
  if (!named.length) return [];
  const rows = await tx
    .selectFrom("deployments")
    .select(["id", "mainComputerKind", "mainComputerLeaseGeneration", "leaseExpiresAt"])
    .where("ownerAccountId", "=", accountId)
    .where("id", "in", named)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const reached = await tx
    .selectFrom("deploymentConnectResources")
    .select("deploymentId")
    .where("deploymentId", "in", named)
    .where("state", "!=", "revoked")
    .execute();
  const computers = await tx
    .selectFrom("cloudComputers")
    .select(["deploymentId", "adoptDeploymentId"])
    .where("tombstonedAt", "is", null)
    .where((eb) => eb.or([eb("deploymentId", "in", named), eb("adoptDeploymentId", "in", named)]))
    .execute();
  for (const id of named) {
    const row = rows.find((entry) => entry.id === id);
    if (
      !row ||
      keepsLease(row) ||
      row.mainComputerLeaseGeneration !== null ||
      !leaseRunOut(row.leaseExpiresAt, now) ||
      reached.some((entry) => entry.deploymentId === id) ||
      computers.some((entry) => entry.deploymentId === id || entry.adoptDeploymentId === id)
    )
      throw new ControlPlaneError(
        "conflict",
        `${id} is not an old entry of this person. Only one that never kept a lease, whose time is over and that nothing reaches can stay beside a given computer`,
      );
  }
  return named;
}

/**
 * The account's Opensteer when it runs on a Mac: anywhere but one of its Cloud Computers, and
 * keeping a lease (a self-hosted Home never moves). Old entries an operator named are passed over.
 */
async function movableDeployment(
  tx: TransactionDb,
  accountId: ControlPlaneAccountId,
  beside: readonly DeploymentId[],
): Promise<string | undefined> {
  const row = await tx
    .selectFrom("deployments")
    .select(["id", "mainComputerKind"])
    .where("ownerAccountId", "=", accountId)
    .where("oidcClientId", "is", null)
    .$if(beside.length > 0, (query) => query.where("id", "not in", beside))
    .orderBy("id")
    .executeTakeFirst();
  return row && keepsLease(row) ? row.id : undefined;
}

/** The locks of giving somebody a computer, before any row of theirs is read. */
async function lockGiving(tx: TransactionDb, accountId: ControlPlaneAccountId, now: Date) {
  await lockAccountDeploymentCapacity(tx, accountId);
  await lockSnapshotCapacity(tx);
  if (!(await lockOwner(tx, accountId, now))) throw missing();
}

/** The person's one Cloud Computer, locked; none once it is gone for good. */
function lockedComputerOf(tx: TransactionDb, accountId: ControlPlaneAccountId) {
  return tx
    .selectFrom("cloudComputers")
    .selectAll()
    .where("accountId", "=", accountId)
    .where("tombstonedAt", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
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
    // Nothing here is for the row of somebody without a computer; `BrowserOnly` has its own.
    .where("browserOnly", "=", false)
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
  row: Pick<
    Computer,
    "state" | "ownerSuspended" | "operatorSuspension" | "accountStopped" | "deletionRequestedAt"
  >,
  billing: BillingStatus,
): Computer["state"] {
  if (row.state === "deleted") return "deleted";
  if (row.deletionRequestedAt) return "suspended";
  return row.accountStopped || row.ownerSuspended || row.operatorSuspension || billing !== "active"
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
    startRequestedAt: null,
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

interface HomeHeard {
  readonly origin: string;
  /** Zero, as `until`, while the Home says that it is not up. */
  readonly at: number;
  readonly until: number;
}

/**
 * Where and when Connect last heard a Home, as the account's directory reads it for any Home. Null
 * until it has signed its route.
 */
function homeHeard(home: Parameters<typeof connectLastSeen>[0]): HomeHeard | null {
  if (home.connectAccessRoute === null) return null;
  const seen = connectLastSeen(home);
  return {
    origin: PersonalHostAccessRouteEnvelopeSchema.parse(home.connectAccessRoute).document.route
      .origin,
    at: seen ? Date.parse(seen.observedAt) : 0,
    until: seen ? Date.parse(seen.expiresAt) : 0,
  };
}

/**
 * How long a Home that took its owner, or was turned on again, is starting before its silence
 * means that it can't be reached. A Home heard longer than this before its attempt began was
 * heard before it was last turned off.
 */
const homeStartMs = 10 * 60_000;

function preparationSteps(row: Computer): CloudComputerPreparationStep[] {
  const machineSeen =
    row.providerServerId !== null || row.providerServerRef !== null || row.phase === "ready";
  const opensteerReady = row.phase === "ready";
  return [
    ...(isGiven(row.stripeSubscriptionId)
      ? []
      : [{ id: "payment" as const, state: "done" as const }]),
    { id: "machine", state: machineSeen ? "done" : "current" },
    { id: "opensteer", state: opensteerReady ? "done" : machineSeen ? "current" : "pending" },
    {
      id: "claim",
      // Taking its owner is not the end of it: the Home must also be heard at its address.
      state: opensteerReady ? "current" : "pending",
    },
  ];
}

function paidThrough(subscription: StripeSubscription, paid: StripeInvoice[]): Date | null {
  let latest = 0;
  for (const invoice of paid) {
    // A payment-failure pause can truncate the item. Prefer the period actually invoiced.
    const end =
      invoice.lines?.data.find((line) => line.parent?.type === "subscription_item_details")?.period
        .end ?? subscription.items.data[0]?.current_period_end;
    if (invoice.status !== "paid" || !end)
      throw new ControlPlaneError("unavailable", "Missing paid renewal period");
    latest = Math.max(latest, end);
  }
  return latest ? new Date(latest * 1000) : null;
}

function canBuyAgain(row: Computer) {
  return (
    row.billingStatus === "canceled" ||
    (row.billingEndedEarly &&
      row.billingStatus === "active" &&
      !row.billingCancelRequested &&
      !row.billingEnding)
  );
}

function view(
  row: Computer,
  exitAssigned: boolean,
  options: Pick<StoreOptions, "config">,
  now: Date,
  heard: HomeHeard | null,
  deleteAt: Date | null,
  allowReturn = true,
): CloudComputerView {
  const config = options.config;
  const region = cloudComputerRegion(row.region, config);
  const deletion = deletionView(row);
  const given = isGiven(row.stripeSubscriptionId);
  const base = {
    id: row.id,
    ...(given ? { given: true as const } : {}),
    ...(!given &&
    !row.operatorSuspension &&
    !row.accountStopped &&
    !row.deletionRequestedAt &&
    !row.leftAt &&
    row.state !== "deleted" &&
    ((row.billingStatus === "canceled" && row.billingLastGraceUntil) ||
      row.billingStatus === "past_due" ||
      row.billingStatus === "unpaid" ||
      (row.billingStatus === "active" && row.billingGraceUntil))
      ? {
          renewalFailed: true as const,
          ...(row.billingGraceUntil &&
          !row.billingCancelRequested &&
          !row.billingEnding &&
          row.billingStatus === "active"
            ? { billingGraceUntil: row.billingGraceUntil.toISOString() }
            : {}),
        }
      : {}),
    ...(row.personalLinux ? { personalLinux: true as const } : {}),
    ...(row.ownBrowser ? { ownBrowser: true as const } : {}),
    ...(row.noHostedBrowser && !row.ownBrowser ? { noBrowser: true as const } : {}),
    ...(given && row.everReady ? { ranBefore: true as const } : {}),
    ...(!given &&
    !row.operatorSuspension &&
    !row.accountStopped &&
    canBuyAgain(row) &&
    !row.deletionRequestedAt &&
    !row.tombstonedAt &&
    row.state !== "deleted"
      ? { canResubscribe: true as const }
      : {}),
    ...(allowReturn && returnsByItsPerson(row) ? { canReturn: true as const } : {}),
    ...(deletion ? { deletion } : {}),
    egress: exitAssigned ? "assigned" : "pending",
    ...(row.deploymentId && row.hostKeyFingerprint
      ? { deploymentId: DeploymentIdSchema.parse(row.deploymentId) }
      : {}),
    ...(region ? { region } : {}),
    ...(row.adoptDeploymentId
      ? { adoptsDeploymentId: DeploymentIdSchema.parse(row.adoptDeploymentId) }
      : {}),
    ...(row.leftAt && !row.deletionRequestedAt && row.state !== "deleted"
      ? { left: true as const }
      : {}),
    ...(deleteAt && !row.deletionRequestedAt && row.state !== "deleted"
      ? { lapseDeletesAt: deleteAt.toISOString() }
      : {}),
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
    if (row.operatorSuspension || row.accountStopped)
      return {
        ...base,
        status: "suspended",
        reason: row.operatorSuspension ?? "Suspended by Opensteer.",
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
        given && (row.takenBackAt || !row.leftAt)
          ? cloudWords("cloud.given.ended")
          : row.leftAt
            ? cloudWords("cloud.left.reason")
            : row.billingStatus === "canceled"
              ? "Your subscription ended."
              : "Your subscription needs attention.",
      reasonCode: "cloud-computer-billing-problem",
    };
  }
  if (startOverdue(row, now))
    return {
      ...base,
      status: "needs_attention",
      reason: cloudComputerSetupIssue(claimTookTooLong),
      reasonCode: "cloud-computer-provisioning-failed",
    };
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
  // Ready means a person can open it: it took its owner, and Connect hears it at the address it
  // signed. What the provider says of the machine (`phase`) is another fact, for the operator.
  if (heard && heard.until > now.getTime())
    return { ...base, status: "ready", address: heard.origin };
  const started = row.readinessStartedAt.getTime();
  const overdue =
    row.bootstrapReceiptAt !== null &&
    now.getTime() - Math.max(started, row.bootstrapReceiptAt.getTime()) > homeStartMs;
  if (heard && row.bootstrapReceiptAt && (overdue || heard.at > started - homeStartMs))
    return { ...base, status: "ready", address: heard.origin, silent: true };
  if (row.claimError || overdue || claimOverdue(row, now.getTime()))
    return {
      ...base,
      status: "needs_attention",
      reason: cloudComputerSetupIssue(row.claimError ?? claimTookTooLong),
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

/**
 * Whether its person may turn it on again, as a paid one's does by paying: it was given to them,
 * and it is off only because Opensteer moved away. One that an operator took back or holds is not.
 */
function returnsByItsPerson(row: Computer): boolean {
  return (
    isGiven(row.stripeSubscriptionId) &&
    row.leftAt !== null &&
    row.takenBackAt === null &&
    row.billingStatus === "canceled" &&
    !row.accountStopped &&
    row.operatorSuspension === null &&
    row.deletionRequestedAt === null &&
    row.tombstonedAt === null &&
    row.state !== "deleted"
  );
}

/** How long a Cloud Computer whose billing lapsed is kept before it is deleted. */
export const billingLapseKeptMilliseconds = 30 * 24 * 60 * 60 * 1_000;

/** Keep the whole last free UTC day. An earlier move cannot spend the time to ask for files. */
export function lapseDeletesAt({
  billingLapsedAt,
  takenBackAt,
  endsAt,
}: {
  billingLapsedAt: Date | null;
  takenBackAt: Date | null;
  endsAt: Date | null;
}): Date | null {
  if (!billingLapsedAt && !takenBackAt) return null;
  const lastDayOver = endsAt ? new Date(endsAt).setUTCHours(24, 0, 0, 0) : 0;
  const from = Math.max(lastDayOver, billingLapsedAt?.getTime() ?? 0, takenBackAt?.getTime() ?? 0);
  return new Date(from + billingLapseKeptMilliseconds);
}

type Gift = Pick<Computer, "accountId" | "stripeSubscriptionId">;

/** Paid computers keep their billing date. Older gifts can have no admission. */
async function giftEnds(db: Database, rows: readonly Gift[], lock = false) {
  const accounts = rows.flatMap((row) =>
    row.accountId && isGiven(row.stripeSubscriptionId) ? [row.accountId] : [],
  );
  const ends = new Map<ControlPlaneAccountId | null, Date | null>();
  if (!accounts.length) return ends;
  const query = db
    .selectFrom("admissions")
    .select(["accountId", "endsAt"])
    .where("what", "=", "computer")
    .where("accountId", "in", accounts);
  for (const row of await (lock ? query.forShare() : query).execute())
    ends.set(row.accountId, row.endsAt);
  return ends;
}

function computerLapseDeletesAt(
  row: Gift & Pick<Computer, "billingLapsedAt" | "takenBackAt">,
  ends: ReadonlyMap<ControlPlaneAccountId | null, Date | null>,
) {
  // A paid replacement may share a previous gift's account or even its computer row.
  const given = isGiven(row.stripeSubscriptionId);
  return lapseDeletesAt({
    billingLapsedAt: row.billingLapsedAt,
    takenBackAt: given ? row.takenBackAt : null,
    endsAt: given ? (ends.get(row.accountId) ?? null) : null,
  });
}

function dueAfterLapse(
  row: Gift & Pick<Computer, "billingLapsedAt" | "takenBackAt">,
  ends: ReadonlyMap<ControlPlaneAccountId | null, Date | null>,
  now: Date,
) {
  // A move is reversible. Only the operator can end a gift.
  if (!row.billingLapsedAt || (isGiven(row.stripeSubscriptionId) && !row.takenBackAt)) return null;
  const at = computerLapseDeletesAt(row, ends);
  return at && at <= now ? at : null;
}

function missing() {
  return new ControlPlaneError("not_found", "Cloud Computer was not found", {
    reason: "cloud-computer-not-found",
  });
}

/** The row exactly as the Home's claim read it: a later edit, delete or re-pin wins. */
function claimFence(
  eb: ExpressionBuilder<ControlPlaneDatabaseSchema, "cloudComputers">,
  job: CloudComputerClaimJob,
) {
  return eb.and([
    eb("id", "=", job.id),
    eb("generation", "=", job.generation),
    eb("revision", "=", job.revision),
    eb("deploymentId", "=", job.deploymentId),
    eb("hostKeyFingerprint", "=", job.hostKeyFingerprint),
    eb("deletionRequestedAt", "is", null),
    eb("tombstonedAt", "is", null),
  ]);
}

/** The same answer whether nobody can buy yet or only this person can't. */
function salesNotOpen() {
  return new ControlPlaneError(
    "unavailable",
    "Cloud Computer checkout is not available right now",
    { reason: "cloud-computer-sales-not-open" },
  );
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
