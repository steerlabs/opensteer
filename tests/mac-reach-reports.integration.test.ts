import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { testConnectors } from "../apps/desktop/src/supervisor/cloudflared-connector-test-support.js";
import {
  PersonalHostConnectOrchestrator,
  PersonalHostConnectTeardownCoordinator,
} from "../apps/desktop/src/supervisor/personal-host-connect-orchestrator.js";
import { DesktopPersonalHostRemoteAdapter } from "../apps/desktop/src/supervisor/personal-host-remote-adapter.js";
import { testPersonalHostRuntime } from "../apps/desktop/src/supervisor/personal-host-runtime-test-support.js";
import type { DesktopConnectCredentialState } from "../apps/desktop/src/secrets/connect-credential-store.js";
import { PersonalRemoteAccessService } from "../apps/host/src/access/personal-remote-access-service.js";
import { createPersonalOwnerFixture } from "../apps/host/src/runtime/personal-owner.test-support.js";
import { createId } from "../packages/core/src/index.js";
import { hostKeyFingerprint } from "../packages/deployment-authority/src/index.js";

const issuer = "https://accounts.opensteer.test";
const routeOrigin = "https://home.connect.opensteer.test";

/** The Mac app's reports through the real Home: only the tunnel and the Account are not real. */
describe("what the Account hears of a Mac's reach", () => {
  let owner: Awaited<ReturnType<typeof createPersonalOwnerFixture>>;
  beforeAll(async () => {
    owner = await createPersonalOwnerFixture();
  });
  afterAll(async () => {
    await owner?.close();
  });

  it("is an outage and the recovery, and then nothing while all is well", async () => {
    const mac = await connectedMac(owner);
    mac.failOneCheck();
    await mac.settled();
    expect(mac.heard).toEqual(["ready", "offline", "ready"]);
  });

  it("is that it is back although the report of the outage was lost", async () => {
    const mac = await connectedMac(owner);
    mac.loseNextReport();
    mac.failOneCheck();
    await mac.settled();
    expect(mac.lost).toEqual(["offline"]);
    expect(mac.heard).toEqual(["ready", "ready"]);
  });
});

async function connectedMac({
  database,
  ownerId,
}: Awaited<ReturnType<typeof createPersonalOwnerFixture>>) {
  const authority = {
    canonicalOrigin: "http://127.0.0.1:4310",
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" as const },
    deploymentShape: { kind: "personal" as const },
  };
  const sessionId = createId("authSession");
  const now = new Date();
  const later = new Date(now.getTime() + 60 * 60_000);
  await database
    .insertInto("authSessions")
    .values({
      absoluteExpiresAt: later,
      createdAt: now,
      deviceLabel: "This Mac",
      expiresAt: later,
      id: sessionId,
      ipAddress: null,
      lastSeenAt: now,
      token: crypto.randomUUID(),
      updatedAt: now,
      userAgent: null,
      userId: ownerId,
    })
    .execute();
  await database.deleteFrom("personalRemoteAccountLink").execute();
  await database
    .insertInto("personalRemoteAccountLink")
    .values({
      accountOperation: null,
      challengeId: `phc_${crypto.randomUUID()}`,
      grantId: `phg_${crypto.randomUUID()}`,
      hostCredential: `osc_${"h".repeat(43)}`,
      issuer,
      linkGeneration: "g".repeat(43),
      singletonKey: "opensteer-account",
      state: "active",
      subject: `acct_${crypto.randomUUID()}`,
    })
    .execute();
  await database
    .updateTable("personalRemoteAccess")
    .set({ generation: 1, mode: "connect", routeOrigin })
    .execute();

  const heard: string[] = [];
  const lost: string[] = [];
  let losing = false;
  const service = new PersonalRemoteAccessService({
    authority,
    database,
    fetch: async (_input, init) => {
      const { accessRoute, generation, origin, state } = JSON.parse(String(init?.body)) as {
        readonly accessRoute: unknown;
        readonly generation: number;
        readonly origin: string;
        readonly state: string;
      };
      if (losing) {
        losing = false;
        lost.push(state);
        throw new TypeError("fetch failed");
      }
      heard.push(state);
      return Response.json({ accessRoute, generation, lastSeenAt: null, origin, state });
    },
    grantVerifier: { issuer } as never,
    identity: { announceSessionsEnded: () => undefined } as never,
    keys: generateKeyPairSync("ed25519"),
  });
  onTestFinished(() => service.administration.close());

  const home = testPersonalHostRuntime({
    discovery: authority,
    localOrigin: authority.canonicalOrigin,
    observedAt: now.toISOString(),
    ownership: "desktop-personal-host-supervisor",
    state: "ready",
    verification: "signed-loopback-discovery",
  });
  const runtime = { current: async () => home };
  const caller = { session: { id: sessionId, user: { id: ownerId } } } as never;
  const adapter = new DesktopPersonalHostRemoteAdapter({
    host: {
      configure: (_runtime, input) => service.configure(caller, input),
      publishConnectProjection: (_runtime, input) =>
        service.publishConnectProjection(caller, input),
    } as Partial<
      ConstructorParameters<typeof DesktopPersonalHostRemoteAdapter>[0]["host"]
    > as never,
    runtime,
  });
  let stored: DesktopConnectCredentialState | null = null;
  const store = {
    clear: async () => void (stored = null),
    load: async () => stored,
    save: async (_deploymentId: unknown, state: DesktopConnectCredentialState) => (stored = state),
  };
  const connectors = await testConnectors();
  let checks = 0;
  let orchestrator: PersonalHostConnectOrchestrator | undefined;
  const supervisor = connectors.supervisor({
    healthIntervalMs: 20,
    onStatus: (status) => {
      checks += 1;
      if (status.state === "degraded") connectors.online = true;
      orchestrator?.onConnectorStatus(status);
    },
    runtime,
  });
  const credential = async () => ({
    canonicalOrigin: authority.canonicalOrigin,
    connectorCredentialGeneration: 1,
    deploymentId: authority.deploymentId,
    hostInstanceId: authority.hostInstanceId,
    hostKeyFingerprint: hostKeyFingerprint(home.discoveryEnvelope.publicKey.spki),
    routeOrigin,
    tunnelToken: "t".repeat(48),
  });
  orchestrator = new PersonalHostConnectOrchestrator({
    controlPlane: { provision: credential, rotate: credential },
    deploymentId: authority.deploymentId,
    projection: adapter,
    routes: adapter,
    runtime,
    store,
    supervisor,
    teardown: new PersonalHostConnectTeardownCoordinator({
      deploymentId: authority.deploymentId,
      projection: adapter,
      revocation: adapter,
      runtime,
      store,
      supervisor,
    }),
  });
  await orchestrator.enable();
  onTestFinished(async () => void (await orchestrator.shutdown()));
  return {
    failOneCheck: () => void (connectors.online = false),
    heard,
    loseNextReport: () => void (losing = true),
    lost,
    /** The Account heard that this Mac is back, and many more checks went by since. */
    settled: async () => {
      const outages = () => heard.length + lost.length;
      await expect.poll(outages).toBeGreaterThanOrEqual(3);
      const until = checks + 20;
      await expect.poll(() => checks, { timeout: 10_000 }).toBeGreaterThan(until);
    },
  };
}
