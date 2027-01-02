import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { runInNewContext } from "node:vm";
import {
  PersonalHostAccessAuthoritySchema,
  PersonalHostAccessRouteEnvelopeSchema,
  personalHostAccessRouteSigningBytes,
} from "@opensteer/control-plane-protocol";
import {
  AuthenticatedSessionSchema,
  createId,
  OpensteerError,
  type PersonalRemoteSessionDelivery,
} from "@opensteer/core";
import {
  SessionExchangeResponseSchema,
  sessionExchangeDeliveryForClientSurface,
  sessionExchangePath,
} from "@opensteer/protocol";
import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { advertisedBootstrapMethods } from "../server.js";
import {
  availableSessionExchangeArms,
  jsonExchangeSurfaces,
  registerSessionExchangeRoute,
} from "./session-exchange-routes.js";

const accountGrant = `${"a".repeat(30)}.${"b".repeat(32)}.${"c".repeat(32)}`;
const signedRoute = personalAccessRoute();

const connectCredential = {
  expectedRoute: signedRoute,
  grant: accountGrant,
  kind: "account-connect-grant",
} as const;

describe("registerSessionExchangeRoute", () => {
  it("advertises exactly the session-exchange methods its handler accepts", async () => {
    const fixture = await routeFixture({ personal: true });
    const dependencies = { personalRemoteAccess: fixture.personal as never };
    const advertised = await advertisedBootstrapMethods({
      authenticator: {
        identity: {
          configuration: async () => ({ localPasswordEnabled: false, oidcProviders: [] }),
        },
      } as never,
      personalRemoteAccess: { service: dependencies.personalRemoteAccess },
    });
    const handled = [...availableSessionExchangeArms(dependencies).keys()].map(
      () => "connect-grant",
    );

    expect(advertised).toEqual(handled);
    await fixture.app.close();
  });

  it("lands the cookie arm in the session shape and partition cookie", async () => {
    const fixture = await routeFixture({ personal: true });

    const response = await fixture.exchange(connectCredential);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(String(response.headers["set-cookie"])).toContain("__Host-opensteer.session=");
    const body = SessionExchangeResponseSchema.parse(response.json());
    expect(body.schemaVersion).toBe(2);
    expect(body.credentialDelivery).toBe("cookie");
    // The body carries the session and nothing that could be replayed.
    expect(Object.keys(response.json() as object).sort()).toEqual([
      "credentialDelivery",
      "schemaVersion",
      "session",
    ]);

    expect(fixture.personal.exchangeAccountSessionGrant).toHaveBeenCalledOnce();
    await fixture.app.close();
  });

  it("returns the credential in the body, and no cookie, for header delivery", async () => {
    const fixture = await routeFixture({ delivery: "header", personal: true });

    const response = await fixture.exchange(connectCredential, { delivery: "header" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["set-cookie"]).toBeUndefined();
    const body = SessionExchangeResponseSchema.parse(response.json());
    if (body.credentialDelivery !== "header") throw new Error("Expected header delivery");
    expect(body.credential.token).toBe(headerCredential);
    await fixture.app.close();
  });

  it("names the client surface the requested delivery implies, and nothing the caller said", async () => {
    const fixture = await routeFixture({ personal: true });

    await fixture.exchange(connectCredential);
    expect(fixture.personal.exchangeAccountSessionGrant).toHaveBeenCalledWith({
      clientAddress: expect.any(String),
      expectedRoute: connectCredential.expectedRoute,
      grant: connectCredential.grant,
      portalOrigin: undefined,
      routeOrigin: "https://home.connect.test",
      surface: "desktop",
      userAgent: clientUserAgent,
    });

    const native = await routeFixture({ delivery: "header", personal: true });
    await native.exchange(connectCredential, { delivery: "header" });
    expect(native.personal.exchangeAccountSessionGrant).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "native" }),
    );
    await native.app.close();
    await fixture.app.close();
  });

  it("derives the route origin from the trusted ingress, never from a client Origin", async () => {
    const fixture = await routeFixture({ personal: true });

    // A native client sends no Origin at all, and one that lies about it is
    // still measured against the authority the request actually arrived on.
    await fixture.exchange(connectCredential, { origin: "https://attacker.test" });

    expect(fixture.personal.exchangeAccountSessionGrant).toHaveBeenCalledWith(
      expect.objectContaining({ routeOrigin: "https://home.connect.test" }),
    );
    await fixture.app.close();
  });

  it("keeps the delivery rule and the surface it implies exact inverses", () => {
    for (const [delivery, surface] of Object.entries(jsonExchangeSurfaces)) {
      expect(sessionExchangeDeliveryForClientSurface(surface)).toBe(delivery);
    }
    // The portal's own redirect is the third surface, and it is a cookie too.
    expect(sessionExchangeDeliveryForClientSurface("browser")).toBe("cookie");
  });

  it("accepts the portal form on the same route and redirects after setting the session", async () => {
    const fixture = await routeFixture({ personal: true });

    const response = await fixture.form(new URLSearchParams({ grant: accountGrant }).toString());

    expect(response.statusCode, response.body).toBe(303);
    expect(response.headers.location).toBe("/");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(String(response.headers["set-cookie"])).toContain("__Host-opensteer.session=");
    expect(response.body).toBe("");
    expect(fixture.personal.exchangeAccountSessionGrant).toHaveBeenCalledWith({
      clientAddress: expect.any(String),
      expectedRoute: undefined,
      grant: accountGrant,
      portalOrigin: "https://portal.test",
      routeOrigin: "https://home.connect.test",
      surface: "browser",
      userAgent: clientUserAgent,
    });
    await fixture.app.close();
  });

  it("opens a Home without a wake permission with exactly the page it always had", async () => {
    const fixture = await routeFixture({ personal: true });
    try {
      const page = await fixture.form(new URLSearchParams({ grant: accountGrant }).toString(), {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      });
      expect(page.body).not.toContain("sessionStorage");
    } finally {
      await fixture.app.close();
    }
  });
  it("recovers a gateway timeout without exchanging the same portal grant twice", async () => {
    const fixture = await routeFixture({ personal: true });
    try {
      const page = await fixture.form(
        new URLSearchParams({ grant: accountGrant, wake: "b".repeat(64) }).toString(),
        { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      );
      expect(page.body).toContain("Still connecting");
      expect(page.body).not.toContain(accountGrant);
      const cookie = String(page.headers["set-cookie"]).split(";")[0]!;
      expect(page.headers["set-cookie"]).toContain("HttpOnly");
      expect(page.body).not.toContain(cookie.split("=")[1]);
      const replace = vi.fn();
      const fetch = vi.fn(async (_url: string, options: { body: string }) => {
        const form = (origin: string, value: string) =>
          fixture.form(options.body, { origin, cookie: value });
        expect((await form("https://other.test", cookie)).statusCode).toBe(403);
        expect((await form("https://home.connect.test", "")).statusCode).toBe(403);
        const result = await form("https://home.connect.test", cookie);
        expect(String(result.headers["set-cookie"])).toContain("__Host-opensteer.session=");
        expect(result.statusCode).toBe(204);
        return new Response(null, { status: fetch.mock.calls.length === 1 ? 504 : 204 });
      });
      await runInNewContext(/<script>([\s\S]*?)<\/script>/u.exec(page.body)![1]!, {
        location: { hash: "#job=one", replace },
        fetch,
        setTimeout: (next: () => void) => next(),
        sessionStorage: { setItem: vi.fn() },
        document: { getElementById: () => ({}) },
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(replace.mock.calls).toEqual([["/#job=one"]]);
      expect(fixture.personal.exchangeAccountSessionGrant).toHaveBeenCalledOnce();
    } finally {
      await fixture.app.close();
    }
  });

  it("stores only the optional wake permission for this tab on a valid portal navigation", async () => {
    const fixture = await routeFixture({ personal: true });
    try {
      const wake = "a".repeat(64);
      const response = await fixture.form(
        new URLSearchParams({ grant: accountGrant, wake }).toString(),
        { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      );
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(wake);
      expect(response.body).not.toContain(accountGrant);
      expect(response.body).toContain("sessionStorage");
      expect(
        (
          await fixture.form(
            new URLSearchParams({ grant: accountGrant, wake: "<script>" }).toString(),
          )
        ).statusCode,
      ).toBe(400);
    } finally {
      await fixture.app.close();
    }
  });
  it("finishes a portal navigation on the Home before opening the person's chosen interface", async () => {
    const fixture = await routeFixture({ personal: true });
    try {
      const response = await fixture.form(new URLSearchParams({ grant: accountGrant }).toString(), {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "sec-fetch-site": "cross-site",
      });
      // A 303 keeps the portal's Fetch Metadata on the next request. A document on
      // the Home makes the request for the interface from the Home's own origin.
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(String(response.headers["set-cookie"])).toContain("__Host-opensteer.session=");
      expect(response.body).toContain(
        '<noscript><meta http-equiv="refresh" content="0; url=/"></noscript>',
      );
      // Its one script runs, and takes along what was written on the website.
      const script = /<script>(.*?)<\/script>/u.exec(response.body)![1]!;
      expect(response.headers["content-security-policy"]).toContain(
        `script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`,
      );
      const opened = (hash: string) => {
        const replace = vi.fn();
        runInNewContext(script, { location: { hash, replace } });
        return replace.mock.calls;
      };
      expect(opened("#job=News")).toEqual([["/#job=News"]]);
      expect(opened("#elsewhere")).toEqual([["/"]]);
      expect(response.body).not.toContain(accountGrant);
    } finally {
      await fixture.app.close();
    }
  });

  it("rejects ambiguous or malformed portal forms", async () => {
    const fixture = await routeFixture({ personal: true });

    for (const payload of [
      `grant=${accountGrant}&extra=value`,
      `grant=${accountGrant}&grant=${accountGrant}`,
      Buffer.from([0xff]),
    ]) {
      const response = await fixture.form(payload);
      expect(response.statusCode, response.body).toBe(400);
    }
    expect(fixture.personal.exchangeAccountSessionGrant).not.toHaveBeenCalled();
    await fixture.app.close();
  });

  it("rejects every content type outside the two declared arms", async () => {
    const fixture = await routeFixture({ personal: true });

    for (const headers of [{ "content-type": "text/plain" }, {}]) {
      const response = await fixture.app.inject({
        headers,
        method: "POST",
        payload: "grant=unparsed",
        url: sessionExchangePath,
      });
      expect(response.statusCode, response.body).toBe(400);
    }
    expect(fixture.personal.exchangeAccountSessionGrant).not.toHaveBeenCalled();
    await fixture.app.close();
  });

  it("tells an app whether the sign-in it holds stands, by that sign-in alone", async () => {
    const fixture = await routeFixture({ personal: true });
    const ask = () =>
      fixture.app.inject({
        headers: { authorization: `PersonalRemote ${headerCredential}`, host: "home.connect.test" },
        method: "GET",
        url: sessionExchangePath,
      });
    fixture.personal.signInStands.mockResolvedValueOnce(true);
    const stands = await ask();
    expect(stands.json()).toEqual({ stands: true });
    expect(stands.headers["cache-control"]).toBe("no-store");
    expect((await ask()).json()).toEqual({ stands: false });
    expect(fixture.personal.signInStands.mock.calls[0]?.[0]).toMatchObject({
      authorization: `PersonalRemote ${headerCredential}`,
    });
    await fixture.app.close();
  });

  it("does not register the route when a Deployment has no Account link", async () => {
    const fixture = await routeFixture({ personal: true, personalAccountLinked: false });

    const response = await fixture.form(new URLSearchParams({ grant: accountGrant }).toString());

    expect(response.statusCode).toBe(404);
    expect(fixture.personal.exchangeAccountSessionGrant).not.toHaveBeenCalled();
    await fixture.app.close();
  });

  it("rejects a credential that is not a valid arm, including retired pairing codes", async () => {
    const fixture = await routeFixture({ personal: true });

    for (const credential of [
      { grant: accountGrant },
      { grant: accountGrant, kind: "invented-arm" },
      {
        code: `osp_${"p".repeat(43)}`,
        expectedRoute: signedRoute.document,
        kind: "personal-pairing-code",
      },
    ]) {
      const response = await fixture.exchange(credential);
      expect(response.statusCode, JSON.stringify(credential)).toBe(400);
    }
    await fixture.app.close();
  });

  it("rejects a body that is not exactly this schema version and delivery", async () => {
    const fixture = await routeFixture({ personal: true });

    for (const payload of [
      { credential: connectCredential, credentialDelivery: "cookie", schemaVersion: 1 },
      { credential: connectCredential, schemaVersion: 2 },
      { credential: connectCredential, credentialDelivery: "bearer", schemaVersion: 2 },
    ]) {
      const response = await fixture.app.inject({
        headers: {
          "content-type": "application/json",
          host: "home.connect.test",
          "x-forwarded-proto": "https",
        },
        method: "POST",
        payload,
        url: sessionExchangePath,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(fixture.personal.exchangeAccountSessionGrant).not.toHaveBeenCalled();
    await fixture.app.close();
  });
});

async function routeFixture(options: {
  readonly delivery?: PersonalRemoteSessionDelivery;
  readonly personal: boolean;
  readonly personalAccountLinked?: boolean;
}) {
  const issue = () => ({
    headers: options.delivery === "header" ? noStoreHeaders() : sessionCookieHeaders(),
    issued:
      options.delivery === "header"
        ? ({
            credential: {
              absoluteExpiresAt: "2026-08-24T10:00:00.000Z",
              expiresAt: "2026-08-18T10:00:00.000Z",
              token: headerCredential,
            },
            delivery: "header",
            session: testSession(),
          } as const)
        : ({ delivery: "cookie", session: testSession() } as const),
  });
  const personal = {
    accountSessionExchangeEnabled: vi.fn(() => options.personalAccountLinked ?? true),
    exchangeAccountSessionGrant: vi.fn(async () => issue()),
    signInStands: vi.fn(
      async (_headers: Readonly<Record<string, unknown>>, _clientAddress: string) => false,
    ),
  };
  const app = Fastify();
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );
  registerSessionExchangeRoute(app, {
    retryPortal: "https://portal.test",
    personalRemoteAccess: options.personal ? (personal as never) : undefined,
  });
  installOpensteerErrorHandler(app);
  await app.ready();
  return {
    app,
    exchange: (
      credential: unknown,
      request: {
        readonly delivery?: PersonalRemoteSessionDelivery;
        readonly origin?: string;
      } = {},
    ) =>
      app.inject({
        headers: {
          "content-type": "application/json",
          host: "home.connect.test",
          "user-agent": clientUserAgent,
          "x-forwarded-proto": "https",
          ...(request.origin ? { origin: request.origin } : {}),
        },
        method: "POST",
        payload: {
          credential,
          credentialDelivery: request.delivery ?? "cookie",
          schemaVersion: 2,
        },
        url: sessionExchangePath,
      }),
    form: (payload: string | Buffer, headers: Record<string, string> = {}) =>
      app.inject({
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          host: "home.connect.test",
          origin: "https://portal.test",
          ...headers,
          "user-agent": clientUserAgent,
          "x-forwarded-proto": "https",
        },
        method: "POST",
        payload,
        url: sessionExchangePath,
      }),
    personal,
  };
}

/** Carried through only so the device list can name the client. */
const clientUserAgent = "Opensteer/42 CFNetwork/1568.100.1 Darwin/24.0.0";

/** The shape `issuePersonalRemoteSession` returns for header delivery. */
const headerCredential = `${"t".repeat(43)}.${"s".repeat(43)}=`;

function noStoreHeaders(): Headers {
  const headers = new Headers();
  headers.set("cache-control", "no-store");
  return headers;
}

function sessionCookieHeaders(): Headers {
  const headers = new Headers();
  headers.append(
    "set-cookie",
    `__Host-opensteer.session=${"t".repeat(43)}; Path=/; HttpOnly; Secure; SameSite=Lax`,
  );
  return headers;
}

function testSession() {
  return AuthenticatedSessionSchema.parse({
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
  });
}

function personalAccessRoute() {
  const keys = generateKeyPairSync("ed25519");
  const spki = keys.publicKey.export({ format: "der", type: "spki" });
  const document = {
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
    documentVersion: 2 as const,
    purpose: "opensteer-personal-access-route" as const,
    route: { generation: 7, kind: "connect" as const, origin: "https://home.connect.test" },
  };
  return PersonalHostAccessRouteEnvelopeSchema.parse({
    document,
    publicKey: { algorithm: "Ed25519", spki: spki.toString("base64url") },
    schemaVersion: 1,
    signature: sign(null, personalHostAccessRouteSigningBytes(document), keys.privateKey).toString(
      "base64url",
    ),
  });
}

function installOpensteerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof OpensteerError) {
      const status =
        error.code === "not_found"
          ? 404
          : error.code === "forbidden"
            ? 403
            : error.code === "bad_request"
              ? 400
              : 500;
      return reply.status(status).send({ error: { code: error.code, message: error.message } });
    }
    return reply.status(400).send({ error: { code: "bad_request", message: "Request failed" } });
  });
}
