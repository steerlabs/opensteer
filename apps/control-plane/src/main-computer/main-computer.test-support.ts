import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import {
  ControlPlaneAccountIdSchema,
  PersonalHostAccountAuthoritySchema,
  personalHostAccessRouteSigningBytes,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import type { HostTransferArchiveRequest } from "@opensteer/control-plane-protocol/main-computer";
import {
  mainComputerTransferProofSigningBytes,
  type HostTransferCompleteRequest,
  type TransferClaim,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import { createId, type DeploymentId, type HostInstanceId } from "@opensteer/core";
import { sha256Base64Url } from "@opensteer/core/crypto";
import {
  HostDiscoveryEnvelopeSchema,
  hostDiscoverySigningBytes,
  hostKeyFingerprint,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import { sql, type Kysely } from "kysely";
import { createHostCredential, hashCredential } from "../auth/credentials.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

export const testIssuer = new URL("https://account.main-computer.test.invalid");

export function newAccountId(): ControlPlaneAccountId {
  return ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
}

export async function resetDatabase(database: Kysely<ControlPlaneDatabaseSchema>): Promise<void> {
  await sql`truncate table deployments, deployment_backup_purges, personal_host_account_link_challenges, users cascade`.execute(
    database,
  );
}

export async function insertAccount(
  database: Kysely<ControlPlaneDatabaseSchema>,
  id: ControlPlaneAccountId = newAccountId(),
): Promise<ControlPlaneAccountId> {
  const now = new Date();
  await database
    .insertInto("users")
    .values({
      createdAt: now,
      displayName: `Account ${id}`,
      email: `${id}@example.test`,
      emailVerified: true,
      id,
      image: null,
      updatedAt: now,
    })
    .execute();
  return id;
}

/** A Host's identity: its key, its instance and its signed discovery document. */
export interface TestHost {
  readonly deploymentId: DeploymentId;
  readonly hostInstanceId: HostInstanceId;
  readonly privateKey: KeyObject;
  readonly envelope: HostDiscoveryEnvelope;
  readonly fingerprint: string;
}

export function testHost(
  deploymentId: DeploymentId = createId("deployment") as DeploymentId,
  canonicalOrigin = "http://127.0.0.1:4310",
  hostInstanceId: HostInstanceId = createId("hostInstance") as HostInstanceId,
): TestHost {
  const keys = generateKeyPairSync("ed25519");
  const spki = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const document = PersonalHostAccountAuthoritySchema.parse({
    canonicalOrigin,
    deploymentId,
    hostInstanceId,
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
  const envelope = HostDiscoveryEnvelopeSchema.parse({
    document,
    publicKey: { algorithm: "Ed25519", spki },
    signature: sign(null, hostDiscoverySigningBytes(document), keys.privateKey).toString(
      "base64url",
    ),
  });
  return {
    deploymentId,
    hostInstanceId: document.hostInstanceId,
    privateKey: keys.privateKey,
    envelope,
    fingerprint: hostKeyFingerprint(spki),
  };
}

/**
 * A linked personal Mac Home with its Host credential, as activation and its first lease renewal
 * write it (`renewed: false`: activation only, as a self-hosted Home stays).
 */
export async function insertMacDeployment(
  database: Kysely<ControlPlaneDatabaseSchema>,
  ownerAccountId: ControlPlaneAccountId,
  host: TestHost = testHost(),
  options: { readonly renewed?: boolean } = {},
): Promise<{ readonly host: TestHost; readonly credential: string }> {
  const now = new Date();
  const credential = createHostCredential();
  await database
    .insertInto("deployments")
    .values({
      accountLink: {
        generation: randomBytes(32).toString("base64url"),
        issuer: testIssuer.origin,
        subject: ownerAccountId,
      },
      activeHostInstanceId: host.hostInstanceId,
      authorityEnvelope: host.envelope,
      canonicalOrigin: host.envelope.document.canonicalOrigin,
      createdAt: now,
      directoryGeneration: 1,
      hostKeyFingerprint: host.fingerprint as never,
      id: host.deploymentId,
      lifecycle: "active",
      name: "This Mac",
      oidcClientId: null,
      ownerAccountId,
      reachability: "routed",
      updatedAt: now,
      // Once it renewed its lease, the Account knows it keeps one.
      ...(options.renewed === false
        ? {}
        : { mainComputerKind: "mac", mainComputerName: "This Mac", mainComputerSeenAt: now }),
    })
    .execute();
  await database
    .insertInto("deploymentCredentials")
    .values({
      createdAt: now,
      deploymentId: host.deploymentId,
      rotatedAt: now,
      tokenHash: hashCredential(credential),
    })
    .execute();
  await database
    .insertInto("deploymentConnect")
    .values({
      accessRoute: null,
      deploymentId: host.deploymentId,
      generation: 0,
      observedAt: null,
      origin: null,
      state: "disabled",
      updatedAt: now,
    })
    .execute();
  return { host, credential };
}

/**
 * The Deployment's Connect route as its main computer publishes it once its tunnel is up: the
 * address a target fetches the archive from, and where a Cloud Computer's owner reaches it. Heard
 * `at` that time. Returns that origin.
 */
export async function publishConnectRoute(
  database: Kysely<ControlPlaneDatabaseSchema>,
  deploymentId: DeploymentId,
  origin = `https://${deploymentId.toLowerCase().replace(/[^a-z0-9]/gu, "-")}.connect.main-computer.test.invalid`,
  at = new Date(),
  signingKey?: KeyObject,
): Promise<string> {
  const { authorityEnvelope } = await database
    .selectFrom("deployments")
    .select("authorityEnvelope")
    .where("id", "=", deploymentId)
    .executeTakeFirstOrThrow();
  const { document, publicKey } = HostDiscoveryEnvelopeSchema.parse(authorityEnvelope);
  const route = {
    authority: document,
    documentVersion: 2,
    purpose: "opensteer-personal-access-route",
    route: { kind: "connect", origin, generation: 1 },
  } as const;
  const accessRoute = {
    document: route,
    publicKey,
    schemaVersion: 1,
    signature: signingKey
      ? sign(null, personalHostAccessRouteSigningBytes(route), signingKey).toString("base64url")
      : "A".repeat(86),
  };
  await database
    .updateTable("deploymentConnect")
    .set({ state: "ready", origin, generation: 1, accessRoute, observedAt: at, updatedAt: at })
    .where("deploymentId", "=", deploymentId)
    .execute();
  return origin;
}

/** What a sealed source tells the Account once it wrote its archive for a change. */
export function sourceArchive(epoch = 1, quiesced = true): HostTransferArchiveRequest {
  return {
    dataKey: randomBytes(32).toString("base64"),
    downloadToken: `otd_${randomBytes(32).toString("base64url")}`,
    sizeBytes: 4_096,
    manifest: {
      archiveId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      quiesced,
      sourceEpoch: epoch,
      hostVersion: "1.0.0",
      postgresMajor: 17,
      latestMigration: "0001_baseline",
    },
  };
}

/** Ends a Deployment's lease as if its main computer went silent long ago. */
export async function endLease(
  database: Kysely<ControlPlaneDatabaseSchema>,
  deploymentId: DeploymentId,
  /** The test's own clock: the lease has to be over on that one. */
  now: Date,
): Promise<void> {
  await database
    .updateTable("deployments")
    .set({ leaseExpiresAt: new Date(now.getTime() - 1_000) })
    .where("id", "=", deploymentId)
    .execute();
}

/** What the adopted Host on the target sends to complete a claimed transfer. */
export function completionRequest(
  claim: TransferClaim,
  host: TestHost,
  overrides: { readonly issuedAt?: Date; readonly signer?: KeyObject } = {},
): HostTransferCompleteRequest {
  const issuedAt = overrides.issuedAt ?? new Date();
  const document = {
    purpose: "opensteer-main-computer-transfer" as const,
    transferId: claim.transferId,
    deploymentId: claim.deploymentId,
    fromEpoch: claim.fromEpoch,
    hostInstanceId: host.hostInstanceId,
    completionTokenSha256: sha256Base64Url(claim.completionToken),
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + 120_000).toISOString(),
  };
  return {
    completionToken: claim.completionToken,
    authorityEnvelope: host.envelope,
    proof: {
      document,
      signature: sign(
        null,
        mainComputerTransferProofSigningBytes(document),
        overrides.signer ?? host.privateKey,
      ).toString("base64url"),
    },
    mainComputer: { kind: "mac", name: "New Mac" },
  };
}

export function bearer(credential: string): string {
  return `Bearer ${credential}`;
}
