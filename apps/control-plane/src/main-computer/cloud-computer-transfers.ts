import { timingSafeEqual } from "node:crypto";
import {
  CloudComputerIdSchema,
  type CloudComputerId,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { sha256Base64Url } from "@opensteer/core/crypto";
import type { Transaction } from "kysely";
import { cloudArrivalRefusal, cloudDepartureClosed } from "../cloud-computers/arrivals.js";
import { issueCloudBrowser } from "../cloud-computers/cloud-browser.js";
import { provenToRun } from "../cloud-computers/proven-opensteer.js";
import type { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import { cloudComputerClaimantKey } from "../cloud-computers/store.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import type { TransferCloudComputers } from "./transfers.js";

type Tx = Transaction<ControlPlaneDatabaseSchema>;

function matchesAdoptingTarget(
  cipher: CloudComputerSecretCipher,
  row: {
    readonly id: string;
    readonly adoptDeploymentId: string | null;
    readonly state: string;
    readonly billingStatus: string;
    readonly deletionRequestedAt: Date | null;
    readonly tombstonedAt: Date | null;
    readonly oidcClientId: string | null;
    readonly sealedOidcClientSecret: string | null;
    readonly generation: number;
  },
  deploymentId: DeploymentId,
  claimantHash: string | null,
): boolean {
  if (
    row.adoptDeploymentId !== deploymentId ||
    row.state !== "active" ||
    row.billingStatus !== "active" ||
    row.deletionRequestedAt !== null ||
    row.tombstonedAt !== null ||
    !row.oidcClientId ||
    !row.sealedOidcClientSecret ||
    !claimantHash
  )
    return false;
  const secret = cipher.open(`oidc:${row.id}`, row.generation, row.sealedOidcClientSecret);
  const expected = sha256Base64Url(
    `cloud-computer\0${cloudComputerClaimantKey(row.generation, secret)}`,
  );
  const a = Buffer.from(expected);
  const b = Buffer.from(claimantHash);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * What a move changes for Cloud Computers. Onto one: the computer waiting to adopt becomes the
 * Deployment's computer in every listing, as if it had been claimed. Away from one: that computer
 * is turned off and its subscription ends, and it is kept as one whose payment lapsed is, so the
 * owner can come back to its browser and files.
 */
export function cloudComputerTransfers(
  afterFlip: () => void,
  cipher: CloudComputerSecretCipher,
  prepareCopies: (computerId: CloudComputerId) => Promise<boolean> = async () => false,
  arrivalsFrom?: Date,
  departuresFrom?: Date,
): TransferCloudComputers {
  return {
    departureClosed: (tx, deploymentId) => cloudDepartureClosed(tx, departuresFrom, deploymentId),

    async isAdoptingTarget(
      tx: Tx,
      accountId: ControlPlaneAccountId,
      deploymentId: DeploymentId,
      computerId: string,
    ) {
      const row = await tx
        .selectFrom("cloudComputers")
        .select(["accountId", "createdAt"])
        .where("id", "=", computerId as never)
        .where("accountId", "=", accountId)
        .where("adoptDeploymentId", "=", deploymentId)
        .where("state", "=", "active")
        .where("billingStatus", "=", "active")
        .where("deletionRequestedAt", "is", null)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      if (!row) return false;
      const reason = await cloudArrivalRefusal(tx, arrivalsFrom, row);
      if (reason)
        throw new ControlPlaneError("conflict", reason, {
          reason: "main-computer-target-unavailable",
        });
      return true;
    },

    async placement(
      tx: Tx,
      computerId: string,
      deploymentId: DeploymentId,
      claimantHash: string | null,
    ) {
      const row = await tx
        .selectFrom("cloudComputers")
        .select([
          "id",
          "hostname",
          "oidcClientId",
          "sealedOidcClientSecret",
          "generation",
          "adoptDeploymentId",
          "state",
          "billingStatus",
          "deletionRequestedAt",
          "tombstonedAt",
        ])
        .where("id", "=", computerId as never)
        .executeTakeFirst();
      if (!row || !matchesAdoptingTarget(cipher, row, deploymentId, claimantHash)) return undefined;
      return { canonicalOrigin: `https://${row.hostname}`, oidcClientId: row.oidcClientId! };
    },

    async flip(tx: Tx, deployment) {
      const { id: deploymentId, onto, claimantHash, fingerprint, now } = deployment;
      // The former Home's OIDC client goes with it. Its row comes before any Cloud Computer's.
      const leaving = await tx
        .selectFrom("cloudComputers")
        .select("oidcClientId")
        .where(provenToRun(deploymentId))
        .where("tombstonedAt", "is", null)
        .$if(onto !== null, (query) => query.where("id", "!=", onto as never))
        .executeTakeFirst();
      if (leaving?.oidcClientId)
        await tx.deleteFrom("oauthClients").where("clientId", "=", leaving.oidcClientId).execute();
      // Both computers in id order, the way every writer of `cloud_computers` locks them.
      const rows = await tx
        .selectFrom("cloudComputers")
        .select([
          "id",
          "deploymentId",
          "adoptDeploymentId",
          "state",
          "billingStatus",
          "tombstonedAt",
          "oidcClientId",
          "sealedOidcClientSecret",
          "generation",
          "bootCompletedAt",
          "deletionRequestedAt",
          "inactiveSince",
        ])
        .where((eb) =>
          eb.or([
            eb.and([provenToRun(deploymentId)(eb), eb("tombstonedAt", "is", null)]),
            ...(onto ? [eb("id", "=", onto as never)] : []),
          ]),
        )
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      const target = onto ? rows.find((row) => row.id === onto) : undefined;
      if (onto && (!target || !matchesAdoptingTarget(cipher, target, deploymentId, claimantHash)))
        throw new ControlPlaneError(
          "conflict",
          "That Cloud Computer can no longer take this Opensteer",
          { reason: "main-computer-target-unavailable" },
        );
      const former = rows.find((row) => row.deploymentId === deploymentId && row.id !== onto);
      if ((former?.oidcClientId ?? null) !== (leaving?.oidcClientId ?? null))
        throw new ControlPlaneError("conflict", "This Cloud Computer changed; try again");
      if (former)
        await tx
          .updateTable("cloudComputers")
          .set({
            deploymentId: null,
            hostKeyFingerprint: null,
            oidcClientId: null,
            sealedOidcClientSecret: null,
            sealedHostCredential: null,
            // Being deleted already, it goes on being deleted.
            ...(former.deletionRequestedAt
              ? {}
              : {
                  leftAt: now,
                  // The billing pass ends the subscription at Stripe.
                  billingStatus: "canceled" as const,
                  billingLapsedAt: now,
                  renewsAt: null,
                  state: "suspended" as const,
                  phase: "provisioning" as const,
                  inactiveSince: former.inactiveSince ?? now,
                }),
            updatedAt: now,
          })
          .where("id", "=", former.id)
          .execute();
      if (target) {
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
            bootCompletedAt: target.bootCompletedAt ?? now,
            bootstrapDigest: null,
            sealedBootstrapToken: null,
            bootstrapExpiresAt: null,
            // Adopted, not claimed: there is no claim receipt, and none is owed.
            bootstrapReceiptAt: now,
            updatedAt: now,
          })
          .where("id", "=", target.id)
          .executeTakeFirstOrThrow();
        await issueCloudBrowser(tx, target.id, deploymentId);
      }
      return former !== undefined || target !== undefined;
    },

    afterFlip,
    prepareCopies: (computerId) => prepareCopies(CloudComputerIdSchema.parse(computerId)),
  };
}
