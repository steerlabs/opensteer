import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import type { Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import type { TransferCloudComputers } from "./transfers.js";

type Tx = Transaction<ControlPlaneDatabaseSchema>;

/**
 * What a move changes for Cloud Computers. Onto one: the computer waiting to adopt becomes the
 * Deployment's computer in every listing, as if it had been claimed. Away from one: that computer
 * is let go and deleted the way any deleted Cloud Computer is.
 */
export function cloudComputerTransfers(afterFlip: () => void): TransferCloudComputers {
  return {
    async isAdoptingTarget(
      tx: Tx,
      accountId: ControlPlaneAccountId,
      deploymentId: DeploymentId,
      computerId: string,
    ) {
      const row = await tx
        .selectFrom("cloudComputers")
        .select("id")
        .where("id", "=", computerId as never)
        .where("accountId", "=", accountId)
        .where("adoptDeploymentId", "=", deploymentId)
        .where("state", "=", "active")
        .where("deletionRequestedAt", "is", null)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      return row !== undefined;
    },

    async placement(tx: Tx, computerId: string) {
      const row = await tx
        .selectFrom("cloudComputers")
        .select(["hostname", "oidcClientId"])
        .where("id", "=", computerId as never)
        .where("adoptDeploymentId", "is not", null)
        .where("deletionRequestedAt", "is", null)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      return row?.oidcClientId
        ? { canonicalOrigin: `https://${row.hostname}`, oidcClientId: row.oidcClientId }
        : undefined;
    },

    async flip(tx: Tx, deployment) {
      const { id: deploymentId, onto, fingerprint, now } = deployment;
      // Both computers in id order, the way every writer of `cloud_computers` locks them.
      const rows = await tx
        .selectFrom("cloudComputers")
        .select(["id", "deploymentId", "bootCompletedAt", "deletionRequestedAt"])
        .where((eb) =>
          eb.or([
            eb.and([eb("deploymentId", "=", deploymentId), eb("tombstonedAt", "is", null)]),
            ...(onto ? [eb("id", "=", onto as never)] : []),
          ]),
        )
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      const former = rows.find((row) => row.deploymentId === deploymentId && row.id !== onto);
      if (former)
        await tx
          .updateTable("cloudComputers")
          .set({
            deploymentId: null,
            hostKeyFingerprint: null,
            deletionRequestedAt: former.deletionRequestedAt ?? now,
            updatedAt: now,
          })
          .where("id", "=", former.id)
          .execute();
      const target = onto ? rows.find((row) => row.id === onto) : undefined;
      if (onto && !target) throw new Error("The adopting Cloud Computer is gone");
      if (target)
        await tx
          .updateTable("cloudComputers")
          .set({
            adoptDeploymentId: null,
            deploymentId,
            hostKeyFingerprint: fingerprint as never,
            phase: "ready",
            everReady: true,
            generationReady: true,
            readyAt: now,
            downAt: null,
            unstableSince: null,
            readinessStartedAt: now,
            lastError: null,
            dnsQuarantined: false,
            bootCompletedAt: target.bootCompletedAt ?? now,
            bootstrapDigest: null,
            sealedBootstrapToken: null,
            bootstrapExpiresAt: null,
            // Adopted, not claimed: there is no claim receipt, and none is owed.
            bootstrapReceiptAt: now,
            claimNextAt: null,
            updatedAt: now,
          })
          .where("id", "=", target.id)
          .executeTakeFirstOrThrow();
      return former !== undefined || target !== undefined;
    },

    afterFlip,
  };
}
