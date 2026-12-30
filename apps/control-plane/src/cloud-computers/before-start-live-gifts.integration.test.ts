import {
  CloudComputerIdSchema,
  CloudComputerSnapshotBootSchema,
  GoogleComputeDiskRefSchema,
  GoogleComputeServerRefSchema,
} from "@opensteer/control-plane-protocol";
import { beforeEach, expect, it, vi } from "vitest";
import { bearer } from "../main-computer/main-computer.test-support.js";
import { agreementFor } from "./before-you-start.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import { cloudComputerAgreePortalPath, cloudComputerPortalPath } from "./portal-pages.js";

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

integration(
  "beforeStart counts only live gifts while entry checks still hold unagreed ones",
  () => {
    const f = cloudComputerFixture({
      preview,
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

    async function portalFor(accountId: Awaited<ReturnType<typeof f.createAccount>>["id"]) {
      const session = await (await f.auth.$context).internalAdapter.createSession(accountId);
      const { token } = await f.portalSessions.signIn({
        accountId,
        accountSessionId: session.id,
      });
      const cookie = `__Host-opensteer.portal=${encodeURIComponent(token)}`;
      return (url: string) =>
        f.app.inject({
          url,
          method: "GET",
          headers: { host: f.portalOrigin.host, origin: f.portalOrigin.origin, cookie },
        });
    }

    async function claimedGift() {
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
      return { person, id, deploymentId };
    }

    it("shows stopped status and file deadline for a taken-back unagreed gift while keeping entry closed", async () => {
      const { person, id, deploymentId } = await claimedGift();
      await runCloudComputerOperator(f.cloud, ["take-back", id]);

      expect(await f.cloud.beforeStart(person.id)).toBeNull();
      await expect(f.cloud.requireAgreed(person.id, deploymentId)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await f.cloud.heldDeployment(person.id)).toBe(deploymentId);

      const get = await portalFor(person.id);
      const cloudPage = await get(cloudComputerPortalPath);
      expect(cloudPage.statusCode).toBe(200);
      expect(cloudPage.body).toContain("Opensteer ended this Cloud Computer.");
      const view = await f.cloud.show(id, person.id);
      expect(view.lapseDeletesAt).toBeTruthy();
      const deletesDate = new Date(view.lapseDeletesAt!).toLocaleDateString("en-US", {
        dateStyle: "long",
        timeZone: "UTC",
      });
      expect(cloudPage.body).toContain(deletesDate);

      const agreePage = await get(cloudComputerAgreePortalPath);
      expect(agreePage.statusCode).toBe(303);
      expect(agreePage.headers.location).toBe("/");
    });

    it("does not redirect a taken-back v1-agreed gift to /cloud-computer/agree after includedAi turns on", async () => {
      const person = await f.createAccount();
      const gift = await runCloudComputerOperator(f.cloud, ["give", person.id]);
      const id = CloudComputerIdSchema.parse((gift as { id: string }).id);
      await f.cloud.browserOnly.agree(person.id, agreementFor(false, true).version, f.now);

      Object.assign(f.config, { preview: { ...preview, ownBrowser: true, includedAi: true } });
      await runCloudComputerOperator(f.cloud, ["take-back", id]);

      expect(await f.cloud.beforeStart(person.id)).toBeNull();
      const get = await portalFor(person.id);
      const cloudPage = await get(cloudComputerPortalPath);
      expect(cloudPage.statusCode).toBe(200);
    });

    it("shows operator suspension instead of /cloud-computer/agree while keeping entry closed", async () => {
      const { person, id, deploymentId } = await claimedGift();
      await f.cloud.mutate(id, "operator-suspend", undefined, "Hold for review.");

      expect(await f.cloud.beforeStart(person.id)).toBeNull();
      await expect(f.cloud.requireAgreed(person.id, deploymentId)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await f.cloud.heldDeployment(person.id)).toBe(deploymentId);

      const get = await portalFor(person.id);
      const cloudPage = await get(cloudComputerPortalPath);
      expect(cloudPage.statusCode).toBe(200);
      expect(cloudPage.body).toContain("Hold for review.");

      // Lifting the operator suspension restores the agreement gate on the portal.
      await f.cloud.mutate(id, "operator-unsuspend");
      expect(await f.cloud.beforeStart(person.id)).toMatchObject({ id, agreedTo: null });
      const afterLift = await get(cloudComputerPortalPath);
      expect(afterLift.statusCode).toBe(303);
      expect(afterLift.headers.location).toBe(cloudComputerAgreePortalPath);
    });
  },
);
