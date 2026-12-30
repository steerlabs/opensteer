import { createHash, randomBytes } from "node:crypto";
import {
  accountCloudComputersPath,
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
import {
  cloudComputerAgreePortalPath,
  cloudComputerSettingsAnchor,
  cloudComputerWorkspacePortalPath,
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

integration("agreement holds workspace changes and managed Home OIDC sign-in", () => {
  const change = vi.fn(async () => {});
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
      change,
      views: async () => new Map(),
      wake: async () => {},
      verifyPermit: async () => true,
      setAccountStopped: async () => {},
    },
  });
  const able = { ...f.config.release, ownBrowser: true as const };

  beforeEach(() => {
    change.mockClear();
    Object.assign(f.config, {
      ownBrowser: true,
      preview: { ...preview, ownBrowser: true },
      release: able,
      serverType: "e2-standard-2",
    });
  });

  async function readyGuest() {
    const person = await f.createAccount();
    const gift = await runCloudComputerOperator(f.cloud, ["give", person.id]);
    const id = CloudComputerIdSchema.parse((gift as { id: string }).id);
    const desired = (await f.getDesired(id, "google"))!;
    expect(
      (
        await f.report(desired, {
          phase: "provisioning",
          observedIdentity: null,
          providerServerId: null,
          providerServerRef: machineRef(id, desired.generation),
          ipv4: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(desired)).json());
    expect((await f.complete(desired)).statusCode).toBe(200);
    const bound = (await f.getDesired(id, "google"))!;
    expect(
      (
        await f.report(bound, {
          phase: "ready",
          providerServerId: null,
          providerServerRef: machineRef(id, bound.generation),
          bootDiskRef: GoogleComputeDiskRefSchema.parse(
            `os-${id.replace("_", "-")}-${bound.generation}/19`,
          ),
          ipv4: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    await f.database
      .insertInto("cloudComputerHealth")
      .values({
        computerId: id,
        receivedAt: f.now,
        workspaceGeneration: bound.generation,
        report: "{}",
      })
      .execute();
    const home = f.fakeHome({ hostname: desired.hostname, boot });
    expect(await home.claim()).toBe(true);
    const session = await (await f.auth.$context).internalAdapter.createSession(person.id);
    const { token } = await f.portalSessions.signIn({
      accountId: person.id,
      accountSessionId: session.id,
    });
    const portalCookie = `__Host-opensteer.portal=${encodeURIComponent(token)}`;
    const { deploymentId } = await f.directory.authenticateHostCredential(
      bearer(home.state.hostCredential!),
    );
    return { person, id, desired, boot, deploymentId, portalCookie };
  }

  function authorizeQuery(clientId: string, hostname: string) {
    const redirectUri = `https://${hostname}/v1/auth/oidc/callback`;
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile email",
      state: "agreement-state-0123456789",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return { query, redirectUri, verifier };
  }

  it("refuses workspace changes on API and portal until the guest agrees, then allows them", async () => {
    const { person, id, deploymentId, portalCookie } = await readyGuest();
    const other = await f.createAccount();
    await expect(f.cloud.requireAgreed(person.id, deploymentId)).rejects.toMatchObject({
      code: "conflict",
    });

    const apiBefore = await f.requestAs(
      person,
      "POST",
      `${accountCloudComputersPath}/${id}/workspace`,
      { revision: 0, change: { kind: "start" } },
    );
    expect(apiBefore.statusCode).toBe(409);

    const portalBefore = await f.app.inject({
      url: cloudComputerWorkspacePortalPath,
      method: "POST",
      headers: {
        host: f.portalOrigin.host,
        origin: f.portalOrigin.origin,
        cookie: portalCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        id,
        revision: "0",
        action: "worker-day",
        usd: "100",
      }).toString(),
    });
    expect(portalBefore.statusCode).toBe(303);
    expect(portalBefore.headers.location).toBe(cloudComputerAgreePortalPath);
    expect(change).not.toHaveBeenCalled();

    // Another person's computer still reads as not found.
    const foreign = await f.requestAs(
      other,
      "POST",
      `${accountCloudComputersPath}/${id}/workspace`,
      { revision: 0, change: { kind: "start" } },
    );
    expect(foreign.statusCode).toBe(404);

    // A gift taken back before its person agreed stays closed too.
    const takenBack = (at: Date | null) =>
      f.database
        .updateTable("cloudComputers")
        .set({ takenBackAt: at })
        .where("id", "=", id)
        .execute();
    await takenBack(f.now);
    const apiTakenBack = await f.requestAs(
      person,
      "POST",
      `${accountCloudComputersPath}/${id}/workspace`,
      { revision: 0, change: { kind: "start" } },
    );
    expect(apiTakenBack.statusCode).toBe(409);
    expect(change).not.toHaveBeenCalled();
    await takenBack(null);

    // Agreeing unlocks both API and portal workspace changes.
    const agreed = await f.app.inject({
      url: cloudComputerAgreePortalPath,
      method: "POST",
      headers: {
        host: f.portalOrigin.host,
        origin: f.portalOrigin.origin,
        cookie: portalCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({ version: agreementFor(false, true).version }).toString(),
    });
    expect(agreed.statusCode).toBe(303);

    const apiAfter = await f.requestAs(
      person,
      "POST",
      `${accountCloudComputersPath}/${id}/workspace`,
      { revision: 0, change: { kind: "start" } },
    );
    expect(apiAfter.statusCode).toBe(200);
    expect(change).toHaveBeenCalledTimes(1);

    const portalAfter = await f.app.inject({
      url: cloudComputerWorkspacePortalPath,
      method: "POST",
      headers: {
        host: f.portalOrigin.host,
        origin: f.portalOrigin.origin,
        cookie: portalCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        id,
        revision: "0",
        action: "worker-day",
        usd: "100",
      }).toString(),
    });
    expect(portalAfter.statusCode).toBe(303);
    expect(portalAfter.headers.location).toBe(cloudComputerSettingsAnchor);
    expect(change).toHaveBeenCalledTimes(2);
  });

  it("refuses managed Home OIDC sign-in and token exchange until the guest agrees, then allows them", async () => {
    const { person, desired, boot, portalCookie } = await readyGuest();
    const other = await f.createAccount();
    const { clientId, clientSecret } = boot.managedHome.oidc;
    const { query, redirectUri, verifier } = authorizeQuery(clientId, desired.hostname);

    // A browser that navigates gets a redirect. A page's own fetch gets the same address as JSON,
    // which is also what Node's fetch gets, as it always says `sec-fetch-mode: cors`.
    const url = `/api/auth/oauth2/authorize?${query}`;
    const ways = {
      navigated: (headers: Record<string, string> = {}) =>
        f.app.inject({ method: "GET", url, headers }),
      fetched: (headers: Record<string, string> = {}) =>
        f.http({ method: "GET", url, headers, redirect: "manual" }),
    };

    // Without a session, both go to /sign-in without revealing agreement state.
    const navigated = await ways.navigated();
    expect(navigated.statusCode).toBe(302);
    expect(new URL(navigated.headers.location!, f.publicOrigin).pathname).toBe("/sign-in");
    const fetched = await ways.fetched();
    expect(fetched.statusCode).toBe(200);
    expect(new URL(fetched.json().url, f.publicOrigin).pathname).toBe("/sign-in");

    for (const ask of Object.values(ways)) {
      // The signed-in owner who has not agreed goes to the agreement, with no OAuth code.
      const own = await ask({ ...person.headers });
      expect(own.statusCode).toBe(303);
      expect(own.headers.location).toBe(
        new URL(cloudComputerAgreePortalPath, f.portalOrigin).toString(),
      );
      expect(own.body).not.toContain("code=");
      // Another signed-in person gets no code for that Home either.
      const others = await ask({ ...other.headers });
      expect(others.statusCode).toBe(409);
      expect(others.body).not.toContain("code=");
    }

    // Direct /oauth2/token calls for the unagreed managed Home client are refused.
    const tokBasic = await f.http({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        code: "not-a-real-code",
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokBasic.statusCode).toBe(409);

    const tokForm = await f.http({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code: "not-a-real-code",
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokForm.statusCode).toBe(409);

    // Agreeing unlocks normal managed Home OIDC sign-in and token exchange.
    const agreed = await f.app.inject({
      url: cloudComputerAgreePortalPath,
      method: "POST",
      headers: {
        host: f.portalOrigin.host,
        origin: f.portalOrigin.origin,
        cookie: portalCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({ version: agreementFor(false, true).version }).toString(),
    });
    expect(agreed.statusCode).toBe(303);

    const opened = await ways.navigated({ ...person.headers });
    expect(opened.statusCode).toBe(302);
    const code = new URL(opened.headers.location!).searchParams.get("code");
    expect(code).toBeTruthy();
    const openedByFetch = await ways.fetched({ ...person.headers });
    expect(openedByFetch.statusCode).toBe(200);
    expect(new URL(openedByFetch.json().url).searchParams.get("code")).toBeTruthy();

    const tokAfter = await f.http({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokAfter.statusCode).toBe(200);
    expect(tokAfter.json().id_token).toBeTruthy();
  });
});
