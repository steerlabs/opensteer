import { runInNewContext } from "node:vm";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  ControlPlaneAccountIdSchema,
  type AccountDeploymentDirectoryEntry,
  type ControlPlaneAccountId,
  type CloudComputerView,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import Fastify from "fastify";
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
  /** The Account has Cloud Computers and sells none, as while an operator only gives them. */
  readonly salesClosed?: boolean;
  readonly signedIn?: boolean;
  readonly routeOwner?: (origin: string) => Promise<ControlPlaneAccountId | null>;
}) {
  const issueSessionGrant = vi.fn(async () => ({
    expiresAt: "2026-08-21T12:02:00.000Z",
    grant,
  }));
  const signOut = vi.fn(async () => true);
  const computers = input.computers;
  const router = createPortalRouter({
    accountDeletion: {} as never,
    auth: {} as never,
    ...(computers
      ? {
          cloudComputers: {
            listForAccount: async () => {
              if (computers instanceof Error) throw computers;
              return computers;
            },
            offerFor: async () =>
              input.salesClosed
                ? null
                : { amountMinor: 2000, currency: "usd", interval: "month", name: "Cloud" },
            salesClosed: input.salesClosed === true,
            plan: { amountMinor: 2000, currency: "usd", interval: "month", name: "Cloud" },
          } as never,
        }
      : {}),
    desktopDownloadUrl: "https://download.test/app",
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
  return { app, headers, issueSessionGrant, signOut };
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
    expect(setup.body).toContain("Setting up your Cloud Computer");
    expect(setup.body).toContain("Next time, portal.test opens it for you.");
    expect(setup.headers.refresh).toBe("5; url=/");
    // A page still open from before, asking where the agents should run, goes there by itself.
    const state = await setting.app.inject({ headers: setting.headers, url: "/state" });
    expect(state.json()).toEqual({ ready: true });
    await setting.app.close();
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
    expect(response.body).toContain("Sign out of this browser");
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
