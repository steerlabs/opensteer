import { randomUUID } from "node:crypto";
import { ConnectOperationIdSchema, type CloudComputerId } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { sql, type Transaction } from "kysely";
import { createHostCredential, hashCredential } from "../auth/credentials.js";
import { provenToRun } from "../cloud-computers/proven-opensteer.js";
import { lockConnectSession } from "../database/advisory-locks.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { flippedLease } from "./lease.js";

/**
 * Fences a Cloud Computer's Home that comes back from a snapshot. The machine it came from can
 * still exist: the same installation, with the same instance, epoch and credential. The Home gets
 * a new epoch and a new credential here, and they reach only the restored machine. Any other then
 * hears that it was superseded and stops, and one started without them does nothing at all.
 *
 * The operator's restore calls it in its own transaction, before it locks any Cloud Computer. Lost
 * on the way, the credential is not given again: calling once more fences what came before. The
 * old machine's tunnel is deleted by the Account's own pass, or when the restored Home asks for its.
 */
export async function fenceRestoredHome(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  input: {
    readonly computerId: CloudComputerId;
    readonly deploymentId: DeploymentId;
    readonly now: Date;
  },
): Promise<{
  readonly deploymentId: DeploymentId;
  readonly accountId: string;
  readonly cloudComputerId: CloudComputerId;
  readonly epoch: number;
  readonly hostCredential: string;
  /** When the credential fenced here was made: a snapshot from before it does not hold it. */
  readonly previousCredentialRotatedAt: Date;
}> {
  const { computerId, deploymentId, now } = input;
  // The order a completed move takes, for the same rows.
  await lockConnectSession(tx, deploymentId);
  const challenge = await tx
    .selectFrom("personalHostAccountLinkChallenges")
    .select("challengeId")
    .where("reservedDeploymentId", "=", deploymentId)
    .where("state", "=", "activated")
    .forNoKeyUpdate()
    .executeTakeFirst();
  const deployment = await tx
    .selectFrom("deployments")
    .select([
      "epoch",
      "activeHostInstanceId",
      "mainComputerKind",
      "mainComputerSignedOutAt",
      "ownerAccountId",
    ])
    .where("id", "=", deploymentId)
    .where("lifecycle", "=", "active")
    .forNoKeyUpdate()
    .executeTakeFirst();
  const resource = await tx
    .selectFrom("deploymentConnectResources")
    .select(["state", "handoffOperationId"])
    .where("deploymentId", "=", deploymentId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const credential = await tx
    .selectFrom("deploymentCredentials")
    .select(["tokenHash", "rotatedAt"])
    .where("deploymentId", "=", deploymentId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  await tx
    .selectFrom("deploymentConnect")
    .select("deploymentId")
    .where("deploymentId", "=", deploymentId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const move = await tx
    .selectFrom("deploymentTransfers")
    .select("id")
    .where("deploymentId", "=", deploymentId)
    .where("state", "in", ["preparing", "ready"])
    .forNoKeyUpdate()
    .executeTakeFirst();
  const computer = await tx
    .selectFrom("cloudComputers")
    .select(["id", "accountId"])
    .where("id", "=", computerId)
    .where(provenToRun(deploymentId))
    .where("deletionRequestedAt", "is", null)
    .where("tombstonedAt", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    deployment?.mainComputerKind !== "cloud-computer" ||
    !credential ||
    !computer ||
    computer.accountId !== deployment.ownerAccountId
  )
    throw new ControlPlaneError("not_found", "This Cloud Computer runs no such Opensteer");
  // The fence starts a new lease. It never signs in a Home its owner signed out.
  if (deployment.mainComputerSignedOutAt !== null)
    throw new ControlPlaneError("conflict", "This main computer signed out", {
      reason: "main-computer-signed-out",
    });
  if (move)
    throw new ControlPlaneError("conflict", "A move of this Opensteer is open", {
      reason: "main-computer-transfer-open",
    });

  const epoch = deployment.epoch + 1;
  const hostCredential = createHostCredential();
  const tokenHash = hashCredential(hostCredential);
  if (challenge)
    await tx
      .updateTable("personalHostAccountLinkChallenges")
      .set({ hostCredentialHash: tokenHash, updatedAt: now })
      .where("challengeId", "=", challenge.challengeId)
      .executeTakeFirstOrThrow();
  await tx
    .updateTable("deployments")
    .set({
      epoch,
      directoryGeneration: sql`directory_generation + 1`,
      ...flippedLease(now),
      updatedAt: now,
    })
    .where("id", "=", deploymentId)
    .executeTakeFirstOrThrow();
  if (resource && resource.state !== "revoked" && !resource.handoffOperationId)
    await tx
      .updateTable("deploymentConnectResources")
      .set({ handoffOperationId: ConnectOperationIdSchema.parse(`cop_${randomUUID()}`) })
      .where("deploymentId", "=", deploymentId)
      .executeTakeFirstOrThrow();
  await tx
    .updateTable("deploymentCredentials")
    .set({ tokenHash, rotatedAt: now })
    .where("deploymentId", "=", deploymentId)
    .executeTakeFirstOrThrow();
  // The route stays the one this Home's key signed, at the same address and generation; it has not
  // been heard there since.
  await tx
    .updateTable("deploymentConnect")
    .set({
      state: sql<
        "offline" | "disabled"
      >`case when access_route is null then 'disabled' else 'offline' end`,
      observedAt: null,
      updatedAt: now,
    })
    .where("deploymentId", "=", deploymentId)
    .execute();
  await tx
    .insertInto("deploymentFormerInstances")
    .values({
      deploymentId,
      epoch: deployment.epoch,
      hostInstanceId: deployment.activeHostInstanceId,
      credentialHash: credential.tokenHash,
      supersededAt: now,
    })
    .execute();
  return {
    accountId: deployment.ownerAccountId,
    cloudComputerId: computerId,
    deploymentId,
    epoch,
    hostCredential,
    previousCredentialRotatedAt: credential.rotatedAt,
  };
}
