import { runInNewContext } from "node:vm";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  ControlPlaneAccountIdSchema,
  type AccountDeploymentDirectoryEntry,
  type ControlPlaneAccountId,
  type CloudComputerView,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import { escapeHtml } from "@opensteer/shared/browserPage";
import Fastify from "fastify";
import { agreementFor } from "../cloud-computers/before-you-start.js";
import { describe, expect, it, vi } from "vitest";
import {
  directoryDeployment,
  personalAtItsAddress,
  personalDeployment,
} from "./deployments.test-support.js";
import {
  createPortalRouter,
  portalCallbackUri,
  portalPersonalConnectPath,
  portalSignOutPath,
} from "./portal.js";

/** Where the Opensteer runs now. It still has the name of its first computer, "Sam’s Mac mini". */
const studio: AccountDeploymentDirectoryEntry["mainComputer"] = {
  kind: "mac",
  name: "Studio",
  lastSeenAt: "2026-08-21T12:00:00.000Z",
};

describe("public portal routes", () => {
  it("offers the two configured browser sign-ins with a return to the list", async () => {
    const router = createPortalRouter({
      accountDeletion: {} as never,
      auth: {} as never,
      portalSessions: {} as never,
      store: {} as never,
      cloudComputers: {
        browserOnly: { signupOffer: async () => ({ open: true, terms: "v1" }) },
      } as never,
      portalOrigin: new URL("https://portal.test"),
      publicOrigin: new URL("https://accounts.test"),
      googleSignIn: true,
      appleSignIn: true,
      companySignIn: true,
    });
    const app = Fastify();
    router.register(app);
    const page = await app.inject({ url: "/browser", headers: { host: "portal.test" } });
    for (const provider of ["apple", "google"])
      expect(page.body).toContain(
        `href="/auth/sign-in?provider=${provider}&amp;return=%2Fbrowser"`,
      );
    expect(page.body).not.toContain("company sign-in");
    await app.close();
  });

  it("guards routes, renders safe links, and validates fragments against DeploymentId", async () => {
    const router = createPortalRouter({
      accountDeletion: {} as never,
      portalOrigin: new URL("https://portal.test"),
      publicOrigin: new URL("https://accounts.test"),
      auth: {} as never,
      store: {} as never,
      portalSessions: { read: vi.fn() } as never,
      desktopDownloadUrl: "https://download.test/app",
      iosAppUrl: "https://store.test/?a=1&b=2",
      androidAppUrl: 'https://android.test/?q="hello"',
    });
    const app = Fastify();
    router.register(app);
    app.get("/", (request, reply) => router.home(request, reply));
    for (const url of ["/open", "/mac"]) {
      expect((await app.inject({ url, headers: { host: "other.test" } })).statusCode).toBe(404);
    }
    const headers = { host: "portal.test" };
    const page = await app.inject({ url: "/open?d=server-content", headers });
    expect(page.statusCode).toBe(200);
    expect(page.headers["set-cookie"]).toBeUndefined();
    expect(page.body).not.toContain("server-content");
    expect(page.body).toContain("https://store.test/?a=1&amp;b=2");
    expect(page.body).toContain("&quot;hello&quot;");
    const script = page.body.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/u);
    expect(script).not.toBeNull();
    expect(page.headers["content-security-policy"]).toContain(`script-src 'nonce-${script![1]}'`);
    expect(page.headers["content-security-policy"]).not.toContain("script-src 'unsafe-inline'");
    for (const fragment of [
      `#d=${createId("deployment")}`,
      "",
      "#d=dep_invalid",
      `#d=${createId("deployment")}&x=1`,
      "#d=DEP_00000000-0000-4000-8000-000000000001",
      "#d=dep_00000000-0000-0000-8000-000000000001",
    ]) {
      const button = { href: "", hidden: true };
      const incomplete = { hidden: true };
      const location = { hash: fragment, href: "" };
      runInNewContext(script![2]!, {
        location,
        document: { getElementById: (id: string) => (id === "open-app" ? button : incomplete) },
      });
      const valid =
        fragment.startsWith("#d=") && DeploymentIdSchema.safeParse(fragment.slice(3)).success;
      expect(button.hidden).toBe(!valid);
      // Only a link that came with something wrong in it says so.
      expect(incomplete.hidden).toBe(valid || fragment === "");
      expect(location.href).toBe(valid ? `com.opensteer.mobile:/open?d=${fragment.slice(3)}` : "");
    }
    const hintedId = createId("deployment");
    for (const [fragment, expectedHref, expectedNote] of [
      [
        `#d=${hintedId}&p=apple`,
        `com.opensteer.mobile:/open?d=${hintedId}&p=apple`,
        "Continue with Apple, like on your computer.",
      ],
      [
        `#d=${hintedId}&p=google`,
        `com.opensteer.mobile:/open?d=${hintedId}&p=google`,
        "Continue with Google, like on your computer.",
      ],
      [`#d=${hintedId}&p=invalid`, `com.opensteer.mobile:/open?d=${hintedId}`, ""],
    ] as const) {
      const button = { href: "", hidden: true };
      const incomplete = { hidden: true };
      const note = { hidden: true, textContent: "" };
      const location = { hash: fragment, href: "" };
      runInNewContext(script![2]!, {
        location,
        document: {
          getElementById: (id: string) =>
            id === "open-app" ? button : id === "provider-hint" ? note : incomplete,
        },
      });
      expect(button.hidden).toBe(false);
      expect(incomplete.hidden).toBe(true);
      expect(location.href).toBe(expectedHref);
      expect(note.hidden).toBe(expectedNote === "");
      expect(note.textContent).toBe(expectedNote);
    }
    expect((await app.inject({ url: "/mac", headers })).headers.location).toBe(
      "https://download.test/app",
    );
    const home = await app.inject({ url: "/", headers });
    expect(home.body).toContain("Welcome to Opensteer");
    expect(home.body).toContain('href="https://download.test/app">Get the app</a>');
    // The one script every page has, and no other.
    expect(home.headers["content-security-policy"]).toMatch(/script-src 'sha256-[^' ]+'$/u);
    expect(home.body.match(/<script/gu)).toHaveLength(1);
    // On a phone, "Get the app" is this phone's store.
    const phone = await app.inject({
      url: "/",
      headers: {
        ...headers,
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)",
      },
    });
    expect(phone.body).toContain('href="https://store.test/?a=1&amp;b=2">Get the app</a>');
    await app.close();

    const bare = Fastify();
    createPortalRouter({
      accountDeletion: {} as never,
      portalOrigin: new URL("https://portal.test"),
      publicOrigin: new URL("https://accounts.test"),
      auth: {} as never,
      store: {} as never,
      portalSessions: {} as never,
    }).register(bare);
    const noStores = await bare.inject({ url: "/open", headers });
    expect(noStores.body).not.toContain("App Store");
    expect(noStores.body).not.toContain("Google Play");
    expect(noStores.body).toContain("Use it in the browser");
    expect((await bare.inject({ url: "/mac", headers })).headers.location).toBe("/");
    await bare.close();
  });
});

describe("portal vhost identity", () => {
  it("uses the explicit portal callback origin", () => {
    expect(portalCallbackUri(new URL("https://app.opensteer.com"))).toBe(
      "https://app.opensteer.com/auth/callback",
    );
  });
  it("accepts only the configured portal host and guards portal routes", async () => {
    const router = createPortalRouter({
      accountDeletion: {} as never,
      portalOrigin: new URL("https://app.opensteer.com"),
      publicOrigin: new URL("https://accounts.opensteer.com"),
      portalSessions: { read: vi.fn() } as never,
      store: {} as never,
      auth: {} as never,
    });
    const app = Fastify();
    router.register(app);
    for (const host of [
      "accounts.opensteer.com",
      "app.opensteer.com.evil.test",
      "evilapp.opensteer.com",
      "other.opensteer.com",
    ]) {
      const response = await app.inject({ url: "/auth/sign-in", headers: { host } });
      expect(response.statusCode).toBe(404);
      expect(response.body).toContain("Route was not found");
    }
    const response = await app.inject({
      url: "/auth/sign-in",
      headers: { host: "app.opensteer.com" },
    });
    expect(response.statusCode).toBe(302);
    await app.close();
  });
});

const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
const signedInAt = new Date("2026-08-21T11:59:00.000Z");
const grant = `${"a".repeat(32)}.${"b".repeat(32)}.${"c".repeat(32)}`;

/** A portal signed in as one account, over the deployments and Cloud Computers given. */
async function signedInPortal(input: {
  readonly deployments: readonly AccountDeploymentDirectoryEntry[];
  readonly computers?: readonly CloudComputerView[] | Error;
  /** When the person pressed Resume, and when a new Home signed that it took its owner. */
  readonly requestedAt?: Date;
  readonly madeAt?: Date;
  readonly fetchHome?: typeof fetch;
  /** The Account has Cloud Computers and sells none, as while an operator only gives them. */
  readonly salesClosed?: boolean;
  /** They are given away until a day, and people can get in line. */
  readonly preview?: { readonly freeUntil: string; readonly extraUsdADay?: number };
  readonly admissions?: object;
  /** What they agreed to in front of a computer they were given; null where no text comes before. */
  readonly agreedTo?: () => {
    readonly agreedTo: string | null;
    readonly given: Date;
    readonly id: string;
  } | null;
  readonly signedIn?: boolean;
  readonly routeOwner?: (origin: string) => Promise<ControlPlaneAccountId | null>;
}) {
  const issueSessionGrant = vi.fn(async () => ({
    expiresAt: "2026-08-21T12:02:00.000Z",
    grant,
  }));
  const signOut = vi.fn(async () => true);
  const computers = input.computers;
  let requestedAt = input.requestedAt;
  const finishStart = vi.fn(async () => {
    requestedAt = undefined;
  });
  const router = createPortalRouter({
    accountDeletion: {} as never,
    auth: {} as never,
    ...(computers
      ? {
          fetchHome: input.fetchHome ?? (async () => Response.json({ ok: true })),
          cloudComputers: {
            startRequestedAt: async (_account: unknown, _id: unknown, made?: boolean) =>
              requestedAt ?? (made ? (input.madeAt ?? null) : null),
            finishStart,
            listForAccount: async () => {
              if (computers instanceof Error) throw computers;
              return computers;
            },
            offerFor: async () =>
              input.salesClosed
                ? null
                : { amountMinor: 2000, currency: "usd", interval: "month", name: "Cloud" },
            preview: input.preview ?? null,
            previewOf: async () => input.preview ?? null,
            beforeStart: async () => input.agreedTo?.() ?? null,
            browserOnly: { has: async () => false, ...input.admissions },
            salesClosed: input.salesClosed === true,
            planFor: async () => ({
              amountMinor: 1200,
              currency: "usd",
              interval: "month",
              name: "Cloud",
            }),
            choices: async () => ({ plans: [], tax: false, version: "" }),
            planChanges: { view: async () => undefined },
          } as never,
        }
      : {}),
    desktopDownloadUrl: "https://download.test/app",
    appleSignIn: true,
    googleSignIn: true,
    ...(input.routeOwner ? { routeOwner: input.routeOwner } : {}),
    portalOrigin: new URL("https://portal.test"),
    personalRemoteAccount: { issueSessionGrant } as never,
    portalSessions: {
      read: async () =>
        input.signedIn === false
          ? undefined
          : {
              accountId,
              accountSessionCreatedAt: signedInAt,
              accountSessionId: "session-1",
              displayName: "Sam",
              email: "sam@example.test",
              expiresAt: new Date("2099-08-21T12:00:00.000Z"),
              signInProvider: "google",
            },
      signOut,
    } as never,
    publicOrigin: new URL("https://accounts.portal.test"),
    store: {
      deploymentForAccount: async (_account: unknown, id: string) =>
        input.deployments.find((deployment) => deployment.id === id) ?? null,
      listDeployments: async () => input.deployments,
    } as never,
  });
  const app = Fastify();
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );
  router.register(app);
  app.get("/", (request, reply) => router.home(request, reply));
  const headers = { cookie: "__Host-opensteer.portal=fixture", host: "portal.test" };
  return { app, headers, issueSessionGrant, signOut, finishStart };
}

describe("where the website takes a signed-in person", () => {
  it("opens their one Opensteer straight away, posting a one-use grant to its computer", async () => {
    const deployment = directoryDeployment(personalDeployment("ready"));
    const { app, headers, issueSessionGrant } = await signedInPortal({ deployments: [deployment] });
    const opening = await app.inject({ headers, url: "/" });
    expect(opening.statusCode).toBe(200);
    expect(issueSessionGrant).toHaveBeenCalledOnce();
    expect(issueSessionGrant).toHaveBeenCalledWith(
      accountId,
      deployment.id,
      expect.objectContaining({
        clientSurface: "browser",
        portalOrigin: "https://portal.test",
        targetKind: "personal-connect",
      }),
      signedInAt,
      // The computer asks later whether this browser's sign-in still stands.
      "session-1",
    );
    expect(opening.body).toContain("Opening Opensteer");
    expect(opening.body).toContain(
      'action="https://connect-box.opensteer.test/v1/auth/session-exchange"',
    );
    expect(opening.body).toContain(`name="grant" value="${grant}"`);
    expect(opening.body).not.toContain("?grant=");
    // A form posted across sites under `same-origin` or `no-referrer` says `Origin: null`, and
    // the computer refuses it; this policy sends the origin and never the path.
    expect(opening.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(opening.headers["cache-control"]).toBe("no-store");
    expect(opening.headers["content-security-policy"]).toContain(
      "form-action 'self' https://connect-box.opensteer.test",
    );
    expect(opening.body).toContain(
      `<form id="open-again" method="post" action="/deployments/${deployment.id}/connect" hidden>`,
    );
    await app.close();
  });

  it("goes to an Opensteer at its own address", async () => {
    const { app, headers, issueSessionGrant } = await signedInPortal({
      deployments: [directoryDeployment(personalAtItsAddress())],
    });
    const response = await app.inject({ headers, url: "/" });
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("https://box.opensteer.test");
    expect(issueSessionGrant).not.toHaveBeenCalled();
    await app.close();
  });

  it("checks briefly for the same computer after a switch, only in a visible tab", async () => {
    const ready = personalDeployment("ready");
    if (ready.reachability !== "routed") throw new Error("Expected a computer with a route");
    const waiting = directoryDeployment(
      { ...ready, connectRoute: null, lastSeenAt: null, connectResourceState: "disabled" },
      studio,
    );
    const deployments = [waiting];
    const { app, headers, issueSessionGrant } = await signedInPortal({ deployments });
    try {
      const page = await app.inject({ headers, url: "/" });
      expect(page.body).toContain("Studio can’t be reached");
      expect(page.body).toContain('href="/">Try again');
      const script = page.body.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/u);
      expect(script).not.toBeNull();
      expect(page.headers["content-security-policy"]).toContain(`script-src 'nonce-${script![1]}'`);
      expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");

      const document = Object.assign(new EventTarget(), { hidden: false });
      const hide = (hidden: boolean) => {
        document.hidden = hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      };
      const replace = vi.fn();
      const fetch = vi.fn(async (url: string, _options: RequestInit) => {
        const state = await app.inject({ headers, url });
        return { ok: true, json: () => state.json() };
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const start = () =>
        runInNewContext(script![2]!, {
          document,
          fetch,
          location: { replace },
          setTimeout,
          clearTimeout,
          AbortController,
        });
      start();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(replace).not.toHaveBeenCalled();
      hide(true);
      deployments[0] = directoryDeployment(ready, studio);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(replace).not.toHaveBeenCalled();
      hide(false);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(replace).toHaveBeenCalledExactlyOnceWith("/");
      expect(issueSessionGrant).not.toHaveBeenCalled();

      // Another computer taking its place isn't permission to open that one.
      deployments[0] = directoryDeployment(personalDeployment("ready"));
      start();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(replace).toHaveBeenCalledOnce();

      // A tab hidden during the check must ignore even an answer already on its way.
      fetch.mockClear().mockImplementationOnce(async () => {
        hide(true);
        return { ok: true, json: () => ({ opening: "open" }) };
      });
      start();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(true);
      expect(replace).toHaveBeenCalledOnce();

      // No route ever appears. The remaining checks run out and leave Try again alone.
      deployments[0] = waiting;
      hide(false);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(replace).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it.each([
    [1, "Waking, usually under a minute."],
    [100, "Still waking, can take 5 minutes."],
    [420, null],
    [null, null],
  ] as const)("shows the right page %s seconds after Resume", async (seconds, words) => {
    const deployment = directoryDeployment(personalDeployment("offline"));
    const computer = {
      id: "cc_" + crypto.randomUUID(),
      deploymentId: deployment.id,
      status: "ready",
    } as CloudComputerView;
    const { app, headers, issueSessionGrant } = await signedInPortal({
      deployments: [deployment],
      computers: [computer],
      ...(seconds === null ? {} : { requestedAt: new Date(Date.now() - seconds * 1000) }),
    });
    try {
      const page = await app.inject({ headers, url: "/" });
      expect(page.body).toContain('href="/">Try again');
      if (words) {
        for (const body of [
          page.body,
          (await app.inject({ headers, url: "/cloud-computer" })).body,
        ]) {
          expect(body).toContain("Your Cloud Computer is starting");
          expect(body).toContain(`>${words}<`);
          expect(body).not.toMatch(
            /isn’t responding|contact support|tile__badge tile__badge--warn/iu,
          );
        }
      } else {
        expect(page.body).toContain("Your Cloud Computer isn’t responding");
        expect(page.body).not.toContain("Your Cloud Computer is starting");
      }
      expect(issueSessionGrant).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    { first: 200, second: null, tabs: 1, opens: true },
    { first: 502, second: 200, tabs: 1, opens: true },
    { first: 502, second: 502, tabs: 1, opens: false },
    { first: 502, second: 200, tabs: 2, opens: true },
    { first: 502, second: "timeout", tabs: 1, opens: true },
  ] as const)(
    "checks a running Cloud Computer for $tabs tab(s), first=$first, second=$second",
    async ({ first, second, tabs, opens }) => {
      const deployment = directoryDeployment(personalDeployment("ready"));
      const gateway = Promise.withResolvers<Response>();
      const fetchHome = vi.fn<typeof fetch>().mockReturnValueOnce(gateway.promise);
      if (second !== null) {
        fetchHome.mockImplementationOnce(async () => {
          if (second === "timeout") throw new Error("timed out");
          return new Response(null, { status: second });
        });
      }
      const { app, headers, issueSessionGrant } = await signedInPortal({
        computers: [
          { id: "cc_1", deploymentId: deployment.id, status: "ready" } as CloudComputerView,
        ],
        deployments: [deployment],
        fetchHome,
      });
      await app.ready();
      const open = async () => (await app.inject({ headers, url: "/" })).body;
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const pages = [open()];
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchHome).toHaveBeenCalledOnce();
        // A slow gateway puts the other tab past the lifetime of a cached answer.
        if (tabs === 2) await vi.advanceTimersByTimeAsync(1_500);
        gateway.resolve(new Response(null, { status: first }));
        if (second !== null) {
          await vi.advanceTimersByTimeAsync(1_999);
          if (tabs === 2) pages.push(open());
          await vi.advanceTimersByTimeAsync(0);
          expect(fetchHome).toHaveBeenCalledOnce();
          expect(issueSessionGrant).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        }
        for (const body of await Promise.all(pages)) {
          expect(body).toContain(
            opens ? "Opening Opensteer" : "Your Cloud Computer isn’t responding",
          );
        }
        expect(fetchHome).toHaveBeenCalledTimes(second === null ? 1 : 2);
        expect(issueSessionGrant).toHaveBeenCalledTimes(opens ? tabs : 0);
      } finally {
        vi.useRealTimers();
        await app.close();
      }
    },
  );

  it.each([true, false])(
    "waits for the address to answer before opening, resumed=%s",
    async (resumed) => {
      const deployment = directoryDeployment(personalDeployment("ready"));
      const computer = {
        id: "cc_" + crypto.randomUUID(),
        deploymentId: deployment.id,
        status: "ready",
      } as CloudComputerView;
      const fetchHome = vi.fn<typeof fetch>(
        async () => new Response("error code: 1033", { status: 530 }),
      );
      const { app, headers, issueSessionGrant, finishStart } = await signedInPortal({
        deployments: [deployment],
        computers: [computer],
        fetchHome,
        ...(resumed ? { requestedAt: new Date() } : {}),
      });
      const state = async (id: string) =>
        (await app.inject({ headers, url: "/state?deploymentId=" + id })).json();
      try {
        expect(await state(createId("deployment"))).toEqual({ opening: "stop" });
        expect(fetchHome).not.toHaveBeenCalled();
        await app.ready();
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        const firstPage = app.inject({ headers, url: "/" }).then((page) => page.body);
        await vi.advanceTimersByTimeAsync(resumed ? 0 : 2_000);
        const first = await firstPage;
        expect(first).toContain(
          resumed ? "Your Cloud Computer is starting" : "Your Cloud Computer isn’t responding",
        );
        expect(first).not.toContain("1033");
        expect(await state(deployment.id)).toEqual({ opening: "waiting" });
        const again = await app.inject({
          headers: { ...headers, origin: "https://portal.test" },
          method: "POST",
          url: portalPersonalConnectPath(deployment.id),
        });
        expect(again.body).not.toContain("Opening Opensteer");
        expect(issueSessionGrant).not.toHaveBeenCalled();
        expect(fetchHome).toHaveBeenCalledTimes(resumed ? 1 : 2);
        expect(String(fetchHome.mock.calls[0]![0])).toBe(
          "https://connect-box.opensteer.test/healthz",
        );
        expect(fetchHome.mock.calls[0]![1]).toMatchObject({
          redirect: "manual",
          signal: expect.any(AbortSignal),
        });
        expect(finishStart).not.toHaveBeenCalled();
        fetchHome.mockImplementation(async () => Response.json({ ok: true }));
        vi.setSystemTime(Date.now() + 5000);
        expect(await state(deployment.id)).toEqual({ opening: "open" });
        expect(issueSessionGrant).not.toHaveBeenCalled();
        expect((await app.inject({ headers, url: "/" })).body).toContain("Opening Opensteer");
        expect(issueSessionGrant).toHaveBeenCalledOnce();
        expect(fetchHome).toHaveBeenCalledTimes(resumed ? 2 : 3);
        expect(finishStart).toHaveBeenCalledTimes(resumed ? 1 : 0);
      } finally {
        vi.useRealTimers();
        await app.close();
      }
    },
  );

  it("opens on a non-server error and on silence without a press", async () => {
    const silent = async () => Promise.reject(new Error("timed out"));
    for (const [answer, pressed, opens, says] of [
      [async () => new Response("Checking your browser", { status: 403 }), false, true, ""],
      // It can be the Account's own trouble, and then nobody must be kept from their computer.
      [silent, false, true, ""],
      [silent, true, false, "is starting"],
    ] as const) {
      const deployment = directoryDeployment(personalDeployment("ready"));
      const { app, headers, issueSessionGrant } = await signedInPortal({
        computers: [
          { id: "cc_1", deploymentId: deployment.id, status: "ready" } as CloudComputerView,
        ],
        deployments: [deployment],
        fetchHome: answer,
        ...(pressed ? { requestedAt: new Date() } : {}),
      });
      const page = await app.inject({ headers, url: "/" });
      expect(page.body).toContain(opens ? "Opening Opensteer" : `Your Cloud Computer ${says}`);
      expect(issueSessionGrant).toHaveBeenCalledTimes(opens ? 1 : 0);
      await app.close();
    }
  });

  it("asks nothing of a computer that isn't one of the Account's Cloud Computers", async () => {
    const fetchHome = vi.fn<typeof fetch>();
    const { app, headers } = await signedInPortal({
      computers: [],
      deployments: [directoryDeployment(personalDeployment("ready"), studio)],
      fetchHome,
    });
    expect((await app.inject({ headers, url: "/" })).body).toContain("Opening Opensteer");
    expect(fetchHome).not.toHaveBeenCalled();
    await app.close();
  });

  it("follows one resumed after a long time, which is listed as being set up", async () => {
    const deployment = directoryDeployment(personalDeployment("offline"));
    const computer = {
      id: "cc_1",
      deploymentId: deployment.id,
      egress: "assigned",
      status: "preparing",
    } as CloudComputerView;
    const resumed = await signedInPortal({
      computers: [computer],
      deployments: [deployment],
      requestedAt: new Date(),
    });
    const { app, headers } = resumed;
    expect((await app.inject({ headers, url: "/" })).body).toContain(
      "Your Cloud Computer is starting",
    );
    const state = await app.inject({ headers, url: `/state?deploymentId=${deployment.id}` });
    expect(state.json()).toEqual({ opening: "waiting" });
    await app.close();
    // One being made for the first time keeps its own page, with its steps and the first task.
    const made = await signedInPortal({
      computers: [computer],
      deployments: [deployment],
      madeAt: new Date(),
    });
    expect((await made.app.inject({ headers, url: "/" })).body).toContain(
      "What should it do first?",
    );
    await made.app.close();
  });

  it.each(["answers", "stays silent"])("opens by itself or says so, once: it %s", async (how) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const resting = personalDeployment("offline");
    if (resting.reachability !== "routed") throw new Error("Expected a computer with a route");
    const deployments = [directoryDeployment(resting)];
    const { app, headers, issueSessionGrant } = await signedInPortal({
      computers: [{ id: "cc_1", deploymentId: resting.id, status: "ready" } as CloudComputerView],
      deployments,
      requestedAt: new Date(),
    });
    try {
      const page = await app.inject({ headers, url: "/" });
      const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/u.exec(page.body)![1]!;
      const words = { setAttribute: vi.fn(), textContent: "" };
      const replace = vi.fn();
      const timers = new Map<number, () => unknown>();
      runInNewContext(script, {
        AbortController,
        Date,
        clearTimeout: () => {},
        document: Object.assign(new EventTarget(), { hidden: false, querySelector: () => words }),
        fetch: async (url: string) => {
          const state = await app.inject({ headers, url });
          return { ok: true, json: () => state.json() };
        },
        location: { replace },
        setTimeout: (run: () => unknown, after: number) => timers.set(after, run),
      });
      /** The page's next look, four seconds after the last; false when it plans none. */
      const look = async () => {
        const run = timers.get(4_000);
        timers.delete(4_000);
        await run?.();
        return run !== undefined;
      };
      expect(await look()).toBe(true);
      expect(replace).not.toHaveBeenCalled();
      timers.get(90_000)!();
      expect(words.textContent).toBe("Still waking, can take 5 minutes.");
      if (how === "answers") {
        const heard = {
          observedAt: "2099-08-21T12:00:00.000Z",
          expiresAt: "2099-08-21T12:05:00.000Z",
        };
        deployments[0] = directoryDeployment({ ...resting, lastSeenAt: heard });
      } else vi.setSystemTime(Date.now() + 6 * 60_000 + 1);
      expect(await look()).toBe(true);
      expect(replace).toHaveBeenCalledExactlyOnceWith("/");
      expect(await look()).toBe(false);
      expect(issueSessionGrant).not.toHaveBeenCalled();
      if (how !== "answers")
        expect((await app.inject({ headers, url: "/" })).body).toContain("isn’t responding");
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it("keeps a first task until the Home answers, and hands it over once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const deployments: AccountDeploymentDirectoryEntry[] = [];
    const computers = [{ egress: "pending", id: "cc_1", status: "preparing" } as CloudComputerView];
    const silent = async () => new Response("error code: 1033", { status: 530 });
    const fetchHome = vi
      .fn<typeof fetch>(async () => Response.json({ ok: true }))
      .mockImplementationOnce(silent)
      .mockImplementationOnce(silent);
    const { app, headers, issueSessionGrant } = await signedInPortal({
      computers,
      deployments,
      fetchHome,
      madeAt: new Date(),
    });
    const kept = new Map<string, string>();
    const sessionStorage = {
      getItem: (key: string) => kept.get(key) ?? null,
      removeItem: (key: string) => kept.delete(key),
      setItem: (key: string, value: string) => kept.set(key, value),
    };
    const scriptOf = (body: string) =>
      /<script nonce="[^"]+">([\s\S]*?)<\/script>/u.exec(body)![1]!;
    try {
      let type = () => {};
      let look: () => unknown = () => {};
      const box = { value: "", addEventListener: (_: string, run: () => void) => (type = run) };
      const making = { innerHTML: "" };
      const replace = vi.fn();
      runInNewContext(scriptOf((await app.inject({ headers, url: "/" })).body), {
        AbortSignal,
        document: {
          getElementById: (id: string) => (id === "job" ? box : making),
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        fetch: async (url: string) => {
          const state = await app.inject({ headers, url });
          return { ok: true, json: () => state.json() };
        },
        location: { replace },
        sessionStorage,
        setTimeout: (run: () => unknown) => (look = run),
      });
      box.value = "Watch the weather";
      type();

      const deployment = directoryDeployment(personalDeployment("ready"));
      deployments.push(deployment);
      computers[0] = {
        id: "cc_1",
        deploymentId: deployment.id,
        status: "ready",
      } as CloudComputerView;
      for (const tries of [1, 2]) {
        await look();
        expect(fetchHome).toHaveBeenCalledTimes(tries);
        expect(replace).not.toHaveBeenCalled();
        expect([...kept.values()]).toEqual(["Watch the weather"]);
        expect(issueSessionGrant).not.toHaveBeenCalled();
        vi.setSystemTime(Date.now() + 5_000);
      }
      await look();
      expect(replace).toHaveBeenCalledExactlyOnceWith("/");

      const opening = scriptOf((await app.inject({ headers, url: "/" })).body);
      expect(issueSessionGrant).toHaveBeenCalledOnce();
      expect(fetchHome).toHaveBeenCalledTimes(3);
      const open = () => {
        const form = { action: "https://home.test/x", remove: () => {}, submit: vi.fn() };
        runInNewContext(opening, {
          addEventListener: () => {},
          document: { getElementById: () => form },
          performance: { getEntriesByType: () => [{ type: "navigate" }] },
          sessionStorage,
        });
        expect(form.submit).toHaveBeenCalledOnce();
        return form.action;
      };
      expect(open()).toBe("https://home.test/x#job=Watch%20the%20weather");
      expect(open()).toBe("https://home.test/x");
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it("says why it can't open, minting nothing", async () => {
    const { app, headers, issueSessionGrant } = await signedInPortal({
      deployments: [directoryDeployment(personalDeployment("offline"), studio)],
    });
    const response = await app.inject({ headers, url: "/" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Studio is asleep");
    expect(response.body).not.toContain("Sam’s Mac mini");
    expect(response.body).toContain('href="/account">Account</a>');
    expect(issueSessionGrant).not.toHaveBeenCalled();
    const state = await app.inject({ headers, url: "/state" });
    expect(state.json()).toEqual({ ready: false });
    await app.close();
  });

  it("suggests a Cloud Computer beside a sleeping computer only to who can buy one", async () => {
    const asleep = directoryDeployment(personalDeployment("offline"), studio);
    for (const salesClosed of [false, true]) {
      const { app, headers } = await signedInPortal({
        computers: [],
        deployments: [asleep],
        salesClosed,
      });
      const pages = [
        await app.inject({ headers, url: "/" }),
        await app.inject({
          headers: { ...headers, origin: "https://portal.test" },
          method: "POST",
          url: portalPersonalConnectPath(asleep.id),
        }),
      ];
      for (const { body } of pages) {
        expect(body).toContain("Studio is asleep");
        expect(body.includes("See Cloud Computer")).toBe(!salesClosed);
        expect(body.includes("/cloud-computer")).toBe(!salesClosed);
      }
      await app.close();
    }
  });

  it("shows nobody a Cloud Computer while none is sold, but whoever has one still finds it", async () => {
    const closed = { deployments: [], salesClosed: true } as const;
    const without = await signedInPortal({ ...closed, computers: [] });
    const where = await without.app.inject({ headers: without.headers, url: "/" });
    expect(where.body).toContain("Where should your agents run?");
    expect(where.body).not.toMatch(/cloud computer/iu);
    // As at an Account without Cloud Computers.
    const none = await signedInPortal({ deployments: [] });
    const [page, before] = await Promise.all(
      [without, none].map(({ app, headers }) => app.inject({ headers, url: "/cloud-computer" })),
    );
    expect(page!.statusCode).toBe(404);
    expect(page!.body).toBe(before!.body);
    await Promise.all([without.app.close(), none.app.close()]);

    // Signed out, it can't tell who has one: it only asks who it is.
    const signedOut = await signedInPortal({ ...closed, computers: [], signedIn: false });
    const asked = await signedOut.app.inject({
      headers: signedOut.headers,
      url: "/cloud-computer",
    });
    expect(asked.statusCode).toBe(303);
    expect(asked.headers.location).toBe("/auth/sign-in?return=%2Fcloud-computer");
    await signedOut.app.close();

    const stopped = {
      id: "cc_1",
      reasonCode: "cloud-computer-operator-suspended",
      status: "suspended",
    } as CloudComputerView;
    const owner = await signedInPortal({ ...closed, computers: [stopped] });
    const own = await owner.app.inject({ headers: owner.headers, url: "/cloud-computer" });
    expect(own.statusCode).toBe(200);
    expect(own.body).toContain("Cloud Computer");
    const home = await owner.app.inject({ headers: owner.headers, url: "/" });
    expect(home.body).toContain('href="/cloud-computer">Go to Cloud Computer</a>');
    await owner.app.close();
  });

  it("asks an account with more than one which to open, minting nothing until it's chosen", async () => {
    const ready = directoryDeployment(personalDeployment("ready"));
    const { app, headers, issueSessionGrant } = await signedInPortal({
      deployments: [ready, directoryDeployment(personalDeployment("offline"))],
    });
    const choose = await app.inject({ headers, url: "/" });
    expect(choose.body).toContain("Choose which Opensteer to open");
    expect(choose.body).toContain(`action="${portalPersonalConnectPath(ready.id)}"`);
    expect(issueSessionGrant).not.toHaveBeenCalled();
    const opened = await app.inject({
      headers: { ...headers, origin: "https://portal.test" },
      method: "POST",
      url: portalPersonalConnectPath(ready.id),
    });
    expect(opened.statusCode, opened.body).toBe(200);
    expect(opened.body).toContain(`name="grant" value="${grant}"`);
    expect(issueSessionGrant).toHaveBeenCalledOnce();
    await app.close();
  });

  it("says why it can't open when asked to open it again, in the words that fit what it runs on", async () => {
    const asleep = directoryDeployment(personalDeployment("offline"), studio);
    const cloud = directoryDeployment(personalDeployment("offline"));
    const { app, headers, issueSessionGrant } = await signedInPortal({
      computers: [
        {
          deploymentId: cloud.id,
          egress: "assigned",
          id: "cc_1",
          status: "ready",
        } as CloudComputerView,
      ],
      deployments: [asleep, cloud],
    });
    const openAgain = (id: string) =>
      app.inject({
        headers: { ...headers, origin: "https://portal.test" },
        method: "POST",
        url: portalPersonalConnectPath(id),
      });

    const computer = await openAgain(asleep.id);
    expect(computer.statusCode).toBe(200);
    expect(computer.body).toContain("Studio is asleep");
    const cloudComputer = await openAgain(cloud.id);
    expect(cloudComputer.statusCode).toBe(200);
    expect(cloudComputer.body).toContain("Your Cloud Computer isn’t responding");
    expect(cloudComputer.body).not.toMatch(/asleep|awake/iu);
    // One this account can't open at all any more: the home says what it can.
    const gone = await openAgain(createId("deployment"));
    expect(gone.statusCode).toBe(303);
    expect(gone.headers.location).toBe("/");
    expect(issueSessionGrant).not.toHaveBeenCalled();
    await app.close();
  });

  it("asks where the agents should run when there's no Opensteer yet, and follows one being set up", async () => {
    const where = await signedInPortal({ computers: [], deployments: [] });
    const page = await where.app.inject({
      headers: { ...where.headers, "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      url: "/",
    });
    expect(page.body).toContain("Where should your agents run?");
    expect(page.body).toContain(">Download for Windows</a>");
    expect(page.body).toContain('href="/cloud-computer/checkout"');
    expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
    const install = await where.app.inject({ headers: where.headers, url: "/install" });
    expect(install.body).toContain("Install Opensteer on this computer");
    expect((await where.app.inject({ headers: where.headers, url: "/state" })).json()).toEqual({
      ready: false,
    });
    await where.app.close();

    const setting = await signedInPortal({
      computers: [{ egress: "pending", id: "cc_1", status: "preparing" } as CloudComputerView],
      deployments: [],
    });
    const setup = await setting.app.inject({ headers: setting.headers, url: "/" });
    expect(setup.body).toContain("What should it do first?");
    expect(setup.body).toContain("Preparing your Cloud Computer");
    // It asks how far things are: loading itself again would take the person's words away.
    expect(setup.headers.refresh).toBeUndefined();
    expect(setup.headers["content-security-policy"]).toContain("connect-src 'self'");
    // A page still open from before, asking where the agents should run, goes there by itself.
    const state = await setting.app.inject({ headers: setting.headers, url: "/state" });
    expect(state.json()).toEqual({
      ready: true,
      making: expect.stringContaining('<ol class="progress">'),
    });
    await setting.app.close();
  });

  it("tells the waiting page when its sign-in ended", async () => {
    const { app, headers } = await signedInPortal({ deployments: [], signedIn: false });
    try {
      const state = await app.inject({ headers, url: "/state" });
      expect(state.json()).toEqual({ ready: false, signedOut: true });
    } finally {
      await app.close();
    }
  });

  it("keeps a waiting page with the account it opened for", async () => {
    const { app, headers } = await signedInPortal({
      computers: [{ egress: "pending", id: "cc_1", status: "preparing" } as CloudComputerView],
      deployments: [],
    });
    try {
      const check = async (key: string) =>
        (
          await app.inject({
            headers: { ...headers, "x-opensteer-first-task": key },
            url: "/state",
          })
        ).json();
      expect(await check("opensteer.first-task:previous")).toEqual({
        ready: false,
        signedOut: true,
      });
      expect(await check("opensteer.first-task:" + accountId)).toMatchObject({
        ready: true,
        making: expect.any(String),
      });
    } finally {
      await app.close();
    }
  });

  it("moves a waiting page on once Opensteer can be opened", async () => {
    const { app, headers } = await signedInPortal({
      computers: new Error("down"),
      deployments: [directoryDeployment(personalDeployment("ready"))],
    });
    const state = await app.inject({ headers, url: "/state" });
    expect(state.json()).toEqual({ ready: true });
    expect(state.headers["cache-control"]).toBe("no-store");
    await app.close();
  });
});

describe("while Cloud Computers are given away", () => {
  const given = {
    computers: [],
    deployments: [],
    preview: { freeUntil: "2030-03-07", extraUsdADay: 5 },
    salesClosed: true,
  } as const;
  const terms = "Free during the preview. No card. Heavy work is included, up to $5 a day.";
  const at = (portal: Awaited<ReturnType<typeof signedInPortal>>, url: string) =>
    portal.app.inject({ headers: portal.headers, url });

  it("signs in on the first page itself, with what it costs beside it", async () => {
    const portal = await signedInPortal({ ...given, signedIn: false });
    const page = await at(portal, "/cloud-computer");
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(terms);
    expect(page.body).not.toContain("March 7");
    expect(page.body).toContain(
      'href="/auth/sign-in?provider=google&amp;return=%2Fcloud-computer%2Fstart"',
    );
    expect(page.body).toContain("Continue with Apple");
    expect(page.body).toContain(
      "New here? Signing in makes your account. Coming back? Use the same address.",
    );
    expect(page.body).not.toMatch(/snapshot|IP address|Linux|Ubuntu|workers?\b/iu);
    // An invitation's mark goes along through the sign-in.
    expect((await at(portal, "/cloud-computer?invited")).body).toContain(
      "return=%2Fcloud-computer%2Fstart%3Finvited",
    );
    await portal.app.close();

    const withoutExtras = await signedInPortal({
      ...given,
      preview: { freeUntil: "2030-03-07" },
      signedIn: false,
    });
    const bare = await at(withoutExtras, "/cloud-computer");
    expect(bare.statusCode).toBe(200);
    expect(bare.body).toContain("Free during the preview. No card.");
    expect(bare.body).not.toContain("March 7");
    expect(bare.body).not.toMatch(/Heavy work is included|Extra computers are included|\$5/);
    await withoutExtras.app.close();
  });

  it("links a given computer to its settings from the account", async () => {
    const portal = await signedInPortal({
      ...given,
      computers: [{ given: true, id: "cc_1", status: "preparing" } as CloudComputerView],
    });
    const page = await at(portal, "/account");
    expect(page.body).toContain("Cloud Computer settings");
    expect(page.body).toContain("There is nothing to pay.");
    expect(page.body).not.toMatch(/Manage billing|>Plan<|\$20|renews|cloud-computer\/billing/iu);
    await portal.app.close();
  });

  it("shows the progress of deleting a given computer", async () => {
    const portal = await signedInPortal({
      ...given,
      computers: [
        {
          given: true,
          id: "cc_1",
          status: "deleted",
          deletion: {
            requestedAt: "2026-12-15T12:00:00Z",
            startedAt: null,
            computerDestroyedAt: null,
            backupsUnreadableAt: null,
            storedBackupDataRemovedAt: null,
          },
        } as CloudComputerView,
      ],
    });
    const page = await at(portal, "/cloud-computer");
    expect(page.body).toContain("Pending since");
    expect(page.body).toContain("Removing its disks and their copies takes a while.");
    expect(page.body).toContain("Your Opensteer account stays.");
    expect(page.body).not.toMatch(/three days|set up a new Cloud Computer|Stripe|subscription/iu);
    await portal.app.close();
  });

  it("keeps guest wording when delete confirmation is mistyped", async () => {
    const id = "cc_00000000-0000-4000-8000-000000000001";
    const portal = await signedInPortal({
      ...given,
      computers: [
        {
          given: true,
          id,
          status: "ready",
          address: "https://a.home.example.test",
          egress: "assigned",
        } as CloudComputerView,
      ],
    });
    const page = await portal.app.inject({
      headers: {
        ...portal.headers,
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://portal.test",
      },
      method: "POST",
      payload: `id=${id}&confirm=nope`,
      url: "/cloud-computer/delete",
    });
    expect(page.statusCode).toBe(400);
    expect(page.body).toContain(
      "We delete your Cloud Computer, its disks and their copies. This takes a while.",
    );
    expect(page.body).toContain("Your Opensteer account stays.");
    expect(page.body).not.toMatch(/Stripe|subscription|refund|three days/iu);
    await portal.app.close();
  });

  it("goes from the sign-in to the person's computer, and never asks where agents should run", async () => {
    for (const status of ["preparing", "ready"]) {
      const portal = await signedInPortal({
        ...given,
        computers: [{ id: "cc_1", status } as CloudComputerView],
      });
      expect((await at(portal, "/cloud-computer/start")).headers.location).toBe("/");
      await portal.app.close();
    }
    // Beside an Opensteer of theirs it waits, and its own page says so.
    const beside = await signedInPortal({
      ...given,
      computers: [
        { given: true, id: "cc_1", status: "waiting-for-opensteer" } as CloudComputerView,
      ],
    });
    expect((await at(beside, "/cloud-computer/start")).headers.location).toBe("/cloud-computer");
    const waiting = await at(beside, "/cloud-computer");
    expect(waiting.body).toContain("Opensteer goes on running where it is");
    expect(waiting.body).not.toContain("you pay for it");
    expect(waiting.body).toContain(
      "Free until March 7. No card. Extra computers are included up to $5 a day.",
    );
    expect(waiting.body).not.toMatch(/Stripe|subscription|three days/iu);
    await beside.app.close();

    const besideNoExtra = await signedInPortal({
      ...given,
      preview: { freeUntil: "2030-03-07" },
      computers: [
        { given: true, id: "cc_1", status: "waiting-for-opensteer" } as CloudComputerView,
      ],
    });
    const waitingNoExtra = await at(besideNoExtra, "/cloud-computer");
    expect(waitingNoExtra.body).toContain("Free until March 7. No card.");
    expect(waitingNoExtra.body).not.toMatch(
      /Extra computers are included|Heavy work is included|\$5|Stripe|subscription|three days/iu,
    );
    await besideNoExtra.app.close();
  });

  it("shows a place in line, which only a press of the person's gets or gives up", async () => {
    let number: number | null = null;
    const line = vi.fn(async (_account: unknown, _what: string, inLine: boolean) => {
      number = inLine ? 214 : null;
    });
    const place = vi.fn(async () => (number ? { number, since: new Date() } : null));
    const portal = await signedInPortal({ ...given, admissions: { line, place } });
    const press = (action: string, origin = "https://portal.test") =>
      portal.app.inject({
        headers: {
          ...portal.headers,
          "content-type": "application/x-www-form-urlencoded",
          origin,
        },
        method: "POST",
        payload: `action=${action}`,
        url: "/cloud-computer/line",
      });
    expect((await at(portal, "/cloud-computer/start")).headers.location).toBe("/cloud-computer");
    const waiting = (await at(portal, "/cloud-computer")).body;
    expect(waiting).toContain(">Get in line</button>");
    expect(waiting).toContain(
      escapeHtml(
        "Get in line, and we write to sam@example.test when it's your turn. Invited already? Switch account below and use the address on your invitation.",
      ),
    );
    expect(waiting).toContain(">Switch account</button>");
    // Nobody can buy one here, so the page names no other way to have an Opensteer.
    expect(waiting).not.toMatch(/own Mac or Linux server|Download it/u);
    expect(line).not.toHaveBeenCalled();
    expect((await press("join", "https://elsewhere.test")).statusCode).not.toBe(303);
    expect(line).not.toHaveBeenCalled();
    expect((await press("join")).headers.location).toBe("/cloud-computer");
    expect(line).toHaveBeenLastCalledWith(accountId, "computer", true);
    const page = await at(portal, "/cloud-computer");
    expect(page.body).toContain("You’re number 214");
    expect(page.body).toContain("we write to sam@example.test");
    expect(page.body).toMatch(/<button class="quiet-btn"[^>]*>Give up my place</u);
    expect(page.body).not.toContain("Download it");
    await press("leave");
    expect(line).toHaveBeenLastCalledWith(accountId, "computer", false);
    await portal.app.close();
  });

  it("lets somebody whose computer is deleted get in line, once the deletion is done", async () => {
    const at = "2027-02-01T00:00:00.000Z";
    const visit = async (storedBackupDataRemovedAt: string | null) => {
      const portal = await signedInPortal({
        ...given,
        admissions: { line: vi.fn(), place: async () => null },
        computers: [
          {
            id: "cc_1",
            status: "deleted",
            deletion: {
              requestedAt: at,
              computerDestroyedAt: at,
              backupsUnreadableAt: at,
              storedBackupDataRemovedAt,
            },
          } as CloudComputerView,
        ],
      });
      const page = await portal.app.inject({ headers: portal.headers, url: "/cloud-computer" });
      await portal.app.close();
      return page.body;
    };
    expect(await visit(null)).toContain("Pending since");
    expect(await visit(null)).not.toContain("Get in line");
    expect(await visit(at)).toContain(">Get in line</button>");
  });

  it("shows a text once before the person goes in, and nothing behind it until they agree", async () => {
    let agreedTo: string | null = null;
    const agree = vi.fn(async (_account: unknown, version: string) => {
      agreedTo = version;
    });
    const made = new Date("2030-01-10T17:00:00.000Z");
    const opensteer = directoryDeployment(personalDeployment("ready"));
    const { id } = opensteer;
    const portal = await signedInPortal({
      ...given,
      admissions: { agree },
      agreedTo: () => ({ agreedTo, given: made, id: "cc_1" }),
      computers: [
        { deploymentId: id, given: true, id: "cc_1", status: "ready" } as CloudComputerView,
      ],
      deployments: [opensteer],
      preview: { ...given.preview, contact: "help@example.com" } as never,
    });
    const post = (url: string, payload = "", origin = "https://portal.test") =>
      portal.app.inject({
        headers: {
          ...portal.headers,
          "content-type": "application/x-www-form-urlencoded",
          origin,
        },
        method: "POST",
        payload,
        url,
      });
    const agreePath = "/cloud-computer/agree";
    const asked = async () => {
      for (const url of ["/", "/cloud-computer"])
        expect((await at(portal, url)).headers.location).toBe(agreePath);
      expect((await post(portalPersonalConnectPath(id))).headers.location).toBe(agreePath);
      expect(portal.issueSessionGrant).not.toHaveBeenCalled();
    };
    await asked();
    const page = await at(portal, agreePath);
    expect(page.body).toContain("Before you start");
    // It is being made since it was given: agreeing opens it, and who doesn't can delete it.
    expect(page.body).toContain("Agree and Open My Computer");
    expect(page.body).toContain("We started making your computer when we invited you");
    expect(page.body).toContain('<a href="/cloud-computer?manage">Delete it</a>');
    expect((await at(portal, "/cloud-computer?manage")).statusCode).toBe(200);

    // Not from another site, and not to a text that wasn't shown.
    const beforeYouStart = agreementFor();
    const say = (version: string, origin?: string) => post(agreePath, `version=${version}`, origin);
    expect((await say(beforeYouStart.version, "https://elsewhere.test")).statusCode).toBe(403);
    expect((await say("2026-12-28-draft-9")).headers.location).toBe(agreePath);
    expect((await say("2026-12-28-draft-10")).headers.location).toBe(agreePath);
    expect((await say("2026-12-29-draft-10")).headers.location).toBe(agreePath);
    expect((await say("2026-12-29-draft-11")).headers.location).toBe(agreePath);
    expect((await say("2026-12-29-draft-12")).headers.location).toBe(agreePath);
    expect(agree).not.toHaveBeenCalled();
    await asked();

    expect((await say(beforeYouStart.version)).headers.location).toBe("/");
    expect(agree).toHaveBeenCalledExactlyOnceWith(accountId, beforeYouStart.version, made);
    expect((await at(portal, "/")).body).toContain("Opening Opensteer");
    expect((await at(portal, agreePath)).headers.location).toBe("/");

    // A new text asks again at the next visit.
    portal.issueSessionGrant.mockClear();
    agreedTo = "an-earlier-one";
    await asked();
    await portal.app.close();
  });

  it("puts no text before a computer that needs none", async () => {
    const portal = await signedInPortal({
      ...given,
      computers: [{ given: true, id: "cc_1", status: "preparing" } as CloudComputerView],
    });
    expect((await at(portal, "/")).body).toContain("What should it do first?");
    expect((await at(portal, "/cloud-computer/agree")).headers.location).toBe("/");
    await portal.app.close();
  });

  it("says that an invitation is for another address, without naming that one", async () => {
    const portal = await signedInPortal(given);
    expect((await at(portal, "/cloud-computer/start?invited")).headers.location).toBe(
      "/cloud-computer?invited",
    );
    const page = await at(portal, "/cloud-computer?invited");
    expect(page.body).toContain("This invitation is for another address");
    expect(page.body).toContain(
      escapeHtml(
        "You're signed in as sam@example.test. Sign in with the address our mail came to. If Apple hides your address, use Google, if that's the address we wrote to.",
      ),
    );
    expect(page.body).toContain(">Go on without the invitation, as sam@example.test</a>");
    expect(page.body).toContain("Continue with Google");
    // Without the link's mark it is only somebody who isn't in yet; no line is kept here.
    const plain = await at(portal, "/cloud-computer");
    expect(plain.body).not.toContain("another address");
    expect(plain.body).not.toContain("Get in line");
    await portal.app.close();
  });
});

describe("the account page", () => {
  it("signs in first, and comes back", async () => {
    const { app, headers } = await signedInPortal({ deployments: [], signedIn: false });
    const response = await app.inject({ headers, url: "/account" });
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("/auth/sign-in?return=%2Faccount");
    await app.close();
  });

  it("says where the agents run and signs only this browser out", async () => {
    const deployment = directoryDeployment(personalDeployment("ready"), studio);
    const { app, headers, issueSessionGrant } = await signedInPortal({
      deployments: [deployment],
    });
    const response = await app.inject({ headers, url: "/account" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Signed in with Google");
    expect(response.body).toContain("Studio");
    expect(response.body).not.toContain("Sam’s Mac mini");
    expect(response.body).toContain(`action="${portalPersonalConnectPath(deployment.id)}"`);
    expect(response.body).toContain("Sign out of this website");
    expect(response.body).toContain('href="/account/delete"');
    expect(issueSessionGrant).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("signing this browser out", () => {
  const routeOrigin = "https://connect-1.connect.test";
  const othersRoute = "https://connect-2.connect.test";
  const someoneElse = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
  const routeOwner = async (origin: string) =>
    origin === routeOrigin ? accountId : origin === othersRoute ? someoneElse : null;
  const form = { "content-type": "application/x-www-form-urlencoded" };

  it("leaves the signed-out welcome without a waiting draft in this tab", async () => {
    const { app, headers } = await signedInPortal({ deployments: [], signedIn: false });
    try {
      const page = await app.inject({ headers, url: "/" });
      const match = page.body.match(/<script>([\s\S]*?)<\/script>/u);
      expect(match).not.toBeNull();
      const stored = new Map([
        ["opensteer.first-task:" + accountId, "Plan a trip"],
        ["other", "kept"],
      ]);
      runInNewContext(match![1]!, {
        addEventListener() {},
        sessionStorage: {
          get length() {
            return stored.size;
          },
          key: (i: number) => Array.from(stored.keys())[i] ?? null,
          removeItem: (key: string) => stored.delete(key),
        },
        location: { hash: "" },
      });
      expect([...stored]).toEqual([["other", "kept"]]);
    } finally {
      await app.close();
    }
  });

  it("signs out from the website itself, and refuses any other site", async () => {
    const { app, headers, signOut } = await signedInPortal({
      deployments: [],
      routeOwner,
    });
    for (const origin of ["https://evil.test", "https://connect-3.connect.test"]) {
      const refused = await app.inject({
        headers: { ...headers, origin },
        method: "POST",
        url: portalSignOutPath,
      });
      expect(refused.statusCode, origin).toBe(403);
    }
    // Naming an address that isn't an Opensteer's is refused from here too.
    const named = await app.inject({
      headers: { ...headers, ...form, origin: "https://portal.test" },
      method: "POST",
      payload: "route=https%3A%2F%2Fevil.test",
      url: portalSignOutPath,
    });
    expect(named.statusCode).toBe(403);
    expect(signOut).not.toHaveBeenCalled();
    const signedOut = await app.inject({
      headers: { ...headers, origin: "https://portal.test" },
      method: "POST",
      url: portalSignOutPath,
    });
    expect(signedOut.statusCode).toBe(303);
    expect(signedOut.headers.location).toBe("/");
    // In one step, by this browser's own sign-in (`PortalSessionStore.signOut`).
    expect(signOut).toHaveBeenCalledWith("fixture");
    await app.close();
  });

  it("signs out from Opensteer's own address with one step on this site, which carries its cookie", async () => {
    const { app, headers, signOut } = await signedInPortal({
      deployments: [],
      routeOwner,
    });
    // The browser leaves this site's cookie off a post from another site.
    const bounce = await app.inject({
      headers: { host: headers.host, origin: routeOrigin },
      method: "POST",
      url: portalSignOutPath,
    });
    expect(bounce.statusCode).toBe(200);
    expect(bounce.body).toContain(
      `<form id="sign-out" method="post" action="${portalSignOutPath}"><input type="hidden" name="route" value="${routeOrigin}">`,
    );
    expect(bounce.headers["content-security-policy"]).toContain("form-action 'self'");
    expect(signOut).not.toHaveBeenCalled();
    // The same post again, from this site and with its cookie, signs that Opensteer's owner out.
    const again = await app.inject({
      headers: { ...headers, ...form, origin: "https://portal.test" },
      method: "POST",
      payload: new URLSearchParams({ route: routeOrigin }).toString(),
      url: portalSignOutPath,
    });
    expect(again.statusCode).toBe(303);
    // In one step, by this browser's own sign-in (`PortalSessionStore.signOut`).
    expect(signOut).toHaveBeenCalledWith("fixture");
    await app.close();
  });

  it("leaves signed in someone who isn't that Opensteer's owner", async () => {
    const { app, headers, signOut } = await signedInPortal({
      deployments: [],
      routeOwner,
    });
    for (const request of [
      { headers: { ...headers, origin: othersRoute } },
      {
        headers: { ...headers, ...form, origin: "https://portal.test" },
        payload: new URLSearchParams({ route: othersRoute }).toString(),
      },
    ]) {
      const kept = await app.inject({ ...request, method: "POST", url: portalSignOutPath });
      expect(kept.statusCode).toBe(303);
      expect(kept.headers["set-cookie"]).toBeUndefined();
    }
    expect(signOut).not.toHaveBeenCalled();
    await app.close();
  });
});
