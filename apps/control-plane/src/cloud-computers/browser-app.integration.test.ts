import { randomBytes, randomUUID } from "node:crypto";
import {
  opensteerAccountNativeOAuthClients,
  opensteerDesktopClient,
  pendingNativeAuthorizationMarker,
  type NativeOAuthClient,
} from "@opensteer/core";
import {
  accountCloudComputersPath,
  accountProfilePath,
  controlPlaneOAuthScopes,
} from "@opensteer/control-plane-protocol";
import { sql } from "kysely";
import { beforeEach, expect, it, vi } from "vitest";
import { ControlPlaneAuthenticator } from "../auth/auth.js";
import { browserAppScope, browserAppScopes, ensureBrowserApps } from "./browser-app.js";
import { newBrowserOnlyDeployment, secondFleet } from "./browser-fleet.js";
import { controllerBodies, issueCloudBrowser, type ControllerRequest } from "./cloud-browser.js";
import { browserAppSignIn, computerApp, scope } from "./browser-app.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";

const phoneApp = {
  clientId: "example-browser-phone",
  name: "Example Browser on iPhone",
  redirectUri: "com.example.browser.phone:/oauth/callback",
};
const page = "https://r1.h1.browsers.example/source/slot-3/?door=example";

integration("The service owner's native browser apps", () => {
  /** Whether the browser service's answer confirms the proof. */
  let reads = true;
  const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
    if (call.path === "/exit") return { exit: call.body.exit, applies: "next-start", version: 1 };
    if (call.path === "/end") return { ended: true };
    if (call.path === "/close") return { closed: true, ms: 1 };
    return {
      url: page,
      ...(reads && "proof" in call.body && call.body.proof ? { bound: true } : {}),
    };
  });
  const f = cloudComputerFixture({
    browserApps: [computerApp, phoneApp],
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      secondBrowserController: controller,
      deviceExit: true,
    },
  });
  const {
    cloud,
    database: db,
    identity: { deploymentId },
    publicOrigin,
  } = f;
  const store = f.directory;
  const calls = (path: ControllerRequest["path"]) =>
    controller.mock.calls.map(([call]) => call).filter((call) => call.path === path);
  type Person = Awaited<ReturnType<typeof f.buy>>["account"];

  beforeEach(async () => {
    controller.mockClear();
    await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    await db.deleteFrom("oauthClients").where("clientId", "like", "example-browser%").execute();
    // Each test signs in as often as a person would in many minutes.
    await sql`delete from auth_rate_limits`.execute(db);
    await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp]);
  });

  const addExit = () =>
    cloud.fleetEgress.import({
      endpointId: randomUUID(),
      username: "example",
      password: "dummy",
      country: "US",
      requiresCleartextAuth: false,
    });
  /** A person whose Cloud Computer has their Opensteer, and an exit for its browser. */
  async function owner({ exit = true } = {}) {
    const { id, account } = await f.buy();
    await db.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, deploymentId);
    });
    if (exit) await addExit();
    return { id, account };
  }

  const { allow, ask, authorize, bearer, renew, signIn, token } = browserAppSignIn(f, computerApp);
  const open = (value: string) => ask("POST", "open", bearer(value));
  const missing = [404, { error: "Not Found", message: "Route was not found", statusCode: 404 }];
  const out = [401, { signedOut: true }];
  /** The browser pass, past the moment the database gave the stops. */
  async function pass() {
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
    f.now = new Date(Math.max(+f.now, +rows[0]!.now) + 2000);
    await cloud.browsers.drain();
  }

  it("reports a missing Linux stop operation while keeping the Account stopped", async () => {
    const { account, id } = await f.buy();
    await expect(cloud.setAccountStopped(account.id, true)).rejects.toThrow(/incomplete/);
    expect(await cloud.operatorShow(id)).toMatchObject({ state: "suspended" });
    await expect(cloud.setAccountStopped(account.id, false)).rejects.toThrow(/incomplete/);
    expect(await cloud.browserOnly.isStopped(account.id)).toBe(true);
  });

  it("ends outstanding sign-ins on stop, including codes waiting for the app", async () => {
    const person = await f.createAccount();
    const other = await f.createAccount();
    const current = await signIn(person);
    const during = await allow(person, computerApp);
    const later = await allow(person, computerApp);
    const separate = await allow(other, computerApp);
    await cloud.setAccountStopped(person.id, true);
    expect((await during.redeem()).statusCode).toBe(400);
    expect((await renew(current.refresh_token)).statusCode).toBe(400);
    expect(await open(current.access_token)).toEqual(out);
    expect((await separate.redeem()).statusCode).toBe(200);
    await cloud.setAccountStopped(person.id, false);
    expect((await later.redeem()).statusCode).toBe(400);
    expect((await renew(current.refresh_token)).statusCode).toBe(400);
  });

  it("clears a code committed after the stop scan before lifting that stop", async () => {
    const person = await f.createAccount();
    const pending = await allow(person, computerApp);
    const codes = db
      .selectFrom("authVerifications")
      .where("value", "like", `%${pendingNativeAuthorizationMarker}%`)
      .where("value", "like", `%${person.id}%`);
    const code = await codes.selectAll().executeTakeFirstOrThrow();
    await cloud.setAccountStopped(person.id, false);
    expect(await codes.select("id").execute()).toEqual([{ id: code.id }]);
    await cloud.setAccountStopped(person.id, true);
    // Model an in-flight issuance becoming visible after the stop scanned the table.
    await db.insertInto("authVerifications").values(code).execute();
    await cloud.setAccountStopped(person.id, false);
    expect(await codes.select("id").execute()).toEqual([]);
    expect((await pending.redeem()).statusCode).toBe(400);
  });

  it("asks under its own name, opens the person’s own browser and keeps it through renewals", async () => {
    const { account } = await owner();
    const { location } = await authorize(account, computerApp);
    const consent = await f.http({
      method: "GET",
      url: location.pathname + location.search,
      headers: { ...account.headers, accept: "text/html" },
    });
    expect(consent.body).toContain("Allow Example Browser?");
    expect(consent.body).toContain("Open and use your cloud browser");
    expect(consent.body).not.toContain("Set up and change your Opensteer");

    const first = await signIn(account);
    expect(first.scope.split(" ").sort()).toEqual([...browserAppScopes].sort());
    expect(await ask("GET", "status", bearer(first.access_token))).toEqual([
      200,
      { entitled: true, hasBrowser: false, closed: false, label: `${account.id}@example.test` },
    ]);
    // Asking never makes or wakes anything.
    expect(controller).not.toHaveBeenCalled();
    expect(await open(first.access_token)).toEqual([200, { url: page }]);
    const { who } = controllerBodies["/first"].parse(calls("/first")[0]!.body);
    expect(await ask("GET", "status", bearer(first.access_token))).toMatchObject([
      200,
      { hasBrowser: true },
    ]);
    expect(await ask("GET", "exit", bearer(first.access_token))).toEqual([
      200,
      { setting: { kind: "proxy", source: "managed" } },
    ]);
    const renewed = await renew(first.refresh_token);
    expect(renewed.statusCode, renewed.body).toBe(200);
    expect(await open(renewed.json().access_token)).toEqual([200, { url: page }]);
    // The same sign-in at the browser service, so a renewal ends no page.
    expect(controllerBodies["/open"].parse(calls("/open")[0]!.body).who).toBe(who);
    // It still works when the website's sign-in is gone.
    await db.deleteFrom("authSessions").where("userId", "=", account.id).execute();
    await pass();
    expect(calls("/end")).toEqual([]);
    expect(await open(renewed.json().access_token)).toEqual([200, { url: page }]);
  });

  it("gives an address to the copy that asked for it, and to somebody without a computer no other", async () => {
    const { id, account } = await owner();
    const proof = "p".repeat(43);
    const tokens = [await signIn(account), await signIn(account, phoneApp)].map(
      (t) => t.access_token,
    );
    const opened = (body: object, value = tokens[0]!) => ask("POST", "open", bearer(value), body);
    const last = () => controller.mock.calls.at(-1)![0].body;
    // A Cloud Computer's: with a proof or without.
    for (reads of [true, false]) {
      expect(await opened({ proof })).toEqual([200, { url: page }]);
      expect(last()).toMatchObject({ proof });
      expect(await opened({})).toEqual([200, { url: page }]);
      expect(last()).not.toHaveProperty("proof");
    }
    const asked = controller.mock.calls.length;
    for (const bad of ["short", "p".repeat(44), "p".repeat(42) + "=", "", 7, null, [proof]])
      expect((await opened({ proof: bad }))[0], JSON.stringify(bad)).toBe(400);
    // Somebody's without a computer: with a proof, whichever app asks.
    const nobody = newBrowserOnlyDeployment();
    await db.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ browserOnly: true, tombstonedAt: f.now, deploymentId: nobody })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, nobody, secondFleet);
    });
    await cloud.secondEgress.import({
      endpointId: randomUUID(),
      username: "example",
      password: "dummy",
      country: "US",
      requiresCleartextAuth: false,
    });
    for (const value of tokens) expect((await opened({}, value))[0]).toBe(400);
    const input = {
      deviceSessionId: randomUUID(),
      grantId: null,
      signedInAt: f.now.toISOString(),
      expiresAt: new Date(+f.now + 60_000).toISOString(),
    };
    const parent = f.portalOrigin.origin;
    const watch = { watch: true as const, tab: "t1" };
    const atHome = (more: object) => cloud.browsers.open(nobody, { ...input, ...more });
    for (const more of [{}, { parent }, watch, { proof, parent }, { proof, ...watch }])
      await expect(atHome(more), JSON.stringify(more)).rejects.toMatchObject({
        code: "bad_request",
      });
    expect(controller.mock.calls.length).toBe(asked);
    // The answer doesn't confirm the proof: no address is passed on until one does.
    expect(await opened({ proof })).toEqual([200, { waiting: "opening", retryAfterMs: 1000 }]);
    reads = true;
    expect(await opened({ proof })).toEqual([200, { url: page }]);
    expect(await atHome({ proof })).toEqual({ url: page });
    // An agent has neither, and a socket of its own.
    expect(await cloud.browsers.open(nobody, null)).toEqual({ url: page });
  });

  it("lets an opted-in app receive its answer on the loopback interface, varying only the port", async () => {
    const { account } = await owner();
    const local = (port: number) => ({
      ...computerApp,
      redirectUri: `http://127.0.0.1:${port}/oauth/account-callback`,
    });
    const refused = async (app: typeof computerApp) => {
      const { location } = await authorize(account, app);
      expect(location.origin).toBe(publicOrigin.origin);
      expect(location.searchParams.get("error")).toBe("invalid_redirect");
    };
    const unsupported = await authorize(undefined, local(50321));
    expect(unsupported.location.origin + unsupported.location.pathname).toBe(
      publicOrigin.origin + "/sign-in/failed",
    );
    expect(unsupported.location.searchParams.get("error")).toBe("invalid_redirect");
    await refused(local(50321));
    const original = await signIn(account);
    const apps = [{ ...computerApp, loopback: true as const }, phoneApp];
    await ensureBrowserApps(db, publicOrigin, apps);
    expect((await renew(original.refresh_token)).statusCode).toBe(200);
    const supported = await authorize(undefined, local(50321));
    expect(supported.location.pathname).toBe("/sign-in");
    await signIn(account, local(50321));
    await signIn(account, local(51002));
    // Allowed before, it is asked again all the same: whoever waits there has no address of its own.
    for (const asked of [scope, "offline_access"])
      expect((await authorize(account, local(51002), asked)).location.pathname).toBe("/consent");
    await signIn(account, computerApp);
    expect((await authorize(account, computerApp)).location.pathname).not.toBe("/consent");
    const unchanged = await allow(account, local(53007));
    await ensureBrowserApps(db, publicOrigin, apps);
    expect((await unchanged.redeem()).statusCode).toBe(200);
    const pending = await allow(account, local(53007));
    expect((await pending.redeem(local(53008).redirectUri)).statusCode).toBe(400);
    await refused({ ...phoneApp, redirectUri: local(50321).redirectUri });
    for (const redirectUri of [
      "http://localhost:50321/oauth/account-callback",
      "http://127.0.0.2:50321/oauth/account-callback",
      "http://127.0.0.1:50321/oauth/other",
      "http://127.0.0.1:50321/oauth/account-callback?extra=1",
    ])
      await refused({ ...computerApp, redirectUri });
    const before = await allow(account, local(53881));
    await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp]);
    expect((await before.redeem()).statusCode).toBe(400);
    await refused(local(53881));
    await signIn(account);
  });

  it("wants a recent sign-in, and only for this", async () => {
    const { account } = await owner();
    await signIn(account);
    await db
      .updateTable("authSessions")
      .set({ createdAt: new Date(Date.now() - 16 * 60_000) })
      .where("userId", "=", account.id)
      .execute();
    // It was allowed before, and would go straight through. Not from a browser signed in long ago.
    const { location } = await authorize(account, computerApp);
    expect([location.pathname, location.searchParams.get("max_age")]).toEqual(["/sign-in", "900"]);
    const ask = (change: (query: URLSearchParams) => void) => {
      const query = new URLSearchParams(location.search);
      for (const name of ["sig", "exp", "ba_iat", "max_age"]) query.delete(name);
      change(query);
      return query;
    };
    const visit = async (query: URLSearchParams) => {
      const answer = await f.http({
        method: "GET",
        url: `/api/auth/oauth2/authorize?${query}`,
        headers: { ...account.headers, accept: "application/json" },
        redirect: "manual",
      });
      return new URL(answer.headers.location ?? answer.json().url, publicOrigin).pathname;
    };
    // Nor by asking for no scope, for a longer time or an odd one, in another order, or by a form.
    for (const change of [
      (query: URLSearchParams) => query.delete("scope"),
      ...["86400", "-1", " ", "9e1", ""].map(
        (age) => (query: URLSearchParams) => query.set("max_age", age),
      ),
      (query: URLSearchParams) => query.append("max_age", "86400"),
      (query: URLSearchParams) => query.set("scope", [...browserAppScopes].reverse().join(" ")),
    ])
      expect(await visit(ask(change))).toBe("/sign-in");
    // Two scopes in a form, one of them in the address, or none: whichever is read, it is seen.
    for (const [address, change] of [
      ["", () => {}],
      ["", (query: URLSearchParams) => query.append("scope", "openid")],
      ["?scope=browser%3Aopen", (query: URLSearchParams) => query.set("scope", "openid")],
      ["?scope=openid", (query: URLSearchParams) => query.delete("scope")],
      ["", (query: URLSearchParams) => query.set("scope", "offline_access\tbrowser:open")],
    ] as const) {
      const form = await f.http({
        method: "POST",
        url: `/api/auth/oauth2/authorize${address}`,
        headers: { ...account.headers, "content-type": "application/x-www-form-urlencoded" },
        payload: ask(change).toString(),
        redirect: "manual",
      });
      expect([form.statusCode, form.body]).toEqual([
        400,
        expect.stringContaining("Open this sign-in in a browser"),
      ]);
    }
    // Opensteer's own apps go on as before.
    const desktop = {
      clientId: opensteerDesktopClient.clientId,
      name: "",
      redirectUri: opensteerDesktopClient.accountCallback,
    };
    expect((await authorize(account, desktop, "openid offline_access")).location.pathname).toBe(
      "/consent",
    );
  });

  it("keeps no code and no consent when an app changes its name or address, or ends, and signs people out only when it ends", async () => {
    const { account } = await owner();
    const moved = { ...computerApp, redirectUri: "com.example.browser:/oauth/other" };
    const renamed = { ...computerApp, name: "Another Name" };
    const ended = { ...computerApp, ended: true as const };
    for (const [change, then] of [
      [moved, moved],
      [renamed, renamed],
      [ended, computerApp],
    ] as const) {
      await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp]);
      await sql`delete from auth_rate_limits`.execute(db);
      const signedIn = await signIn(account);
      const phone = await allow(account, phoneApp);
      // Three at once. Allowed before, none of them is asked again.
      const pending = [];
      for (let i = 0; i < 3; i++) pending.push(await allow(account, computerApp));
      expect(pending.map((one) => one.asked)).toEqual([false, false, false]);
      await ensureBrowserApps(db, publicOrigin, [change, phoneApp]);
      await ensureBrowserApps(db, publicOrigin, [then, phoneApp]);
      for (const one of pending) expect((await one.redeem()).statusCode).toBe(400);
      expect((await phone.redeem()).statusCode).toBe(200);
      const goesOn = change !== ended;
      expect(await open(signedIn.access_token)).toEqual(goesOn ? [200, { url: page }] : out);
      expect((await renew(signedIn.refresh_token)).statusCode).toBe(goesOn ? 200 : 400);
      expect((await allow(account, then)).asked).toBe(true);
    }
    // The same again is no change.
    await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp]);
    await signIn(account);
    await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp]);
    expect((await allow(account, computerApp)).asked).toBe(false);
  });

  it("collects a renewal whose answer was lost, with the same key only", async () => {
    const { account } = await owner();
    const { refresh_token: refresh } = await signIn(account);
    const key = { "x-opensteer-renewal": randomBytes(32).toString("base64url") };
    const lost = await renew(refresh, computerApp, key);
    expect(lost.statusCode).toBe(200);
    const { access_token, refresh_token } = lost.json();
    expect((await renew(refresh, computerApp, key)).json()).toMatchObject({
      access_token,
      refresh_token,
    });
    // Another key is somebody else with the old token. The whole sign-in ends.
    expect((await renew(refresh, computerApp)).statusCode).toBe(400);
    expect(await open(access_token)).toEqual(out);
    // The scopes are the same ones in any order.
    const other = await signIn(account);
    const turned = [...browserAppScopes].reverse().join(" ");
    const second = await renew(other.refresh_token, computerApp, key, turned);
    expect(second.statusCode).toBe(200);
    expect((await renew(other.refresh_token, computerApp, key, turned)).json()).toMatchObject({
      refresh_token: second.json().refresh_token,
    });
  });

  it("can do nothing else, and nobody else can do this", async () => {
    const { account } = await owner();
    const app = await signIn(account);
    const native = bearer(app.access_token);
    const authenticator = new ControlPlaneAuthenticator(f.auth, db, publicOrigin);
    // Every route asks the same one question, with the scope it needs or none.
    for (const needed of [undefined, ...controlPlaneOAuthScopes])
      await expect(
        authenticator.authenticate(new Headers(native), needed ? { scope: needed } : {}),
      ).rejects.toMatchObject({ code: "forbidden" });
    for (const [url, status] of [
      [accountCloudComputersPath, 403],
      [accountProfilePath, 403],
      ["/api/auth/oauth2/userinfo", 401],
    ] as const)
      expect((await f.http({ method: "GET", url, headers: native })).statusCode).toBe(status);
    // It cannot ask for more, and Opensteer's own apps cannot ask for this.
    for (const [client, asked] of [
      [computerApp, `${scope} deployments:read`],
      [computerApp, `${scope} openid`],
      [
        {
          clientId: opensteerDesktopClient.clientId,
          name: "",
          redirectUri: opensteerDesktopClient.accountCallback,
        },
        `openid ${browserAppScope}`,
      ],
    ] as const)
      expect((await authorize(account, client, asked)).location.searchParams.get("error")).toBe(
        "invalid_scope",
      );
    // A cookie, no token, and Opensteer's own app: there is no such route.
    const desktop = await signedInDesktop(account);
    for (const headers of [account.headers, {}, bearer(desktop)])
      for (const [method, path] of [
        ["GET", "status"],
        ["GET", "exit"],
        ["POST", "open"],
        ["POST", "browsers/erase"],
        ["POST", "end"],
      ] as const)
        expect(await ask(method, path, headers)).toEqual(missing);
    expect(await open("a.b.c")).toEqual(out);
    expect(await open("osc_example")).toEqual(out);
    expect(controller).not.toHaveBeenCalled();
    // Somebody without a Cloud Computer learns only that there is nothing for them.
    const other = await signIn(await f.createAccount());
    expect(await open(other.access_token)).toEqual(missing);
    expect(await ask("GET", "status", bearer(other.access_token))).toEqual(missing);
  });
  async function signedInDesktop(account: Person) {
    const [client] = opensteerAccountNativeOAuthClients as [NativeOAuthClient];
    const { verifier, location } = await authorize(
      account,
      { clientId: client.clientId, name: "", redirectUri: client.redirectUris[0]! },
      "openid deployments:read offline_access",
    );
    const consent = await f.http({
      method: "POST",
      url: "/consent",
      headers: { ...account.headers, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        decision: "accept",
        oauth_query: location.search.slice(1),
      }).toString(),
      redirect: "manual",
    });
    const code = /[?&;]code=([A-Za-z0-9]+)/u.exec(consent.headers.location ?? consent.body)![1]!;
    const answer = await token({
      client_id: client.clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: client.redirectUris[0]!,
    });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json().access_token as string;
  }

  it("signs one app out and keeps the other, and ends both when the person signs out everywhere", async () => {
    const { account } = await owner();
    const [computer, phone] = [await signIn(account), await signIn(account, phoneApp)];
    expect(await open(computer.access_token)).toEqual([200, { url: page }]);
    expect(await open(phone.access_token)).toEqual([200, { url: page }]);
    const [first] = calls("/first");
    expect(await ask("POST", "end", bearer(computer.access_token))).toEqual([200, { ended: true }]);
    expect(await open(computer.access_token)).toEqual(out);
    expect((await renew(computer.refresh_token)).statusCode).toBe(400);
    await pass();
    expect(calls("/end").map((call) => call.body)).toEqual([
      expect.objectContaining({ who: controllerBodies["/first"].parse(first!.body).who }),
    ]);
    expect(await open(phone.access_token)).toEqual([200, { url: page }]);

    const again = await signIn(account);
    expect(await open(again.access_token)).toEqual([200, { url: page }]);
    controller.mockClear();
    await store.revokeAccountSessions(account.id);
    expect(await open(again.access_token)).toEqual(out);
    expect(await open(phone.access_token)).toEqual(out);
    await pass();
    expect(calls("/end")).toHaveLength(2);
  });

  it("adds an app beside the others and signs nobody out, and pauses or ends it alone", async () => {
    const { account } = await owner();
    const [computer, phone] = [await signIn(account), await signIn(account, phoneApp)];
    const desktop = await signedInDesktop(account);
    const added = {
      clientId: "example-browser-added",
      name: "Example for Everybody",
      redirectUri: "com.example.everybody:/oauth/callback",
    };
    /** Everything that keeps anybody signed in to any other app. */
    const others = () =>
      Promise.all([
        db
          .selectFrom("oauthRefreshToken")
          .select(["id", "clientId", "revoked", "expiresAt"])
          .where("clientId", "!=", added.clientId)
          .orderBy("id")
          .execute(),
        db
          .selectFrom("oauthConsents")
          .select(["id", "clientId", "scopes"])
          .where("clientId", "!=", added.clientId)
          .orderBy("id")
          .execute(),
        db
          .selectFrom("oauthClients")
          .select(["id", "clientId", "name", "disabled", "redirectUris", "scopes"])
          .where("clientId", "!=", added.clientId)
          .orderBy("id")
          .execute(),
      ]);
    const signedIn = async () =>
      (
        await db
          .selectFrom("oauthRefreshToken")
          .select("id")
          .where("clientId", "=", added.clientId)
          .execute()
      ).length;
    const before = await others();
    expect(before[0].length).toBeGreaterThanOrEqual(3);

    expect(await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp, added])).toBe(0);
    expect(await others()).toEqual(before);
    await signIn(await f.createAccount(), added);
    expect(await signedIn()).toBe(1);
    // Left out: its people wait. Ended: they are signed out. The others notice neither.
    expect(await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp])).toBe(1);
    expect(await signedIn()).toBe(1);
    await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp, { ...added, ended: true }]);
    expect(await signedIn()).toBe(0);
    expect(await others()).toEqual(before);

    for (const { access_token } of [computer, phone])
      expect(await open(access_token)).toEqual([200, { url: page }]);
    expect((await renew(computer.refresh_token)).statusCode).toBe(200);
    expect((await renew(phone.refresh_token, phoneApp)).statusCode).toBe(200);
    const listed = await f.http({
      method: "GET",
      url: accountCloudComputersPath,
      headers: bearer(desktop),
    });
    expect(listed.statusCode, listed.body).toBe(200);
  });

  it("ends a sign-in whose renewal is under way", async () => {
    const { account } = await owner();
    const { access_token: access } = await signIn(account);
    const row = await db
      .selectFrom("oauthRefreshToken")
      .selectAll()
      .where("clientId", "=", computerApp.clientId)
      .where("userId", "=", account.id)
      .executeTakeFirstOrThrow();
    const locked = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    // As the provider rotates: the successor first, then the token it replaces.
    const renewal = db.transaction().execute(async (tx) => {
      await sql`insert into oauth_refresh_token(id,token,user_id,client_id,authorization_code_id,created_at,expires_at,scopes,auth_time)
        values (${randomUUID()},${randomUUID()},${account.id},${row.clientId},${row.authorizationCodeId},now(),now()+interval '30 days','[]',now())`.execute(
        tx,
      );
      await tx
        .updateTable("oauthRefreshToken")
        .set({ revoked: new Date(), rotatedAt: new Date() })
        .where("id", "=", row.id)
        .execute();
      locked.resolve();
      await finish.promise;
    });
    await locked.promise;
    const ending = ask("POST", "end", bearer(access));
    // Until the sign-out waits for the renewal's row.
    await vi.waitFor(async () => {
      const { rows } = await sql`select 1 from pg_stat_activity
        where datname=current_database() and wait_event_type='Lock'`.execute(f.other);
      expect(rows).toHaveLength(1);
    });
    finish.resolve();
    await renewal;
    expect(await ending).toEqual([200, { ended: true }]);
    expect(
      await db
        .selectFrom("oauthRefreshToken")
        .select("id")
        .where("authorizationCodeId", "=", row.authorizationCodeId)
        .where("revoked", "is", null)
        .execute(),
    ).toEqual([]);
  });

  it("lists, makes, names and opens the person’s own browsers, each by its ID", async () => {
    const { id, account } = await owner();
    const { access_token } = await signIn(account);
    const app = bearer(access_token);
    const list = async () => (await ask("GET", "browsers", app))[1];
    const make = (body: object) => ask("POST", "browsers", app, body);
    const [main] = await cloud.browsers.list(deploymentId);
    // Nobody has named it, and every app calls it the same.
    const mail = {
      browserId: main!.browserId,
      main: true,
      name: "Personal",
      colour: 0,
      state: "ready",
    };
    expect(await list()).toEqual({ browsers: [mail], canErase: true, limit: 1, room: 0 });
    const asking = { key: randomUUID(), name: "Work" };
    expect(await make(asking)).toEqual([200, { noRoom: true, limit: 1 }]);
    await cloud.browsers.setLimit(id, 2);
    const [status, { browser }] = await make(asking);
    expect([status, browser]).toEqual([
      200,
      {
        browserId: expect.stringMatching(/^x-/u),
        main: false,
        name: "Work",
        colour: expect.any(Number),
        state: "ready",
      },
    ]);
    const { browserId } = browser;
    // A lost answer: the same key again.
    expect(await make(asking)).toEqual([200, { browser }]);
    const rename = (body: object) => ask("POST", "browsers/name", app, body);
    // No two are called the same, and the main one never goes without: its Home would keep the name.
    await rename({ browserId, name: "personal" });
    expect((await list()).browsers).toEqual([
      { ...mail, name: "Personal 2" },
      { ...browser, name: "personal" },
    ]);
    const office = { ...browser, name: "Office" };
    expect(await rename({ browserId, name: "Office" })).toEqual([200, { browser: office }]);
    expect(await rename({ browserId: mail.browserId, name: "Mail" })).toEqual([
      200,
      { browser: { ...mail, name: "Mail" } },
    ]);
    expect(await list()).toEqual({
      browsers: [{ ...mail, name: "Mail" }, office],
      canErase: true,
      limit: 2,
      room: 0,
    });
    for (const bad of [{ name: "Work" }, { key: randomUUID() }, { ...asking, more: 1 }])
      expect((await make(bad))[0]).toBe(400);

    // Each by its ID, the main one without.
    controller.mockClear();
    const one = "?browserId=" + browserId;
    expect(await ask("POST", "open", app, { browserId })).toEqual([200, { url: page }]);
    expect(controllerBodies["/first"].parse(calls("/first")[0]!.body).browser).toBe(browserId);
    expect(await ask("GET", "status" + one, app)).toMatchObject([200, { hasBrowser: true }]);
    expect(await ask("GET", "status", app)).toMatchObject([200, { hasBrowser: false }]);
    expect(await ask("GET", "exit" + one, app)).toEqual([
      200,
      { setting: { kind: "proxy", source: "managed" } },
    ]);
    // Somebody else's, or none at all, is closed, and never another one.
    const stranger = await f.buy();
    const theirs = "x-" + randomUUID();
    await db
      .insertInto("cloudComputerBrowsers")
      .values({
        browser: theirs,
        allocation: randomUUID(),
        computerId: stranger.id,
        deploymentId,
        state: "open",
        main: false,
      })
      .execute();
    controller.mockClear();
    for (const wrong of [theirs, "x-" + randomUUID()]) {
      expect(await ask("POST", "open", app, { browserId: wrong })).toEqual([200, { closed: true }]);
      expect(await ask("GET", "exit?browserId=" + wrong, app)).toEqual([200, { closed: true }]);
      expect(await ask("GET", "status?browserId=" + wrong, app)).toMatchObject([
        200,
        { closed: true, entitled: false, hasBrowser: false },
      ]);
      expect(await rename({ browserId: wrong, name: "Mine" })).toEqual([200, { closed: true }]);
    }
    expect(controller).not.toHaveBeenCalled();
    // It is erased in Opensteer: the app hears so.
    await cloud.browsers.erase(deploymentId, browserId);
    expect(await list()).toMatchObject({ browsers: [{}, { browserId, state: "erased" }], room: 1 });
    expect(await ask("POST", "open", app, { browserId })).toEqual([200, { closed: true }]);
    expect(await ask("POST", "open", app)).toEqual([200, { url: page }]);
    // A payment hold: they are there, and cannot be opened or made.
    await db
      .updateTable("cloudComputers")
      .set({ billingStatus: "past_due" })
      .where("id", "=", id)
      .execute();
    expect(await list()).toMatchObject({
      browsers: [{ state: "unavailable" }, { state: "erased" }],
      room: 0,
    });
    expect(await make({ key: randomUUID(), name: "Late" })).toEqual([200, { notEntitled: true }]);
  });

  it("keeps names distinct without changing the names people gave their browsers", async () => {
    const { id, account } = await owner();
    await cloud.browsers.setLimit(id, 4);
    const app = bearer((await signIn(account)).access_token);
    const make = async (name: string) =>
      (await ask("POST", "browsers", app, { key: randomUUID(), name }))[1].browser;
    const list = () => cloud.browsers.list(deploymentId);
    const [main] = await list();
    const first = await make("Personal");
    const second = await make("personal");
    const third = await make("Personal  2");
    expect(await list()).toMatchObject([
      { browserId: main!.browserId, name: "Personal 3" },
      { browserId: first.browserId, name: "Personal" },
      { browserId: second.browserId, name: "personal 4" },
      { browserId: third.browserId, name: "Personal 2" },
    ]);
    // Erased names are free. The second browser still has its original spelling.
    await cloud.browsers.erase(deploymentId, first.browserId);
    expect(await list()).toMatchObject([
      { name: "Personal 3" },
      { erased: true },
      { browserId: second.browserId, name: "personal" },
      { name: "Personal 2" },
    ]);
    const name = "😀".repeat(60);
    await cloud.browsers.rename(deploymentId, { browserId: main!.browserId, name });
    expect(
      await ask("POST", "browsers/name", app, { browserId: second.browserId, name }),
    ).toMatchObject([
      200,
      { browser: { browserId: second.browserId, name: "😀".repeat(59) + " 2" } },
    ]);
  });

  it("erases a further browser of the person’s own at their word, and nothing else", async () => {
    const { id, account } = await owner();
    await cloud.browsers.setLimit(id, 3);
    const app = bearer((await signIn(account)).access_token);
    const list = async () => (await ask("GET", "browsers", app))[1];
    const make = async (name: string) =>
      (await ask("POST", "browsers", app, { key: randomUUID(), name }))[1].browser;
    const erase = (body: object, headers = app) => ask("POST", "browsers/erase", headers, body);
    const [work, shop] = [await make("Work"), await make("Shop")];
    const { browserId } = work;
    expect(await ask("POST", "open", app, { browserId })).toEqual([200, { url: page }]);
    const [main] = (await list()).browsers;

    // Never the main one, and nobody else's: that one and none at all are answered alike.
    expect((await erase({ browserId: main.browserId }))[0]).toBe(409);
    const stranger = await f.buy();
    const theirs = "x-" + randomUUID();
    await db
      .insertInto("cloudComputerBrowsers")
      .values({
        browser: theirs,
        allocation: randomUUID(),
        computerId: stranger.id,
        deploymentId,
        state: "open",
        main: false,
      })
      .execute();
    for (const wrong of [theirs, "x-" + randomUUID()])
      expect(await erase({ browserId: wrong })).toEqual([200, { closed: true }]);
    for (const bad of [{}, { browserId: "" }, { browserId, more: 1 }])
      expect((await erase(bad))[0]).toBe(400);
    expect(await list()).toMatchObject({ browsers: [main, work, shop], room: 0 });
    const stateOf = async (browser: string) =>
      (
        await db
          .selectFrom("cloudComputerBrowsers")
          .select("state")
          .where("browser", "=", browser)
          .executeTakeFirstOrThrow()
      ).state;
    expect(await stateOf(theirs)).toBe("open");

    // Erased from this answer on, though its disk is not empty yet. Asking twice does no more.
    controller.mockClear();
    const gone = [200, { browser: { ...work, state: "erased" } }];
    expect(await Promise.all([erase({ browserId }), erase({ browserId })])).toEqual([gone, gone]);
    expect(await stateOf(browserId)).toBe("closing");
    expect(await list()).toMatchObject({
      browsers: [main, { ...work, state: "erased" }, shop],
      room: 1,
    });
    for (const [path, body] of [
      ["open", { browserId }],
      ["browsers/name", { browserId, name: "Again" }],
    ] as const)
      expect(await ask("POST", path, app, body)).toEqual([200, { closed: true }]);
    await pass();
    expect(calls("/close").map((call) => "browser" in call.body && call.body.browser)).toEqual([
      browserId,
    ]);
    expect(await stateOf(browserId)).toBe("closed");
    expect(await erase({ browserId })).toEqual(gone);

    // A payment hold keeps nobody from erasing what is theirs.
    await db
      .updateTable("cloudComputers")
      .set({ billingStatus: "past_due" })
      .where("id", "=", id)
      .execute();
    expect(await erase({ browserId: shop.browserId })).toEqual([
      200,
      { browser: { ...shop, state: "erased" } },
    ]);
    // With the computer itself gone there is nothing left to erase.
    await db
      .updateTable("cloudComputers")
      .set({ deletionRequestedAt: f.now })
      .where("id", "=", id)
      .execute();
    expect(await erase({ browserId })).toEqual([200, { closed: true }]);
  });

  it("ends the sign-in in every one of the person’s browsers", async () => {
    const { id, account } = await owner();
    await cloud.browsers.setLimit(id, 2);
    const { access_token } = await signIn(account);
    const app = bearer(access_token);
    const [, { browser }] = await ask("POST", "browsers", app, {
      key: randomUUID(),
      name: "Work",
    });
    await ask("POST", "open", app);
    await ask("POST", "open", app, { browserId: browser.browserId });
    expect(await ask("POST", "end", app)).toEqual([200, { ended: true }]);
    await pass();
    expect(
      new Set(calls("/end").map((call) => "browser" in call.body && call.body.browser)),
    ).toEqual(new Set((await cloud.browsers.list(deploymentId)).map((one) => one.browserId)));
  });

  it("says why there is no browser to open", async () => {
    const { id, account } = await owner({ exit: false });
    const { access_token: access } = await signIn(account);
    const wait = (waiting: string) => [200, { waiting, retryAfterMs: 1000 }];
    expect(await open(access)).toEqual(wait("exit not configured"));
    await addExit();
    controller.mockRejectedValueOnce(new Error("The browser service is away"));
    expect(await open(access)).toEqual(wait("opening"));
    // The one reason of the browser service's that the person can do something with: wait.
    for (const [waiting, reason] of [
      ["full", "full"],
      ["its page is kept on host-1, which is full", "kept"],
    ]) {
      controller.mockResolvedValueOnce({ waiting, reason, held: false });
      expect(await open(access)).toEqual([200, { waiting: "full", retryAfterMs: 5000 }]);
    }
    controller.mockResolvedValueOnce({ waiting: "no host answers", reason: "no-host" });
    expect(await open(access)).toEqual(wait("opening"));
    expect(await open(access)).toEqual([200, { url: page }]);
    const set = (values: object) =>
      db.updateTable("cloudComputers").set(values).where("id", "=", id).execute();
    await set({ state: "suspended" });
    expect(await open(access)).toEqual([200, { notEntitled: true }]);
    expect(await ask("GET", "status", bearer(access))).toMatchObject([
      200,
      { entitled: false, hasBrowser: true, closed: false },
    ]);
    await pass();
    // Back again, the same sign-in goes on.
    await set({ state: "active" });
    expect(await open(access)).toEqual([200, { url: page }]);
    await set({ deletionRequestedAt: f.now });
    expect(await open(access)).toEqual([200, { closed: true }]);
    expect(await ask("GET", "exit", bearer(access))).toEqual([200, { closed: true }]);
    expect(await ask("GET", "status", bearer(access))).toMatchObject([
      200,
      { entitled: false, hasBrowser: false, closed: true },
    ]);
  });

  it("survives an Account from before it", async () => {
    const { account } = await owner();
    const computer = await signIn(account);
    // An older Account comes back and knows only Opensteer's own apps. Then this one, twice.
    for (let i = 0; i < 2; i++) {
      await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
      expect(await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp])).toBe(0);
    }
    expect(await open(computer.access_token)).toEqual([200, { url: page }]);
    // It takes no client that is somebody else's.
    await expect(
      ensureBrowserApps(db, publicOrigin, [
        { ...computerApp, clientId: opensteerDesktopClient.clientId },
      ]),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("only pauses an app the settings leave out, and ends one they say has ended", async () => {
    const { account } = await owner();
    // No setting at all, an older one, or a slip: nobody is signed out, and it is said.
    const computer = await signIn(account);
    expect(await ensureBrowserApps(db, publicOrigin, [])).toBe(2);
    expect(await ensureBrowserApps(db, publicOrigin, [phoneApp])).toBe(1);
    expect((await renew(computer.refresh_token)).statusCode).toBe(200);
    // This server's settings do not name the third: to it, there is no such app.
    const third = {
      clientId: "example-browser-third",
      name: "Third",
      redirectUri: "com.example.third:/oauth/callback",
    };
    expect(await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp, third])).toBe(0);
    expect(await open((await signIn(account, third)).access_token)).toEqual(missing);
    expect(controller).not.toHaveBeenCalled();

    const phone = await signIn(account, phoneApp);
    expect(await open(phone.access_token)).toEqual([200, { url: page }]);
    // Signed in, with no page open when it ends.
    const quiet = await signIn(account, phoneApp);
    const again = await signIn(account);
    // As a start leaves it that was cut short right after its commit.
    await db
      .updateTable("oauthClients")
      .set({ disabled: true })
      .where("clientId", "=", third.clientId)
      .execute();
    await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp]);
    expect(
      await db
        .selectFrom("oauthRefreshToken")
        .select("id")
        .where("clientId", "=", third.clientId)
        .execute(),
    ).toEqual([]);
    const ended = [computerApp, { ...phoneApp, ended: true as const }, third];
    expect(await ensureBrowserApps(db, publicOrigin, ended)).toBe(0);
    expect(await open(phone.access_token)).toEqual(out);
    expect((await renew(phone.refresh_token, phoneApp)).statusCode).not.toBe(200);
    await pass();
    expect(calls("/end")).toHaveLength(1);
    expect(await open(again.access_token)).toEqual([200, { url: page }]);
    // Its entry may go, and nothing more is said. Named again, it needs a new sign-in.
    expect(await ensureBrowserApps(db, publicOrigin, [computerApp, third])).toBe(0);
    await ensureBrowserApps(db, publicOrigin, [computerApp, phoneApp, third]);
    for (const old of [phone, quiet]) {
      expect(await open(old.access_token)).toEqual(out);
      expect((await renew(old.refresh_token, phoneApp)).statusCode).toBe(400);
    }
    expect(await open((await signIn(account, phoneApp)).access_token)).toEqual([
      200,
      { url: page },
    ]);
  });
});
