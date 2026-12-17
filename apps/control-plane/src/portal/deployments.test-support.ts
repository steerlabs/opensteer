import {
  AccountDeploymentDirectoryEntrySchema,
  AccountDeploymentSchema,
  type AccountDeployment,
  type AccountDeploymentDirectoryEntry,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";

/** Directory records the portal reads, one of each kind it has to tell apart. */

function selfHostedDeployment(
  deploymentId: ReturnType<typeof createId> = createId("deployment"),
): AccountDeployment {
  return AccountDeploymentSchema.parse({
    access: "owner",
    authorityEnvelope: authorityEnvelope(deploymentId, "server"),
    canonicalOrigin: "https://server.opensteer.test",
    generation: 1,
    id: deploymentId,
    lifecycle: "active",
    name: "Primary Server",
    reachability: "canonical",
    updatedAt: "2026-08-21T12:00:00.000Z",
  });
}

/** A personal Opensteer listed at its own address: a server of the person's, or a Cloud Computer. */
export function personalAtItsAddress(): AccountDeployment {
  const deploymentId = createId("deployment");
  const authority = authorityEnvelope(deploymentId, "personal");
  return AccountDeploymentSchema.parse({
    ...selfHostedDeployment(deploymentId),
    authorityEnvelope: {
      ...authority,
      document: { ...authority.document, canonicalOrigin: "https://box.opensteer.test" },
    },
    canonicalOrigin: "https://box.opensteer.test",
    name: "Basement server",
  });
}

export function personalDeployment(
  state: "ready" | "offline" | "off",
  routeOrigin = "https://connect-box.opensteer.test",
): AccountDeployment {
  const deploymentId = createId("deployment");
  const authority = authorityEnvelope(deploymentId, "personal");
  const route = {
    document: {
      authority: authority.document,
      documentVersion: 2,
      purpose: "opensteer-personal-access-route",
      route: {
        generation: 4,
        kind: "connect",
        origin: routeOrigin,
      },
    },
    publicKey: authority.publicKey,
    schemaVersion: 1,
    signature: "A".repeat(86),
  };
  return AccountDeploymentSchema.parse({
    access: "owner",
    accountLink: {
      generation: "g".repeat(43),
      issuer: "https://account.opensteer.test",
      subject: `acct_${crypto.randomUUID()}`,
    },
    authorityEnvelope: authority,
    connectResourceState: state === "off" ? "disabled" : "ready",
    connectRoute: state === "off" ? null : route,
    generation: 1,
    id: deploymentId,
    lastSeenAt:
      state === "off"
        ? null
        : {
            expiresAt: state === "ready" ? "2099-08-21T12:05:00.000Z" : "2020-08-21T12:05:00.000Z",
            observedAt: state === "ready" ? "2099-08-21T12:00:00.000Z" : "2020-08-21T12:00:00.000Z",
          },
    lifecycle: "active",
    name: "Sam’s Mac mini",
    reachability: "routed",
    updatedAt: "2026-08-21T12:00:00.000Z",
  });
}

function authorityEnvelope(deploymentId: ReturnType<typeof createId>, kind: "personal" | "server") {
  return {
    document: {
      canonicalOrigin:
        kind === "server" ? "https://server.opensteer.test" : "http://127.0.0.1:4310",
      deploymentId,
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    },
    publicKey: { algorithm: "Ed25519", spki: "A".repeat(59) },
    signature: "A".repeat(86),
  } as const;
}

export function directoryDeployment(
  deployment: AccountDeployment,
  mainComputer: AccountDeploymentDirectoryEntry["mainComputer"] = null,
): AccountDeploymentDirectoryEntry {
  const authority = deployment.authorityEnvelope.document;
  return AccountDeploymentDirectoryEntrySchema.parse({
    ...deployment,
    epoch: 1,
    lastBackupAt: null,
    leaseExpired: false,
    mainComputer,
    transfer: null,
    authority: {
      canonicalOrigin: authority.canonicalOrigin,
      deploymentId: authority.deploymentId,
      hostInstanceId: authority.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(deployment.authorityEnvelope.publicKey.spki),
    },
  });
}
