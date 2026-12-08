import {
  accountOpensteerCapacity,
  maximumAccountDeployments,
  type CloudComputerId,
  type ControlPlaneAccountId,
  type PersonalHostAccountLinkChallengeId,
} from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { sql, type Transaction } from "kysely";
import { ControlPlaneError } from "../server/errors.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

/**
 * The single Opensteer-slot authority: one Account has one Opensteer. Every
 * path that can give an Account another one — Personal link reservation,
 * self-hosted adoption, and Cloud Computer checkout — takes {@link lockAccountDeploymentCapacity} and then counts
 * {@link accountOpensteerSlots}.
 *
 * Advisory and row fences follow the single declared order in
 * ../../../../packages/database/src/lock-order.ts.
 */
export async function lockAccountDeploymentCapacity(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
): Promise<void> {
  await sql`
    select pg_advisory_xact_lock(
      hashtextextended('opensteer:account-deployment-quota:' || ${accountId}, 0)
    )
  `.execute(transaction);
}

/**
 * What the caller is admitting again. Each names the very Opensteer or attempt
 * in question, so it is never refused against itself; nothing else is excused.
 */
export interface AccountOpensteerExclusions {
  /** The Personal link attempt being completed or activated. */
  readonly excludingPersonalChallengeId?: PersonalHostAccountLinkChallengeId;
  /** The Deployment being admitted: its own row, reservation and Cloud Computer. */
  readonly excludingDeploymentId?: DeploymentId | string;
  /** The Account's own Cloud Computer, and every checkout that renews it. */
  readonly excludingCloudComputerId?: CloudComputerId;
  /** The checkout being replayed. */
  readonly excludingCheckoutRequestId?: string;
  /**
   * Stable 0.1.808 apps cannot join a second Mac as a device, so callers that do not declare
   * `one-opensteer` keep the 0.1.808 limit (`maximumAccountDeployments`) while this Account has
   * not yet moved onto the main-computer model (no leased Opensteer, no Cloud Computer purchase
   * or adoption in flight).
   */
  readonly allowLegacyMultiDeployment?: boolean;
  readonly now?: Date;
}

/**
 * How many Opensteers the Account holds, each counted once. A slot is a
 * Deployment it owns (`deployments.ownerAccountId`); a live Personal link reservation; or a Cloud Computer that has no
 * Deployment row of this Account yet — one being bought (an open checkout,
 * paid or not) or one not canceled, not being deleted and not tombstoned.
 * A Cloud Computer whose Deployment row exists is that Deployment; a checkout
 * that renews a Cloud Computer is that Cloud Computer.
 *
 * Every part is counted in one statement, so all of them read one snapshot.
 * Writers that move a slot from one part to another (a Cloud Computer's claim
 * inserting its Deployment row, a paid checkout becoming a Cloud Computer) also
 * take the capacity lock and do so in one transaction, so no ordering can yield
 * two Opensteers.
 */
export async function accountOpensteerSlots(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  options: AccountOpensteerExclusions = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const deploymentId = options.excludingDeploymentId as DeploymentId | undefined;
  let owned = transaction
    .selectFrom("deployments")
    .select((expression) => expression.fn.countAll().as("count"))
    .where("ownerAccountId", "=", accountId);
  if (deploymentId) owned = owned.where("id", "!=", deploymentId);
  let reservations = transaction
    .selectFrom("personalHostAccountLinkChallenges")
    .select((expression) => expression.fn.countAll().as("count"))
    .where("ownerAccountId", "=", accountId)
    .where((expression) =>
      expression.or([
        expression.and([
          expression("state", "=", "pending"),
          expression("challengeExpiresAt", ">", now),
        ]),
        expression.and([
          expression("state", "=", "reserved"),
          expression("resultExpiresAt", ">", now),
        ]),
      ]),
    );
  if (options.excludingPersonalChallengeId)
    reservations = reservations.where("challengeId", "!=", options.excludingPersonalChallengeId);
  if (deploymentId) reservations = reservations.where("reservedDeploymentId", "!=", deploymentId);
  const checkoutRequestId = options.excludingCheckoutRequestId;
  let computers = transaction
    .selectFrom("cloudComputers as computer")
    .select((expression) => expression.fn.countAll().as("count"))
    .where("computer.accountId", "=", accountId)
    .where("computer.tombstonedAt", "is", null)
    .where("computer.deletionRequestedAt", "is", null)
    .where((expression) =>
      expression.or([
        expression("computer.billingStatus", "!=", "canceled"),
        expression.exists(
          expression
            .selectFrom("cloudComputerCheckouts as renewal")
            .select("renewal.requestId")
            .whereRef("renewal.targetComputerId", "=", "computer.id")
            .where("renewal.accountId", "=", accountId)
            .where("renewal.status", "=", "open")
            .$if(checkoutRequestId !== undefined, (query) =>
              query.where("renewal.requestId", "!=", checkoutRequestId!),
            ),
        ),
      ]),
    )
    .where((expression) =>
      expression.not(
        expression.exists(
          expression
            .selectFrom("deployments as listed")
            .select("listed.id")
            .where("listed.ownerAccountId", "=", accountId)
            .$if(deploymentId !== undefined, (query) =>
              query.where("listed.id", "!=", deploymentId!),
            )
            // Holding the listed Opensteer, or bought to take it over: the same one slot.
            .where(
              sql<boolean>`${sql.ref("listed.id")} in (${sql.ref("computer.deploymentId")}, ${sql.ref("computer.adoptDeploymentId")})`,
            ),
        ),
      ),
    );
  if (options.excludingCloudComputerId)
    computers = computers.where("computer.id", "!=", options.excludingCloudComputerId);
  if (deploymentId)
    computers = computers.where((expression) =>
      expression.or([
        expression("computer.deploymentId", "is", null),
        expression("computer.deploymentId", "!=", deploymentId),
      ]),
    );
  let purchases = transaction
    .selectFrom("cloudComputerCheckouts")
    .select((expression) => expression.fn.countAll().as("count"))
    .where("accountId", "=", accountId)
    .where("status", "=", "open")
    .where("targetComputerId", "is", null);
  if (checkoutRequestId) purchases = purchases.where("requestId", "!=", checkoutRequestId);
  // A purchase while the account owns its Opensteer is moving that one there, not a second.
  purchases = purchases.where((expression) =>
    expression.not(
      expression.exists(
        expression
          .selectFrom("deployments as held")
          .select("held.id")
          .where("held.ownerAccountId", "=", accountId)
          .$if(deploymentId !== undefined, (query) => query.where("held.id", "!=", deploymentId!)),
      ),
    ),
  );
  const counts = await transaction
    .selectNoFrom([
      owned.as("owned"),
      reservations.as("reservations"),
      computers.as("computers"),
      purchases.as("purchases"),
    ])
    .executeTakeFirstOrThrow();
  return Object.values(counts).reduce<number>((total, count) => total + Number(count ?? 0), 0);
}

/**
 * Whether this Account has already moved onto the one-Opensteer main-computer model: it holds a
 * leased Opensteer (`mainComputerKind` set by `/v1/host/lease` or a new Cloud Computer claim), or
 * has a Cloud Computer purchase/adoption in flight. Once true, even a 0.1.808 Mac cannot add a
 * second Deployment beside it.
 */
async function accountUsesMainComputerModel(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  options: AccountOpensteerExclusions,
): Promise<boolean> {
  const deploymentId = options.excludingDeploymentId as DeploymentId | undefined;
  let leased = transaction
    .selectFrom("deployments")
    .select("id")
    .where("ownerAccountId", "=", accountId)
    .where("mainComputerKind", "is not", null);
  if (deploymentId) leased = leased.where("id", "!=", deploymentId);
  const inFlightComputer = transaction
    .selectFrom("cloudComputers")
    .select("id")
    .where("accountId", "=", accountId)
    .where("tombstonedAt", "is", null)
    .where("deletionRequestedAt", "is", null)
    .where("billingStatus", "!=", "canceled")
    .where((expression) =>
      expression.or([
        expression("deploymentId", "is", null),
        expression("adoptDeploymentId", "is not", null),
      ]),
    );
  const openCheckout = transaction
    .selectFrom("cloudComputerCheckouts")
    .select("requestId")
    .where("accountId", "=", accountId)
    .where("status", "=", "open");
  const result = await transaction
    .selectNoFrom((eb) => [
      eb.exists(leased).as("leased"),
      eb.exists(inFlightComputer).as("inFlightComputer"),
      eb.exists(openCheckout).as("openCheckout"),
    ])
    .executeTakeFirstOrThrow();
  return Boolean(result.leased || result.inFlightComputer || result.openCheckout);
}

/** Refuses when the Account already holds its Opensteer, other than the one named in `options`. */
export async function requireAccountDeploymentCapacity(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  options: AccountOpensteerExclusions = {},
): Promise<void> {
  const limit =
    options.allowLegacyMultiDeployment &&
    !(await accountUsesMainComputerModel(transaction, accountId, options))
      ? maximumAccountDeployments
      : accountOpensteerCapacity;
  if ((await accountOpensteerSlots(transaction, accountId, options)) >= limit) {
    throw new ControlPlaneError("conflict", "This account already has Opensteer.", {
      reason: "account-deployment-quota-exceeded",
    });
  }
}
