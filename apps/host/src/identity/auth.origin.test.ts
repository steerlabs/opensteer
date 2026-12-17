import { createId, type AuthenticatedSession } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { HostAuthenticator, type RequestHeaders } from "./auth.js";

const loopbackHome = "http://127.0.0.1:4310";
const route = "https://home.connect.example";
const session: AuthenticatedSession = {
  id: createId("authSession"),
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  absoluteExpiresAt: new Date(Date.now() + 3600000).toISOString(),
  user: {
    id: createId("user"),
    displayName: "Owner",
    email: "owner@example.test",
    emailVerified: true,
    disabledAt: null,
    image: null,
  },
};

/** A Home whose identity answers its own cookie, a remote cookie on its route, and a bearer. */
function home(publicOrigin = loopbackHome) {
  return new HostAuthenticator({
    identity: {
      requireSession: async (headers: Headers) => {
        if (!headers.get("cookie")?.includes("opensteer.session=")) throw new Error("no session");
        return session;
      },
      userSessionProfile: async () => session.user,
      // Over HTTPS the Home's own cookie and a route's share one name; the identity tells them
      // apart, as it does here.
      authenticateCookieSession: async (
        headers: Headers,
        options: { readonly allowRemote?: boolean; readonly mutation?: boolean } = {},
      ) => {
        const cookie = headers.get("cookie") ?? "";
        if (cookie.includes("__Host-opensteer.session=r"))
          return options.allowRemote && (!options.mutation || headers.get("origin") === route)
            ? { kind: "personal-remote-cookie", session }
            : null;
        return cookie.includes("opensteer.session=") ? { kind: "browser-cookie", session } : null;
      },
      authenticateNativeAccessToken: async () => ({
        sessionId: session.id,
        subject: session.user.id,
        createdAt: new Date(session.createdAt),
        expiresAt: new Date(session.expiresAt),
        absoluteExpiresAt: new Date(session.absoluteExpiresAt),
      }),
    } as never,
    personalRemote: {
      authenticateRemoteCredential: async () => session,
      // As the identity does: a remote cookie, and an Origin when one is demanded, its route's.
      authenticateRemoteSession: async (headers, options) =>
        typeof headers.cookie === "string" &&
        headers.cookie.includes("__Host-opensteer.session=r") &&
        (!options?.mutation || headers.origin === route)
          ? session
          : null,
    },
    publicUrl: new URL(publicOrigin),
    homeOrigins: () => [new URL(publicOrigin).origin, route],
  });
}

/** Addressed as a browser addresses the Home at `at`, unless the headers say otherwise. */
const addressed = (headers: RequestHeaders, at: string) => ({ host: new URL(at).host, ...headers });
const accepted = async (headers: RequestHeaders, mutation = false, at = loopbackHome) =>
  expect(home(at).authenticateSession(addressed(headers, at), { mutation })).resolves.toEqual(
    session,
  );
const refused = async (headers: RequestHeaders, mutation = false, at = loopbackHome) =>
  expect(home(at).authenticateSession(addressed(headers, at), { mutation })).rejects.toMatchObject({
    code: "forbidden",
    message: "Request origin is not allowed",
  });

describe("a cookie's request comes from the Home's own page, in every scope (q1)", () => {
  const cookie = "opensteer.session=s; theirs=1";
  const foreign = [
    ["a dev server on another loopback port", { origin: "http://127.0.0.1:5173" }],
    ["another loopback name", { origin: "http://localhost:4310" }],
    ["an opaque origin", { origin: "null" }],
    // A read with no Origin (an image, a frame, a no-cors fetch): Sec-Fetch-Site decides.
    ["a same-site page (another loopback port)", { "sec-fetch-site": "same-site" }],
    ["a cross-site page", { "sec-fetch-site": "cross-site" }],
  ] as const;
  for (const [who, headers] of foreign) {
    it(`refuses a read from ${who}`, () => refused({ cookie, ...headers }));
    // A change always states the origin of the page that makes it, which is not the Home's.
    it(`refuses a change from ${who}`, () =>
      refused(
        {
          cookie,
          origin: "origin" in headers ? headers.origin : "http://127.0.0.1:5173",
          ...headers,
        },
        true,
      ));
  }

  it("keeps working for the Home's own pages, the app and the person's address bar", async () => {
    // The web app in Chrome or Safari: a same-origin read sends no Origin; a change sends it.
    await accepted({ cookie, "sec-fetch-site": "same-origin" });
    await accepted({ cookie, origin: loopbackHome, "sec-fetch-site": "same-origin" }, true);
    // An address the person typed, or a bookmark: a top-level navigation the page did not make.
    await accepted({ cookie, "sec-fetch-site": "none" });
    // The desktop app's main process states the Home's origin itself; Chromium marks a request no
    // page made `none`, and an older engine sends no Sec-Fetch-Site at all.
    await accepted({ cookie, origin: loopbackHome, "sec-fetch-site": "none" }, true);
    await accepted({ cookie, origin: loopbackHome }, true);
    await accepted({ cookie, origin: loopbackHome });
    // A browser that sends neither header (an older Safari, which a Mac Home on loopback never
    // gives an app address) is answered as before there.
    await accepted({ cookie });
  });

  it("refuses over HTTPS a cookie that says neither where it comes from, as an app's page could send it", async () => {
    // An app is same-site with its Home (and on a Cloud Computer with every other Home) and the
    // session cookie is `SameSite=Lax`: a request with neither Origin nor Sec-Fetch-Site cannot be
    // told from one such a page made. Every browser that runs the Home's pages sends Fetch
    // Metadata over HTTPS, and the desktop app's main process states the Home's Origin.
    const hosted = "https://home.example.com";
    await refused({ cookie }, false, hosted);
    // A Mac Home's Remote access route is HTTPS too, whatever the Home's own address.
    await refused({ cookie: "__Host-opensteer.session=r", host: new URL(route).host });
    await refused({ cookie, host: new URL(route).host });
    await accepted({ cookie, "sec-fetch-site": "same-origin" }, false, hosted);
    await accepted({ cookie, "sec-fetch-site": "none" }, false, hosted);
    await accepted({ cookie, origin: hosted }, false, hosted);
    await accepted({ cookie, origin: hosted }, true, hosted);
    for (const at of [loopbackHome, hosted])
      for (const site of ["same-site", "cross-site", "", "same-origin, none"])
        await refused({ cookie, "sec-fetch-site": site }, false, at);
  });

  it("lets a request with neither header through only at a loopback Home's own bare loopback Host (the reviewer's probes)", async () => {
    const hosted = "https://home.example.com";
    // An HTTPS Home behind a proxy that does not forward Host, or a Host written as a URL.
    for (const host of ["127.0.0.1:4310", "evil.com@127.0.0.1", "localhost"])
      await refused({ cookie, host }, false, hosted);
    // A loopback Home: only a bare loopback host with an optional port.
    for (const host of ["evil.com@127.0.0.1:4310", "127.0.0.1:4310/x", "127.0.0.1:4310#", ""])
      await refused({ cookie, host });
    for (const host of ["127.0.0.1:4310", "localhost:4310", "[::1]:4310", "localhost"])
      await accepted({ cookie, host });
  });

  it("refuses every request of an app that is same-site with the Home (a Connect route's, a sibling name's)", async () => {
    const hosted = "https://cc-1234.home-trial.example.com";
    const app = "https://abcdefghijklmnopqrstuvwxyz.cc-1234.home-trial.example.com";
    // A read with no Origin (an image, a frame, a no-cors fetch), a CORS read, a change, a
    // preflight's actual request: whatever the app sends, it is not the Home's page.
    await refused({ cookie, "sec-fetch-site": "same-site" }, false, hosted);
    await refused({ cookie, origin: app, "sec-fetch-site": "same-site" }, false, hosted);
    await refused({ cookie, origin: app, "sec-fetch-site": "same-site" }, true, hosted);
    await refused({ cookie, origin: app }, true, hosted);
    // A cookie an app's page could plant beside the Home's on the parent name changes nothing.
    await refused(
      { cookie: `${cookie}; __Host-opensteer.session=planted`, origin: app },
      false,
      hosted,
    );
  });

  it("keeps working on an HTTPS Home and on its remote route", async () => {
    const hosted = "https://home.example.com";
    await accepted({ cookie, "sec-fetch-site": "same-origin" }, false, hosted);
    await accepted({ cookie, origin: hosted, "sec-fetch-site": "same-origin" }, true, hosted);
    await refused({ cookie, origin: "https://evil.example.com" }, false, hosted);
    // A remote cookie on the route: its Origin is the route's, for a read as for a change.
    const remote = "__Host-opensteer.session=r";
    await accepted({ cookie: remote, origin: route, "sec-fetch-site": "same-origin" });
    await accepted({ cookie: remote, origin: route, "sec-fetch-site": "same-origin" }, true);
    await accepted({ cookie: remote, "sec-fetch-site": "same-origin" });
    await refused({ cookie: remote, origin: "https://evil.example.com" });
    await refused({ cookie: remote, "sec-fetch-site": "same-site" });
    // The Home's own route with no session of the route's is not signed in there, whatever cookie
    // of another origin it carries: asked to sign in, not refused as another origin.
    for (const lapsed of ["__Host-opensteer.session=lapsed", cookie])
      await expect(
        home().authenticateSession({
          cookie: lapsed,
          origin: route,
          "sec-fetch-site": "same-origin",
        }),
      ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("answers exactly what the desktop app's main process sends, whatever Sec-Fetch-Site its engine adds", async () => {
    // `ElectronHostNetwork.request`: the transport's headers, the Home's own origin stated, the
    // cookie from the app's own partition.
    const app = {
      cookie,
      accept: "application/json",
      origin: loopbackHome,
      "content-type": "application/json",
      "idempotency-key": "k",
      "x-opensteer-api-version": "67",
    };
    for (const site of [undefined, "none", "same-origin", "same-site", "cross-site"]) {
      const headers = site === undefined ? app : { ...app, "sec-fetch-site": site };
      await accepted(headers);
      await accepted(headers, true);
    }
    // The same headers from any other origin are refused, whatever the engine adds.
    await refused({ ...app, origin: "http://127.0.0.1:5173", "sec-fetch-site": "none" });
  });

  it("asks nothing of a credential that is not ambient: the phone's and the apps' bearer", async () => {
    await expect(
      home().authenticateSession({
        authorization: "Bearer native-token",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      }),
    ).resolves.toEqual(session);
    // A Cloud Computer's sign-in the Mac app holds as a header, not a cookie: no page rule either.
    await expect(
      home().authenticateSession({
        authorization: "PersonalRemote remote-token",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      }),
    ).resolves.toEqual(session);
  });
});
