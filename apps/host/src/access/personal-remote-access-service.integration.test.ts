import { generateKeyPairSync } from "node:crypto";
import { setTimeout as setTimeoutPromise } from "node:timers/promises";
import {
  ConnectOperationIdSchema,
  PersonalHostAccountLinkProofEnvelopeSchema,
} from "@opensteer/control-plane-protocol";
import { createId, HostInstanceIdSchema } from "@opensteer/core";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";
import type { IdentityService } from "@opensteer/identity";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { unheldHome } from "../company/company.test-support.js";
import { PersonalRemoteAccessService } from "./personal-remote-access-service.js";
import type { AuthenticatedHostSession, HostCredentialKind } from "../identity/auth.js";
import { signHostDiscovery, signPersonalHostAccessRoute } from "../identity/host-keys.js";

const ownerId = createId("user");
/** By which the stores know the Home: every stand-in here is one without a company. */
const { adapter } = unheldHome().getExecutor();
let owner: Awaited<
  ReturnType<typeof import("../runtime/personal-owner.test-support.js").createPersonalOwnerFixture>
>;
beforeAll(async () => {
  owner = await (
    await import("../runtime/personal-owner.test-support.js")
  ).createPersonalOwnerFixture(ownerId);
});
afterAll(async () => {
  await owner?.close();
});
/** Holds the next answer to "is this the owner?", as a busy database does. */
const ownerCheck = vi.hoisted(() => ({
  held: undefined as { readonly asked: () => void; readonly until: Promise<void> } | undefined,
}));
vi.mock("./personal-remote-administration.js", async (original) => {
  const actual = await original<typeof import("./personal-remote-administration.js")>();
  return {
    ...actual,
    requirePersonalAdministrator: async (
      ...asked: Parameters<typeof actual.requirePersonalAdministrator>
    ) => {
      const { held } = ownerCheck;
      ownerCheck.held = undefined;
      await actual.requirePersonalAdministrator(...asked);
      held?.asked();
      await held?.until;
    },
  };
});

function ownerAuthority<Value extends { selectFrom: (table: string) => unknown }>(
  database: Value,
): Value {
  return new Proxy(database, {
    get(target, key, receiver) {
      if (key === "selectFrom")
        return (table: string) =>
          table === "personalSettings" || table === "deployments" || table === "users"
            ? owner.database.selectFrom(table)
            : target.selectFrom(table);
      return Reflect.get(target, key, receiver);
    },
  });
}
const authority = {
  canonicalOrigin: "http://127.0.0.1:4310",
  deploymentId: createId("deployment"),
  hostInstanceId: HostInstanceIdSchema.parse(`hst_${crypto.randomUUID()}`),
  hostKey: { algorithm: "Ed25519" as const },
  deploymentShape: {
    kind: "personal" as const,
  },
};

describe("PersonalRemoteAccessService", () => {
  it("never contacts a stored Account link without a configured issuer", async () => {
    const link = accountLink("https://accounts.opensteer.test");
    link.state = "active";
    const fixture = accountMutationDatabase(link);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
    const service = new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      identity: fakeIdentity(),
      keys: generateKeyPairSync("ed25519"),
    });
    await expect(service.publishAccountAuthority()).resolves.toBe("unlinked");
    await expect(
      service.resumeAccountLink(ownerSession(), { schemaVersion: 1 }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("admits owner administration from every credential family", async () => {
    for (const credentialKind of [
      "browser-cookie",
      "native-oauth",
      "personal-remote-cookie",
      "personal-remote-header",
    ] as const) {
      const fixture = configureDatabase({ generation: 0, mode: "off", routeOrigin: null });
      const service = new PersonalRemoteAccessService({
        authority,
        database: ownerAuthority(fixture.database) as never,
        identity: fakeIdentity(),
        keys: generateKeyPairSync("ed25519"),
      });
      await expect(
        service.configure(ownerSession(credentialKind), {
          mode: "private",
          routeOrigin: "https://private.example",
          schemaVersion: 1,
        }),
      ).resolves.toMatchObject({ generation: 1, mode: "private" });
    }
  });

  it("changes Remote access only as the step of an unfinished operation that asked for it (AD10)", async () => {
    const attempt = async (operation: Parameters<typeof configureDatabase>[1]) => {
      const fixture = configureDatabase(
        { generation: 0, mode: "off", routeOrigin: null },
        operation,
      );
      const service = new PersonalRemoteAccessService({
        authority,
        database: ownerAuthority(fixture.database) as never,
        identity: fakeIdentity(),
        keys: generateKeyPairSync("ed25519"),
      });
      const result = service.configure(ownerSession(), {
        mode: "private",
        routeOrigin: "https://private.example",
        schemaVersion: 1,
      });
      return { result, fixture };
    };
    // With the person's admitted, unfinished request for this mode: it is carried out.
    const carried = await attempt({
      intent: { action: "configure", mode: "private" },
      state: "running",
    });
    await expect(carried.result).resolves.toMatchObject({ mode: "private" });
    // Without any operation, for a finished one, or for one that asked for another mode: refused
    // before anything changes.
    for (const operation of [
      null,
      { intent: { action: "configure", mode: "private" }, state: "succeeded" },
      { intent: { action: "configure", mode: "private" }, state: "failed" },
      { intent: { action: "configure", mode: "off" }, state: "running" },
    ]) {
      const refused = await attempt(operation);
      await expect(refused.result, JSON.stringify(operation)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(refused.fixture.updated).not.toHaveBeenCalled();
    }
  });

  it("issues a Connect credential and publishes Connect as on only as the step of its operation (AD10)", async () => {
    const issuer = "https://accounts.opensteer.test";
    const keys = generateKeyPairSync("ed25519");
    const refusal = "This changes only as part of a change you asked for in Opensteer.";
    const steps = [
      {
        name: "connect-provision",
        asks: { action: "configure", mode: "connect" },
        run: (service: PersonalRemoteAccessService) =>
          service.connectCredentialForExecutor({} as never, false),
      },
      {
        name: "connect-rotate",
        asks: { action: "rotate" },
        run: (service: PersonalRemoteAccessService) =>
          service.connectCredentialForExecutor({} as never, true),
      },
      {
        name: "connect-projection (on)",
        asks: { action: "configure", mode: "connect" },
        run: (service: PersonalRemoteAccessService) =>
          service.publishConnectProjection(ownerSession(), {
            expectedAccessRoute: signPersonalHostAccessRoute(keys, {
              authority,
              documentVersion: 2,
              purpose: "opensteer-personal-access-route",
              route: { generation: 1, kind: "connect", origin: "https://connect.test" },
            }),
            schemaVersion: 2,
            state: "ready",
          }),
      },
    ];
    for (const step of steps) {
      const attempt = async (operation: Parameters<typeof projectionDatabase>[3]) => {
        const fetch = vi.fn(async () => Response.json({}, { status: 500 }));
        const service = new PersonalRemoteAccessService({
          authority,
          database: ownerAuthority(
            projectionDatabase(issuer, `osc_${"h".repeat(43)}`, undefined, operation),
          ) as never,
          fetch,
          grantVerifier: { issuer } as never,
          identity: fakeIdentity(),
          keys,
        });
        const outcome = await step.run(service).then(
          () => "done",
          (error: { readonly message?: string }) => error.message ?? "error",
        );
        return { outcome, fetch };
      };
      // With its admitted, unfinished operation: past the check, to what the step does next.
      const carried = await attempt({ intent: step.asks, state: "running" });
      expect(carried.outcome, step.name).not.toBe(refusal);
      // Without one, for a finished or failed one, or for one that asked for something else:
      // refused before anything reaches the Opensteer account.
      for (const operation of [
        null,
        { intent: step.asks, state: "succeeded" },
        { intent: step.asks, state: "failed" },
        { intent: { action: "configure", mode: "private" }, state: "running" },
      ]) {
        const refused = await attempt(operation);
        expect(refused.outcome, `${step.name} ${JSON.stringify(operation)}`).toBe(refusal);
        expect(refused.fetch).not.toHaveBeenCalled();
      }
    }
  });

  it("refreshes projection liveness for an already-committed Connect route without a fresh operation (AD10)", async () => {
    const issuer = "https://accounts.opensteer.test";
    const keys = generateKeyPairSync("ed25519");
    const route = signPersonalHostAccessRoute(keys, {
      authority,
      documentVersion: 2,
      purpose: "opensteer-personal-access-route",
      route: { generation: 1, kind: "connect", origin: "https://connect.test" },
    });
    const mismatchedRoute = signPersonalHostAccessRoute(keys, {
      authority,
      documentVersion: 2,
      purpose: "opensteer-personal-access-route",
      route: { generation: 2, kind: "connect", origin: "https://other.connect.test" },
    });
    const fetch = vi.fn(async () =>
      Response.json({
        accessRoute: route,
        generation: 1,
        lastSeenAt: "2026-11-29T20:00:00.000Z",
        origin: "https://connect.test",
        state: "ready",
      }),
    );
    const service = new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(
        projectionDatabase(
          issuer,
          `osc_${"h".repeat(43)}`,
          { generation: 1, mode: "connect", routeOrigin: "https://connect.test" },
          { intent: { action: "configure", mode: "connect" }, state: "succeeded" },
        ),
      ) as never,
      fetch,
      grantVerifier: { issuer } as never,
      identity: fakeIdentity(),
      keys,
    });
    await expect(
      service.publishConnectProjection(ownerSession(), {
        expectedAccessRoute: route,
        schemaVersion: 2,
        state: "ready",
      }),
    ).resolves.toBeUndefined();
    await expect(
      service.publishConnectProjection(ownerSession(), {
        expectedAccessRoute: mismatchedRoute,
        schemaVersion: 2,
        state: "ready",
      }),
    ).rejects.toThrow("This changes only as part of a change you asked for in Opensteer.");
  });

  it("self-heals an already-committed Connect route without a fresh operation, tracks live reach, and exposes legacy route aliases", async () => {
    const issuer = "https://accounts.opensteer.test";
    const keys = generateKeyPairSync("ed25519");
    let now = new Date("2026-12-04T12:00:00.000Z");
    const route = signPersonalHostAccessRoute(keys, {
      authority,
      documentVersion: 2,
      purpose: "opensteer-personal-access-route",
      route: { generation: 1, kind: "connect", origin: "https://connect.test" },
    });
    const database = projectionDatabase(
      issuer,
      `osc_${"h".repeat(43)}`,
      { generation: 1, mode: "connect", routeOrigin: "https://connect.test" },
      { intent: { action: "configure", mode: "connect" }, state: "succeeded" },
    );
    const credentialResponse = {
      canonicalOrigin: authority.canonicalOrigin,
      connectorCredentialGeneration: 2,
      deploymentId: authority.deploymentId,
      hostInstanceId: authority.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(
        keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      ),
      legacyRouteOrigins: ["https://legacy.opensteerapp.test"],
      legacyRouteOriginsExpiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60_000).toISOString(),
      routeOrigin: "https://connect.test",
      tunnelToken: "t".repeat(48),
    };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/connect/provision")) return Response.json(credentialResponse);
      const body = init?.body ? (JSON.parse(String(init.body)) as { state?: string }) : {};
      return Response.json({
        accessRoute: route,
        generation: 1,
        lastSeenAt: now.toISOString(),
        origin: "https://connect.test",
        state: body.state ?? "ready",
      });
    });
    const service = new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(database) as never,
      fetch,
      grantVerifier: { issuer } as never,
      identity: fakeIdentity(),
      keys,
      now: () => now,
    });

    // Before any connector report, Connect reach is "connecting", and off/private are null.
    expect(service.reach("off")).toBeNull();
    expect(service.reach("private")).toBeNull();
    expect(service.reach("connect")).toEqual({
      state: "connecting",
      since: now.toISOString(),
    });

    // Self-heal provision (rotate=false) is admitted for an already-committed Connect route and
    // records an activity audit entry + legacy route aliases.
    const repaired = await service.connectCredentialForExecutor(
      {
        hostInstanceId: authority.hostInstanceId,
        localOrigin: authority.canonicalOrigin,
        operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
      },
      false,
    );
    expect(repaired.routeOrigin).toBe("https://connect.test");
    expect(await service.remoteOrigins()).toEqual([
      "https://connect.test",
      "https://legacy.opensteerapp.test",
    ]);
    expect(database.audits.map((row) => row.action)).toEqual(["remote-access.connect-repaired"]);
    expect(JSON.parse(database.audits[0]!.metadata as string)).toMatchObject({
      repair: true,
      by: "app-reconnect",
      rehomed: false,
    });

    // Rotate still requires an explicit rotate operation.
    await expect(
      service.connectCredentialForExecutor(
        {
          hostInstanceId: authority.hostInstanceId,
          operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
        },
        true,
      ),
    ).rejects.toThrow("This changes only as part of a change you asked for in Opensteer.");

    // Publishing ready + healthy moves reach to "live" while fresh (<150s).
    await service.publishConnectProjection(ownerSession(), {
      connector: { observedAt: now.toISOString(), state: "healthy" },
      expectedAccessRoute: route,
      schemaVersion: 2,
      state: "ready",
    });
    expect(service.reach("connect")).toEqual({ state: "live", since: now.toISOString() });

    // Stale (>150s) drops out of "live" to "connecting".
    now = new Date(now.getTime() + 151_000);
    expect(service.reach("connect")?.state).toBe("connecting");

    // Offline stays "connecting" up to 120s, then becomes "down".
    await service.publishConnectProjection(ownerSession(), {
      connector: { observedAt: now.toISOString(), state: "restarting" },
      expectedAccessRoute: route,
      schemaVersion: 2,
      state: "offline",
    });
    expect(service.reach("connect")?.state).toBe("connecting");
    now = new Date(now.getTime() + 121_000);
    expect(service.reach("connect")?.state).toBe("down");

    // Rejected connector immediately reports "down".
    await service.publishConnectProjection(ownerSession(), {
      connector: { observedAt: now.toISOString(), state: "rejected" },
      expectedAccessRoute: route,
      schemaVersion: 2,
      state: "offline",
    });
    expect(service.reach("connect")?.state).toBe("down");
  });

  it("takes Remote access away with no operation behind it, on record for the person (AD10)", async () => {
    const issuer = "https://accounts.opensteer.test";
    const keys = generateKeyPairSync("ed25519");
    const database = projectionDatabase(issuer, `osc_${"h".repeat(43)}`);
    const fetch = vi.fn(async () =>
      Response.json({
        accessRoute: null,
        generation: 1,
        lastSeenAt: null,
        origin: null,
        state: "disabled",
      }),
    );
    const service = new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(database) as never,
      fetch,
      grantVerifier: { issuer } as never,
      identity: fakeIdentity(),
      keys,
    });
    // The Mac app's startup cleanup: no operation, never refused.
    await expect(
      service.publishConnectProjection(ownerSession(), {
        expectedAccessRoute: null,
        schemaVersion: 2,
        state: "disabled",
      }),
    ).resolves.toBeUndefined();
    await service
      .revokeConnectResource(ownerSession(), {
        hostInstanceId: authority.hostInstanceId,
        operationId: `cop_${crypto.randomUUID()}`,
      })
      .catch(() => undefined);
    expect(database.audits.map((row) => row.action)).toEqual([
      "remote-access.connect-off",
      "remote-access.connect-removed",
    ]);
    // No operation behind them: the Mac app cleaning up, never the person (Activity's words).
    expect(
      database.audits.map((row) => JSON.parse(row.metadata as string) as { by: string }),
    ).toEqual([
      { narrowing: true, by: "app-cleanup" },
      { narrowing: true, by: "app-cleanup" },
    ]);
    // With the person's own Off behind it: the person.
    const asked = projectionDatabase(issuer, `osc_${"h".repeat(43)}`, undefined, {
      intent: { action: "configure", mode: "off" },
      state: "running",
    });
    await new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(asked) as never,
      fetch,
      grantVerifier: { issuer } as never,
      identity: fakeIdentity(),
      keys,
    }).publishConnectProjection(ownerSession(), {
      expectedAccessRoute: null,
      schemaVersion: 2,
      state: "disabled",
    });
    expect(asked.audits.map((row) => JSON.parse(row.metadata as string))).toEqual([
      { narrowing: true, by: "person" },
    ]);
  });

  it("refuses non-owners before any administration effect", async () => {
    const fixture = configureDatabase({ generation: 0, mode: "off", routeOrigin: null });
    const service = new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(fixture.database) as never,
      identity: fakeIdentity(),
      keys: generateKeyPairSync("ed25519"),
    });
    const caller = ownerSession("personal-remote-header");
    const session = {
      ...caller.session,
      user: { ...caller.session.user, id: createId("user") },
    };
    await expect(
      service.configure({ session }, { mode: "off", routeOrigin: null, schemaVersion: 1 }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(fixture.updated).not.toHaveBeenCalled();
  });

  it("disconnects the reachable computers exactly when the route generation moves", async () => {
    const keys = generateKeyPairSync("ed25519");
    const disconnectRunners = vi.fn(async () => undefined);
    const onRouteChanged = vi.fn((_routeOrigin: string | null) => undefined);
    const fixture = configureDatabase({ generation: 4, mode: "off", routeOrigin: null });
    const service = new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(fixture.database) as never,
      disconnectRunners,
      onRouteChanged,
      identity: fakeIdentity(),
      keys,
    });

    await expect(
      service.configure(ownerSession(), {
        mode: "private",
        routeOrigin: "https://personal.example.test",
        schemaVersion: 1,
      }),
    ).resolves.toMatchObject({ generation: 5, mode: "private" });
    expect(fixture.written).toMatchObject({
      generation: 5,
      mode: "private",
      routeOrigin: "https://personal.example.test",
    });
    expect(disconnectRunners).toHaveBeenCalledOnce();
    // The durable generation is what a reconnecting computer is checked
    // against, so it has to be committed before anything is taken away.
    expect(fixture.updated).toHaveBeenCalledBefore(disconnectRunners);
    // This Home's addresses are published from the route that committed, before the computers
    // are taken away (B1, B2): no second read that could fail.
    expect(onRouteChanged.mock.calls).toEqual([["https://personal.example.test"]]);
    expect(fixture.updated).toHaveBeenCalledBefore(onRouteChanged);
    expect(onRouteChanged).toHaveBeenCalledBefore(disconnectRunners);

    // Re-saving the settings that are already stored writes nothing and bumps
    // no generation, so it takes no connection away either.
    await expect(
      service.configure(ownerSession(), {
        mode: "private",
        routeOrigin: "https://personal.example.test",
        schemaVersion: 1,
      }),
    ).resolves.toMatchObject({ generation: 5 });
    expect(disconnectRunners).toHaveBeenCalledOnce();
    expect(onRouteChanged).toHaveBeenCalledOnce();
  });

  it("pins Account approval and publishes with the Host-owned linked credential", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const local = ownerSession();
    const hostCredential = `osc_${"h".repeat(43)}`;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(input.toString()).toBe("https://accounts.opensteer.test/v1/host/connect");
      expect(init?.headers).toMatchObject({ authorization: `Bearer ${hostCredential}` });
      return Response.json({
        accessRoute: null,
        generation: 1,
        lastSeenAt: null,
        origin: null,
        state: "disabled",
      });
    });
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(
        projectionDatabase("https://accounts.opensteer.test", hostCredential),
      ) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });

    await expect(
      service.approveAccountLink(local, {
        account: {
          issuer: "https://attacker.example",
          subject: `acct_${crypto.randomUUID()}`,
        },
        authorityEnvelope: signHostDiscovery(keys, pinnedAuthority),
        completionFormat: "sealed-v1",
        challengeCredential: `olc_${"a".repeat(43)}`,
        challengeId: `phc_${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: "That Opensteer account can’t hold this Opensteer.",
    });

    await expect(
      service.publishConnectProjection(local, {
        expectedAccessRoute: null,
        schemaVersion: 2,
        state: "disabled",
      }),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();

    await expect(
      service.publishConnectProjection(local, {
        controlApiOrigin: "https://attacker.example",
        expectedAccessRoute: null,
        hostCredential: `osc_${"a".repeat(43)}`,
        schemaVersion: 2,
        state: "disabled",
      }),
    ).rejects.toMatchObject({
      name: "ZodError",
    });
  });

  it("signs an Account-link proof for a Home on its own server, which has no Remote access", async () => {
    const keys = generateKeyPairSync("ed25519");
    const issuer = "https://accounts.opensteer.test";
    const home = { ...authority, canonicalOrigin: "https://home.opensteer.test" };
    const service = new PersonalRemoteAccessService({
      authority: home,
      database: owner.database as never,
      grantVerifier: { issuer } as never,
      identity: fakeIdentity(),
      keys,
    });
    const caller = ownerSession();
    await owner.database
      .insertInto("authSessions")
      .values({
        absoluteExpiresAt: new Date(caller.session.absoluteExpiresAt),
        deviceLabel: "Owner device",
        expiresAt: new Date(caller.session.expiresAt),
        id: caller.session.id,
        memberGeneration: "1",
        token: crypto.randomUUID(),
        userId: ownerId,
      })
      .execute();
    const challengeId = `phc_${crypto.randomUUID()}`;
    const proof = PersonalHostAccountLinkProofEnvelopeSchema.parse(
      await service.approveAccountLink(caller, {
        account: { issuer, subject: `acct_${crypto.randomUUID()}` },
        authorityEnvelope: signHostDiscovery(keys, home),
        completionFormat: "sealed-v1",
        challengeCredential: `olc_${"a".repeat(43)}`,
        challengeId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    expect(proof.document.authority).toEqual(home);
    expect(proof.document.challenge.id).toBe(challengeId);
    await expect(
      service.configure(caller, {
        mode: "private",
        routeOrigin: "https://home-route.opensteer.test",
        schemaVersion: 1,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(service.status()).resolves.toMatchObject({ mode: "off", route: null });
  });

  it("keeps the Host link until central unlink acknowledges the exact Deployment", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const link = accountLink("https://accounts.opensteer.test");
    link.state = "activating";
    const fixture = accountMutationDatabase(link);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({
          deploymentId: pinnedAuthority.deploymentId,
          unlinked: true,
        }),
      );
    const identity = fakeIdentity();
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity,
      keys,
    });

    await expect(service.removeAccountLink(ownerSession())).rejects.toMatchObject(
      accountAnswered(401),
    );
    expect(fixture.deleteLink).not.toHaveBeenCalled();
    expect(link.accountOperation).toMatchObject({ kind: "unlink" });
    expect(link.hostCredential).toBe(`osc_${"h".repeat(43)}`);
    await expect(service.removeAccountLink(ownerSession())).resolves.toBeUndefined();
    expect(fixture.deleteLink).toHaveBeenCalledOnce();
    expect(fixture.revokeConnectSessions).toHaveBeenCalledOnce();
    // The deleted logins' live connections end as a sign-out's do.
    expect(identity.announceSessionsEnded).toHaveBeenCalledWith([remoteLoginId]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries activation from the stored Host link without re-verifying an expired grant", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const link = accountLink("https://accounts.opensteer.test");
    link.state = "activating";
    const fixture = accountMutationDatabase(link);
    const verifyLink = vi.fn(async () => {
      throw new Error("expired completion grant must not be verified on exact retry");
    });
    let activationCalls = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(init).toMatchObject({
        headers: expect.objectContaining({ authorization: `Bearer ${link.hostCredential}` }),
      });
      if (input.toString() === "https://accounts.opensteer.test/v1/host/authority") {
        // The link is active only once the Host that exists now, not the one
        // that requested the link, is what the Account holds.
        expect(activationCalls).toBe(2);
        expect(init).toMatchObject({ method: "PUT" });
        expect(JSON.parse(String(init?.body))).toMatchObject({
          authorityEnvelope: { document: pinnedAuthority },
        });
        return Response.json({ deploymentId: pinnedAuthority.deploymentId, published: true });
      }
      expect(input.toString()).toBe(
        "https://accounts.opensteer.test/v1/host/personal-account-link/activate?understands=canonical-personal&understands=one-opensteer",
      );
      expect(init).toMatchObject({ method: "POST" });
      expect(JSON.parse(String(init?.body))).toEqual({
        challengeId: link.challengeId,
        linkGeneration: link.linkGeneration,
      });
      activationCalls += 1;
      if (activationCalls === 1) {
        return Response.json(
          {
            error: {
              code: "conflict",
              message: "Account-link activation has expired",
              reason: "personal-account-link-reservation-expired",
            },
          },
          { status: 409 },
        );
      }
      return Response.json({
        activated: true,
        deploymentId: pinnedAuthority.deploymentId,
        linkGeneration: link.linkGeneration,
      });
    });
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      grantVerifier: {
        issuer: link.issuer,
        verifyLink,
      } as never,
      identity: fakeIdentity(),
      keys,
    });

    const request = {
      challengeId: link.challengeId,
      sealedCompletion: {
        version: 1,
        ciphertext: "abc",
        ephemeralPublicKey: "k".repeat(43),
        nonce: "n".repeat(16),
        tag: "t".repeat(22),
      },
      resultExpiresAt: new Date(Date.now() + 60000).toISOString(),
      linkGeneration: link.linkGeneration,
      schemaVersion: 2,
    } as const;
    await expect(service.consumeAccountLink(ownerSession(), request)).rejects.toMatchObject({
      code: "conflict",
      reason: "personal-account-link-reservation-expired",
    });
    expect(link.accountOperation).toBeNull();
    await expect(service.consumeAccountLink(ownerSession(), request)).resolves.toMatchObject({
      accountLink: { generation: link.linkGeneration },
    });
    expect(verifyLink).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["activating", "active"] as const)(
    "refuses to sign a second Account-link proof while a %s link exists",
    async (state) => {
      const keys = generateKeyPairSync("ed25519");
      const pinnedAuthority = authority;
      const link = accountLink("https://accounts.opensteer.test");
      link.state = state;
      const fixture = accountMutationDatabase(link);
      const service = new PersonalRemoteAccessService({
        authority: pinnedAuthority,
        database: ownerAuthority(fixture.database) as never,
        fetch: vi.fn<typeof globalThis.fetch>(),
        grantVerifier: { issuer: link.issuer } as never,
        identity: fakeIdentity(),
        keys,
      });
      const challenge = {
        // The same Account, so this is the Host's own single-link invariant
        // rather than a mismatched-Account check.
        account: { issuer: link.issuer, subject: link.subject },
        authorityEnvelope: signHostDiscovery(keys, pinnedAuthority),
        completionFormat: "sealed-v1",
        challengeCredential: `olc_${"a".repeat(43)}`,
        challengeId: `phc_${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };

      await expect(service.approveAccountLink(ownerSession(), challenge)).rejects.toMatchObject({
        code: "conflict",
        message: "Opensteer is already in an Opensteer account.",
      });

      await expect(
        service.approveAccountLink(ownerSession(), {
          ...challenge,
          challengeId: link.challengeId,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    },
  );

  it("completes unlink when the Account definitively holds no such link", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const link = accountLink("https://accounts.opensteer.test");
    link.state = "activating";
    const fixture = accountMutationDatabase(link);
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        {
          error: {
            code: "not_found",
            message: "no link",
            reason: "personal-account-link-not-found",
          },
        },
        { status: 404 },
      ),
    );
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });

    await expect(service.removeAccountLink(ownerSession())).resolves.toBeUndefined();
    expect(fixture.deleteLink).toHaveBeenCalledOnce();
    expect(fixture.revokeConnectSessions).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  // The Mac app's fresh start after a lost reservation is exactly this sequence: the refused
  // activation leaves the row activating with nothing pending, and the ordinary removal then
  // cancels at the Account (already cancelled answers success) and drops the row.
  it("removes an activating link whose reservation the Account cancelled", async () => {
    const keys = generateKeyPairSync("ed25519");
    const link = accountLink("https://accounts.opensteer.test");
    link.state = "activating";
    const fixture = accountMutationDatabase(link);
    const paths: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(input.toString());
      paths.push(url.pathname);
      if (url.pathname === "/v1/host/personal-account-link/activate") {
        return Response.json(
          {
            error: {
              code: "conflict",
              message: "Account-link reservation was cancelled",
              reason: "personal-account-link-cancelled",
            },
          },
          { status: 409 },
        );
      }
      return Response.json({ deploymentId: authority.deploymentId, unlinked: true });
    });
    const service = new PersonalRemoteAccessService({
      authority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      grantVerifier: { issuer: link.issuer } as never,
      identity: fakeIdentity(),
      keys,
    });

    await expect(
      service.resumeAccountLink(ownerSession(), { schemaVersion: 1 }),
    ).rejects.toMatchObject({ reason: "personal-account-link-cancelled" });
    expect(link.accountOperation).toBeNull();
    expect(fixture.deleteLink).not.toHaveBeenCalled();

    await expect(service.removeAccountLink(ownerSession())).resolves.toBeUndefined();
    expect(fixture.deleteLink).toHaveBeenCalledOnce();
    expect(paths).toEqual([
      "/v1/host/personal-account-link/activate",
      "/v1/host/personal-account-link",
    ]);
  });

  it("refuses an out-of-order link removal while the Host route is Connect", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const fixture = accountMutationDatabase(accountLink("https://accounts.opensteer.test"), [
      "connect",
    ]);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });

    await expect(service.removeAccountLink(ownerSession())).rejects.toMatchObject({
      code: "conflict",
      message: "Disconnect Opensteer before removing it from its account.",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(fixture.deleteLink).not.toHaveBeenCalled();
    expect(fixture.revokeConnectSessions).not.toHaveBeenCalled();
  });

  it("keeps the unlink journal if an unexpected Connect route prevents finalization", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const fixture = accountMutationDatabase(accountLink("https://accounts.opensteer.test"), [
      "off",
      "connect",
    ]);
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        deploymentId: pinnedAuthority.deploymentId,
        unlinked: true,
      }),
    );
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });

    await expect(service.removeAccountLink(ownerSession())).rejects.toMatchObject({
      code: "conflict",
      message: "Disconnect Opensteer before removing it from its account.",
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fixture.deleteLink).not.toHaveBeenCalled();
    expect(fixture.revokeConnectSessions).not.toHaveBeenCalled();
  });

  it("clears only the Connect projection while preserving a linked private route", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const hostCredential = `osc_${"h".repeat(43)}`;
    const privateState = {
      generation: 9,
      mode: "private" as const,
      routeOrigin: "https://personal.private.opensteer.test",
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        accessRoute: null,
        generation: privateState.generation,
        origin: null,
        state: "disabled",
      });
      return Response.json({
        accessRoute: null,
        generation: privateState.generation,
        lastSeenAt: null,
        origin: null,
        state: "disabled",
      });
    });
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(
        projectionDatabase("https://accounts.opensteer.test", hostCredential, privateState),
      ) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });
    const before = await service.status();

    await expect(
      service.publishConnectProjection(ownerSession(), {
        expectedAccessRoute: null,
        schemaVersion: 2,
        state: "disabled",
      }),
    ).resolves.toBeUndefined();

    expect(await service.status()).toEqual(before);
    expect(before).toMatchObject({
      generation: privateState.generation,
      mode: "private",
      route: { document: { route: { kind: "private", origin: privateState.routeOrigin } } },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("revokes Connect through the linked Host credential with an authority-fenced operation", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const link = accountLink("https://accounts.opensteer.test");
    const fixture = accountMutationDatabase(link);
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(input.toString()).toBe("https://accounts.opensteer.test/v1/host/connect");
      expect(init).toMatchObject({
        headers: expect.objectContaining({ authorization: `Bearer ${link.hostCredential}` }),
        method: "DELETE",
      });
      return Response.json({ generation: 7, revoked: true });
    });
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(fixture.database) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });

    await expect(
      service.revokeConnectResource(ownerSession(), {
        hostInstanceId: pinnedAuthority.hostInstanceId,
        operationId: `cop_${crypto.randomUUID()}`,
      }),
    ).resolves.toEqual({ generation: 7, revoked: true });
    expect(fetch).toHaveBeenCalledOnce();

    await expect(
      service.revokeConnectResource(ownerSession(), {
        hostInstanceId: createId("hostInstance"),
        operationId: `cop_${crypto.randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("constrains explicit repair to the committed origin or Account-approved rehome and clears omitted legacy aliases", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const hostCredential = `osc_${"h".repeat(43)}`;
    const committedOrigin = "https://old.connect.opensteer.test";
    const rehomedOrigin = "https://new.connect.opensteer.test";
    const baseCredential = {
      canonicalOrigin: pinnedAuthority.canonicalOrigin,
      connectorCredentialGeneration: 3,
      deploymentId: pinnedAuthority.deploymentId,
      hostInstanceId: pinnedAuthority.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(
        keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      ),
      tunnelToken: "t".repeat(48),
    };
    let credentialReply: Record<string, unknown> = {
      ...baseCredential,
      routeOrigin: "https://unrelated.connect.opensteer.test",
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(credentialReply));
    const db = projectionDatabase(
      "https://accounts.opensteer.test",
      hostCredential,
      { generation: 2, mode: "connect", routeOrigin: committedOrigin },
      { intent: { action: "repair" }, state: "running" },
    );
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(db) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });

    // An explicit repair must refuse an unrelated origin from the Account.
    await expect(
      service.connectCredentialForExecutor(
        {
          hostInstanceId: pinnedAuthority.hostInstanceId,
          localOrigin: "http://127.0.0.1:4310",
          operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
        },
        false,
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "Opensteer’s address changed while reconnecting. Try again.",
    });

    // An explicit repair must also refuse configure() switching to an unrelated origin.
    const cfgFixture = configureDatabase(
      { generation: 2, mode: "connect", routeOrigin: committedOrigin },
      { intent: { action: "repair" }, state: "running" },
      true,
    );
    const cfgService = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(cfgFixture.database) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
    });
    await expect(
      cfgService.configure(ownerSession(), {
        mode: "connect",
        routeOrigin: "https://unrelated.connect.opensteer.test",
        schemaVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "This changes only as part of a change you asked for in Opensteer.",
    });

    // When the Account lists the committed origin as legacy, repair accepts the rehome and persists
    // the legacy alias + expiry so committing the rehome via configure() survives a Host restart
    // and stops accepting the alias once its expiry passes.
    const expiresAt = new Date(Date.parse("2026-12-04T12:00:00.000Z") + 30 * 24 * 60 * 60_000);
    let nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    const timedService = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(db) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
      now: () => new Date(nowMs),
    });
    credentialReply = {
      ...baseCredential,
      legacyRouteOrigins: [committedOrigin],
      legacyRouteOriginsExpiresAt: expiresAt.toISOString(),
      routeOrigin: rehomedOrigin,
    };
    await expect(
      timedService.connectCredentialForExecutor(
        {
          hostInstanceId: pinnedAuthority.hostInstanceId,
          localOrigin: "http://127.0.0.1:4310",
          operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
        },
        false,
      ),
    ).resolves.toMatchObject({ routeOrigin: rehomedOrigin });

    // Even if the Host restarts between connectCredentialForExecutor and configure(), the
    // Account-approved rehome target persisted in PostgreSQL lets configure() complete the move
    // without a fresh operation while still refusing unrelated origins.
    const restartedService = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(db) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
      now: () => new Date(nowMs),
    });
    await expect(
      restartedService.configure(ownerSession(), {
        mode: "connect",
        routeOrigin: "https://unrelated.connect.opensteer.test",
        schemaVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "This changes only as part of a change you asked for in Opensteer.",
    });
    await expect(
      restartedService.configure(ownerSession(), {
        mode: "connect",
        routeOrigin: rehomedOrigin,
        schemaVersion: 1,
      }),
    ).resolves.toMatchObject({ mode: "connect" });

    // A brand-new service instance after commit reads both committed and legacy origins from the
    // database before expiry, then drops the legacy origin once expired.
    const postCommitService = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(db) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
      now: () => new Date(nowMs),
    });
    expect(await postCommitService.remoteOrigins()).toEqual([rehomedOrigin, committedOrigin]);
    nowMs = expiresAt.getTime() + 1_000;
    expect(await postCommitService.remoteOrigins()).toEqual([rehomedOrigin]);

    // Fail closed: an Account response with legacy aliases but NO expiry persists no aliases.
    nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    credentialReply = {
      ...baseCredential,
      legacyRouteOrigins: [committedOrigin],
      routeOrigin: rehomedOrigin,
    };
    await expect(
      timedService.connectCredentialForExecutor(
        {
          hostInstanceId: pinnedAuthority.hostInstanceId,
          localOrigin: "http://127.0.0.1:4310",
          operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
        },
        false,
      ),
    ).resolves.toMatchObject({ routeOrigin: rehomedOrigin });
    expect(await restartedService.remoteOrigins()).toEqual([rehomedOrigin]);
  });

  describe("a Mac's reports of its reach", () => {
    const origin = "https://home.connect.opensteer.test";
    function linkedMac(account: (report: Report) => Promise<Response> | Response) {
      const keys = generateKeyPairSync("ed25519");
      const service = new PersonalRemoteAccessService({
        authority,
        database: ownerAuthority(
          projectionDatabase("https://accounts.opensteer.test", `osc_${"h".repeat(43)}`, {
            generation: 2,
            mode: "connect",
            routeOrigin: origin,
          }),
        ) as never,
        fetch: async (_input, init) => account(readReport(init)),
        grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
        identity: fakeIdentity(),
        keys,
      });
      onTestFinished(() => service.administration.close());
      const route = (generation: number) =>
        signPersonalHostAccessRoute(keys, {
          authority,
          documentVersion: 2,
          purpose: "opensteer-personal-access-route",
          route: { generation, kind: "connect", origin },
        });
      const session = ownerSession();
      return (state: "ready" | "offline", generation = 2) =>
        service.publishConnectProjection(session, {
          expectedAccessRoute: route(generation),
          schemaVersion: 2,
          state,
        });
    }

    it("tell that it is back although the last one was lost", async () => {
      let online = true;
      const sent: string[] = [];
      const report = linkedMac(({ answer, state }) => {
        sent.push(state);
        if (!online) throw new TypeError("fetch failed");
        return answer();
      });
      await report("ready");
      online = false;
      await expect(report("offline")).rejects.toThrow();
      online = true;
      await report("ready");
      expect(sent).toEqual(["ready", "offline", "ready"]);
    });

    it("are sent in the order they were made, although the first waits for its owner check", async () => {
      const asked = Promise.withResolvers<void>();
      const slow = Promise.withResolvers<void>();
      const sent: string[] = [];
      const report = linkedMac(({ answer, state }) => {
        sent.push(state);
        return answer();
      });
      ownerCheck.held = { asked: asked.resolve, until: slow.promise };
      const first = report("offline");
      await asked.promise;
      const newest = report("ready");
      // Nothing of the second goes out before the first is through.
      const early = await Promise.race([
        newest.then(() => "sent"),
        setTimeoutPromise(300, "waits"),
      ]);
      slow.resolve();
      await Promise.all([first, newest]);
      expect({ early, sent }).toEqual({ early: "waits", sent: ["offline", "ready"] });
    });

    it("are each refused or taken for themselves, also while they wait", async () => {
      const slow = Promise.withResolvers<void>();
      const sent: string[] = [];
      const report = linkedMac(async ({ answer, state }) => {
        sent.push(state);
        if (sent.length === 1) await slow.promise;
        return answer();
      });
      const first = report("ready");
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const outdated = expect(report("ready", 1)).rejects.toThrow();
      const newest = report("offline");
      slow.resolve();
      await Promise.all([first, outdated, newest]);
      expect(sent).toEqual(["ready", "offline"]);
    });
  });

  describe("a Cloud Computer's reports of its reach, on a real database", () => {
    const issuer = "https://accounts.opensteer.test";
    const first = "https://first.connect.opensteer.test";
    let fixture: typeof owner;
    beforeAll(async () => {
      fixture = await (
        await import("../runtime/personal-owner.test-support.js")
      ).createPersonalOwnerFixture(createId("user"));
    });
    afterAll(async () => {
      await fixture?.close();
    });

    async function linkedHome(account: (report: Report) => Promise<Response> | Response) {
      const { database } = fixture;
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
        .set({ generation: 1, mode: "connect", routeOrigin: first })
        .execute();
      const keys = generateKeyPairSync("ed25519");
      let provisioned = first;
      const service = new PersonalRemoteAccessService({
        authority,
        database,
        fetch: async (input, init) =>
          String(input).endsWith("/connect/provision")
            ? Response.json({
                canonicalOrigin: authority.canonicalOrigin,
                connectorCredentialGeneration: 1,
                deploymentId: authority.deploymentId,
                hostInstanceId: authority.hostInstanceId,
                hostKeyFingerprint: hostKeyFingerprint(
                  keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
                ),
                routeOrigin: provisioned,
                tunnelToken: "t".repeat(48),
              })
            : account(readReport(init)),
        grantVerifier: { issuer } as never,
        identity: fakeIdentity(),
        keys,
        managed: true,
      });
      onTestFinished(() => service.administration.close());
      return {
        moveTo: async (origin: string) => {
          provisioned = origin;
          await service.ensureManagedConnect("http://127.0.0.1:4310");
        },
        owed: async () =>
          (
            await database
              .selectFrom("personalRemoteAccountLink")
              .select("accountOperation")
              .executeTakeFirstOrThrow()
          ).accountOperation,
        service,
      };
    }

    it("tells of its new address although the Account never takes the last report of the old one", async () => {
      const second = "https://second.connect.opensteer.test";
      const sent: string[] = [];
      const { moveTo, owed, service } = await linkedHome(({ answer, origin, state }) => {
        sent.push(`${state} ${origin}`);
        return origin === first ? new Response(null, { status: 409 }) : answer();
      });
      await expect(service.publishManagedProjection("offline")).rejects.toThrow();
      await moveTo(second);
      await service.publishManagedProjection("ready");
      expect(sent).toEqual([`offline ${first}`, `ready ${second}`]);
      expect(await owed()).toBeNull();
    });

    it("sends one at a time, and of those that waited only the newest", async () => {
      const slow = Promise.withResolvers<void>();
      const sent: string[] = [];
      const { owed, service } = await linkedHome(async ({ answer, state }) => {
        sent.push(state);
        if (sent.length === 1) await slow.promise;
        return answer();
      });
      // The second is asked for before the first is even written down.
      const reports = [
        service.publishManagedProjection("offline"),
        service.publishManagedProjection("ready"),
        service.publishManagedProjection("offline"),
        service.publishManagedProjection("ready"),
      ];
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      reports.push(service.publishManagedProjection("offline"));
      reports.push(service.publishManagedProjection("ready"));
      slow.resolve();
      await Promise.all(reports);
      expect(sent).toEqual(["ready", "ready"]);
      expect(await owed()).toBeNull();
    });

    it("goes on after a report that failed, whoever waited behind it", async () => {
      const connection = Promise.withResolvers<void>();
      const sent: string[] = [];
      const { service } = await linkedHome(async ({ answer, state }) => {
        sent.push(state);
        if (state === "offline") await connection.promise;
        return answer();
      });
      const lost = expect(service.publishManagedProjection("offline")).rejects.toThrow();
      await vi.waitFor(() => expect(sent).toEqual(["offline"]));
      const ready = service.publishManagedProjection("ready");
      connection.reject(new TypeError("fetch failed"));
      await lost;
      await ready;
      expect(sent).toEqual(["offline", "ready"]);
    });
  });

  it("transitions stale-ready and never-published Connect reach to down", async () => {
    const keys = generateKeyPairSync("ed25519");
    const pinnedAuthority = authority;
    const hostCredential = `osc_${"h".repeat(43)}`;
    let nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    const routeOrigin = "https://home.connect.opensteer.test";
    const connectState = { generation: 2, mode: "connect" as const, routeOrigin };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly accessRoute?: unknown;
        readonly generation?: number;
        readonly origin?: string | null;
        readonly state?: string;
      };
      return Response.json({
        accessRoute: body.accessRoute ?? null,
        generation: body.generation ?? 2,
        lastSeenAt: new Date(nowMs).toISOString(),
        origin: body.origin ?? routeOrigin,
        state: body.state ?? "ready",
      });
    });
    const service = new PersonalRemoteAccessService({
      authority: pinnedAuthority,
      database: ownerAuthority(
        projectionDatabase("https://accounts.opensteer.test", hostCredential, connectState),
      ) as never,
      fetch,
      grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
      identity: fakeIdentity(),
      keys,
      now: () => new Date(nowMs),
    });

    // Never-published Connect starts in connecting, then transitions to down after 2 minutes.
    expect(service.reach("connect")?.state).toBe("connecting");
    nowMs += 121_000;
    expect(service.reach("connect")?.state).toBe("down");

    // Publishing ready moves to live, refuses caller-supplied legacyRouteOrigins, and turns down
    // if heartbeats stop arriving past the stale threshold (270s).
    const status = await service.status();
    await expect(
      service.publishConnectProjection(ownerSession(), {
        expectedAccessRoute: status.route,
        legacyRouteOrigins: ["https://spoofed.example"],
        schemaVersion: 2,
        state: "ready",
      }),
    ).rejects.toMatchObject({ name: "ZodError" });
    await service.publishConnectProjection(ownerSession(), {
      expectedAccessRoute: status.route,
      schemaVersion: 2,
      state: "ready",
    });
    expect(await service.remoteOrigins()).toEqual([routeOrigin]);
    expect(service.reach("connect")?.state).toBe("live");
    nowMs += 271_000;
    expect(service.reach("connect")?.state).toBe("down");
    service.administration.close();
  });
});

function ownerSession(
  credentialKind: HostCredentialKind = "browser-cookie",
): AuthenticatedHostSession {
  const now = new Date();
  return {
    credentialKind,
    session: {
      absoluteExpiresAt: new Date(now.getTime() + 60_000).toISOString(),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      id: createId("authSession"),
      user: {
        disabledAt: null,
        displayName: "You",
        email: "owner@personal.opensteer.invalid",
        emailVerified: true,
        id: ownerId,
        image: null,
      },
    },
    surface: credentialKind === "browser-cookie" ? "canonical" : "personal-remote",
  };
}

/**
 * One optional row behind the chained builder, which is how both the
 * an absent singleton read.
 */
function rowQuery<T>(row: T) {
  return {
    execute: vi.fn(async () => []),
    innerJoin() {
      return this;
    },
    selectAll() {
      return this;
    },
    orderBy() {
      return this;
    },
    limit() {
      return this;
    },
    forUpdate() {
      return this;
    },
    executeTakeFirst: vi.fn(async () => row),
    forShare() {
      return this;
    },
    select() {
      return this;
    },
    where() {
      return this;
    },
  };
}

/**
 * The one stored remote-access row, answered from a mutable state object so a
 * second `configure` reads back exactly what the first one wrote.
 */
function configureDatabase(
  initial: {
    readonly generation: number;
    readonly mode: "off" | "connect" | "private";
    readonly routeOrigin: string | null;
  },
  /** The latest Remote access operation: by default, the person's unfinished request for private. */
  operation: { readonly intent: Record<string, unknown>; readonly state: string } | null = {
    intent: { action: "configure", mode: "private" },
    state: "running",
  },
  accountLinkActive = false,
) {
  let state = { ...initial };
  const operationQuery = rowQuery(operation ?? undefined);
  const remoteAccessQuery = {
    executeTakeFirstOrThrow: vi.fn(async () => state),
    forNoKeyUpdate() {
      return this;
    },
    leftJoin() {
      return this;
    },
    select() {
      return this;
    },
    selectAll() {
      return this;
    },
    where() {
      return this;
    },
  };
  const marker = rowQuery(undefined);
  const accountLinkQuery = rowQuery(
    accountLinkActive
      ? {
          singletonKey: "opensteer-account",
          state: "active",
          accountOperation: null,
        }
      : undefined,
  );
  const written: { generation?: number; mode?: string; routeOrigin?: string | null } = {};
  const updated = vi.fn(async () => ({ numUpdatedRows: 1n }));
  const updateQuery = {
    executeTakeFirstOrThrow: updated,
    set(values: { generation: number; mode: typeof state.mode; routeOrigin: string | null }) {
      Object.assign(written, values);
      state = { generation: values.generation, mode: values.mode, routeOrigin: values.routeOrigin };
      return this;
    },
    where() {
      return this;
    },
  };
  const deleteQuery = {
    execute: vi.fn(async () => []),
    returning() {
      return this;
    },
    where() {
      return this;
    },
  };
  const transaction = {
    deleteFrom: vi.fn(() => deleteQuery),
    getExecutor: () => ({
      adapter,
      compileQuery: () => ({}),
      executeQuery: vi.fn(async () => ({ rows: [] })),
      transformQuery: (node: unknown) => node,
    }),
    selectFrom: vi.fn((table: string) =>
      table === "personalRemoteAccess"
        ? remoteAccessQuery
        : table === "personalRemoteAccountLink"
          ? accountLinkQuery
          : table === "authSessions"
            ? liveSessionQuery()
            : table === "personalRemoteAdministration"
              ? operationQuery
              : marker,
    ),
    updateTable: vi.fn(() => updateQuery),
  };
  return {
    database: {
      selectFrom: vi.fn((table: string) =>
        table === "personalRemoteAccess" ? remoteAccessQuery : accountLinkQuery,
      ),
      transaction: () => ({ execute: (run: (value: unknown) => unknown) => run(transaction) }),
    },
    updated,
    written,
  };
}

function projectionDatabase(
  linkedIssuer: string,
  hostCredential: string,
  remoteAccessState: {
    readonly generation: number;
    readonly mode: "off" | "connect" | "private";
    readonly routeOrigin: string | null;
  } = { generation: 1, mode: "off", routeOrigin: null },
  /** The latest Remote access operation; none by default. */
  operation: { readonly intent: Record<string, unknown>; readonly state: string } | null = null,
) {
  const operationQuery = rowQuery(operation ?? undefined);
  /** What the steps put on record for the person's activity. */
  const audits: Record<string, unknown>[] = [];
  const link = {
    accountOperation: null as import("kysely").Selectable<
      import("@opensteer/database").DatabaseSchema["personalRemoteAccountLink"]
    >["accountOperation"],
    challengeId: `phc_${crypto.randomUUID()}`,
    grantId: `phg_${crypto.randomUUID()}`,
    hostCredential,
    issuer: linkedIssuer,
    linkGeneration: "g".repeat(43),
    state: "active",
    singletonKey: "opensteer-account",
    subject: `acct_${crypto.randomUUID()}`,
  };
  const storedAccess: {
    generation: number;
    mode: "off" | "connect" | "private";
    routeOrigin: string | null;
    legacyRouteOrigins: readonly string[];
    legacyRouteOriginsExpiresAt: Date | null;
    pendingRehomeOrigin: string | null;
  } = {
    ...remoteAccessState,
    legacyRouteOrigins: [],
    legacyRouteOriginsExpiresAt: null,
    pendingRehomeOrigin: null,
  };
  const remoteAccessQuery = {
    executeTakeFirstOrThrow: vi.fn(async () => ({
      ...storedAccess,
      accountIssuer: link.issuer,
      accountGeneration: link.linkGeneration,
      accountState: link.state,
      accountSubject: link.subject,
    })),
    forNoKeyUpdate() {
      return this;
    },
    leftJoin() {
      return this;
    },
    select() {
      return this;
    },
    selectAll() {
      return this;
    },
    where() {
      return this;
    },
  };
  const linkQuery = {
    forNoKeyUpdate() {
      return this;
    },
    forShare() {
      return this;
    },
    forUpdate() {
      return this;
    },
    executeTakeFirst: vi.fn(async () => link),
    leftJoin() {
      return this;
    },
    select() {
      return this;
    },
    selectAll() {
      return this;
    },
    where() {
      return this;
    },
  };
  const emptyRowQuery = rowQuery(undefined);
  const deleteQuery = {
    execute: vi.fn(async () => []),
    returning() {
      return this;
    },
    where() {
      return this;
    },
  };
  return {
    audits,
    selectFrom: vi.fn((table: string) =>
      table === "personalRemoteAccess"
        ? remoteAccessQuery
        : table === "personalRemoteAdministration"
          ? operationQuery
          : table === "personalRemoteAccountLink"
            ? linkQuery
            : emptyRowQuery,
    ),
    transaction: () => ({
      execute: (run: (value: unknown) => unknown) =>
        run({
          deleteFrom: vi.fn(() => deleteQuery),
          getExecutor: () => ({
            adapter,
            compileQuery: () => ({}),
            executeQuery: vi.fn(async () => ({ rows: [] })),
            transformQuery: (node: unknown) => node,
          }),
          insertInto: (table: string) => ({
            values(row: Record<string, unknown>) {
              if (table === "securityAudit") audits.push(row);
              return this;
            },
            execute: async () => [],
          }),
          updateTable: (table: string) => ({
            set(values: Record<string, unknown>) {
              if (table === "personalRemoteAccess") {
                if (typeof values.generation === "number") {
                  storedAccess.generation = values.generation;
                }
                if (typeof values.legacyRouteOrigins === "string") {
                  storedAccess.legacyRouteOrigins = JSON.parse(
                    values.legacyRouteOrigins,
                  ) as readonly string[];
                } else if (Array.isArray(values.legacyRouteOrigins)) {
                  storedAccess.legacyRouteOrigins = values.legacyRouteOrigins as readonly string[];
                }
                if ("legacyRouteOriginsExpiresAt" in values) {
                  storedAccess.legacyRouteOriginsExpiresAt =
                    (values.legacyRouteOriginsExpiresAt as Date | null) ?? null;
                }
                if ("pendingRehomeOrigin" in values) {
                  storedAccess.pendingRehomeOrigin =
                    (values.pendingRehomeOrigin as string | null) ?? null;
                }
                if (typeof values.mode === "string") {
                  storedAccess.mode = values.mode as typeof storedAccess.mode;
                }
                if ("routeOrigin" in values) {
                  storedAccess.routeOrigin = (values.routeOrigin as string | null) ?? null;
                }
              } else {
                Object.assign(link, values);
              }
              return this;
            },
            where() {
              return this;
            },
            executeTakeFirstOrThrow: async () => ({ numUpdatedRows: 1n }),
          }),
          selectFrom: vi.fn((table: string) =>
            table === "authSessions"
              ? liveSessionQuery()
              : table === "personalRemoteAccess"
                ? remoteAccessQuery
                : table === "personalRemoteAdministration"
                  ? operationQuery
                  : table === "personalRemoteAccountLink"
                    ? linkQuery
                    : emptyRowQuery,
          ),
        }),
    }),
  };
}

function accountLink(issuer: string) {
  return {
    accountOperation: null as import("kysely").Selectable<
      import("@opensteer/database").DatabaseSchema["personalRemoteAccountLink"]
    >["accountOperation"],
    challengeId: `phc_${crypto.randomUUID()}`,
    grantId: `phg_${crypto.randomUUID()}`,
    hostCredential: `osc_${"h".repeat(43)}`,
    issuer,
    linkGeneration: "g".repeat(43),
    linkedAt: new Date(),
    singletonKey: "opensteer-account" as const,
    state: "active" as "activating" | "active",
    subject: `acct_${crypto.randomUUID()}`,
    updatedAt: new Date(),
  };
}

function accountMutationDatabase(
  link: ReturnType<typeof accountLink>,
  remoteModes: readonly ("connect" | "off" | "private")[] = ["off"],
) {
  const emptyQuery = rowQuery(undefined);
  let remoteModeRead = 0;
  const remoteAccessQuery = {
    executeTakeFirstOrThrow: vi.fn(async () => ({
      mode: remoteModes[Math.min(remoteModeRead++, remoteModes.length - 1)],
    })),
    forShare() {
      return this;
    },
    select() {
      return this;
    },
    where() {
      return this;
    },
  };
  const linkQuery = {
    executeTakeFirst: vi.fn(async () => link),
    executeTakeFirstOrThrow: vi.fn(async () => link),
    forUpdate() {
      return this;
    },
    forNoKeyUpdate() {
      return this;
    },
    leftJoin() {
      return this;
    },
    select() {
      return this;
    },
    selectAll() {
      return this;
    },
    where() {
      return this;
    },
  };
  const deleteLink = vi.fn(async () => ({ numDeletedRows: 1n }));
  const deleteQuery = {
    executeTakeFirst: deleteLink,
    where() {
      return this;
    },
  };
  const revokeConnectSessions = vi.fn(async () => [{ id: remoteLoginId }]);
  const updateLinkQuery = {
    executeTakeFirstOrThrow: vi.fn(async () => ({ numUpdatedRows: 1n })),
    set(values: Partial<typeof link>) {
      Object.assign(link, values);
      return this;
    },
    where() {
      return this;
    },
  };
  const authSessionDeleteQuery = {
    execute: revokeConnectSessions,
    returning() {
      return this;
    },
    where() {
      return this;
    },
  };
  const transaction = {
    insertInto: () => ({
      values() {
        return this;
      },
      execute: async () => [],
    }),
    deleteFrom: vi.fn((table: string) =>
      table === "personalRemoteAccountLink"
        ? deleteQuery
        : table === "personalAccountLinkKeys"
          ? {
              execute: async () => [],
              where() {
                return this;
              },
            }
          : authSessionDeleteQuery,
    ),
    getExecutor: () => ({
      adapter,
      compileQuery: () => ({}),
      executeQuery: vi.fn(async () => ({ rows: [] })),
      transformQuery: (node: unknown) => node,
    }),
    updateTable: vi.fn(() => updateLinkQuery),
    selectFrom: vi.fn((table: string) => {
      if (table === "personalRemoteAccess") return remoteAccessQuery;
      if (table === "personalRemoteAccountLink") return linkQuery;
      if (table === "authSessions") return liveSessionQuery();
      return emptyQuery;
    }),
  };
  const statusRemoteAccessQuery = {
    executeTakeFirstOrThrow: vi.fn(async () => ({
      generation: 0,
      mode: "off",
      routeOrigin: null,
      accountIssuer: link.issuer,
      accountGeneration: link.linkGeneration,
      accountState: link.state,
      accountSubject: link.subject,
    })),
    leftJoin() {
      return this;
    },
    select() {
      return this;
    },
    selectAll() {
      return this;
    },
    where() {
      return this;
    },
  };
  return {
    database: {
      selectFrom: vi.fn((table: string) =>
        table === "personalRemoteAccess" ? statusRemoteAccessQuery : linkQuery,
      ),
      transaction: () => ({ execute: (run: (value: unknown) => unknown) => run(transaction) }),
      updateTable: vi.fn(() => updateLinkQuery),
      deleteFrom: () => ({
        where() {
          return this;
        },
        execute: async () => [],
      }),
    },
    deleteLink,
    revokeConnectSessions,
  };
}

const remoteLoginId = "ses_00000000-0000-4000-8000-000000000042";

type Report = ReturnType<typeof readReport>;

/** What the Home told its Account about its reach, and the Account's answer that it took it. */
function readReport(init: RequestInit | undefined) {
  const { accessRoute, generation, origin, state } = JSON.parse(String(init?.body)) as {
    readonly accessRoute: unknown;
    readonly generation: number;
    readonly origin: string;
    readonly state: string;
  };
  return {
    answer: () => Response.json({ accessRoute, generation, lastSeenAt: null, origin, state }),
    origin,
    state,
  };
}

function fakeIdentity() {
  return { announceSessionsEnded: vi.fn() } as unknown as IdentityService & {
    readonly announceSessionsEnded: ReturnType<typeof vi.fn>;
  };
}

function liveSessionQuery() {
  return rowQuery({ id: createId("authSession"), deviceLabel: "Owner device", userAgent: null });
}

/** The Account answered with this status; its technical line stays out of the message. */
function accountAnswered(status: number) {
  return { request: expect.stringContaining(`HTTP ${status}`), status };
}
