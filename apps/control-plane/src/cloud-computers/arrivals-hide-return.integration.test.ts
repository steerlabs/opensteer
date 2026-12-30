import { randomBytes } from "node:crypto";
import {
  accountTransferClaimPath,
  CloudComputerIdSchema,
  CloudComputerSnapshotBootSchema,
  GoogleComputeDiskRefSchema,
  GoogleComputeServerRefSchema,
  hostTransferArchivePath,
  hostTransferCompletePath,
  hostTransfersPath,
} from "@opensteer/control-plane-protocol";
import { beforeEach, expect, it, vi } from "vitest";
import {
  bearer,
  completionRequest,
  publishConnectRoute,
  sourceArchive,
  testHost,
} from "../main-computer/main-computer.test-support.js";
import { agreementFor } from "./before-you-start.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import {
  cloudComputerActionPortalPath,
  cloudComputerAgreePortalPath,
  cloudComputerPortalPath,
} from "./portal-pages.js";

vi.mock("@opensteer/access/host", async (original) => ({
  ...(await original<typeof import("@opensteer/access/host")>()),
  createPublicHttpsFetch: () => async () => Response.json({ ok: true }),
}));

const preview = {
  from: "2026-01-01",
  freeUntil: "2099-01-01",
  extraUsdADay: 5,
  contact: "help@example.test",
};
const machineRef = (id: string, generation: number) =>
  GoogleComputeServerRefSchema.parse(`os-${id.replace("_", "-")}-${generation}/14`);

integration("closed arrivals hide return action on a left given Cloud Computer", () => {
  const f = cloudComputerFixture({
    preview,
    arrivalsFrom: new Date(preview.from),
    sales: "closed",
    snapshotCapacity: 2,
    personalLinux: true,
    ownBrowser: true,
    workspaces: {
      checkPersonalLinuxCapacity: async () => true,
      setupPersonalLinux: async () => true,
      arrivePersonalLinux: async () => true,
      change: async () => {},
      views: async () => new Map(),
      wake: async () => {},
      verifyPermit: async () => true,
      setAccountStopped: async () => {},
    },
  });
  const able = { ...f.config.release, ownBrowser: true as const };

  beforeEach(() => {
    Object.assign(f.config, {
      ownBrowser: true,
      preview: { ...preview, ownBrowser: true },
      release: able,
      serverType: "e2-standard-2",
    });
  });

  it("omits canReturn and the portal Resume button while arrivals are closed, then shows both when opened", async () => {
    const person = await f.createAccount();
    const gift = await runCloudComputerOperator(f.cloud, ["give", person.id]);
    const id = CloudComputerIdSchema.parse((gift as { id: string }).id);
    const desired = (await f.getDesired(id, "google"))!;
    await f.report(desired, {
      phase: "provisioning",
      observedIdentity: null,
      providerServerId: null,
      providerServerRef: machineRef(id, desired.generation),
      ipv4: null,
    });
    const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(desired)).json());
    await f.complete(desired);
    await f.report(desired, {
      phase: "ready",
      providerServerId: null,
      providerServerRef: machineRef(id, desired.generation),
      bootDiskRef: GoogleComputeDiskRefSchema.parse(
        `os-${id.replace("_", "-")}-${desired.generation}/19`,
      ),
      ipv4: null,
    });
    const home = f.fakeHome({ hostname: desired.hostname, boot });
    expect(await home.claim()).toBe(true);
    const { deploymentId } = await f.directory.authenticateHostCredential(
      bearer(home.state.hostCredential!),
    );
    const session = await (await f.auth.$context).internalAdapter.createSession(person.id);
    const { token } = await f.portalSessions.signIn({
      accountId: person.id,
      accountSessionId: session.id,
    });
    const cookie = `__Host-opensteer.portal=${encodeURIComponent(token)}`;
    const page = (url: string, fields?: Record<string, string>) =>
      f.app.inject({
        url,
        method: fields ? "POST" : "GET",
        headers: {
          host: f.portalOrigin.host,
          origin: f.portalOrigin.origin,
          cookie,
          ...(fields ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(fields ? { payload: new URLSearchParams(fields).toString() } : {}),
      });
    expect(
      (await page(cloudComputerAgreePortalPath, { version: agreementFor(false, true).version }))
        .statusCode,
    ).toBe(303);

    await publishConnectRoute(f.database, deploymentId);
    const begun = await f.http({
      method: "POST",
      url: hostTransfersPath,
      headers: { authorization: bearer(home.state.hostCredential!) },
      payload: {
        deploymentId,
        hostInstanceId: home.authority.document.hostInstanceId,
        epoch: 1,
        target: { kind: "device", deviceId: "mac-1", name: "My Mac" },
        archive: "source",
      },
    });
    expect(begun.statusCode, begun.body).toBe(200);
    const { transferId } = begun.json() as { transferId: string };
    expect(
      (
        await f.http({
          method: "POST",
          url: hostTransferArchivePath(transferId),
          headers: { authorization: bearer(home.state.hostCredential!) },
          payload: sourceArchive(1),
        })
      ).statusCode,
    ).toBe(200);
    const claimed = await f.requestAs(person, "POST", accountTransferClaimPath(transferId), {
      claimantKey: randomBytes(32).toString("base64url"),
      archive: "source",
      deviceId: "mac-1",
    });
    expect(claimed.statusCode, claimed.body).toBe(200);
    const done = await f.http({
      method: "POST",
      url: hostTransferCompletePath(transferId),
      payload: completionRequest(claimed.json(), testHost(deploymentId), { issuedAt: f.now }),
    });
    expect(done.statusCode, done.body).toBe(200);

    const closedViews = await f.cloud.listForAccount(person.id);
    expect(closedViews[0]).toMatchObject({ id, left: true, status: "suspended" });
    expect(closedViews[0]).not.toHaveProperty("canReturn");
    expect((await page(cloudComputerPortalPath)).body).not.toContain(
      cloudComputerActionPortalPath("resume"),
    );

    await runCloudComputerOperator(f.cloud, ["arrivals", person.id, "on"]);
    const openViews = await f.cloud.listForAccount(person.id);
    expect(openViews[0]).toMatchObject({ id, left: true, canReturn: true });
    expect((await page(cloudComputerPortalPath)).body).toContain(
      cloudComputerActionPortalPath("resume"),
    );
  });
});
