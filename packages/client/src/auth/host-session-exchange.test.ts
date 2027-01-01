import {
  createId,
  type DeploymentId,
  type NativeOAuthApplication,
  type PersonalRemoteSessionDelivery,
} from "@opensteer/core";
import {
  AccountHostSessionGrantSchema,
  ControlPlaneAccountIdSchema,
  IssueAccountHostSessionGrantResponseSchema,
  PersonalHostAccessAuthoritySchema,
  PersonalHostAccessRouteEnvelopeSchema,
  type AccountHostSessionGrant,
  type IssuePersonalAccountHostSessionGrantRequest,
  type PersonalHostAccessAuthority,
} from "@opensteer/control-plane-protocol";
import { sessionExchangePath } from "@opensteer/protocol";
import {
  statesApiVersion,
  type HostDiscoveryDocument,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import { describe, expect, it, vi } from "vitest";
import { AccountDeploymentDirectoryService } from "../connections/account-deployment-directory.js";
import {
  DeploymentConnectionSchema,
  type AttachmentConnection,
  type DeploymentConnection,
} from "../connections/deployment-catalog.js";
import { resolveConnection, type ResolvedConnection } from "../connections/connection-resolver.js";
import {
  signTestDiscoveryEnvelope,
  signTestPersonalAccessRoute,
  testHostAuthorityKeys,
  type TestHostAuthorityKeys,
} from "../test-support/index.js";
import {
  credentialKindFor,
  HostSessionExchange,
  type HostSessionExchangeError,
} from "./host-session-exchange.js";
import { HostSession } from "./host-session.js";

describe("credentialKindFor", () => {
  it("derives the arm from the resolved access, never from a caller's choice", () => {
    expect(credentialKindFor("connect", ["connect-grant"])).toBe("account-connect-grant");
    // A Host that signs its own users in, a Private route, and a Personal Host running on this
    // computer exchange nothing.
    expect(credentialKindFor("private", ["pairing-code"])).toBeNull();
    expect(credentialKindFor("native", ["password"])).toBeNull();
    expect(credentialKindFor("owner", [])).toBeNull();
    // The Host has to offer the arm the route reaches it through.
    expect(credentialKindFor("connect", ["pairing-code"])).toBeNull();
    expect(credentialKindFor("private", ["connect-grant"])).toBeNull();
  });
});

describe("HostSessionExchange", () => {
  it("binds each one-use Connect grant to the exact signed route and spends it on that origin", async () => {
    const fixture = exchangeFixture();
    const connection = remoteConnection("connect", 7);

    await fixture.exchange.establish(resolve(connection));
    await fixture.exchange.establish(resolve(connection));

    expect(fixture.account.personalGrantCalls).toEqual([
      {
        deploymentId: connection.authority.document.deploymentId,
        request: {
          clientSurface: "desktop",
          expectedAuthority: connection.authority.document,
          expectedRoute: connection.personalAccessRoute,
          targetKind: "personal-connect",
        },
      },
      {
        deploymentId: connection.authority.document.deploymentId,
        request: {
          clientSurface: "desktop",
          expectedAuthority: connection.authority.document,
          expectedRoute: connection.personalAccessRoute,
          targetKind: "personal-connect",
        },
      },
    ]);
    expect(new Set(fixture.account.issued).size).toBe(2);
    expect(fixture.requests.map(({ url }) => url)).toEqual([
      `${connection.personalAccessRoute!.document.route.origin}${sessionExchangePath}`,
      `${connection.personalAccessRoute!.document.route.origin}${sessionExchangePath}`,
    ]);
    expect(JSON.parse(String(fixture.requests[0]?.init.body))).toEqual({
      credential: {
        expectedRoute: connection.personalAccessRoute,
        grant: fixture.account.issued[0],
        kind: "account-connect-grant",
      },
      credentialDelivery: "cookie",
      schemaVersion: 2,
    });
  });

  it("signs in once for two that ask at the same time, and again for one the first left without", async () => {
    const fixture = exchangeFixture();
    const resolved = resolve(remoteConnection("connect", 7));
    const [first, second] = await Promise.all([
      fixture.exchange.establish(resolved),
      fixture.exchange.establish(resolved),
    ]);
    expect(second).toBe(first);
    expect(fixture.requests).toHaveLength(1);

    const gate = Promise.withResolvers<void>();
    fixture.exchangeGate.current = gate.promise;
    const stop = new AbortController();
    const stopped = fixture.exchange.establish(resolved, { signal: stop.signal });
    const other = fixture.exchange.establish(resolved);
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(2));
    stop.abort(new Error("Its window closed"));
    gate.resolve();
    await expect(stopped).rejects.toThrow("Its window closed");
    await expect(other).resolves.toMatchObject({ credentialDelivery: "cookie" });
    expect(fixture.requests).toHaveLength(3);
  });

  it("asks for the delivery its own application can hold, and nothing else", async () => {
    const phone = exchangeFixture("mobile");
    const connection = remoteConnection("connect", 7);

    const established = await phone.exchange.establish(resolve(connection));

    expect(phone.account.personalGrantCalls[0]?.request.clientSurface).toBe("native");
    expect(JSON.parse(String(phone.requests[0]?.init.body))).toMatchObject({
      credentialDelivery: "header",
      schemaVersion: 2,
    });
    // The credential is handed to the caller rather than kept: only the
    // application knows where a native build may store one.
    expect(established.credentialDelivery).toBe("header");
    if (established.credentialDelivery !== "header") throw new Error("Expected header delivery");
    expect(established.credential.token).toMatch(/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9+/]{43}=$/u);
  });

  it("refuses a session returned in a delivery it did not ask for", async () => {
    const fixture = exchangeFixture();
    fixture.deliveryOverride.current = "header";

    await expect(
      fixture.exchange.establish(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject({ outcome: "unavailable" });
  });

  it("leaves a Private route without pairing exchange while still allowing session probe", async () => {
    const fixture = exchangeFixture();
    const connection = remoteConnection("private", 11);

    expect(fixture.exchange.supports(resolve(connection))).toBe(false);
    await expect(fixture.exchange.probe(resolve(connection))).resolves.toBe("authenticated");
    await expect(fixture.exchange.establish(resolve(connection))).rejects.toThrow(
      /does not open a session/u,
    );
    expect(fixture.account.personalGrantCalls).toEqual([]);
  });

  it("leaves an attachment with no exchangeable credential to its own authorization", async () => {
    const fixture = exchangeFixture();
    const selfHosted = selfHostedConnection();

    expect(fixture.exchange.supports(resolve(selfHosted))).toBe(false);
    await expect(fixture.exchange.probe(resolve(selfHosted))).rejects.toThrow(
      /does not open a session/u,
    );
    await expect(fixture.exchange.establish(resolve(selfHosted))).rejects.toThrow(
      /does not open a session/u,
    );
    expect(fixture.requests).toHaveLength(0);
  });

  it("reports only an actual 401 as unauthenticated and throttles that negative probe", async () => {
    const fixture = exchangeFixture();
    const connection = remoteConnection("connect", 7);
    fixture.probeStatus.current = 401;

    await expect(fixture.exchange.probe(resolve(connection))).resolves.toBe("unauthenticated");
    await expect(fixture.exchange.probe(resolve(connection))).resolves.toBe("unauthenticated");

    expect(fixture.requests).toHaveLength(1);
  });

  it("checks the cookie the Host sees now even after a refusal just before sign-in", async () => {
    const fixture = exchangeFixture();
    const resolved = resolve(remoteConnection("connect", 7));
    fixture.probeStatus.current = 401;
    await expect(fixture.exchange.probe(resolved)).resolves.toBe("unauthenticated");
    fixture.probeStatus.current = 200;
    await expect(fixture.exchange.probe(resolved, { fresh: true })).resolves.toBe("authenticated");
    expect(fixture.account.personalGrantCalls).toEqual([]);
    expect(fixture.requests).toHaveLength(2);
  });

  it("answers Host admission the same way for every arm and never hides an unreachable Host", async () => {
    for (const connection of [remoteConnection("connect", 7), remoteConnection("private", 8)]) {
      const blocked = exchangeFixture();
      blocked.probeStatus.current = 403;
      await expect(blocked.exchange.probe(resolve(connection))).resolves.toBe("blocked");

      const unavailable = exchangeFixture();
      unavailable.probeStatus.current = 503;
      await expect(unavailable.exchange.probe(resolve(connection))).rejects.toMatchObject({
        outcome: "unavailable",
      });

      const offline = exchangeFixture();
      offline.probeFailure.current = new TypeError("network offline");
      await expect(offline.exchange.probe(resolve(connection))).rejects.toThrow(/network offline/u);
      await expect(offline.exchange.probe(resolve(connection))).rejects.toThrow(/network offline/u);
      expect(offline.requests).toHaveLength(2);
    }
  });

  it("takes a 404 without the Host's own words for a Host that is not there yet", async () => {
    const resolved = resolve(remoteConnection("connect", 7));
    const refusal = { ok: false, error: { code: "not_found", message: "Gone", retryable: false } };

    // As a route answers while the computer behind it is still coming up.
    const starting = exchangeFixture();
    starting.probeStatus.current = 404;
    starting.probeBody.current = "App not found";
    await expect(starting.exchange.probe(resolved)).rejects.toMatchObject({
      outcome: "unavailable",
    });
    starting.exchangeStatus.current = 404;
    starting.exchangeBody.current = "App not found";
    await expect(starting.exchange.establish(resolved)).rejects.toMatchObject({
      outcome: "unavailable",
    });

    const refused = exchangeFixture();
    refused.probeStatus.current = 404;
    refused.probeBody.current = refusal;
    await expect(refused.exchange.probe(resolved)).resolves.toBe("blocked");
    refused.exchangeStatus.current = 404;
    refused.exchangeBody.current = refusal;
    await expect(refused.exchange.establish(resolved)).rejects.toMatchObject({
      outcome: "blocked",
    });
  });

  it.each([
    ["HTML 401", 401, null, "unavailable"],
    ["temporary Account 401", 401, "unauthorized", "unavailable"],
    ["service unavailable", 503, "unavailable", "unavailable"],
    ["forbidden", 403, "forbidden", "blocked"],
    ["not found", 404, "not_found", "blocked"],
    ["signed out", null, null, "needs-sign-in"],
  ] as const)("handles a failed Connect grant when %s", async (_, status, code, outcome) => {
    const connection = remoteConnection("connect", 7);
    const resolved = resolve(connection);
    const identity = {
      issuer: "https://accounts.opensteer.test",
      subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
    };
    const requestGrant = vi.fn(async () => {
      if (status === null) throw new Error("No Account is signed in.");
      return code
        ? Response.json({ error: { code, message: "Sign in" } }, { status })
        : new Response("<h1>Network sign-in</h1>", {
            status,
            headers: { "content-type": "text/html" },
          });
    });
    const account = new AccountDeploymentDirectoryService({
      accountOrigin: identity.issuer,
      authorization: {
        accountIdentity: () => (status === null ? null : identity),
        accountAuthorizationLease: async () =>
          status === null
            ? null
            : {
                ...identity,
                authorization: "Bearer account",
                signal: new AbortController().signal,
              },
      },
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: requestGrant,
    });
    const host = vi.fn(async () => new Response(null, { status: 401 }));
    const accountCredentialRejected = vi.fn();
    const sessions = new HostSession({
      accountCredentialRejected,
      attachment: {
        current: async () => ({ connection, resolved }),
        currentKey: () => resolved.key,
      },
      clearDeploymentSession: vi.fn(),
      exchange: new HostSessionExchange({ account, application: "desktop", fetch: host }),
      localOwner: { ownsHostSession: () => false, recoverOwnerSession: vi.fn() },
      oauth: {
        abandonHostSignIn: vi.fn(),
        hostCredentialState: vi.fn(),
        recoverHostAuthorization: vi.fn(),
        signInHome: vi.fn(),
        signOutHost: vi.fn(),
        subscribe: () => vi.fn(),
        subscribeHostCredentials: () => vi.fn(),
      },
    });
    try {
      const attempt = sessions.establish(resolved.deploymentId);
      if (outcome === "unavailable") {
        await expect
          .soft(attempt)
          .rejects.toMatchObject({ code: outcome, classification: "transient" });
      } else {
        await expect(attempt).resolves.toMatchObject({ outcome });
      }
      expect(requestGrant).toHaveBeenCalledTimes(status === null ? 0 : 1);
      expect(host).toHaveBeenCalledOnce();
      expect(accountCredentialRejected).toHaveBeenCalledTimes(outcome === "needs-sign-in" ? 1 : 0);
    } finally {
      sessions.dispose();
    }
  });

  it("classifies a refused exchange by what the operator would have to change", async () => {
    const account = exchangeFixture();
    account.exchangeStatus.current = 403;
    await expect(
      account.exchange.establish(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject(
      expect.objectContaining<Partial<HostSessionExchangeError>>({ outcome: "blocked" }),
    );

    const offline = exchangeFixture();
    offline.exchangeStatus.current = 503;
    await expect(
      offline.exchange.establish(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject(
      expect.objectContaining<Partial<HostSessionExchangeError>>({
        outcome: "unavailable",
      }),
    );

    const tooOld = exchangeFixture();
    tooOld.exchangeStatus.current = 426;
    await expect(
      tooOld.exchange.establish(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject(
      expect.objectContaining<Partial<HostSessionExchangeError>>({
        outcome: "blocked",
        reason: "client-too-old",
      }),
    );

    const unsupportedVersionError = {
      ok: false,
      error: {
        code: "bad_request",
        message: "Update Opensteer to connect to this Host.",
        reason: "unsupported-version",
        retryable: false,
      },
    };
    const exchange400 = exchangeFixture();
    exchange400.exchangeStatus.current = 400;
    exchange400.exchangeBody.current = unsupportedVersionError;
    await expect(
      exchange400.exchange.establish(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject(
      expect.objectContaining<Partial<HostSessionExchangeError>>({
        outcome: "blocked",
        reason: "client-too-old",
      }),
    );

    const probe400 = exchangeFixture();
    probe400.probeStatus.current = 400;
    probe400.probeBody.current = unsupportedVersionError;
    await expect(
      probe400.exchange.probe(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject(
      expect.objectContaining<Partial<HostSessionExchangeError>>({
        outcome: "blocked",
        reason: "client-too-old",
      }),
    );

    const plain400 = exchangeFixture();
    plain400.probeStatus.current = 400;
    plain400.probeBody.current = {
      ok: false,
      error: { code: "bad_request", message: "Bad input" },
    };
    await expect(
      plain400.exchange.probe(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject(
      expect.objectContaining<Partial<HostSessionExchangeError>>({
        outcome: "unavailable",
        reason: undefined,
      }),
    );
  });

  it("never spends a grant after its Account authorization is invalidated", async () => {
    const fixture = exchangeFixture();
    const gate = deferred<void>();
    fixture.exchangeGate.current = gate.promise;

    const establishment = fixture.exchange.establish(resolve(remoteConnection("connect", 7)));
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(1));
    fixture.account.authorization.abort(new Error("Account signed out."));
    gate.resolve();

    await expect(establishment).rejects.toMatchObject({ outcome: "unavailable" });
    expect(fixture.requests[0]?.init.signal?.aborted).toBe(true);
  });

  it("refuses to spend a Connect grant that its Account already invalidated", async () => {
    const fixture = exchangeFixture();
    fixture.account.authorization.abort(new Error("Account signed out."));

    await expect(
      fixture.exchange.establish(resolve(remoteConnection("connect", 7))),
    ).rejects.toMatchObject(
      expect.objectContaining<Partial<HostSessionExchangeError>>({
        outcome: "unavailable",
      }),
    );
    expect(fixture.requests).toHaveLength(0);
  });
});

/** What the Host refuses with, or the text a route to it answers with. */
function refusalOf(body: unknown, status: number): Response {
  return typeof body === "string"
    ? new Response(body, { status, headers: { "content-type": "text/plain" } })
    : Response.json(body, { status });
}

function exchangeFixture(application: NativeOAuthApplication = "desktop") {
  const account = new OneUseGrantAccount();
  const requests: { deploymentId: string; init: RequestInit; url: string }[] = [];
  const probeFailure: { current: Error | null } = { current: null };
  const probeStatus = { current: 204 };
  const probeBody: { current: unknown } = { current: null };
  const exchangeStatus = { current: 200 };
  const exchangeBody: { current: unknown } = { current: null };
  const exchangeGate: { current: Promise<void> | null } = { current: null };
  const deliveryOverride: { current: PersonalRemoteSessionDelivery | null } = { current: null };
  const delivery = application === "mobile" ? "header" : "cookie";
  const exchange = new HostSessionExchange({
    account,
    application,
    fetch: vi.fn(async (deploymentId, input, init) => {
      const url = String(input);
      requests.push({ deploymentId, init, url });
      // Like the Host, refuse an unversioned request before reading it.
      if (!statesApiVersion(Object.fromEntries(new Headers(init.headers))))
        return Response.json({}, { status: 400 });
      if (url.endsWith("/v1/auth/session")) {
        if (probeFailure.current) throw probeFailure.current;
        if (probeBody.current !== null) {
          return refusalOf(probeBody.current, probeStatus.current);
        }
        return new Response(null, { status: probeStatus.current });
      }
      await exchangeGate.current;
      if (exchangeStatus.current !== 200) {
        return refusalOf(exchangeBody.current ?? {}, exchangeStatus.current);
      }
      return Response.json(sessionExchangeResponse(deliveryOverride.current ?? delivery));
    }),
  });
  return {
    account,
    deliveryOverride,
    exchange,
    exchangeBody,
    exchangeGate,
    exchangeStatus,
    probeBody,
    probeFailure,
    probeStatus,
    requests,
  };
}

class OneUseGrantAccount {
  readonly authorization = new AbortController();
  readonly deploymentGrantCalls: DeploymentId[] = [];
  readonly issued: AccountHostSessionGrant[] = [];
  readonly personalGrantCalls: Array<{
    readonly deploymentId: DeploymentId;
    readonly request: IssuePersonalAccountHostSessionGrantRequest;
  }> = [];

  async issueDeploymentSessionBootstrapGrant(deploymentId: DeploymentId) {
    this.deploymentGrantCalls.push(deploymentId);
    return this.#lease();
  }

  async issuePersonalHostSessionGrant(
    deploymentId: DeploymentId,
    request: IssuePersonalAccountHostSessionGrantRequest,
  ) {
    this.personalGrantCalls.push({ deploymentId, request: structuredClone(request) });
    return this.#lease();
  }

  #lease() {
    const grant = sessionGrant(this.issued.length + 1);
    this.issued.push(grant);
    return {
      response: IssueAccountHostSessionGrantResponseSchema.parse({
        expiresAt: "2026-08-12T12:02:00.000Z",
        grant,
      }),
      signal: this.authorization.signal,
    };
  }
}

function sessionGrant(generation: number): AccountHostSessionGrant {
  return AccountHostSessionGrantSchema.parse(
    `${"a".repeat(30)}${generation}.${"b".repeat(32)}.${"c".repeat(32)}`,
  );
}

function sessionExchangeResponse(delivery: PersonalRemoteSessionDelivery) {
  return {
    ...(delivery === "header"
      ? {
          credential: {
            absoluteExpiresAt: "2026-08-24T10:00:00.000Z",
            expiresAt: "2026-08-18T10:00:00.000Z",
            token: `${"t".repeat(43)}.${"s".repeat(43)}=`,
          },
        }
      : {}),
    credentialDelivery: delivery,
    schemaVersion: 2,
    session: {
      absoluteExpiresAt: "2026-08-24T10:00:00.000Z",
      createdAt: "2026-08-17T10:00:00.000Z",
      expiresAt: "2026-08-18T10:00:00.000Z",
      id: createId("authSession"),
      user: {
        disabledAt: null,
        displayName: "Operator",
        email: "operator@opensteer.test",
        emailVerified: true,
        id: createId("user"),
        image: null,
      },
    },
  };
}

function serverConnection(): DeploymentConnection {
  return DeploymentConnectionSchema.parse({
    authority: signDiscovery({
      canonicalOrigin: "https://server.opensteer.test",
      deploymentId: serverDeploymentId,
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    }),
    bootstrapMethods: ["password"],
    createdAt: "2026-08-17T09:00:00.000Z",
    endpoints: [
      {
        kind: "canonical",
        origin: "https://server.opensteer.test",
        verifiedAt: "2026-08-17T09:00:00.000Z",
      },
    ],
    kind: "personal",
    lastUsedAt: null,
    name: "My Opensteer",
    reachability: "canonical",
    source: { kind: "manual" },
    updatedAt: "2026-08-17T09:00:00.000Z",
  });
}

function selfHostedConnection(): DeploymentConnection {
  return serverConnection();
}

/** Every attachment here is remote, so no local runtime can be its owner. */
function resolve(connection: AttachmentConnection): ResolvedConnection {
  return resolveConnection(connection, null, { authorization: null });
}

function signDiscovery(document: HostDiscoveryDocument): HostDiscoveryEnvelope {
  return signTestDiscoveryEnvelope(document, remoteAuthorityFixture.keys);
}

function remoteConnection(
  kind: "connect" | "private",
  generation: number,
): Extract<DeploymentConnection, { readonly reachability: "routed" }> {
  const origin = `https://home.${kind}.test`;
  const document = {
    authority: remoteAuthorityFixture.authority,
    documentVersion: 2 as const,
    purpose: "opensteer-personal-access-route" as const,
    route: { generation, kind, origin },
  };
  const route = PersonalHostAccessRouteEnvelopeSchema.parse(
    signTestPersonalAccessRoute(document, remoteAuthorityFixture.keys),
  );
  const now = "2026-08-12T12:00:00.000Z";
  const connection = DeploymentConnectionSchema.parse({
    accountLivenessExpiresAt: null,
    authority: signDiscovery(remoteAuthorityFixture.authority),
    bootstrapMethods: [kind === "connect" ? "connect-grant" : "pairing-code"],
    createdAt: now,
    endpoints: [{ kind: "direct", origin, verifiedAt: now }],
    kind: "personal" as const,
    lastUsedAt: null,
    name: "Home Mac",
    personalAccessRoute: route,
    preferredEndpointOrigin: origin,
    reachability: "routed",
    source: { kind: "manual" },
    updatedAt: now,
  });
  if (connection.reachability !== "routed") throw new Error("Expected routed fixture");
  return connection;
}

interface RemoteAuthorityFixture {
  readonly authority: PersonalHostAccessAuthority;
  readonly keys: TestHostAuthorityKeys;
}

function remoteAuthority(): RemoteAuthorityFixture {
  return {
    authority: PersonalHostAccessAuthoritySchema.parse({
      canonicalOrigin: "http://127.0.0.1:4310",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKey: {
        algorithm: "Ed25519",
      },
      deploymentShape: {
        kind: "personal" as const,
      },
    }),
    keys: testHostAuthorityKeys(),
  };
}

const serverDeploymentId = createId("deployment");
const remoteAuthorityFixture = remoteAuthority();

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
