import { randomUUID, sign } from "node:crypto";
import {
  accountCloudComputerPath,
  connectLivenessLifetimeMilliseconds,
  personalHostAccessRouteSigningBytes,
  type PersonalHostAccessRouteDocument,
} from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import { cloudComputerFixture, homeKeys, integration } from "./cloud-computers.test-support.js";

/**
 * When a person reads that their Cloud Computer is ready: its Home took its owner, signed its
 * Connect route and was heard there within the time the directory gives any Home. Before that it
 * is starting; after it, it isn't responding.
 */
integration("a Cloud Computer a person can reach", () => {
  const f = cloudComputerFixture();
  const minute = 60_000;

  /** Paid, booted and claimed; its Connect route is not up. */
  async function claimed() {
    const { account, id } = await f.buy();
    const computer = (await f.getDesired(id))!;
    const boot = await f.bootable(computer);
    expect((await f.complete(computer)).statusCode).toBe(200);
    expect((await f.report((await f.getDesired(id))!)).json()).toEqual({ recorded: true });
    const home = f.fakeHome({ hostname: computer.hostname, boot, silent: true });
    expect(await home.claim()).toBe(true);
    const deploymentId = DeploymentIdSchema.parse(home.authority.document.deploymentId);
    const read = async () =>
      (await f.requestAs(account, "GET", accountCloudComputerPath(id))).json();
    const send = (method: "POST" | "PUT", url: string, payload: object) =>
      f.http({
        method,
        url,
        headers: { authorization: `Bearer ${home.state.hostCredential}` },
        payload,
      });
    /** What the Home's connector tells the Account every minute, with the route it signed. */
    const say = async (state: "ready" | "offline", origin: string) => {
      const document: PersonalHostAccessRouteDocument = {
        authority: home.authority.document,
        documentVersion: 2,
        purpose: "opensteer-personal-access-route",
        route: { kind: "connect", origin, generation: 1 as never },
      };
      const response = await send("PUT", "/v1/host/connect", {
        hostInstanceId: home.authority.document.hostInstanceId,
        state,
        origin,
        generation: 1,
        accessRoute: {
          document,
          publicKey: home.authority.publicKey,
          schemaVersion: 1,
          signature: sign(
            null,
            personalHostAccessRouteSigningBytes(document),
            homeKeys.privateKey,
          ).toString("base64url"),
        },
      });
      expect(response.statusCode, response.body).toBe(200);
    };
    const provision = async () => {
      const made = await send("POST", "/v1/host/connect/provision", {
        operationId: `cop_${randomUUID()}`,
        hostInstanceId: home.authority.document.hostInstanceId,
        localOrigin: "http://127.0.0.1:4310",
      });
      expect(made.statusCode, made.body).toBe(200);
      return (made.json() as { routeOrigin: string }).routeOrigin;
    };
    return { account, computer, deploymentId, id, provision, read, say };
  }
  const starting = { status: "preparing", steps: expect.arrayContaining([]) };
  const silent = {
    status: "needs_attention",
    reasonCode: "cloud-computer-not-responding",
    reason: "Your Cloud Computer can’t be reached right now. It may be restarting.",
  };

  it("is starting until its signed route is heard, and gives that address and no other", async () => {
    const home = await claimed();
    // Claimed, its machine reported ready, and nobody can reach it: no address either.
    const before = await home.read();
    expect(before).toMatchObject(starting);
    expect(before.steps.at(-1)).toEqual({ id: "claim", state: "current" });
    expect(before).not.toHaveProperty("address");
    // The route is made and signed, and its connector has not come up.
    const origin = await home.provision();
    expect(await home.read()).toMatchObject(starting);
    await home.say("offline", origin);
    expect(await home.read()).toMatchObject(starting);

    await home.say("ready", origin);
    const ready = await home.read();
    expect(ready).toMatchObject({ status: "ready", address: origin });
    expect(JSON.stringify(ready)).not.toContain(home.computer.hostname);
  });

  it("isn't responding once it is no longer heard, and is ready again when it comes back", async () => {
    const home = await claimed();
    const origin = await home.provision();
    await home.say("ready", origin);
    const heardAt = f.now;
    try {
      f.now = new Date(+heardAt + connectLivenessLifetimeMilliseconds + minute);
      const away = await home.read();
      expect(away).toMatchObject(silent);
      expect(away).not.toHaveProperty("address");
      expect(away).not.toHaveProperty("steps");
      // The machine goes down with it: that is the provider's word, and changes nothing here.
      const computer = (await f.getDesired(home.id))!;
      expect(
        (await f.report(computer, { phase: "provisioning", observedIdentity: null })).json(),
      ).toEqual({ recorded: true });
      expect(await home.read()).toMatchObject(silent);
    } finally {
      f.now = heardAt;
    }
    // Back, before the provider has said so.
    await home.say("ready", origin);
    expect(await home.read()).toMatchObject({ status: "ready", address: origin });
    // Up, and telling the Account that its own tunnel is down.
    await home.say("offline", origin);
    try {
      f.now = new Date(+heardAt + 20 * minute);
      expect(await home.read()).toMatchObject(silent);
    } finally {
      f.now = heardAt;
    }
  });

  it("is starting again after a Resume, and silent only once that has taken too long", async () => {
    const home = await claimed();
    const origin = await home.provision();
    await home.say("ready", origin);
    const heardAt = f.now;
    try {
      await f.cloud.mutate(home.id, "suspend", home.account.id);
      expect(await home.read()).toMatchObject({ status: "suspended" });
      f.now = new Date(+heardAt + 60 * minute);
      await f.cloud.mutate(home.id, "resume", home.account.id);
      expect(await home.read()).toMatchObject(starting);
      f.now = new Date(+heardAt + 71 * minute);
      expect(await home.read()).toMatchObject(silent);
    } finally {
      f.now = heardAt;
    }
  });
});
