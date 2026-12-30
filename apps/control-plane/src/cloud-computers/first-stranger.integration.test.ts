import {
  accountCloudComputersPath,
  CloudComputerIdSchema,
  CloudComputerSnapshotBootSchema,
  GoogleComputeServerRefSchema,
} from "@opensteer/control-plane-protocol";
import { beforeEach, expect, it, vi } from "vitest";
import {
  bearer,
  insertMacDeployment,
  publishConnectRoute,
} from "../main-computer/main-computer.test-support.js";
import { agreementFor } from "./before-you-start.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import {
  cloudComputerAgreePortalPath,
  cloudComputerLinePortalPath,
  cloudComputerPortalPath,
} from "./portal-pages.js";

// The Home here has no real address: the website asks whether it answers before it opens it.
vi.mock("@opensteer/access/host", async (original) => ({
  ...(await original<typeof import("@opensteer/access/host")>()),
  createPublicHttpsFetch: () => async () => Response.json({ ok: true }),
}));

const day = 86_400_000;
const preview = {
  from: "2026-01-01",
  freeUntil: "2099-01-01",
  extraUsdADay: 5,
  contact: "help@example.test",
};

integration("a first Cloud Computer by invitation", () => {
  // The controller and Home are local to the test. The Account serves its own pages,
  // processes the signed claim and issues the actual one-use grant to open the Home.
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
  const { cloud, portalOrigin, portalSessions } = f;
  const operator = (...args: string[]) => runCloudComputerOperator(cloud, args);

  async function provision(id: ReturnType<typeof CloudComputerIdSchema.parse>) {
    const desired = (await f.getDesired(id, "google"))!;
    const started = await f.report(desired, {
      phase: "provisioning",
      observedIdentity: null,
      providerServerId: null,
      providerServerRef: GoogleComputeServerRefSchema.parse(
        `os-${id.replace("_", "-")}-${desired.generation}/14`,
      ),
      ipv4: null,
    });
    expect(started.json()).toEqual({ recorded: true });
    const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(desired)).json());
    return { desired, boot };
  }

  const earlier = f.config.release;
  const able = { ...earlier, ownBrowser: true as const };
  beforeEach(() => {
    Object.assign(f.config, {
      ownBrowser: true,
      preview,
      release: able,
      serverType: "e2-standard-2",
    });
  });
  const hostedFor = (id: string) =>
    f.database
      .selectFrom("cloudComputerBrowsers")
      .select("browser")
      .where("computerId", "=", id as never)
      .execute();

  it.each([
    ["release", { release: earlier }, "No release that can run its own browser"],
    ["machine", { serverType: "e2-medium" }, "e2-medium has no room"],
  ])(
    "makes no computer for a guest who could not have the browser they agree to: the %s",
    async (_, settings, why) => {
      Object.assign(f.config, settings);
      const person = await f.createAccount();
      await expect(operator("give", person.id)).rejects.toThrow(why);
      expect(await cloud.listForAccount(person.id)).toEqual([]);
      if ("release" in settings)
        expect(await cloud.operatorHomeReleases()).toMatchObject({
          ownBrowser: expect.stringContaining("No Cloud Computer can be given"),
        });
    },
  );

  it("keeps a guest's own browser when the setting goes before the first boot", async () => {
    const gift = await operator("give", (await f.createAccount()).id);
    Object.assign(f.config, { ownBrowser: undefined });
    const { boot } = await provision(CloudComputerIdSchema.parse((gift as { id: string }).id));
    expect(boot.managedHome.ownBrowser).toBe(true);
  });

  it("leaves a guest's computer without a browser when the setting comes before the first boot", async () => {
    Object.assign(f.config, { ownBrowser: undefined });
    const gift = await operator("give", (await f.createAccount()).id);
    const id = CloudComputerIdSchema.parse((gift as { id: string }).id);
    Object.assign(f.config, { ownBrowser: true });
    const { desired, boot } = await provision(id);
    expect(boot.managedHome).not.toHaveProperty("ownBrowser");
    expect((await f.complete(desired)).statusCode).toBe(200);
    expect(await f.fakeHome({ hostname: desired.hostname, boot }).claim()).toBe(true);
    expect(await hostedFor(id)).toEqual([]);
  });

  it("gives one from before the preview its browser at the browser service, as ever", async () => {
    Object.assign(f.config, {
      ownBrowser: undefined,
      preview: { ...preview, from: "2098-01-01" },
      release: earlier,
    });
    const person = await f.createAccount();
    const gift = await operator("give", person.id);
    const id = CloudComputerIdSchema.parse((gift as { id: string }).id);
    const { desired, boot } = await provision(id);
    expect((await f.complete(desired)).statusCode).toBe(200);
    expect(await f.fakeHome({ hostname: desired.hostname, boot }).claim()).toBe(true);
    expect(await hostedFor(id)).toHaveLength(1);
    expect((await cloud.listForAccount(person.id))[0]).not.toHaveProperty("noBrowser");
  });

  it.each([true, false])(
    "goes from the line to a Home, a stop, a return and the end of a gift (own browser: %s)",
    async (ownBrowser) => {
      if (!ownBrowser) {
        // Off: a guest has no browser at all, and the operator reads it.
        Object.assign(f.config, { ownBrowser: undefined, release: earlier });
        expect(await cloud.operatorHomeReleases()).toMatchObject({
          ownBrowser: expect.stringContaining("have no browser"),
        });
      }
      Object.assign(f.config, { preview: { ...preview, ownBrowser } });
      const person = await f.createAccount();
      const accountId = person.id;
      const signIn = async () => {
        const session = await (await f.auth.$context).internalAdapter.createSession(accountId);
        const { token } = await portalSessions.signIn({ accountId, accountSessionId: session.id });
        return `__Host-opensteer.portal=${encodeURIComponent(token)}`;
      };
      let cookie = await signIn();
      const page = (url: string, fields?: Record<string, string>) =>
        f.app.inject({
          url,
          method: fields ? "POST" : "GET",
          headers: {
            host: portalOrigin.host,
            origin: portalOrigin.origin,
            cookie,
            ...(fields ? { "content-type": "application/x-www-form-urlencoded" } : {}),
          },
          ...(fields ? { payload: new URLSearchParams(fields).toString() } : {}),
        });
      expect((await page(cloudComputerPortalPath)).body).toContain(cloudComputerLinePortalPath);
      expect((await page(cloudComputerLinePortalPath, { action: "join" })).statusCode).toBe(303);
      expect(await cloud.browserOnly.place(accountId, "computer")).toMatchObject({ number: 1 });

      const list = () => operator("browser-only", "list");
      const address = `${accountId}@example.test`;
      const joined = await list();
      expect(JSON.stringify(joined)).toContain(address);
      expect(joined).toMatchObject({
        waiting: [],
        waitingForComputer: [{ address, since: f.now, invitedAt: null }],
      });

      const gift = await operator("give", accountId);
      const id = CloudComputerIdSchema.parse((gift as { id: string }).id);
      const endsAt = new Date(+f.now + 56 * day);
      expect(await cloud.browserOnly.place(accountId, "computer")).toBeNull();
      expect(await list()).toMatchObject({ waitingForComputer: [] });
      const { desired, boot } = await provision(id);
      expect(boot.managedHome.personalLinux).toBe(true);
      expect(boot.managedHome.ownBrowser === true).toBe(ownBrowser);
      expect((await f.complete(desired)).statusCode).toBe(200);
      const home = f.fakeHome({ hostname: desired.hostname, boot });
      expect(await home.claim()).toBe(true);
      expect(home.state.owner).toBe(accountId);
      const authenticate = () =>
        f.directory.authenticateHostCredential(bearer(home.state.hostCredential!));
      const { deploymentId } = await authenticate();
      const appBrowser = () => cloud.browsers.ofAccount(accountId);
      expect(await appBrowser()).toMatchObject({ usable: false });
      expect(await hostedFor(id)).toEqual([]);
      expect(await cloud.browsers.placement(deploymentId)).toBeNull();
      expect(
        await cloud.browsers.make(deploymentId, {
          key: "a-further-browser",
          name: "Another",
        }),
      ).not.toHaveProperty("browser");
      expect(await hostedFor(id)).toEqual([]);
      expect(await cloud.heldDeployment(accountId)).toBe(deploymentId);
      await expect(cloud.requireAgreed(accountId, deploymentId)).rejects.toMatchObject({
        code: "conflict",
      });
      // The apps hear which it is, before the text is agreed to and after.
      const told = async () => {
        const [one] = await cloud.listForAccount(accountId);
        return { id: one?.id, noBrowser: one?.noBrowser, ownBrowser: one?.ownBrowser };
      };
      const browserFacts = ownBrowser
        ? { id, noBrowser: undefined, ownBrowser: true }
        : { id, noBrowser: true, ownBrowser: undefined };
      expect(await told()).toEqual(browserFacts);
      expect(await cloud.listForAccount(accountId)).toMatchObject([{ status: "needs_attention" }]);
      // New gifts get the opposite setting. This guest still sees and accepts their own text.
      const later = { ...preview, ownBrowser: !ownBrowser };
      Object.assign(f.config, { ownBrowser: ownBrowser ? undefined : true, preview: later });
      const connect = `/deployments/${deploymentId}/connect`;
      for (const request of [page("/"), page(cloudComputerPortalPath), page(connect, {})])
        expect((await request).headers.location).toBe(cloudComputerAgreePortalPath);
      const agreement = await page(cloudComputerAgreePortalPath);
      expect(agreement.statusCode).toBe(200);
      const version = /name="version" value="([^"]+)"/u.exec(agreement.body)?.[1];
      expect(version).toBe(agreementFor(false, ownBrowser).version);
      expect(agreement.body).toContain(
        ownBrowser ? "has its own browser." : "A cloud browser isn&#39;t available yet.",
      );
      const wrong = await page(cloudComputerAgreePortalPath, {
        version: agreementFor(false, !ownBrowser).version,
      });
      expect(wrong.headers.location).toBe(cloudComputerAgreePortalPath);
      expect(await cloud.browserOnly.agreed(accountId)).toBeNull();
      // An existing invitation must survive Agree. Agree never starts a second clock.
      f.now = new Date(+f.now + 1_000);
      const agreed = await page(cloudComputerAgreePortalPath, { version: version! });
      expect(agreed.statusCode).toBe(303);
      expect(agreed.headers.location).toBe("/");
      expect(await cloud.browserOnly.agreed(accountId)).toEqual({ terms: version, at: f.now });
      expect(await told()).toEqual(browserFacts);
      expect(await cloud.heldDeployment(accountId)).toBeNull();
      await cloud.requireAgreed(accountId, deploymentId);
      expect(await appBrowser()).toMatchObject({ usable: false });
      expect((await page("/")).body).toContain('name="grant"');
      expect((await page(cloudComputerAgreePortalPath)).headers.location).toBe("/");
      expect(await cloud.previewOf(id)).toEqual({
        ...preview,
        ownBrowser,
        freeUntil: endsAt.toISOString(),
      });

      // The AI offer can change on this very computer. Its new text still names the same browser.
      Object.assign(f.config, { preview: { ...later, includedAi: true } });
      expect((await page("/")).headers.location).toBe(cloudComputerAgreePortalPath);
      const offer = await page(cloudComputerAgreePortalPath);
      const offered = agreementFor(true, ownBrowser).version;
      expect(offer.body).toContain(`name="version" value="${offered}"`);
      Object.assign(f.config, { preview: later });
      const stale = await page(cloudComputerAgreePortalPath, { version: offered });
      expect(stale.headers.location).toBe(cloudComputerAgreePortalPath);
      expect(await cloud.browserOnly.agreed(accountId)).toEqual({ terms: version, at: f.now });
      expect((await page(cloudComputerAgreePortalPath)).headers.location).toBe("/");

      const date = endsAt.toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        timeZone: "UTC",
      });
      expect((await page(cloudComputerPortalPath)).body).toContain(`Free until ${date}.`);

      await operator("stop", accountId);
      expect(await cloud.browserOnly.isStopped(accountId)).toBe(true);
      expect(await appBrowser()).toMatchObject({ usable: false });
      await expect(authenticate()).rejects.toMatchObject({ code: "unauthorized" });
      expect((await home.ask()).statusCode).toBe(401);
      expect((await f.requestAs(person, "GET", accountCloudComputersPath)).statusCode).toBe(401);
      expect((await page(connect, {})).headers.location).toBe("/auth/sign-in");
      await expect(signIn()).rejects.toThrow();
      await operator("unstop", accountId);
      expect(await cloud.browserOnly.isStopped(accountId)).toBe(false);
      expect(await appBrowser()).toMatchObject({ usable: false });
      await expect(authenticate()).resolves.toMatchObject({ deploymentId });
      // A stopped session stays gone. A fresh sign-in reaches the very same Home.
      expect((await page(connect, {})).headers.location).toBe("/auth/sign-in");
      cookie = await signIn();
      await f.heard(deploymentId);
      expect((await page(connect, {})).body).toContain('name="grant"');

      const notice = { what: "computer", address, endsAt };
      f.now = new Date(+endsAt - 14 * day - 1);
      expect((await cloud.browserOnly.list()).endingSoon).not.toContainEqual(notice);
      f.now = new Date(+f.now + 1);
      expect((await cloud.browserOnly.list()).endingSoon).toContainEqual(notice);
      // The operator ends the gift after its last UTC day. No payment or renewal follows.
      f.now = new Date(endsAt);
      f.now.setUTCHours(24, 0, 0, 0);
      await operator("take-back", id);
      const deletes = new Date(+f.now + 30 * day);
      expect(await cloud.show(id, accountId)).toMatchObject({
        status: "suspended",
        lapseDeletesAt: deletes.toISOString(),
      });
      expect(await appBrowser()).toMatchObject({ usable: false });
      const ended = await page(cloudComputerPortalPath);
      expect(ended.body).not.toContain("Free until");
      expect(ended.body).toContain(
        deletes.toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" }),
      );
      expect((await page(connect, {})).body).not.toContain('name="grant"');
      await expect(authenticate()).rejects.toMatchObject({ code: "unauthorized" });
      expect((await cloud.browserOnly.list()).endingSoon).not.toContainEqual(notice);
      f.now = new Date(+deletes - 1);
      expect(await operator("billing-reconcile")).toEqual({ ran: true, errors: [] });
      expect(await cloud.operatorShow(id)).toMatchObject({ state: "suspended" });
      f.now = deletes;
      expect(await operator("billing-reconcile")).toEqual({ ran: true, errors: [] });
      expect(await cloud.operatorShow(id)).toMatchObject({
        state: "deleted",
        deletionRequestedAt: deletes,
      });
      expect(f.checkout).not.toHaveBeenCalled();
    },
  );

  it("keeps arrivals closed when a person with a Mac is given a Home with its own browser", async () => {
    const person = await f.createAccount();
    const { host, credential } = await insertMacDeployment(f.database, person.id);
    const { deploymentId, hostInstanceId } = host;
    await publishConnectRoute(f.database, deploymentId);
    const gift = await operator("give", person.id, "--for-their-opensteer");
    const id = CloudComputerIdSchema.parse((gift as { id: string }).id);
    const { boot } = await provision(id);
    expect(boot.adoptsDeploymentId).toBe(deploymentId);
    expect(boot.managedHome.ownBrowser).toBe(true);
    expect(await cloud.heldDeployment(person.id)).toBeNull();
    const move = () =>
      f.transfers.begin(bearer(credential), {
        deploymentId,
        hostInstanceId,
        epoch: 1,
        archive: "source",
        target: { kind: "cloud-computer", computerId: id },
      });
    const refusal = {
      code: "conflict",
      reason: "main-computer-target-unavailable",
      message: expect.stringContaining("isn't open yet"),
    };
    await expect(move()).rejects.toMatchObject(refusal);
    expect(await cloud.listForAccount(person.id)).toMatchObject([
      { id, ownBrowser: true, status: "needs_attention", reason: refusal.message },
    ]);
    await operator("arrivals", person.id, "on");
    await expect(move()).resolves.toMatchObject({ state: "preparing" });
    await expect(operator("arrivals", person.id, "off")).resolves.toMatchObject({ cancelled: 1 });
    await expect(move()).rejects.toMatchObject(refusal);
  });
});
