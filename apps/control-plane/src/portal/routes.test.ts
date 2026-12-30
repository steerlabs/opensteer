import {
  AccountLinkGenerationSchema,
  ActivatePersonalHostAccountLinkResponseSchema,
  CancelPersonalHostAccountLinkOperationResponseSchema,
  ConnectOperationIdSchema,
  ControlPlaneAccountIdSchema,
  PersonalHostAccountLinkChallengeIdSchema,
  PersonalHostAccountLinkOperationIdSchema,
  RevokeConnectResponseSchema,
  UnlinkPersonalHostResponseSchema,
  accountPathWithUnderstanding,
  hostBrowserSessionsPath,
  hostOwnerProfilePath,
  ownerEmailUnderstanding,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directoryDeployment, personalDeployment } from "./deployments.test-support.js";
import { registerControlPlaneRoutes } from "./routes.js";
import type { HostAuthority } from "../database/store.js";

describe("Host-authorized control-plane routes", () => {
  const apps: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("derives Connect revocation authority from the Host credential", async () => {
    const authority: HostAuthority = {
      credentialHash: "host-credential-hash",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    };
    const request = {
      hostInstanceId: authority.hostInstanceId,
      operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
    };
    const response = RevokeConnectResponseSchema.parse({
      generation: 8,
      revoked: true,
    });
    const authenticateHostCredential = vi.fn(async () => authority);
    const revokeForHost = vi.fn(async () => response);
    const accountAuthenticate = vi.fn(async () => {
      throw new Error("Account authentication must not authorize a Host route");
    });
    const app = Fastify();
    apps.push(app);
    registerControlPlaneRoutes(app, {
      accountDeletion: {} as never,
      authenticator: { authenticate: accountAuthenticate } as never,
      connectLifecycle: { revokeForHost } as never,
      store: { authenticateHostCredential } as never,
    });

    const result = await app.inject({
      headers: {
        authorization: `Bearer osc_${"a".repeat(43)}`,
        "content-type": "application/json",
      },
      method: "DELETE",
      payload: request,
      url: "/v1/host/connect",
    });

    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(response);
    expect(authenticateHostCredential).toHaveBeenCalledWith(`Bearer osc_${"a".repeat(43)}`);
    expect(revokeForHost).toHaveBeenCalledWith(authority, request);
    expect(accountAuthenticate).not.toHaveBeenCalled();
  });

  it("adds the owner's email to the Host's owner profile only for a Host that asks for it", async () => {
    const authority: HostAuthority = {
      credentialHash: "host-credential-hash",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    };
    const profile = {
      name: "Ada Lovelace",
      revision: 3,
      receipt: `${"a".repeat(32)}.${"b".repeat(32)}.${"c".repeat(32)}`,
    };
    const app = Fastify();
    apps.push(app);
    registerControlPlaneRoutes(app, {
      accountDeletion: {} as never,
      accountProfiles: {
        readHostOwner: async () => ({ email: "ada@example.test", profile }),
      } as never,
      authenticator: {} as never,
      connectLifecycle: {} as never,
      store: { authenticateHostCredential: async () => authority } as never,
    });
    const read = (url: string) =>
      app.inject({ headers: { authorization: `Bearer osc_${"a".repeat(43)}` }, url });

    expect((await read(hostOwnerProfilePath)).json()).toEqual(profile);
    expect(
      (await read(`${hostOwnerProfilePath}?understands=${ownerEmailUnderstanding}`)).json(),
    ).toEqual({ ...profile, email: "ada@example.test" });
  });

  it("lists the account's Cloud Computers beside its Opensteers, where it offers them", async () => {
    const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    const computer = {
      egress: "assigned",
      id: `cc_${crypto.randomUUID()}`,
      reason: "Billing needs attention.",
      status: "suspended",
    };
    const listForDirectory = vi.fn(async () => [computer]);
    const [opensteer, another] = [
      directoryDeployment(personalDeployment("ready")),
      directoryDeployment(personalDeployment("ready")),
    ];
    const directory = async (offersCloudComputers: boolean, held: string | null = null) => {
      const app = Fastify();
      apps.push(app);
      registerControlPlaneRoutes(app, {
        accountDeletion: {} as never,
        authenticator: { authenticate: async () => ({ accountId }) } as never,
        ...(offersCloudComputers
          ? {
              cloudComputers: {
                store: { heldDeployment: async () => held, listForDirectory },
              } as never,
            }
          : {}),
        connectLifecycle: {} as never,
        store: { listDeployments: async () => (held ? [opensteer, another] : []) } as never,
      });
      return (await app.inject({ url: "/v1/account/deployments" })).json();
    };
    expect(await directory(false)).toEqual({ deployments: [] });
    expect(await directory(true)).toEqual({ cloudComputers: [computer], deployments: [] });
    // One nobody may go into yet is known by its computer alone, which says what to do.
    expect(await directory(true, opensteer.id)).toMatchObject({
      cloudComputers: [computer],
      deployments: [{ id: another.id }],
    });
    expect(listForDirectory).toHaveBeenCalledWith(accountId);
  });

  it("tells a computer which of its browser sessions ended, by its own credential", async () => {
    const authority: HostAuthority = {
      credentialHash: "host-credential-hash",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    };
    const [stands, ended] = [`ahs_${crypto.randomUUID()}`, `ahs_${crypto.randomUUID()}`];
    const endedBrowserSessions = vi.fn(async () => [ended]);
    const app = Fastify();
    app.setErrorHandler((_error, _request, reply) => reply.status(400).send());
    apps.push(app);
    registerControlPlaneRoutes(app, {
      accountDeletion: {} as never,
      authenticator: {} as never,
      connectLifecycle: {} as never,
      personalRemoteAccount: { endedBrowserSessions } as never,
      store: { authenticateHostCredential: async () => authority } as never,
    });
    const ask = (grantIds: readonly string[]) =>
      app.inject({
        headers: {
          authorization: `Bearer osc_${"a".repeat(43)}`,
          "content-type": "application/json",
        },
        method: "POST",
        payload: { grantIds },
        url: hostBrowserSessionsPath,
      });

    const answer = await ask([stands, ended]);
    expect(answer.statusCode).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(answer.json()).toEqual({ ended: [ended] });
    expect(endedBrowserSessions).toHaveBeenCalledWith(authority, [stands, ended]);
    for (const grantIds of [[], ["not-a-grant"], Array.from({ length: 101 }, () => stands)])
      expect((await ask(grantIds)).statusCode).toBe(400);
    expect(endedBrowserSessions).toHaveBeenCalledOnce();
  });

  it("rejects an invalid Host revoke request before the lifecycle runs", async () => {
    const authority: HostAuthority = {
      credentialHash: "host-credential-hash",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    };
    const revokeForHost = vi.fn();
    const app = Fastify();
    app.setErrorHandler((_error, _request, reply) => reply.status(400).send());
    apps.push(app);
    registerControlPlaneRoutes(app, {
      accountDeletion: {} as never,
      authenticator: { authenticate: vi.fn() } as never,
      connectLifecycle: { revokeForHost } as never,
      store: { authenticateHostCredential: vi.fn(async () => authority) } as never,
    });

    const result = await app.inject({
      headers: {
        authorization: `Bearer osc_${"a".repeat(43)}`,
        "content-type": "application/json",
      },
      method: "DELETE",
      payload: {},
      url: "/v1/host/connect",
    });

    expect(result.statusCode).toBe(400);
    expect(revokeForHost).not.toHaveBeenCalled();
  });

  it("lets the Personal link authority authenticate exact Host activation", async () => {
    const authority: HostAuthority = {
      credentialHash: "host-credential-hash",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    };
    const body = {
      challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
      linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
    };
    const response = ActivatePersonalHostAccountLinkResponseSchema.parse({
      activated: true,
      deploymentId: authority.deploymentId,
      linkGeneration: body.linkGeneration,
    });
    const authenticateHostCredential = vi.fn();
    const activateLink = vi.fn(async () => response);
    const app = Fastify();
    apps.push(app);
    registerControlPlaneRoutes(app, {
      accountDeletion: {} as never,
      authenticator: { authenticate: vi.fn() } as never,
      connectLifecycle: {} as never,
      personalRemoteAccount: { activateLink } as never,
      store: {
        authenticateHostCredential,
      } as never,
    });

    const result = await app.inject({
      headers: { authorization: `Bearer osc_${"a".repeat(43)}` },
      method: "POST",
      payload: body,
      url: "/v1/host/personal-account-link/activate",
    });

    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(response);
    expect(activateLink).toHaveBeenCalledWith(`Bearer osc_${"a".repeat(43)}`, body, {
      allowLegacyMultiDeployment: true,
    });
    expect(authenticateHostCredential).not.toHaveBeenCalled();

    const modern = await app.inject({
      headers: {
        authorization: `Bearer osc_${"a".repeat(43)}`,
      },
      method: "POST",
      payload: body,
      url: accountPathWithUnderstanding("/v1/host/personal-account-link/activate"),
    });
    expect(modern.statusCode).toBe(200);
    expect(activateLink).toHaveBeenLastCalledWith(`Bearer osc_${"a".repeat(43)}`, body, undefined);
  });

  it("cancels a pre-activation link operation with Account authority", async () => {
    const accountId = `acct_${crypto.randomUUID()}` as const;
    const operationId = PersonalHostAccountLinkOperationIdSchema.parse(
      `plo_${crypto.randomUUID()}`,
    );
    const response = CancelPersonalHostAccountLinkOperationResponseSchema.parse({
      cancelled: true,
      operationId,
    });
    const authenticate = vi.fn(async () => ({ accountId }));
    const cancelLinkOperation = vi.fn(async () => response);
    const app = Fastify();
    apps.push(app);
    registerControlPlaneRoutes(app, {
      accountDeletion: {} as never,
      authenticator: { authenticate } as never,
      connectLifecycle: {} as never,
      personalRemoteAccount: { cancelLinkOperation } as never,
      store: {} as never,
    });

    const result = await app.inject({
      method: "DELETE",
      url: `/v1/account/personal-host-link-operations/${operationId}`,
    });

    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(response);
    expect(cancelLinkOperation).toHaveBeenCalledWith(accountId, {
      operationId,
    });
    expect(authenticate).toHaveBeenCalledWith(expect.any(Headers), {
      mutation: true,
      scope: "deployments:write",
    });
  });

  it("lets the Personal link authority cancel or delete the exact Host link", async () => {
    const body = {
      challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
      linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
    };
    const authenticateHostCredential = vi.fn();
    const response = UnlinkPersonalHostResponseSchema.parse({
      deploymentId: createId("deployment"),
      unlinked: true,
    });
    const unlinkPersonalHost = vi.fn(async () => response);
    const app = Fastify();
    apps.push(app);
    registerControlPlaneRoutes(app, {
      accountDeletion: {} as never,
      authenticator: { authenticate: vi.fn() } as never,
      connectLifecycle: {} as never,
      personalRemoteAccount: { unlinkPersonalHost } as never,
      store: {
        authenticateHostCredential,
      } as never,
    });

    const result = await app.inject({
      headers: { authorization: `Bearer osc_${"a".repeat(43)}` },
      method: "DELETE",
      payload: body,
      url: "/v1/host/personal-account-link",
    });

    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(response);
    expect(unlinkPersonalHost).toHaveBeenCalledWith(`Bearer osc_${"a".repeat(43)}`, body);
    expect(authenticateHostCredential).not.toHaveBeenCalled();
  });
});
