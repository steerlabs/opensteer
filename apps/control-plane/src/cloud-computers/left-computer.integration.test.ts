import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  accountCloudComputerPath,
  accountDeploymentAbandonPath,
  accountTransferClaimPath,
  accountTransferPath,
  cloudComputerDeleteConfirmation,
  cloudComputerTransferClaimPath,
  cloudComputerTransferNotHoldingPath,
  cloudComputerTransferStatusPath,
  hostLeasePath,
  hostOffersCloudComputerHeader,
  hostTransferArchivePath,
  hostTransferCompletePath,
  hostTransfersPath,
  type CloudComputerDesired,
  type CloudComputerId,
} from "@opensteer/control-plane-protocol";
import {
  opensteerAccountNativeOAuthClients,
  opensteerDesktopOAuthClientId,
  type DeploymentId,
} from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { accountOpensteerSlots } from "../account/account-deployment-capacity.js";
import { ControlPlaneStore } from "../database/store.js";
import {
  bearer,
  completionRequest,
  endLease,
  insertMacDeployment,
  publishConnectRoute,
  sourceArchive,
  testHost,
  type TestHost,
} from "../main-computer/main-computer.test-support.js";
import { readyTransferMilliseconds } from "../main-computer/transfers.js";
import { recordBrowserGrant } from "./cloud-browser-grant.js";
import type { ControllerRequest } from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { CloudComputerStore } from "./store.js";

const day = 24 * 60 * 60_000;

// Backups of the whole disk, and the earlier ones that go to a repository.
for (const snapshotCapacity of [3, undefined])
  integration(`a computer Opensteer leaves (${snapshotCapacity ? "disk" : "repository"})`, () => {
    const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
      if (call.path === "/exit") return { exit: call.body.exit, version: 1 };
      if (call.path === "/end") return { ended: true };
      if (call.path === "/close") return { closed: true, ms: 0 };
      return { url: "https://r.h.browsers.example/source/slot-1/?door=fixture" };
    });
    const f = cloudComputerFixture({
      ...(snapshotCapacity ? { snapshotCapacity } : {}),
      workspaces: {
        views: async () => new Map(),
        change: async () => {},
        browserController: controller,
      },
    });
    const { cloud, database, stripe } = f;
    type Person = Awaited<ReturnType<typeof f.createAccount>>;
    interface Home {
      readonly host: TestHost;
      readonly credential: string;
      readonly epoch: number;
    }

    const post = async (url: string, authorization: string, payload: unknown) => {
      const answer = await f.http({ method: "POST", url, headers: { authorization }, payload });
      expect(answer.statusCode, answer.body).toBe(200);
      return answer.json();
    };
    /** The main computer seals, writes its archive and offers it to `target`. */
    async function offer(home: Home, target: object): Promise<string> {
      await publishConnectRoute(database, home.host.deploymentId);
      const { deploymentId, hostInstanceId } = home.host;
      const begun = (await post(hostTransfersPath, bearer(home.credential), {
        deploymentId,
        hostInstanceId,
        epoch: home.epoch,
        target,
        archive: "source",
      })) as { transferId: string };
      const archive = sourceArchive(home.epoch);
      await post(hostTransferArchivePath(begun.transferId), bearer(home.credential), archive);
      return begun.transferId;
    }
    async function finish(
      transferId: string,
      claim: Parameters<typeof completionRequest>[0],
      host: TestHost,
    ): Promise<Home> {
      const done = (await f
        .http({
          method: "POST",
          url: hostTransferCompletePath(transferId),
          payload: completionRequest(claim, host, { issuedAt: f.now }),
        })
        .then((answer) => {
          expect(answer.statusCode, answer.body).toBe(200);
          return answer.json();
        })) as { deploymentCredential: string; epoch: number };
      return { host, credential: done.deploymentCredential, epoch: done.epoch };
    }
    async function moveToMac(
      person: Person,
      home: Home,
      underWay?: () => Promise<unknown>,
    ): Promise<Home> {
      const device = { kind: "device", deviceId: "device-mac", name: "Studio Mac" };
      const transferId = await offer(home, device);
      const claimed = await f.requestAs(person, "POST", accountTransferClaimPath(transferId), {
        claimantKey: randomBytes(32).toString("base64url"),
        archive: "source",
        deviceId: device.deviceId,
      });
      expect(claimed.statusCode, claimed.body).toBe(200);
      await underWay?.();
      return finish(transferId, claimed.json(), testHost(home.host.deploymentId));
    }
    /** Boots the computer's next Home, which takes the person's Opensteer from `home`. */
    async function moveOnto(id: CloudComputerId, home: Home): Promise<Home> {
      expect(await cloud.lease(f.lease, true)).toBe(true);
      const computer = (await f.getDesired(id, "google"))!;
      const reported = await f.report(computer, {
        phase: "provisioning",
        observedIdentity: null,
        ...machine(computer),
      });
      expect(reported.json()).toEqual({ recorded: true });
      const boot = (await f.boot(computer)).json();
      expect(boot.adoptsDeploymentId).toBe(home.host.deploymentId);
      const { clientId, clientSecret } = boot.managedHome.oidc;
      const transferId = await offer(home, { kind: "cloud-computer", computerId: id });
      const { claim } = (await post(
        cloudComputerTransferClaimPath(id),
        "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        { archive: "source" },
      )) as { claim: Parameters<typeof completionRequest>[0] };
      return finish(
        transferId,
        claim,
        testHost(home.host.deploymentId, `https://${computer.hostname}`),
      );
    }
    const machine = (computer: CloudComputerDesired) =>
      snapshotCapacity
        ? {
            providerServerId: null,
            providerServerRef:
              `os-${computer.id.replace("_", "-")}-${computer.generation}/7` as never,
          }
        : { providerServerId: computer.generation * 10 };

    async function pay(person: Person) {
      const order = f.purchase(person.id);
      const sent = await f.requestAs(person, "POST", accountCloudComputerCheckoutPath, {
        requestId: order.requestId,
      });
      expect(sent.statusCode, sent.body).toBe(200);
      const paid = await f.webhook("checkout.session.completed", order.session);
      expect(paid.statusCode, paid.body).toBe(200);
      return order;
    }
    const row = (id: CloudComputerId) =>
      database
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const browser = (id: CloudComputerId) =>
      database
        .selectFrom("cloudComputerBrowsers")
        .select(["browser", "state", "allocation"])
        .where("computerId", "=", id)
        .execute();
    const open = (deploymentId: DeploymentId, deviceSessionId: string) =>
      cloud.browsers.open(deploymentId, {
        deviceSessionId,
        grantId: null,
        signedInAt: f.now.toISOString(),
        expiresAt: new Date(+f.now + 60 * day).toISOString(),
      });
    /** A person whose Opensteer moved from their Mac to a Cloud Computer, and used it there. */
    async function settle(given = false) {
      controller.mockClear();
      stripe.cancel.mockClear();
      const person = await f.createAccount();
      const { host, credential } = await insertMacDeployment(database, person.id);
      const order = given ? undefined : await pay(person);
      if (given) await cloud.give(person.id, { forTheirOpensteer: true });
      const { id } = (await cloud.listForAccount(person.id))[0]!;
      // These tests are of computers from when a hosted browser came with each.
      if (!given)
        await database
          .updateTable("cloudComputers")
          .set({ noHostedBrowser: false })
          .where("id", "=", id)
          .execute();
      const home = await moveOnto(id, { host, credential, epoch: 1 });
      const { deploymentId } = host;
      await cloud.fleetEgress.import({
        endpointId: randomUUID(),
        country: "US",
        username: "user",
        password: "password",
        requiresCleartextAuth: false,
      });
      const deviceSessionId = randomUUID();
      expect(await open(deploymentId, deviceSessionId)).toHaveProperty("url");
      // Stands for the Linux computer, which the workspace provider keeps by this computer's id.
      await database
        .updateTable("cloudComputers")
        .set({ workspaceAllocated: true })
        .where("id", "=", id)
        .execute();
      return { person, order: order!, id, home, deploymentId, deviceSessionId };
    }

    it("is turned off and kept with its browser, and nobody pays for it", async () => {
      const { person, order, id, home, deploymentId, deviceSessionId } = await settle();
      const before = await row(id);
      const [own] = await browser(id);
      f.kickBilling.mockClear();
      const mac = await moveToMac(person, home);
      expect(mac.epoch).toBe(3);
      expect(f.kickBilling).toHaveBeenCalled();

      const kept = +f.now + 30 * day;
      const view = () => cloud.show(id, person.id);
      expect(await view()).toMatchObject({
        status: "suspended",
        reason: "Opensteer moved to another computer.",
        left: true,
        canResubscribe: true,
        lapseDeletesAt: new Date(kept).toISOString(),
      });
      expect(await view()).not.toHaveProperty("deploymentId");
      const left = await row(id);
      expect(left).toMatchObject({
        state: "suspended",
        billingStatus: "canceled",
        deletionRequestedAt: null,
        workspaceAllocated: true,
        providerServerId: before.providerServerId,
        providerServerRef: before.providerServerRef,
      });
      // Its Home can no longer sign anybody in.
      expect(left.oidcClientId).toBeNull();
      expect(
        await database
          .selectFrom("oauthClients")
          .select("clientId")
          .where("clientId", "=", before.oidcClientId!)
          .execute(),
      ).toEqual([]);
      // The provisioner turns the machine off. It is told to erase nothing.
      const off = (await f.getDesired(id, "google"))!;
      expect(off).toMatchObject({ state: "suspended", generation: before.generation });
      const report = { phase: "suspended", observedIdentity: null, ...machine(off) } as const;
      expect((await f.report(off, report)).json()).toEqual({ recorded: true });

      // The browser is closed to everybody and stays where it is.
      expect(await cloud.browsers.placement(deploymentId)).toBeNull();
      expect(await open(deploymentId, deviceSessionId)).toEqual({ closed: true });
      f.now = new Date(+f.now + day);
      await cloud.browsers.drain();
      expect(controller.mock.calls.map(([call]) => call.path)).toContain("/end");
      expect(controller.mock.calls.map(([call]) => call.path)).not.toContain("/close");
      expect(await browser(id)).toEqual([own]);

      // The subscription ends, though Stripe fails once, and is not read back as active.
      stripe.cancel.mockRejectedValueOnce(new Error("Stripe is down"));
      const errors = vi.fn();
      await cloud.reconcileBilling(errors);
      expect(errors).toHaveBeenCalled();
      expect(await view()).toMatchObject({ left: true, status: "suspended" });
      await cloud.reconcileBilling(vi.fn());
      expect(f.subscriptions.get(order.subscription)?.status).toBe("canceled");
      await cloud.reconcileBilling(vi.fn());
      expect(stripe.cancel).toHaveBeenCalledTimes(2);
      expect(stripe.deleteIdleCustomer).not.toHaveBeenCalled();
      // It is no second Opensteer.
      expect(
        await database.transaction().execute((tx) => accountOpensteerSlots(tx, person.id)),
      ).toBe(1);

      f.now = new Date(kept - 1000);
      await cloud.reconcileBilling(vi.fn());
      expect((await row(id)).deletionRequestedAt).toBeNull();
      f.now = new Date(kept);
      await cloud.reconcileBilling(vi.fn());
      expect(await row(id)).toMatchObject({
        state: "deleted",
        deletionRequestedAt: expect.any(Date),
      });
      expect((await browser(id))[0]).toMatchObject({ state: "closing" });
      expect(await view()).not.toHaveProperty("left");
      // The Opensteer that moved away is untouched.
      expect(
        await database
          .selectFrom("deployments")
          .select("epoch")
          .where("id", "=", deploymentId)
          .execute(),
      ).toEqual([{ epoch: 3 }]);
    });

    it("ends the previous subscription when the owner pays again before cancellation can retry", async () => {
      const { person, order, id, home } = await settle();
      await moveToMac(person, home);
      stripe.cancel.mockRejectedValueOnce(new Error("Stripe is down"));
      const errors = vi.fn();
      await cloud.reconcileBilling(errors);
      expect(errors).toHaveBeenCalled();
      expect(f.subscriptions.get(order.subscription)?.status).toBe("active");

      const renewal = await pay(person);
      expect((await row(id)).stripeSubscriptionId).toBe(renewal.subscription);
      expect(f.subscriptions.get(order.subscription)?.status).toBe("canceled");
      expect(f.subscriptions.get(renewal.subscription)?.status).toBe("active");
    });

    it("keeps the old subscription in reach if cancellation fails during the return payment", async () => {
      const { person, order, id, home } = await settle();
      await moveToMac(person, home);
      stripe.cancel.mockRejectedValueOnce(new Error("Stripe is down"));
      const renewal = await pay(person);
      expect((await row(id)).stripeSubscriptionId).toBe(order.subscription);
      expect((await cloud.checkoutStatus(person.id, renewal.requestId))?.status).toBe("open");

      await cloud.reconcileBilling(vi.fn());
      expect((await cloud.checkoutStatus(person.id, renewal.requestId))?.status).toBe("completed");
      expect((await row(id)).stripeSubscriptionId).toBe(renewal.subscription);
      expect(f.subscriptions.get(order.subscription)?.status).toBe("canceled");
      expect(f.subscriptions.get(renewal.subscription)?.status).toBe("active");
    });

    it("takes Opensteer back when its owner pays again, with the same browser", async () => {
      const { person, id, home, deploymentId } = await settle();
      const before = await row(id);
      const [own] = await browser(id);
      const mac = await moveToMac(person, home);
      f.now = new Date(+f.now + 20 * day);
      await cloud.reconcileBilling(vi.fn());
      const targets = (await cloud.listBackupTargets()).length;

      const renewal = await pay(person);
      const returned = await row(id);
      expect(returned).toMatchObject({
        state: "active",
        billingStatus: "active",
        billingLapsedAt: null,
        leftAt: null,
        stripeSubscriptionId: renewal.subscription,
        generation: before.generation + 1,
        adoptDeploymentId: deploymentId,
        // A new Home, on this computer: its address, its Linux and its browser are the same.
        hostname: before.hostname,
        workspaceAllocated: true,
        providerServerId: null,
        providerServerRef: null,
        previousProviderServerId: before.providerServerId,
        previousProviderServerRef: before.providerServerRef,
        bootCompletedAt: null,
        sealedHostCredential: null,
      });
      expect(await cloud.show(id, person.id)).toMatchObject({
        status: "preparing",
        adoptsDeploymentId: deploymentId,
      });
      expect(await browser(id)).toEqual([own]);
      if (!snapshotCapacity) {
        // The last Home's repository is erased and rotated. The next Home gets an unused one.
        const all = await cloud.listBackupTargets();
        expect(all).toHaveLength(targets);
        expect(all.filter((target) => target.computerId === id)).toHaveLength(1);
        expect(all.filter((target) => target.purgeComputerId === id)).toMatchObject([
          { needsRotation: true, computerId: null },
        ]);
      }

      const again = await moveOnto(id, mac);
      expect(again.epoch).toBe(4);
      expect(await cloud.show(id, person.id)).toMatchObject({ status: "preparing" });
      await f.heard(deploymentId);
      expect(await cloud.show(id, person.id)).toMatchObject({ status: "ready", deploymentId });
      expect(await cloud.browsers.placement(deploymentId)).toEqual({ browserId: own!.browser });
      expect(await open(deploymentId, randomUUID())).toHaveProperty("url");
      expect(controller.mock.calls.map(([call]) => call.path)).not.toContain("/close");
      await cloud.reconcileBilling(vi.fn());
      expect(f.subscriptions.get(renewal.subscription)?.status).toBe("active");
    });

    it.runIf(snapshotCapacity)(
      "a given one waits the same way, and giving it again brings it back",
      async () => {
        const { person, id, home, deploymentId } = await settle(true);
        const before = await row(id);
        const [own] = await browser(id);
        const mac = await moveToMac(person, home);
        const end = (await cloud.browserOnly.computerEndsAt(person.id))!;
        const kept = new Date(end.setUTCHours(24, 0, 0, 0) + 30 * day).toISOString();
        f.now = new Date(+f.now + 20 * day);
        const errors = vi.fn();
        await cloud.reconcileBilling(errors);
        expect(errors).not.toHaveBeenCalled();
        const left = await cloud.show(id, person.id);
        expect(left).toMatchObject({ given: true, left: true, lapseDeletesAt: kept });
        expect(left).not.toHaveProperty("canResubscribe");

        await expect(cloud.give(person.id)).rejects.toMatchObject({ code: "conflict" });
        expect(await cloud.give(person.id, { forTheirOpensteer: true })).toEqual({
          id,
          given: true,
        });
        expect(await row(id)).toMatchObject({
          state: "active",
          billingStatus: "active",
          billingLapsedAt: null,
          leftAt: null,
          generation: before.generation + 1,
          adoptDeploymentId: deploymentId,
          hostname: before.hostname,
          workspaceAllocated: true,
          previousProviderServerRef: before.providerServerRef,
        });
        expect((await moveOnto(id, mac)).epoch).toBe(4);
        await f.heard(deploymentId);
        expect(await cloud.show(id, person.id)).toMatchObject({ status: "ready", deploymentId });
        expect(await cloud.browsers.placement(deploymentId)).toEqual({ browserId: own!.browser });
        expect(controller.mock.calls.map(([call]) => call.path)).not.toContain("/close");
        expect(stripe.cancel).not.toHaveBeenCalled();
      },
    );

    for (const move of ["early", "late", "twice", "never"] as const)
      it.runIf(snapshotCapacity)(
        `keeps a gift for thirty full days after free use ends (move: ${move})`,
        async () => {
          const { person, id, home } = await settle(true);
          const end = new Date(+f.now + 48 * day);
          end.setUTCHours(18, 0, 0, 0);
          await database
            .updateTable("admissions")
            .set({ endsAt: end })
            .where("what", "=", "computer")
            .where("accountId", "=", person.id)
            .execute();
          const lastDayOver = new Date(end).setUTCHours(24, 0, 0, 0);
          const watch = new CloudComputerStore(database, {
            ...f.cloudOptions,
            deletesLapsed: false,
          });
          const due = async () =>
            (await watch.watch(90 * day)).filter(
              (finding) => finding.event === "account.cloud_computer.deletion_due",
            );
          const pass = () =>
            cloud.reconcileBilling((error) => {
              throw error;
            });
          if (move === "early" || move === "twice") {
            const mac = await moveToMac(person, home);
            if (move === "twice") {
              f.now = new Date(+f.now + day);
              await cloud.mutate(id, "resume", person.id);
              const back = await moveOnto(id, mac);
              f.now = new Date(+f.now + day);
              await moveToMac(person, back);
            }
            f.now = new Date(lastDayOver - day);
            expect.soft(await due()).toEqual([]);
            expect.soft(await cloud.show(id, person.id)).toMatchObject({
              lapseDeletesAt: new Date(lastDayOver + 30 * day).toISOString(),
            });
          }
          f.now = new Date(lastDayOver);
          if (move === "late") {
            f.now = new Date(lastDayOver + 2 * day);
            await moveToMac(person, home);
          }
          const stoppedAt = f.now;
          await cloud.takeBack(id);
          const deadline = +stoppedAt + 30 * day;
          f.now = new Date(deadline - 1);
          await cloud.takeBack(id);
          expect.soft(await row(id)).toMatchObject({ takenBackAt: stoppedAt });
          expect.soft(await cloud.show(id, person.id)).toMatchObject({
            lapseDeletesAt: new Date(deadline).toISOString(),
          });
          expect.soft(await due()).toEqual([]);
          await pass();
          expect((await row(id)).deletionRequestedAt).toBeNull();
          f.now = new Date(deadline);
          expect(await due()).toMatchObject([{ computerId: id, minutes: 0 }]);
          f.now = new Date(deadline + 61_000);
          expect(await due()).toMatchObject([{ computerId: id, minutes: 1 }]);
          await pass();
          expect((await row(id)).deletionRequestedAt).toEqual(f.now);
        },
      );

    it.runIf(snapshotCapacity)(
      "a given one comes back when its person resumes it, with every browser profile",
      async () => {
        const { person, id, home, deploymentId } = await settle(true);
        await cloud.browsers.setLimit(id, 2);
        await cloud.browsers.make(deploymentId, { key: randomUUID(), name: "Work" });
        const further = (await browser(id)).find(({ state }) => state === "first")!.browser;
        const opens = async (browserId: string) =>
          cloud.browsers.open(
            deploymentId,
            {
              deviceSessionId: randomUUID(),
              grantId: null,
              signedInAt: f.now.toISOString(),
              expiresAt: new Date(+f.now + 60 * day).toISOString(),
            },
            browserId,
          );
        expect(await opens(further)).toHaveProperty("url");
        const before = await row(id);
        const profiles = await browser(id);
        expect(profiles).toHaveLength(2);
        const resume = (as: Person) =>
          f.requestAs(as, "POST", `${accountCloudComputerPath(id)}/resume`);

        const mac = await moveToMac(person, home);
        expect(await cloud.show(id, person.id)).toMatchObject({ left: true, canReturn: true });
        expect(await browser(id)).toEqual(profiles);
        // Nobody else, and not while an operator holds it.
        expect((await resume(await f.createAccount())).statusCode).toBe(404);
        await cloud.mutate(id, "operator-suspend", undefined, "Ask us first.");
        expect(await cloud.show(id, person.id)).not.toHaveProperty("canReturn");
        await resume(person);
        expect(await row(id)).toMatchObject({ state: "suspended", billingStatus: "canceled" });
        await cloud.mutate(id, "operator-unsuspend");

        f.now = new Date(+f.now + 20 * day);
        const answers = await Promise.all([resume(person), resume(person)]);
        for (const answer of answers) {
          expect(answer.statusCode, answer.body).toBe(200);
          expect(answer.json()).toMatchObject({
            id,
            given: true,
            status: "preparing",
            adoptsDeploymentId: deploymentId,
          });
        }
        expect(await row(id)).toMatchObject({
          state: "active",
          billingStatus: "active",
          billingLapsedAt: null,
          leftAt: null,
          generation: before.generation + 1,
          hostname: before.hostname,
          workspaceAllocated: true,
        });
        expect((await moveOnto(id, mac)).epoch).toBe(4);
        await f.heard(deploymentId);
        const back = await cloud.show(id, person.id);
        expect(back).toMatchObject({ status: "ready", deploymentId });
        expect(back).not.toHaveProperty("canReturn");
        expect(await browser(id)).toEqual(profiles);
        for (const { browser: profile } of profiles)
          expect(await opens(profile)).toHaveProperty("url");
        expect(controller.mock.calls.map(([call]) => call.path)).not.toContain("/close");
        expect(stripe.cancel).not.toHaveBeenCalled();
      },
    );

    for (const when of ["after Opensteer left", "while Opensteer is leaving"] as const)
      it.runIf(snapshotCapacity)(
        `a given one that is taken back ${when} is not its person's to resume, until given again`,
        async () => {
          const { person, id, home, deploymentId } = await settle(true);
          const before = await row(id);
          const leaving = when === "while Opensteer is leaving";
          const takeBack = () => cloud.takeBack(id);
          await moveToMac(person, home, leaving ? takeBack : undefined);
          if (!leaving) await takeBack();
          const view = await cloud.show(id, person.id);
          expect(view).toMatchObject({
            status: "suspended",
            reason: "Opensteer ended this Cloud Computer.",
          });
          expect(view).not.toHaveProperty("canReturn");
          await f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`);
          expect(await row(id)).toMatchObject({
            state: "suspended",
            billingStatus: "canceled",
            generation: before.generation,
          });

          await cloud.give(person.id, { forTheirOpensteer: true });
          expect(await row(id)).toMatchObject({
            state: "active",
            takenBackAt: null,
            leftAt: null,
            generation: before.generation + 1,
            adoptDeploymentId: deploymentId,
          });
        },
      );

    it.runIf(snapshotCapacity)(
      "says that a given one is taken back only when it is, also while its person resumes it",
      async () => {
        const { person, id, home } = await settle(true);
        await moveToMac(person, home);
        const [taken] = await Promise.allSettled([
          cloud.takeBack(id),
          f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`),
        ]);
        const { state, takenBackAt } = await row(id);
        expect({ state, ended: takenBackAt !== null }).toEqual(
          taken.status === "fulfilled"
            ? { state: "suspended", ended: true }
            : { state: "active", ended: false },
        );
      },
    );

    it("keeps the sign-ins of its owner's apps for when Opensteer comes back", async () => {
      const { person, id, home, deploymentId } = await settle();
      const store = new ControlPlaneStore(database, f.publicOrigin, {
        portalOrigin: f.portalOrigin,
      });
      await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
      /** An app of the person that signed in here: its own grant, and the family that renews it. */
      const app = async () => {
        const nativeGrant = {
          clientId: opensteerDesktopOAuthClientId,
          authorizationCodeId: randomUUID(),
        };
        await database
          .insertInto("oauthRefreshToken")
          .values({
            ...nativeGrant,
            id: randomUUID(),
            token: randomUUID(),
            userId: person.id,
            sessionId: null,
            referenceId: null,
            scopes: JSON.stringify(["deployments:read"]),
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 600_000),
            authTime: new Date(),
          })
          .execute();
        const grantId = "ahs_" + randomUUID();
        await recordBrowserGrant(database, person.id, deploymentId, grantId, {
          kind: "bearer",
          sessionId: null,
          nativeGrant,
        });
        const deviceSessionId = randomUUID();
        const signedInAt = f.now.toISOString();
        const expiresAt = new Date(+f.now + 60 * day).toISOString();
        const input = { deviceSessionId, grantId, signedInAt, expiresAt };
        return {
          ...nativeGrant,
          open: () => cloud.browsers.open(deploymentId, input),
        };
      };
      const [phone, lost] = [await app(), await app()];
      expect(await phone.open()).toHaveProperty("url");
      expect(await lost.open()).toHaveProperty("url");
      const mac = await moveToMac(person, home);
      // Signed out while Opensteer is away.
      await database
        .updateTable("oauthRefreshToken")
        .set({ revoked: new Date() })
        .where("authorizationCodeId", "=", lost.authorizationCodeId)
        .execute();
      await store.purgeExpiredRenewals();
      f.now = new Date(+f.now + day);
      await cloud.reconcileBilling(vi.fn());
      await pay(person);
      await moveOnto(id, mac);
      f.now = new Date(+f.now + 60_000);
      await cloud.browsers.drain();
      expect(await phone.open()).toHaveProperty("url");
      expect(await lost.open()).toEqual({ signedOut: true });
    });

    it("is not held up by a stranger's computer that only says it has this Opensteer", async () => {
      const { person, id, home, deploymentId } = await settle();
      const { id: stranger } = await f.buy();
      await database
        .updateTable("cloudComputers")
        .set({ deploymentId, bootCompletedAt: f.now, oidcClientId: "occ_" + randomUUID() })
        .where("id", "=", stranger)
        .execute();
      await moveToMac(person, home);
      expect(await row(id)).toMatchObject({ deploymentId: null, leftAt: expect.any(Date) });
      expect(await row(stranger)).toMatchObject({ deploymentId, leftAt: null });
    });

    it("can be deleted at once by its owner, and then never comes back", async () => {
      const { person, id, home } = await settle();
      await moveToMac(person, home);
      const deleted = await f.requestAs(person, "DELETE", accountCloudComputerPath(id), {
        confirmation: cloudComputerDeleteConfirmation(id),
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(await row(id)).toMatchObject({ state: "deleted", billingStatus: "canceled" });
      expect((await browser(id))[0]).toMatchObject({ state: "closing" });
      expect(stripe.cancel).toHaveBeenCalledOnce();
      expect(await cloud.show(id, person.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-deletion-pending",
      });
    });

    const lease = async (home: Home) => {
      const answer = await f.http({
        method: "POST",
        url: hostLeasePath,
        headers: {
          authorization: bearer(home.credential),
          [hostOffersCloudComputerHeader]: "1",
        },
        payload: {
          deploymentId: home.host.deploymentId,
          hostInstanceId: home.host.hostInstanceId,
          epoch: home.epoch,
          mainComputer: { kind: "mac", name: "Studio Mac" },
        },
      });
      expect(answer.statusCode, answer.body).toBe(200);
      return answer.json();
    };

    it.runIf(snapshotCapacity)(
      "keeps waiting with its browser after a cancelled return, reissue, and second switch",
      async () => {
        const { person, id, home, deploymentId } = await settle(true);
        const [own] = await browser(id);
        const mac = await moveToMac(person, home);
        expect(
          (await f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`)).statusCode,
        ).toBe(200);
        expect(await cloud.lease(f.lease, true)).toBe(true);
        const up = async () => {
          const computer = (await f.getDesired(id, "google"))!;
          await f.report(computer, {
            phase: "provisioning",
            observedIdentity: null,
            ...machine(computer),
          } as never);
          return { computer, boot: (await f.boot(computer)).json() };
        };
        const { boot } = await up();
        const { clientId, clientSecret } = boot.managedHome.oidc;
        const basic = "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
        const transferId = await offer(mac, { kind: "cloud-computer", computerId: id });
        await post(cloudComputerTransferClaimPath(id), basic, { archive: "source" });
        expect(
          (await f.requestAs(person, "DELETE", accountTransferPath(transferId))).statusCode,
        ).toBe(200);
        expect(
          await post(cloudComputerTransferNotHoldingPath(id), basic, {
            transferId,
            reason: "cancelled",
          }),
        ).toEqual({ recorded: true, waiting: true });
        expect(await row(id)).toMatchObject({
          adoptDeploymentId: deploymentId,
          claimError: null,
        });
        expect(await cloud.show(id, person.id)).toMatchObject({
          status: "waiting-for-opensteer",
          adoptsDeploymentId: deploymentId,
        });
        expect((await lease(mac)).waitingCloudComputer).toEqual({
          computerId: id,
          name: "Cloud Computer",
        });
        expect(await browser(id)).toEqual([own]);

        const resumed = await f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`);
        expect(resumed.statusCode).toBe(200);
        expect(await row(id)).toMatchObject({ adoptDeploymentId: deploymentId });

        await cloud.mutate(id, "reissue");
        const next = await up();
        expect(next.boot.adoptsDeploymentId).toBe(deploymentId);
        const stranger = testHost(undefined, `https://${next.computer.hostname}`);
        await expect(
          cloud.bootComplete(id, {
            hostname: next.computer.hostname,
            bootstrapToken: next.computer.bootstrapToken!,
            identity: {
              deploymentId: stranger.deploymentId,
              hostKeyFingerprint: stranger.fingerprint,
            },
          } as never),
        ).rejects.toThrow(/adopts an existing Opensteer|keeps a browser/u);
        expect(await browser(id)).toEqual([own]);

        const nextOidc = next.boot.managedHome.oidc;
        const nextBasic =
          "Basic " +
          Buffer.from(`${nextOidc.clientId}:${nextOidc.clientSecret}`).toString("base64");
        const secondTransferId = await offer(mac, { kind: "cloud-computer", computerId: id });
        const { claim } = (await post(cloudComputerTransferClaimPath(id), nextBasic, {
          archive: "source",
        })) as { claim: Parameters<typeof completionRequest>[0] };
        const back = await finish(
          secondTransferId,
          claim,
          testHost(deploymentId, `https://${next.computer.hostname}`),
        );
        expect(back.epoch).toBe(4);
        expect(await browser(id)).toEqual([own]);
        expect(await cloud.browsers.placement(deploymentId)).toEqual({ browserId: own!.browser });
        expect(await open(deploymentId, randomUUID())).toHaveProperty("url");
        expect(controller.mock.calls.map(([call]) => call.path)).not.toContain("/close");
      },
    );

    for (const outcome of ["timed-out", "claim-replaced", "completed-elsewhere"] as const)
      it.runIf(snapshotCapacity)(
        `keeps waiting with its browser when a return transfer ends as ${outcome}`,
        async () => {
          const { person, id, home, deploymentId } = await settle(true);
          const [own] = await browser(id);
          const mac = await moveToMac(person, home);
          expect(
            (await f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`))
              .statusCode,
          ).toBe(200);
          expect(await cloud.lease(f.lease, true)).toBe(true);
          const up = async () => {
            const computer = (await f.getDesired(id, "google"))!;
            await f.report(computer, {
              phase: "provisioning",
              observedIdentity: null,
              ...machine(computer),
            } as never);
            return { computer, boot: (await f.boot(computer)).json() };
          };
          const { boot } = await up();
          const { clientId, clientSecret } = boot.managedHome.oidc;
          const basic = "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
          const transferId = await offer(mac, { kind: "cloud-computer", computerId: id });
          const { claim } = (await post(cloudComputerTransferClaimPath(id), basic, {
            archive: "source",
          })) as { claim: Parameters<typeof completionRequest>[0] };
          const tokenSha256 = createHash("sha256")
            .update(claim.completionToken)
            .digest("base64url");

          if (outcome === "timed-out") {
            f.now = new Date(+f.now + readyTransferMilliseconds + 1_000);
            await f.transfers.sweep();
            expect(
              await post(cloudComputerTransferStatusPath(id), basic, {
                transferId,
                completionTokenSha256: tokenSha256,
              }),
            ).toEqual({ status: "cancelled" });
            expect(
              await post(cloudComputerTransferNotHoldingPath(id), basic, {
                transferId,
                reason: "cancelled",
              }),
            ).toEqual({ recorded: true, waiting: true });
          } else {
            await database
              .updateTable("deploymentTransfers")
              .set({
                claimantHash: createHash("sha256").update("another claimer").digest("base64url"),
                completionTokenHash: createHash("sha256")
                  .update("another token")
                  .digest("base64url"),
                replacedCompletionTokenHashes: [tokenSha256],
                ...(outcome === "completed-elsewhere"
                  ? {
                      state: "completed",
                      completedAt: f.now,
                      completedHostInstanceId: testHost(deploymentId).hostInstanceId,
                      sealedArchive: null,
                    }
                  : {}),
              })
              .where("id", "=", transferId)
              .execute();
            expect(
              await post(cloudComputerTransferStatusPath(id), basic, {
                transferId,
                completionTokenSha256: tokenSha256,
              }),
            ).toEqual({ status: outcome });
            expect(
              await post(cloudComputerTransferNotHoldingPath(id), basic, {
                transferId,
                reason: outcome,
              }),
            ).toEqual({ recorded: true, waiting: true });
          }

          expect(await row(id)).toMatchObject({
            adoptDeploymentId: deploymentId,
            claimError: null,
          });
          expect(await cloud.show(id, person.id)).toMatchObject({
            status: "waiting-for-opensteer",
            adoptsDeploymentId: deploymentId,
          });
          expect(await browser(id)).toEqual([own]);

          await cloud.mutate(id, "reissue");
          expect(await cloud.lease(f.lease, true)).toBe(true);
          const next = await up();
          expect(next.boot.adoptsDeploymentId).toBe(deploymentId);
          if (outcome === "claim-replaced") {
            expect(
              (await f.requestAs(person, "DELETE", accountTransferPath(transferId))).statusCode,
            ).toBe(200);
          }
          expect((await lease(mac)).waitingCloudComputer).toEqual({
            computerId: id,
            name: "Cloud Computer",
          });
          const nextOidc = next.boot.managedHome.oidc;
          const nextBasic =
            "Basic " +
            Buffer.from(`${nextOidc.clientId}:${nextOidc.clientSecret}`).toString("base64");
          const secondTransferId = await offer(mac, { kind: "cloud-computer", computerId: id });
          const { claim: secondClaim } = (await post(
            cloudComputerTransferClaimPath(id),
            nextBasic,
            { archive: "source" },
          )) as { claim: Parameters<typeof completionRequest>[0] };
          const back = await finish(
            secondTransferId,
            secondClaim,
            testHost(deploymentId, `https://${next.computer.hostname}`),
          );
          expect(back.epoch).toBe(4);
          expect(await browser(id)).toEqual([own]);
          expect(await cloud.browsers.placement(deploymentId)).toEqual({
            browserId: own!.browser,
          });
          expect(await open(deploymentId, randomUUID())).toHaveProperty("url");
          expect(controller.mock.calls.map(([call]) => call.path)).not.toContain("/close");
        },
      );

    it.runIf(snapshotCapacity)(
      "refuses a different Opensteer at boot while the kept browser's Opensteer still belongs to the account",
      async () => {
        const { person, id, home } = await settle(true);
        const [own] = await browser(id);
        await moveToMac(person, home);
        expect(
          (await f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`)).statusCode,
        ).toBe(200);
        expect(await cloud.lease(f.lease, true)).toBe(true);
        await database
          .updateTable("cloudComputers")
          .set({ adoptDeploymentId: null })
          .where("id", "=", id)
          .execute();
        const desired = (await f.getDesired(id, "google"))!;
        await f.report(desired, {
          phase: "provisioning",
          observedIdentity: null,
          ...machine(desired),
        } as never);
        expect((await f.boot(desired)).statusCode).toBe(200);
        const stranger = testHost(undefined, `https://${desired.hostname}`);
        await expect(
          cloud.bootComplete(id, {
            hostname: desired.hostname,
            bootstrapToken: desired.bootstrapToken!,
            identity: {
              deploymentId: stranger.deploymentId,
              hostKeyFingerprint: stranger.fingerprint,
            },
          } as never),
        ).rejects.toThrow(/keeps a browser/u);
        expect((await row(id)).deploymentId).toBeNull();
        expect(await browser(id)).toEqual([own]);
      },
    );

    for (const how of ["resume", "restart-subscription"] as const)
      it.runIf(how === "restart-subscription" || snapshotCapacity)(
        `lets a waiting computer start fresh and retire its old browser after Start new (${how})`,
        async () => {
          const { person, id, home, deploymentId } = await settle(how === "resume");
          const [own] = await browser(id);
          await moveToMac(person, home);
          if (how === "resume") {
            expect(
              (await f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`))
                .statusCode,
            ).toBe(200);
          } else {
            if (!snapshotCapacity) {
              await cloud.addBackupTarget({
                endpoint: "https://s3.example.test",
                bucket: "test-backups",
                prefix: "third",
                accessKeyId: "access-c",
                secretAccessKey: "secret-c",
              });
            }
            await pay(person);
          }
          expect(await cloud.lease(f.lease, true)).toBe(true);
          const waiting = (await f.getDesired(id, "google"))!;
          await f.report(waiting, {
            phase: "provisioning",
            observedIdentity: null,
            ...machine(waiting),
          } as never);
          expect((await f.boot(waiting)).json().adoptsDeploymentId).toBe(deploymentId);

          await endLease(database, deploymentId, f.now);
          const abandoned = await f.requestAs(
            person,
            "POST",
            accountDeploymentAbandonPath(deploymentId),
          );
          expect(abandoned.statusCode, abandoned.body).toBe(200);
          expect(abandoned.json()).toEqual({ status: "abandoned" });

          const fresh = (await f.getDesired(id, "google"))!;
          await f.report(fresh, {
            phase: "provisioning",
            observedIdentity: null,
            ...machine(fresh),
          } as never);
          const freshBoot = (await f.boot(fresh)).json();
          expect(freshBoot.adoptsDeploymentId).toBeUndefined();
          const replacement = testHost(undefined, `https://${fresh.hostname}`);
          await cloud.bootComplete(id, {
            hostname: fresh.hostname,
            bootstrapToken: fresh.bootstrapToken!,
            identity: {
              deploymentId: replacement.deploymentId,
              hostKeyFingerprint: replacement.fingerprint,
            },
          } as never);
          expect((await row(id)).deploymentId).toBe(replacement.deploymentId);
          expect((await browser(id)).find(({ browser: b }) => b === own!.browser)?.state).toBe(
            "closing",
          );
        },
      );
  });
