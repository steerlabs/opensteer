import { HostTransport, type HostNetworkSocketEvents } from "../connections/host-transport.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { createId, opensteerAccountOAuthScopes } from "@opensteer/core";
import {
  type HostDiscoveryDocument,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import { encodeBase64Url } from "@opensteer/shared/base64url";
import { describe, expect, it, vi } from "vitest";
import {
  DeploymentConnectionSchema,
  DeploymentCatalogSchema,
  type AccountDeploymentConnectionSource,
  type DeploymentCatalog,
  type DeploymentConnection,
} from "../connections/deployment-catalog.js";
import {
  MemoryProtectedAuthStore,
  signTestDiscoveryEnvelope,
  testHostIdentityProofAnswer,
  testHostAuthorityKeys,
} from "../test-support/index.js";
import { clientIssue } from "../feedback/client-issue.js";
import { IntegrationAuthorizationCancelledError } from "../integrations/native-authorization.js";
import { NativeOAuthManager } from "./native-oauth.js";
import type { ProtectedAuthStore } from "./protected-auth-store.js";

describe("NativeOAuthManager", () => {
  it("retires Host entries on Account changes and disposal, never on ordinary renewal", async () => {
    const f = await managerFixture({ tokenLifetimeSeconds: 61 });
    await f.manager.initialize();
    const id = f.connection.authority.document.deploymentId;
    const before = f.manager.hostEntryFence(id);
    await f.signInAccount();
    expect(before.signal.aborted).toBe(true);
    const current = f.manager.hostEntryFence(id);
    f.clock.now = new Date("2026-08-11T19:00:02.000Z");
    await f.manager.accountAuthorizationHeader();
    expect(f.refreshes).toHaveLength(1);
    current.assertCurrent();
    await f.manager.signOutAccount();
    expect(current.signal.aborted).toBe(true);
    const after = f.manager.hostEntryFence(id);
    f.manager.dispose();
    expect(after.signal.aborted).toBe(true);
  });

  it("keeps a sign-in that finished while an older sign-out was still cleaning up", async () => {
    let hold: Promise<void> | undefined;
    const f = await managerFixture({ beforeHostChange: async () => hold });
    await f.manager.initialize();
    const cleanup = Promise.withResolvers<void>();
    hold = cleanup.promise;
    const signingOut = f.manager.signOutHost(f.connection);
    hold = undefined;
    const signingIn = f.manager.signInHome(f.connection);
    await vi.waitFor(() => expect(f.opened).toHaveLength(1), { timeout: 1000 });
    await f.manager.handleCallback(
      callbackUrl("host", new URL(f.opened[0]!).searchParams.get("state")!, "code"),
    );
    await expect(signingIn).resolves.toMatchObject({ status: "signed-in" });
    cleanup.resolve();
    await signingOut;
    expect(f.manager.hostCredentialState(f.connection).status).toBe("signed-in");
    expect(f.manager.isHostSignInSuppressed(f.connection)).toBe(false);
    f.manager.dispose();
  });

  it("ends a Home's sign-in with what closed its browser, so a person who closed it is told nothing", async () => {
    const closed = new IntegrationAuthorizationCancelledError();
    const f = await managerFixture({ openExternal: () => Promise.reject(closed) });
    await f.manager.initialize();
    const failure: unknown = await f.manager
      .signInHome(f.connection)
      .catch((error: unknown) => error);
    expect(failure).toBe(closed);
    expect(clientIssue(failure, { operation: "action", label: "sign in" })).toBeNull();
    f.manager.dispose();
  });

  it("keeps rotation when passive startup joins refresh and recovery skips discovery", async () => {
    const gate = deferred<void>();
    const requests: string[] = [];
    const f = await managerFixture({
      refreshGate: gate.promise,
      tokenLifetimeSeconds: 61,
      route: (url) => {
        requests.push(url);
        return undefined;
      },
    });
    await f.manager.initialize();
    await f.manager.beginHostSignIn(f.connection);
    await f.manager.handleCallback(
      callbackUrl("host", new URL(f.opened[0]!).searchParams.get("state")!, "code"),
    );
    f.clock.now = new Date("2026-08-11T19:00:02.000Z");
    const refreshing = f.manager.authorizationHeader(f.connection);
    await vi.waitFor(() => expect(f.refreshes).toHaveLength(1), { timeout: 1000 });
    const startup = f.manager.signInHome(f.connection, false);
    gate.resolve();
    await expect(refreshing).resolves.toMatch(/^Bearer host-access-2/u);
    await expect(startup).resolves.toMatchObject({ status: "signed-in" });
    expect(f.revocations).toEqual([]);
    requests.length = 0;
    await expect(f.manager.recoverHostAuthorization(f.connection)).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatch(/token$/u);
    f.manager.dispose();
  });

  it("forces exactly one refresh after rejection without discovery, and reuses a concurrent rotation", async () => {
    const requests: string[] = [];
    const f = await managerFixture({
      route: (url) => {
        requests.push(url);
        return undefined;
      },
    });
    await f.manager.initialize();
    await f.manager.beginHostSignIn(f.connection);
    await f.manager.handleCallback(
      callbackUrl("host", new URL(f.opened[0]!).searchParams.get("state")!, "code"),
    );
    const rejected = await f.manager.authorizationHeader(f.connection);
    requests.length = 0;
    await expect(f.manager.recoverHostAuthorization(f.connection, rejected)).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    expect(f.refreshes).toHaveLength(1);
    await expect(f.manager.recoverHostAuthorization(f.connection, rejected)).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    f.manager.dispose();
  });

  it.each(["held", "dropped", "never", "in-flight"])(
    "invalidates every team reader with %s credentials before cleanup",
    async (starting) => {
      const f = await managerFixture();
      await f.manager.initialize();
      await f.signInAccount();
      if (starting !== "never") {
        await f.manager.beginHostSignIn(f.connection);
        if (starting !== "in-flight")
          await f.manager.handleCallback(
            callbackUrl("host", new URL(f.opened.at(-1)!).searchParams.get("state")!, "code"),
          );
        if (starting === "dropped") await f.manager.signOutHost(f.connection);
      }
      const closed = vi.fn();
      const messages = vi.fn();
      const requested = vi.fn();
      const response = Promise.withResolvers<Response>();
      let events: HostNetworkSocketEvents | undefined;
      const transport = new HostTransport({
        deploymentId: f.connection.authority.document.deploymentId,
        catalog: { load: f.catalog.load, subscribe: () => () => {} },
        localRuntime: { current: async () => null },
        credentials: f.manager,
        network: {
          request: () => {
            requested();
            return response.promise;
          },
          openWebSocket: (_input, handlers) => {
            events = handlers;
            handlers.open();
            return { close: closed, send() {} };
          },
        },
      });
      await transport.openSocket({ path: "/v1/realtime" }, () => ({
        open() {},
        close() {},
        error() {},
        message: messages,
      }));
      const pending = transport.exchange(
        { path: "/pending", method: "GET", headers: {} },
        (result) => result.text(),
      );
      const rejected = expect(pending).rejects.toMatchObject({ code: "deployment-changed" });
      await vi.waitFor(() => expect(requested).toHaveBeenCalledOnce(), { timeout: 1000 });
      const retired = vi.fn((ids?: readonly string[]) => {
        if (!ids || ids.includes(f.connection.authority.document.deploymentId))
          transport.invalidateSession();
      });
      f.manager.subscribeAccountIdentityChanges(retired);
      vi.spyOn(f.store, "clearHosts").mockRejectedValue(new Error("storage unavailable"));
      const signingOut = f.manager.signOutAccount();
      expect(retired).toHaveBeenCalledOnce();
      expect(closed).toHaveBeenCalled();
      events!.message("late Account data");
      expect(messages).not.toHaveBeenCalled();
      response.resolve(new Response("late response"));
      await rejected;
      await signingOut;
      transport.closeAllSockets();
      f.manager.dispose();
    },
  );

  it("keeps passive establishment suppressed without opening the browser", async () => {
    const f = await managerFixture();
    await f.manager.initialize();
    await f.manager.signOutHost(f.connection);
    await expect(f.manager.signInHome(f.connection, false)).rejects.toMatchObject({
      outcome: { status: "sign-in-required" },
    });
    expect(f.manager.isHostSignInSuppressed(f.connection)).toBe(true);
    expect(f.opened).toEqual([]);
    f.manager.dispose();
  });

  it("never adopts the outgoing Account's browser credential when cleanup fails", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    await fixture.manager.beginHostSignIn(fixture.connection);
    await fixture.manager.handleCallback(
      callbackUrl("host", new URL(fixture.opened.at(-1)!).searchParams.get("state")!, "host-code"),
    );
    vi.spyOn(fixture.store, "clearHosts").mockRejectedValue(new Error("storage unavailable"));
    await fixture.manager.signOutAccount();
    expect(await fixture.manager.authorizationHeader(fixture.connection)).toBeNull();
    fixture.manager.dispose();
  });

  it("says when a sign-out left the Account credential saved", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const clear = vi
      .spyOn(fixture.store, "clearAccount")
      .mockRejectedValueOnce(new Error("storage unavailable"));
    await fixture.manager.signOutAccount();
    expect(fixture.manager.accountCredentialRetained).toBe(true);
    clear.mockRestore();
    await fixture.signInAccount();
    await fixture.manager.signOutAccount();
    expect(fixture.manager.accountCredentialRetained).toBe(false);
    fixture.manager.dispose();
  });

  it("stays signed out after a relaunch when a sign-out's cleanup failed before the credential went", async () => {
    const leaving = vi
      .fn(async (_next: AccountDeploymentConnectionSource | null) => undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("the agents didn't stop"));
    const fixture = await managerFixture({ beforeAccountIdentityChange: leaving });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    await expect(fixture.manager.signOutAccount()).rejects.toThrow("the agents didn't stop");
    expect((await fixture.store.load()).account).not.toBeNull();
    fixture.manager.dispose();

    const relaunched = new NativeOAuthManager({
      accountOrigin: "https://accounts.opensteer.test",
      accountSessions: fixture.accountSessions,
      catalog: fixture.catalog,
      fetch: async () => {
        throw new Error("Unexpected network");
      },
      now: () => fixture.clock.now,
      oauth: {
        accountCallback: "com.opensteer.opensteer:/oauth/account-callback",
        application: "desktop",
        clientId: "opensteer-desktop",
        hostCallback: "com.opensteer.opensteer:/oauth/host-callback",
      },
      openExternal: async () => {
        throw new Error("Unexpected browser");
      },
      store: fixture.store,
    });
    await relaunched.initialize({ withholdAccount: true });
    expect((await relaunched.state()).account).toMatchObject({
      identity: null,
      status: "signed-out",
    });
    await expect(relaunched.accountAuthorizationLease()).resolves.toBeNull();
    await relaunched.signOutAccount();
    expect((await fixture.store.load()).account).toBeNull();
    relaunched.dispose();
  });

  it("hydrates the saved Account without retiring its browser credential", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    await fixture.manager.beginHostSignIn(fixture.connection);
    await fixture.manager.handleCallback(
      callbackUrl("host", new URL(fixture.opened.at(-1)!).searchParams.get("state")!, "host-code"),
    );
    const saved = await fixture.store.load();
    const manager = new NativeOAuthManager({
      accountOrigin: "https://accounts.opensteer.test",
      accountSessions: fixture.accountSessions,
      catalog: fixture.catalog,
      // Only the Home's proof that it still answers at its address; nothing else goes out.
      fetch: async (input) => {
        const proof = testHostIdentityProofAnswer(
          String(input),
          fixture.connection.authority,
          discoveryKeys,
        );
        if (proof) return proof;
        throw new Error("Unexpected network");
      },
      now: () => fixture.clock.now,
      oauth: {
        accountCallback: "com.opensteer.opensteer:/oauth/account-callback",
        application: "desktop",
        clientId: "opensteer-desktop",
        hostCallback: "com.opensteer.opensteer:/oauth/host-callback",
      },
      openExternal: async () => {
        throw new Error("Unexpected browser");
      },
      store: fixture.store,
    });
    await manager.initialize();
    expect(await manager.authorizationHeader(fixture.connection)).toBe(
      `Bearer ${saved.hosts[0]!.accessToken}`,
    );
    expect((await fixture.store.load()).hosts).toEqual(saved.hosts);
    manager.dispose();
    fixture.manager.dispose();
  });

  it("persists Account leave obligations before changing the saved credential on sign-out", async () => {
    const gate = deferred<void>();
    const leaving = vi
      .fn(async (_next: AccountDeploymentConnectionSource | null) => {
        await gate.promise;
      })
      .mockResolvedValueOnce(undefined);
    const fixture = await managerFixture({ beforeAccountIdentityChange: leaving });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const previous = (await fixture.store.load()).account;
    const lease = await fixture.manager.accountAuthorizationLease();
    const source = {
      kind: "account" as const,
      issuer: previous!.issuerOrigin,
      subject: previous!.subject,
    };
    expect(() => fixture.manager.assertAccountSource(source)).not.toThrow();
    const signOut = fixture.manager.signOutAccount();
    await vi.waitFor(() => expect(leaving).toHaveBeenCalledWith(null), { timeout: 1000 });
    expect(lease?.signal.aborted).toBe(true);
    expect(() => fixture.manager.assertAccountSource(source)).toThrow("Sign in");
    await expect(fixture.manager.accountAuthorizationLease()).resolves.toBeNull();
    expect((await fixture.store.load()).account).toEqual(previous);
    expect(fixture.accountSessions.removeAllAccountIdentities).not.toHaveBeenCalled();
    gate.resolve();
    await signOut;
    expect((await fixture.store.load()).account).toBeNull();
    fixture.manager.dispose();
  });

  it("leaves the outgoing Account before committing a replacement but preserves membership on refresh", async () => {
    const gate = deferred<void>();
    const leaving = vi
      .fn(async (_next: AccountDeploymentConnectionSource | null) => {
        await gate.promise;
      })
      .mockResolvedValueOnce(undefined);
    const fixture = await managerFixture({ beforeAccountIdentityChange: leaving });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    await fixture.signInAccount();
    expect(leaving).toHaveBeenCalledOnce();
    const previous = (await fixture.store.load()).account;
    const subject = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    await fixture.manager.beginAccountSignIn();
    fixture.accountSubject.current = subject;
    const callback = fixture.manager.handleCallback(
      callbackUrl(
        "account",
        new URL(fixture.opened.at(-1)!).searchParams.get("state")!,
        "replacement",
      ),
    );
    await vi.waitFor(
      () =>
        expect(leaving).toHaveBeenCalledWith({
          issuer: "https://accounts.opensteer.test",
          subject,
          kind: "account",
        }),
      { timeout: 1000 },
    );
    expect((await fixture.store.load()).account).toEqual(previous);
    gate.resolve();
    await callback;
    expect((await fixture.store.load()).account?.subject).toBe(subject);
    fixture.manager.dispose();
  });

  it("does not let a late leave completion clear the Account that signed in next", async () => {
    const gate = deferred<void>();
    const leaving = vi.fn<(next: AccountDeploymentConnectionSource | null) => Promise<void>>(
      async () => undefined,
    );
    const fixture = await managerFixture({ beforeAccountIdentityChange: leaving });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    leaving.mockImplementationOnce(async () => gate.promise);
    const signOut = fixture.manager.signOutAccount();
    await vi.waitFor(() => expect(leaving).toHaveBeenCalledWith(null), { timeout: 1000 });
    const nextSubject = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    fixture.accountSubject.current = nextSubject;
    await fixture.signInAccount();
    gate.resolve();
    await signOut;
    expect((await fixture.store.load()).account?.subject).toBe(nextSubject);
    expect((await fixture.manager.accountAuthorizationLease())?.subject).toBe(nextSubject);
    fixture.manager.dispose();
  });

  it("rotates local login IDs on code exchange and preserves them on refresh", async () => {
    const fixture = await managerFixture({ tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    const login = async () => {
      await fixture.manager.beginHostSignIn(fixture.connection);
      await fixture.manager.handleCallback(
        callbackUrl(
          "host",
          new URL(fixture.opened.at(-1)!).searchParams.get("state")!,
          "host-code",
        ),
      );
    };
    await login();
    const first = (await fixture.store.load()).hosts[0]?.viewLoginId;
    expect(first).toEqual(expect.any(String));
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");
    await fixture.manager.authorizationHeader(fixture.connection);
    expect((await fixture.store.load()).hosts[0]?.viewLoginId).toBe(first);
    await login();
    expect((await fixture.store.load()).hosts[0]?.viewLoginId).not.toBe(first);
    await fixture.signInAccount();
    const account = (await fixture.store.load()).account?.viewLoginId;
    expect(account).toEqual(expect.any(String));
    await fixture.signInAccount();
    expect((await fixture.store.load()).account?.viewLoginId).not.toBe(account);
    fixture.manager.dispose();
  });

  it("opens Account and Host consent in the system browser with S256 PKCE", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();

    await expect(fixture.manager.beginAccountSignIn()).resolves.toMatchObject({
      account: { status: "authorizing" },
    });
    const accountAuthorize = new URL(fixture.opened[0]!);
    expect(`${accountAuthorize.origin}${accountAuthorize.pathname}`).toBe(
      "https://accounts.opensteer.test/api/auth/oauth2/authorize",
    );
    expect(accountAuthorize.searchParams.get("client_id")).toBe("opensteer-desktop");
    expect(accountAuthorize.searchParams.get("redirect_uri")).toBe(
      "com.opensteer.opensteer:/oauth/account-callback",
    );
    expect(accountAuthorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(accountAuthorize.searchParams.get("scope")?.split(" ")).toContain("email");
    expect(accountAuthorize.searchParams.get("prompt")).toBe("login");
    await fixture.manager.handleCallback(
      callbackUrl("account", accountAuthorize.searchParams.get("state")!, "account-code"),
    );
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: {
        identity: { email: "alex@opensteer.test", subject: fixture.accountSubject.current },
        status: "signed-in",
      },
    });

    await expect(fixture.manager.beginHostSignIn(fixture.connection)).resolves.toMatchObject({
      status: "authorizing",
    });
    const hostAuthorize = new URL(fixture.opened[1]!);
    expect(`${hostAuthorize.origin}${hostAuthorize.pathname}`).toBe(
      "https://host.opensteer.test/v1/auth/native/oauth2/authorize",
    );
    expect(hostAuthorize.searchParams.get("redirect_uri")).toBe(
      "com.opensteer.opensteer:/oauth/host-callback",
    );
    await fixture.manager.handleCallback(
      callbackUrl("host", hostAuthorize.searchParams.get("state")!, "host-code"),
    );
    expect(fixture.manager.hostCredentialState(fixture.connection)).toMatchObject({
      status: "signed-in",
    });
    await expect(fixture.manager.authorizationHeader(fixture.connection)).resolves.toMatch(
      /^Bearer host-access-/u,
    );

    for (const exchange of fixture.exchanges) {
      const verifier = exchange.form.get("code_verifier")!;
      const authorization = fixture.opened.find((url) =>
        url.includes(exchange.form.get("redirect_uri")!.split("/").at(-1)!),
      );
      expect(encodeBase64Url(sha256(new TextEncoder().encode(verifier)))).toBe(
        new URL(authorization!).searchParams.get("code_challenge"),
      );
    }
  });

  it("keeps Host-native sign-in working with no Account issuer or traffic", async () => {
    const fixture = await managerFixture({ accountOrigin: null });
    await fixture.manager.initialize();
    expect(await fixture.manager.state()).toMatchObject({
      account: { available: false, status: "signed-out" },
    });
    await expect(fixture.manager.beginAccountSignIn()).rejects.toThrow(/isn't available yet/u);
    await expect(fixture.manager.beginAccountReauthorization()).rejects.toThrow(
      /isn't available yet/u,
    );
    expect(fixture.opened).toEqual([]);
    expect(fixture.exchanges).toEqual([]);
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    expect(fixture.manager.hostCredentialState(fixture.connection)).toMatchObject({
      status: "signed-in",
    });
    expect(
      fixture.opened.every((url) => new URL(url).origin === "https://host.opensteer.test"),
    ).toBe(true);
    expect(fixture.exchanges.map(({ url }) => new URL(url).origin)).toEqual([
      "https://host.opensteer.test",
    ]);
    expect(fixture.refreshes).toEqual([]);
  });

  it("requests an explicit fresh Account session without replaying an Account mutation", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await expect(fixture.manager.beginAccountReauthorization()).rejects.toThrow(
      /Sign in.*before verifying/u,
    );

    await fixture.manager.beginAccountSignIn();
    const initial = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("account", initial.searchParams.get("state")!, "account-code"),
    );
    await expect(fixture.manager.beginAccountReauthorization()).resolves.toMatchObject({
      account: { status: "authorizing" },
    });

    const reauthorization = new URL(fixture.opened[1]!);
    expect(reauthorization.searchParams.get("prompt")).toBe("login");
    expect(reauthorization.searchParams.get("max_age")).toBe("0");
    expect(reauthorization.searchParams.get("state")).not.toBe(initial.searchParams.get("state"));
    await fixture.manager.handleCallback(
      callbackUrl(
        "account",
        reauthorization.searchParams.get("state")!,
        "account-reauthorization-code",
      ),
    );

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: null, status: "signed-in" },
    });
    await vi.waitFor(() => expect(fixture.revocations).toHaveLength(1));
    expect(fixture.revocations[0]?.form.get("token")).toMatch(/^account-refresh-1-/u);
    expect(fixture.exchanges).toHaveLength(2);
  });

  it("confirms it's the person by a fresh sign-in to the same account, with ordinary scopes", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    // No account signed in here: nothing to sign in to again.
    await expect(fixture.manager.reverifyAccount()).resolves.toBe(false);
    await fixture.manager.beginAccountSignIn();
    const initial = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("account", initial.searchParams.get("state")!, "account-code"),
    );

    const login = fixture.manager.accountViewLoginId();
    expect(login).toBeDefined();
    const confirmed = fixture.manager.reverifyAccount();
    await vi.waitFor(() => expect(fixture.opened).toHaveLength(2));
    const fresh = new URL(fixture.opened[1]!);
    expect(fresh.searchParams.get("prompt")).toBe("login");
    expect(fresh.searchParams.get("max_age")).toBe("0");
    // Not the account-deletion scopes a "Verify it's you" for deleting asks for.
    expect(fresh.searchParams.get("scope")).toBe(initial.searchParams.get("scope"));
    await fixture.manager.handleCallback(
      callbackUrl("account", fresh.searchParams.get("state")!, "account-reverify-code"),
    );
    await expect(confirmed).resolves.toBe(true);
    // The same sign-in, confirmed: what is kept under it stays its own.
    expect(fixture.manager.accountViewLoginId()).toBe(login);

    // Replaced by another sign-in before it answered: not confirmed.
    const replaced = fixture.manager.reverifyAccount();
    await vi.waitFor(() => expect(fixture.opened).toHaveLength(3));
    await fixture.manager.beginAccountReauthorization();
    await expect(replaced).resolves.toBe(false);

    // Signed out and in again, the same person is another sign-in.
    await fixture.manager.signOutAccount();
    expect(fixture.manager.accountViewLoginId()).toBeUndefined();
    await fixture.manager.beginAccountSignIn();
    const again = new URL(fixture.opened.at(-1)!);
    await fixture.manager.handleCallback(
      callbackUrl("account", again.searchParams.get("state")!, "account-again-code"),
    );
    expect(fixture.manager.accountViewLoginId()).toBeDefined();
    expect(fixture.manager.accountViewLoginId()).not.toBe(login);
  });

  it("never publishes Host state while Account credentials authorize or refresh", async () => {
    const fixture = await managerFixture({ tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    const hostEvents: unknown[] = [];
    fixture.manager.subscribeHostCredentials((state) => hostEvents.push(state));

    await fixture.manager.beginAccountSignIn();
    const accountAuthorize = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("account", accountAuthorize.searchParams.get("state")!, "account-code"),
    );
    expect(hostEvents).toEqual([]);

    await fixture.manager.beginHostSignIn(fixture.connection);
    const hostAuthorize = new URL(fixture.opened[1]!);
    await fixture.manager.handleCallback(
      callbackUrl("host", hostAuthorize.searchParams.get("state")!, "host-code"),
    );
    expect(hostEvents).not.toEqual([]);
    hostEvents.length = 0;

    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");
    await fixture.manager.accountAuthorizationHeader();
    expect(hostEvents).toEqual([]);
    await expect(fixture.manager.state()).resolves.toEqual({
      account: {
        available: true,
        detail: null,
        identity: {
          email: "alex@opensteer.test",
          issuer: "https://accounts.opensteer.test",
          subject: fixture.accountSubject.current,
        },
        status: "signed-in",
      },
      schemaVersion: 2,
    });
  });

  // A refresh that never got a verdict from the Account is not a verdict: a
  // laptop waking onto a dead network, an Account outage or a rate limit must
  // not sign a person out. Only the Account refusing the grant ends a session.
  it.each([
    ["the Account cannot be reached", { network: true }],
    ["the Account answers with a server error", { status: 503 }],
    ["the Account rate-limits the refresh", { status: 429 }],
  ] as const)("keeps the Account session when %s", async (_case, failure) => {
    const refresh = deferred<void>();
    const fixture = await managerFixture({
      refreshGate: refresh.promise,
      refreshStatuses: "status" in failure ? [failure.status, failure.status] : [],
      tokenLifetimeSeconds: 61,
    });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.accountSessions.removeOtherAccountIdentities.mockClear();
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    const header = fixture.manager.accountAuthorizationHeader();
    await vi.waitFor(() => expect(fixture.refreshes).toHaveLength(1));
    if ("network" in failure) refresh.reject(new TypeError("fetch failed"));
    else refresh.resolve();

    await expect(header).rejects.toMatchObject({ classification: "transient" });
    await expect(fixture.manager.accountAuthorizationLease()).rejects.toMatchObject({
      classification: "transient",
    });
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: null, status: "signed-in" },
    });
    await expect(fixture.store.load()).resolves.toMatchObject({
      account: { subject: fixture.accountSubject.current },
    });
    expect(fixture.accountSessions.removeAllAccountIdentities).not.toHaveBeenCalled();
    expect(fixture.accountSessions.removeOtherAccountIdentities).not.toHaveBeenCalled();
    expect(fixture.catalog.removeAccountDeployments).not.toHaveBeenCalled();
  });

  it("recovers the kept Account session on the next refresh that reaches the Account", async () => {
    const fixture = await managerFixture({ refreshStatuses: [503], tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    await expect(fixture.manager.accountAuthorizationHeader()).rejects.toMatchObject({
      classification: "transient",
    });
    await expect(fixture.manager.accountAuthorizationHeader()).resolves.toMatch(
      /^Bearer account-access-/u,
    );
    expect(fixture.refreshes).toHaveLength(2);
  });

  it("keeps the Account session when a refresh outlives the network deadline", async () => {
    const fixture = await managerFixture({
      networkTimeoutMs: 20,
      refreshGate: new Promise<void>(() => undefined),
      tokenLifetimeSeconds: 61,
    });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    await expect(fixture.manager.accountAuthorizationHeader()).rejects.toMatchObject({
      classification: "transient",
    });
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { status: "signed-in" },
    });
  });

  it.each([400, 401])(
    "ends the Account session, keeping cached Deployments, when the Account refuses a refresh with %i",
    async (status) => {
      const fixture = await managerFixture({ refreshStatuses: [status], tokenLifetimeSeconds: 61 });
      await fixture.manager.initialize();
      await fixture.signInAccount();
      fixture.accountSessions.removeOtherAccountIdentities.mockClear();
      fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

      await expect(fixture.manager.accountAuthorizationHeader()).resolves.toBeNull();
      await expect(fixture.manager.state()).resolves.toMatchObject({
        account: { detail: expect.stringMatching(/expired/u), status: "error" },
      });
      await expect(fixture.store.load()).resolves.toMatchObject({ account: null });
      expect(fixture.accountSessions.removeAllAccountIdentities).not.toHaveBeenCalled();
      expect(fixture.accountSessions.removeOtherAccountIdentities).not.toHaveBeenCalled();
      expect(fixture.catalog.removeAccountDeployments).not.toHaveBeenCalled();
    },
  );

  // Only an OAuth verdict on the grant ends a credential. A Host that answers
  // with anything else (a misconfigured parser, our own error envelope, a
  // proxy page) has a problem of its own, and says so instead of "unreachable".
  it.each([
    ["cannot be reached", "network", /couldn’t be reached/u],
    ["answers with a server error", { status: 502, body: { error: "busy" } }, /couldn’t renew/u],
    [
      "refuses the request's content type",
      { status: 415, body: { error: { code: "bad_request", message: "Unsupported" } } },
      /couldn’t renew/u,
    ],
    [
      "answers 400 without an OAuth verdict",
      { status: 400, body: { error: { code: "bad_request", message: "Invalid" } } },
      /couldn’t renew/u,
    ],
    [
      "answers 400 with another OAuth error",
      { status: 400, body: { error: "invalid_request" } },
      /couldn’t renew/u,
    ],
  ] as const)("keeps a Host credential when the Host %s", async (_case, failure, detail) => {
    const refresh = deferred<void>();
    const options: { refreshGate?: Promise<void> } & NonNullable<
      Parameters<typeof managerFixture>[0]
    > = {
      refreshGate: refresh.promise,
      refreshStatuses: failure === "network" ? [] : [failure],
      tokenLifetimeSeconds: 61,
    };
    const fixture = await managerFixture(options);
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    const header = fixture.manager.authorizationHeader(fixture.connection);
    await vi.waitFor(() => expect(fixture.refreshes).toHaveLength(1));
    if (failure === "network") refresh.reject(new TypeError("fetch failed"));
    else refresh.resolve();
    await expect(header).rejects.toMatchObject({
      classification: "transient",
      message: expect.stringMatching(detail),
    });
    delete options.refreshGate;
    expect(fixture.manager.hostCredentialState(fixture.connection)).toMatchObject({
      status: "signed-in",
    });
    await expect(fixture.manager.authorizationHeader(fixture.connection)).resolves.toMatch(
      /^Bearer host-access-/u,
    );
  });

  it("drops a definitively refused credential without suppressing sign-in", async () => {
    const fixture = await managerFixture({ refreshStatuses: [400], tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    await expect(fixture.manager.authorizationHeader(fixture.connection)).resolves.toBeNull();
    expect((await fixture.store.load()).hosts).toHaveLength(0);
    expect(fixture.manager.hostCredentialState(fixture.connection).status).toBe("signed-out");
  });

  it("binds a consumed Host callback to the exact requested authority", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    const callback = callbackUrl("host", authorize.searchParams.get("state")!, "host-code");
    fixture.catalog.current = catalogFor(
      DeploymentConnectionSchema.parse({
        ...fixture.connection,
        authority: signDiscovery({
          ...fixture.connection.authority.document,
          hostInstanceId: createId("hostInstance"),
        }),
      }),
    );

    await expect(fixture.manager.handleCallback(callback)).resolves.toBe(true);
    expect(fixture.manager.hostCredentialState(fixture.connection)).toMatchObject({
      status: "signed-in",
    });
    expect(fixture.exchanges).toHaveLength(1);
    await fixture.manager.handleCallback(callback);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it("consumes a callback from the wrong authorization issuer without exchanging its code", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.manager.beginAccountSignIn();
    const authorize = new URL(fixture.opened[0]!);
    const callback = new URL(
      callbackUrl("account", authorize.searchParams.get("state")!, "account-code"),
    );
    callback.searchParams.set("iss", "https://attacker.example.test");

    await expect(fixture.manager.handleCallback(callback.toString())).resolves.toBe(true);
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: {
        detail: expect.stringMatching(/issuer did not match/u),
        status: "error",
      },
    });
    expect(fixture.exchanges).toHaveLength(0);
    await fixture.manager.handleCallback(callback.toString());
    expect(fixture.exchanges).toHaveLength(0);
  });

  it.each([false, true])(
    "only a removed phone finishes after clearing while revoke waits (removed %s)",
    async (removed) => {
      const gate = deferred<void>();
      const f = await managerFixture({ revokeGate: gate.promise, revokeFailure: true });
      await f.manager.initialize();
      await f.manager.beginHostSignIn(f.connection);
      await f.manager.handleCallback(
        callbackUrl("host", new URL(f.opened[0]!).searchParams.get("state")!, "host-code"),
      );
      let done = false;
      const signingOut = f.manager.signOutHost(f.connection, { removed }).then((result) => {
        done = true;
        return result;
      });
      try {
        await vi.waitFor(() => expect(f.revocations).toHaveLength(1));
        expect((await f.store.load()).hosts).toHaveLength(0);
        expect(done).toBe(removed);
      } finally {
        gate.resolve();
      }
      const state = await signingOut;
      expect(Boolean(state.detail)).toBe(!removed);
    },
  );

  it("serializes refresh, rotates the protected token, and clears Host OAuth on logout", async () => {
    const fixture = await managerFixture({ tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    const [first, second] = await Promise.all([
      fixture.manager.authorizationHeader(fixture.connection),
      fixture.manager.authorizationHeader(fixture.connection),
    ]);
    expect(first).toBe(second);
    expect(fixture.refreshes).toHaveLength(1);

    await expect(fixture.manager.signOutHost(fixture.connection)).resolves.toMatchObject({
      status: "signed-out",
    });
    expect(fixture.revocations).toHaveLength(1);
    expect((await fixture.store.load()).signedOutTeams).toContain(
      fixture.connection.authority.document.deploymentId,
    );
    await expect(fixture.manager.recoverHostAuthorization(fixture.connection)).resolves.toBe(false);
    await expect(fixture.manager.authorizationHeader(fixture.connection)).resolves.toBeNull();
  });

  it("shares a Host refresh across canonical and direct routes", async () => {
    const refresh = deferred<void>();
    const fixture = await managerFixture({
      refreshGate: refresh.promise,
      tokenLifetimeSeconds: 61,
    });
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    const direct = DeploymentConnectionSchema.parse({
      ...fixture.connection,
      endpoints: [
        ...fixture.connection.endpoints,
        {
          kind: "direct",
          origin: "https://direct.opensteer.test",
          verifiedAt: "2026-08-11T19:00:00.000Z",
        },
      ],
      preferredEndpointOrigin: "https://direct.opensteer.test",
    });
    expect(fixture.manager.hostCredentialState(direct).key).not.toBe(
      fixture.manager.hostCredentialState(fixture.connection).key,
    );
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    const first = fixture.manager.authorizationHeader(fixture.connection);
    await vi.waitFor(() => expect(fixture.refreshes).toHaveLength(1));
    const second = fixture.manager.authorizationHeader(direct);
    refresh.resolve();

    const expected = `Bearer host-access-2-${"a".repeat(20)}`;
    await expect(first).resolves.toBe(expected);
    await expect(second).resolves.toBe(expected);
    expect(fixture.refreshes).toHaveLength(1);
  });

  it("keeps a rotated Account credential and retries its failed write on a later read", async () => {
    const fixture = await managerFixture({ tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const owner = fixture.manager.accountRuntime();
    const lease = await fixture.manager.accountAuthorizationLease();
    const listener = vi.fn();
    fixture.manager.subscribe(listener);
    const write = vi
      .spyOn(fixture.store, "setAccount")
      .mockRejectedValueOnce(new Error("Keychain locked"))
      .mockRejectedValueOnce(new Error("Keychain locked"));
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");
    const expected = `Bearer account-access-2-${"a".repeat(20)}`;

    await expect(fixture.manager.accountAuthorizationHeader()).resolves.toBe(expected);
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: null, status: "signed-in" },
    });
    await expect(fixture.store.load()).resolves.toMatchObject({
      account: { refreshToken: `account-refresh-1-${"r".repeat(20)}` },
    });
    const refreshed = await fixture.manager.accountAuthorizationLease();
    expect(refreshed?.authorization).toBe(expected);
    expect(fixture.manager.accountRuntime()).toBe(owner);
    expect(owner.signal.aborted).toBe(false);
    expect(refreshed?.signal).toBe(lease?.signal);
    expect(lease?.signal.aborted).toBe(false);
    await expect(fixture.manager.accountAuthorizationHeader()).resolves.toBe(expected);
    await expect(fixture.store.load()).resolves.toMatchObject({
      account: { refreshToken: `account-refresh-2-${"r".repeat(20)}` },
    });
    expect(write).toHaveBeenCalledTimes(3);
    expect(fixture.refreshes).toHaveLength(1);
    expect(listener).not.toHaveBeenCalled();
    expect(fixture.revocations).toEqual([]);
  });

  it("keeps a rotated Host credential across other writes and retries persistence on a later read", async () => {
    const fixture = await managerFixture({ tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened.at(-1)!);
    await fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    const loginId = (await fixture.store.load()).hosts[0]?.viewLoginId;
    expect(loginId).toEqual(expect.any(String));
    const listener = vi.fn();
    fixture.manager.subscribeHostCredentials(listener);
    const write = vi
      .spyOn(fixture.store, "setHost")
      .mockRejectedValueOnce(new Error("Keychain locked"))
      .mockRejectedValueOnce(new Error("Keychain locked"));
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");
    const expected = `Bearer host-access-3-${"a".repeat(20)}`;

    await expect(fixture.manager.authorizationHeader(fixture.connection)).resolves.toBe(expected);
    expect(fixture.manager.hostCredentialState(fixture.connection)).toMatchObject({
      detail: null,
      status: "signed-in",
    });
    await expect(fixture.store.load()).resolves.toMatchObject({
      hosts: [{ refreshToken: `host-refresh-2-${"r".repeat(20)}` }],
    });
    await expect(fixture.manager.authorizationHeader(fixture.connection)).resolves.toBe(expected);
    await expect(fixture.manager.authorizationHeader(fixture.connection)).resolves.toBe(expected);
    await expect(fixture.store.load()).resolves.toMatchObject({
      hosts: [{ refreshToken: `host-refresh-3-${"r".repeat(20)}` }],
    });
    expect((await fixture.store.load()).hosts[0]?.viewLoginId).toBe(loginId);
    expect(write).toHaveBeenCalledTimes(3);
    expect(fixture.refreshes).toHaveLength(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0]).toMatchObject({ status: "signed-in" });
    expect(fixture.revocations).toEqual([]);
  });

  it.each(["account", "host"] as const)(
    "does not restore %s after sign-out races a failed refresh write",
    async (kind) => {
      const fixture = await managerFixture({ tokenLifetimeSeconds: 61 });
      await fixture.manager.initialize();
      if (kind === "account") await fixture.signInAccount();
      else {
        await fixture.manager.beginHostSignIn(fixture.connection);
        const authorize = new URL(fixture.opened[0]!);
        await fixture.manager.handleCallback(
          callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
        );
      }
      const write = deferred<never>();
      const set = vi
        .spyOn(fixture.store, kind === "account" ? "setAccount" : "setHost")
        .mockImplementationOnce(() => write.promise);
      fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");
      const header =
        kind === "account"
          ? fixture.manager.accountAuthorizationHeader()
          : fixture.manager.authorizationHeader(fixture.connection);
      await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
      const signOut =
        kind === "account"
          ? fixture.manager.signOutAccount()
          : fixture.manager.signOutHost(fixture.connection);
      write.reject(new Error("Keychain locked"));
      await signOut;

      await expect(header).resolves.toBeNull();
      await expect(fixture.store.load()).resolves.toMatchObject({ account: null, hosts: [] });
      await expect(
        kind === "account"
          ? fixture.manager.accountAuthorizationHeader()
          : fixture.manager.authorizationHeader(fixture.connection),
      ).resolves.toBeNull();
      expect(set).toHaveBeenCalledOnce();
    },
  );

  it("does not restore Account credentials when sign-out races a code exchange", async () => {
    const exchange = deferred<void>();
    const fixture = await managerFixture({ exchangeGate: exchange.promise });
    await fixture.manager.initialize();
    await fixture.manager.beginAccountSignIn();
    const authorize = new URL(fixture.opened[0]!);
    const callback = fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "account-code"),
    );
    await vi.waitFor(() => expect(fixture.exchanges).toHaveLength(1));

    await fixture.manager.signOutAccount();
    exchange.resolve();
    await expect(callback).resolves.toBe(true);

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { status: "signed-out" },
    });
    await expect(fixture.store.load()).resolves.toMatchObject({ account: null });
    expect(fixture.revocations.at(-1)?.form.get("token")).toMatch(/^account-refresh-/u);
  });

  it("does not restore an Account credential after the control plane rejects it", async () => {
    const refresh = deferred<void>();
    const fixture = await managerFixture({
      refreshGate: refresh.promise,
      tokenLifetimeSeconds: 61,
    });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    const header = fixture.manager.accountAuthorizationHeader();
    await vi.waitFor(() => expect(fixture.refreshes).toHaveLength(1));
    await fixture.manager.notifyAccountCredentialRejected();
    refresh.resolve();

    await expect(header).resolves.toBeNull();
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { status: "error" },
    });
    await expect(fixture.store.load()).resolves.toMatchObject({ account: null });
    expect(fixture.revocations.at(-1)?.form.get("token")).toMatch(/^account-refresh-/u);
  });

  it("does not restore Host credentials when sign-out races a refresh", async () => {
    const refresh = deferred<void>();
    const fixture = await managerFixture({
      refreshGate: refresh.promise,
      tokenLifetimeSeconds: 61,
    });
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    await fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    const header = fixture.manager.authorizationHeader(fixture.connection);
    await vi.waitFor(() => expect(fixture.refreshes).toHaveLength(1));
    await fixture.manager.signOutHost(fixture.connection);
    refresh.resolve();

    await expect(header).resolves.toBeNull();
    expect(fixture.manager.hostCredentialState(fixture.connection)).toMatchObject({
      status: "signed-out",
    });
    await expect(fixture.store.load()).resolves.toMatchObject({ hosts: [] });
    expect(fixture.revocations).toHaveLength(2);
  });

  it("keeps the network deadline active while a token response body stalls", async () => {
    let bodyCancelled = false;
    const fixture = await managerFixture({
      fetch: async (_input, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              const signal = init?.signal;
              signal?.addEventListener(
                "abort",
                () => {
                  bodyCancelled = true;
                  controller.error(signal.reason);
                },
                { once: true },
              );
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        ),
      networkTimeoutMs: 10,
    });
    await fixture.manager.initialize();
    await fixture.manager.beginAccountSignIn();
    const authorize = new URL(fixture.opened[0]!);

    await expect(
      fixture.manager.handleCallback(
        callbackUrl("account", authorize.searchParams.get("state")!, "account-code"),
      ),
    ).resolves.toBe(true);
    expect(bodyCancelled).toBe(true);
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: expect.stringMatching(/timed out/u), status: "error" },
    });
  });

  it("revokes a newly issued credential when protected storage rejects it", async () => {
    const fixture = await managerFixture({
      writeFailure: "The Desktop authorization state could not be protected.",
    });
    await fixture.manager.initialize();
    await fixture.manager.beginAccountSignIn();
    const authorize = new URL(fixture.opened[0]!);

    await fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "account-code"),
    );

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: expect.stringMatching(/could not be protected/u), status: "error" },
    });
    expect(fixture.revocations).toHaveLength(1);
    expect(fixture.revocations[0]?.form.get("token")).toMatch(/^account-refresh-/u);
    await expect(fixture.store.load()).resolves.toMatchObject({ account: null });
  });

  it("publishes a timed-out Host authorization without waiting for another state read", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await managerFixture();
      await fixture.manager.initialize();
      const states: string[] = [];
      fixture.manager.subscribeHostCredentials(({ detail, status }) => {
        states.push(`${status}:${detail ?? ""}`);
      });

      await fixture.manager.beginHostSignIn(fixture.connection);
      await vi.advanceTimersByTimeAsync(5 * 60_000);

      expect(states).toEqual([
        "authorizing:Complete authorization in your browser.",
        "error:Authorization timed out. Sign in again.",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes rather than stores a Host credential abandoned during exchange", async () => {
    const exchange = deferred<void>();
    const fixture = await managerFixture({ exchangeGate: exchange.promise });
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    const callback = fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    await vi.waitFor(() => expect(fixture.exchanges).toHaveLength(1));

    fixture.manager.abandonHostSignIn(fixture.connection.authority.document.deploymentId);
    exchange.resolve();
    await expect(callback).resolves.toBe(true);

    expect(fixture.manager.hostCredentialState(fixture.connection).status).toBe("signed-out");
    await expect(fixture.store.load()).resolves.toMatchObject({ hosts: [] });
    expect(fixture.revocations.at(-1)?.form.get("token")).toMatch(/^host-refresh-/u);
  });

  it("clears and revokes a Host credential abandoned during its protected write", async () => {
    const write = deferred<void>();
    const fixture = await managerFixture({ setHostGate: write.promise });
    await fixture.manager.initialize();
    await fixture.manager.beginHostSignIn(fixture.connection);
    const authorize = new URL(fixture.opened[0]!);
    const callback = fixture.manager.handleCallback(
      callbackUrl("host", authorize.searchParams.get("state")!, "host-code"),
    );
    await vi.waitFor(() => expect(fixture.hostWrites).toHaveLength(1));

    fixture.manager.abandonHostSignIn(fixture.connection.authority.document.deploymentId);
    write.resolve();
    await expect(callback).resolves.toBe(true);

    await expect(fixture.store.load()).resolves.toMatchObject({ hosts: [] });
    expect(fixture.manager.hostCredentialState(fixture.connection).status).toBe("signed-out");
    expect(fixture.revocations.at(-1)?.form.get("token")).toMatch(/^host-refresh-/u);
  });

  it("opens no browser after sign-in is abandoned during the storage check", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    const deploymentId = fixture.connection.authority.document.deploymentId;

    const signIn = fixture.manager.beginHostSignIn(fixture.connection);
    fixture.manager.abandonHostSignIn(deploymentId);

    await expect(signIn).rejects.toMatchObject({ classification: "transient" });
    expect(fixture.opened).toEqual([]);
  });

  it("fails closed when the platform credential store is unusable", async () => {
    const fixture = await managerFixture({
      storage: { available: false, detail: "This computer refuses a basic-text credential store." },
    });
    await fixture.manager.initialize();
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: expect.stringMatching(/basic-text/u), status: "error" },
    });
    const failure = fixture.manager.credentialStorageFailure();
    expect(failure).toMatchObject({
      cause: { message: "This computer refuses a basic-text credential store." },
      failure: { reason: "login-storage-unavailable" },
    });
    await expect(fixture.manager.accountAuthorizationHeader()).rejects.toMatchObject({
      failure: { reason: "login-storage-unavailable" },
    });
    await expect(fixture.manager.beginHostSignIn(fixture.connection)).rejects.toThrow(
      /basic-text/u,
    );
    expect(fixture.opened).toEqual([]);
  });

  it("offers no sign-in to try again in a build with no account service", async () => {
    const fixture = await managerFixture({ accountOrigin: null, storage: { available: false } });
    await fixture.manager.initialize();
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { available: false, status: "signed-out" },
    });
  });

  it("rechecks protected storage before OAuth and recovers without restarting", async () => {
    const storage = { available: false, detail: "The macOS Keychain is unavailable." };
    const fixture = await managerFixture({ storage });
    await fixture.manager.initialize();
    await fixture.manager.reconcileCatalog();

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: expect.stringMatching(/macOS Keychain/u), status: "error" },
    });
    await expect(fixture.manager.beginAccountSignIn()).rejects.toThrow(/macOS Keychain/u);
    expect(fixture.opened).toEqual([]);
    expect(fixture.exchanges).toEqual([]);

    storage.available = true;
    await expect(fixture.manager.beginAccountSignIn()).resolves.toMatchObject({
      account: { status: "authorizing" },
    });
    expect(fixture.opened).toHaveLength(1);
  });

  it("opens this computer's own Opensteer whatever became of the saved credentials", async () => {
    const fixture = await managerFixture({ storage: { available: false } });
    await fixture.manager.initialize();
    const own = deploymentConnection("personal", [], "http://127.0.0.1:54909");

    // Failure mode: a credential this connection never uses keeps the Mac's own Home shut.
    await expect(fixture.manager.authorizationHeader(own)).resolves.toBeNull();
    await expect(fixture.manager.refreshHostAuthorization(own)).resolves.toBeNull();
    // A Home that does sign in here still says why it can't.
    await expect(fixture.manager.authorizationHeader(fixture.connection)).rejects.toMatchObject({
      failure: { reason: "login-storage-unavailable" },
    });
  });

  it("asks the device again at the next need after a failed read, and says so once", async () => {
    const storage = { available: true };
    const fixture = await managerFixture({ storage });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.manager.dispose();

    storage.available = false;
    const relaunched = fixture.relaunch();
    const states: string[] = [];
    relaunched.subscribe(({ account }) => states.push(account.status));
    await relaunched.initialize();
    // An observer that answers news with a question must not feed itself.
    await relaunched.state();
    await relaunched.state();
    expect(states).toEqual(["error"]);

    // Failure mode: the first failure is remembered, so only a relaunch ever signs in again.
    storage.available = true;
    await expect(relaunched.accountAuthorizationHeader()).resolves.toMatch(/^Bearer /u);
    await expect(relaunched.state()).resolves.toMatchObject({ account: { status: "signed-in" } });
    expect(relaunched.credentialStorageFailure()).toBeNull();
    expect(states).toEqual(["error", "signed-in"]);
    relaunched.dispose();
  });

  it("ends a session within the call when told to sign out by the news that it is back", async () => {
    const storage = { available: true };
    const fixture = await managerFixture({ storage });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const identity = fixture.manager.accountIdentity()!;
    fixture.manager.dispose();
    storage.available = false;
    const relaunched = fixture.relaunch();
    await relaunched.initialize();

    const ended = Promise.withResolvers<void>();
    relaunched.subscribe(({ account }) => {
      if (account.status !== "signed-in") return;
      void relaunched.signOutAccount().then(() => ended.resolve(), ended.reject);
      // Failure mode: the read still counts as under way, so sign-out waits with the session live.
      expect.soft(() => relaunched.assertAccountSource({ kind: "account", ...identity })).toThrow();
    });
    storage.available = true;
    await relaunched.state();
    await ended.promise;
    expect(relaunched.accountIdentity()).toBeNull();
    relaunched.dispose();
  });

  it("refuses to sign out while the credentials are read again, and never half signs out", async () => {
    const storage = { available: true };
    const fixture = await managerFixture({ storage });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.manager.dispose();
    const saved = await fixture.store.load();
    storage.available = false;
    const relaunched = fixture.relaunch();
    await relaunched.initialize();
    const read = Promise.withResolvers<typeof saved>();
    vi.spyOn(fixture.store, "load").mockReturnValueOnce(read.promise);

    const recovered = relaunched.state();
    // Failure mode: it waits, the read brings the session back, and the account is used meanwhile.
    await expect(relaunched.signOutAccount()).rejects.toMatchObject({
      failure: { reason: "login-storage-unavailable" },
    });
    storage.available = true;
    read.resolve(saved);
    await expect(recovered).resolves.toMatchObject({ account: { status: "signed-in" } });

    const leaving = relaunched.signOutAccount();
    expect(relaunched.accountIdentity()).toBeNull();
    await leaving;
    expect((await fixture.store.load()).account).toBeNull();
    relaunched.dispose();
  });

  it("reads again after a store that failed before it could even wait", async () => {
    const fixture = await managerFixture();
    vi.spyOn(fixture.store, "load").mockImplementationOnce(() => {
      throw new Error("failed at once");
    });
    await fixture.manager.initialize();
    expect(fixture.manager.credentialStorageFailure()).not.toBeNull();
    // Failure mode: the failed read is kept as the one under way, and every later one is it.
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { status: "signed-out" },
    });
  });

  it("waits for a slow read instead of answering signed out", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.manager.dispose();
    const saved = await fixture.store.load();
    const read = Promise.withResolvers<typeof saved>();
    const load = vi.spyOn(fixture.store, "load").mockReturnValue(read.promise);

    const relaunched = fixture.relaunch();
    const initialized = relaunched.initialize();
    const state = relaunched.state();
    const header = relaunched.accountAuthorizationHeader();
    read.resolve(saved);

    await initialized;
    await expect(state).resolves.toMatchObject({ account: { status: "signed-in" } });
    await expect(header).resolves.toMatch(/^Bearer /u);
    expect(load).toHaveBeenCalledOnce();
    relaunched.dispose();
  });

  it("gives nothing to a caller whose app closed while the credentials were read", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.manager.dispose();
    const saved = await fixture.store.load();
    const read = Promise.withResolvers<typeof saved>();
    vi.spyOn(fixture.store, "load").mockReturnValue(read.promise);

    const relaunched = fixture.relaunch();
    void relaunched.initialize();
    const header = relaunched.accountAuthorizationHeader();
    relaunched.dispose();
    read.resolve(saved);
    await expect(header).rejects.toThrow("not initialized");
  });

  it("keeps credentials read late when only the list of computers can't be read", async () => {
    const storage = { available: true };
    const fixture = await managerFixture({ storage });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.manager.dispose();
    storage.available = false;
    const relaunched = fixture.relaunch();
    await relaunched.initialize();

    storage.available = true;
    vi.spyOn(fixture.catalog, "load").mockRejectedValue(new Error("catalog unreadable"));
    await expect(relaunched.state()).resolves.toMatchObject({ account: { status: "signed-in" } });
    relaunched.dispose();
  });

  it("keeps an unfinished sign-out signed out when the credentials are read late", async () => {
    const storage = { available: true };
    const fixture = await managerFixture({ storage });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.manager.dispose();

    storage.available = false;
    const relaunched = fixture.relaunch();
    await relaunched.initialize({ withholdAccount: true });
    storage.available = true;

    await expect(relaunched.state()).resolves.toMatchObject({ account: { status: "signed-out" } });
    await expect(relaunched.accountAuthorizationHeader()).resolves.toBeNull();
    relaunched.dispose();
  });
});

describe("NativeOAuthManager credential boundaries", () => {
  it("invalidates Account-derived capabilities before sign-out cleanup", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const lease = await fixture.manager.accountAuthorizationLease();

    await fixture.manager.signOutAccount();

    expect(lease?.signal.aborted).toBe(true);
    await expect(fixture.manager.accountAuthorizationLease()).resolves.toBeNull();
  });

  it("removes durable Account projections on explicit sign-out even without a live credential", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();

    await fixture.manager.signOutAccount();

    expect(fixture.accountSessions.removeAllAccountIdentities).toHaveBeenCalledOnce();
  });

  it("deletes the previous subject's projection when another Account signs in", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const lease = await fixture.manager.accountAuthorizationLease();
    const nextSubject = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);

    await fixture.manager.beginAccountSignIn();
    expect(lease?.signal.aborted).toBe(false);
    fixture.accountSubject.current = nextSubject;
    const authorize = new URL(fixture.opened.at(-1)!);
    await fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "another-account-code"),
    );

    expect(fixture.accountSessions.removeOtherAccountIdentities).toHaveBeenLastCalledWith({
      issuer: "https://accounts.opensteer.test",
      kind: "account",
      subject: nextSubject,
    });
    // The previous identity's capability ends exactly when the new one commits.
    expect(lease?.signal.aborted).toBe(true);
    await expect(fixture.manager.accountAuthorizationLease()).resolves.toMatchObject({
      subject: nextSubject,
    });
  });

  it("refuses a verification that returns a different Account", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const original = fixture.accountSubject.current;
    const lease = await fixture.manager.accountAuthorizationLease();

    await fixture.manager.beginAccountReauthorization();
    fixture.accountSubject.current = ControlPlaneAccountIdSchema.parse(
      `acct_${crypto.randomUUID()}`,
    );
    const authorize = new URL(fixture.opened.at(-1)!);
    await fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "another-account-code"),
    );

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: {
        detail: expect.stringMatching(/different Opensteer account/u),
        identity: { subject: original },
        status: "signed-in",
      },
    });
    expect(lease?.signal.aborted).toBe(false);
    expect(fixture.revocations.at(-1)?.form.get("token")).toMatch(/^account-refresh-2-/u);
  });

  it("refuses a verification the Account did not sign in again for", async () => {
    const fixture = await managerFixture({
      idTokenClaims: { authTime: "2026-08-11T18:00:00.000Z" },
    });
    await fixture.manager.initialize();
    await fixture.signInAccount();

    await fixture.manager.beginAccountReauthorization();
    const authorize = new URL(fixture.opened.at(-1)!);
    await fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "stale-verification-code"),
    );

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: {
        detail: expect.stringMatching(/did not sign in again/u),
        status: "signed-in",
      },
    });
  });

  it("refuses an Account ID token that is already expired", async () => {
    const fixture = await managerFixture({
      idTokenClaims: { expiresAt: "2026-08-11T18:59:00.000Z" },
    });
    await fixture.manager.initialize();
    await fixture.manager.beginAccountSignIn();
    const authorize = new URL(fixture.opened[0]!);

    await fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "account-code"),
    );

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: expect.stringMatching(/ID token is expired/u), status: "error" },
    });
    expect(fixture.revocations).toHaveLength(1);
  });

  it("issues no Account capability while sign-out cleanup is still running", async () => {
    const cleanup = deferred<void>();
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    const lease = await fixture.manager.accountAuthorizationLease();
    fixture.accountSessions.removeAllAccountIdentities.mockImplementationOnce(async () => {
      await cleanup.promise;
      return undefined;
    });

    const signOut = fixture.manager.signOutAccount();
    await vi.waitFor(() =>
      expect(fixture.accountSessions.removeAllAccountIdentities).toHaveBeenCalledOnce(),
    );

    expect(lease?.signal.aborted).toBe(true);
    await expect(fixture.manager.accountAuthorizationLease()).resolves.toBeNull();
    cleanup.resolve();
    await signOut;
  });

  it("stays signed out when sign-out cleanup fails", async () => {
    const fixture = await managerFixture();
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.accountSessions.removeAllAccountIdentities.mockRejectedValueOnce(
      new Error("Connected Opensteers could not be released."),
    );

    await expect(fixture.manager.signOutAccount()).resolves.toMatchObject({
      account: {
        detail: "Connected Opensteers could not be released.",
        identity: null,
        status: "error",
      },
    });
    await expect(fixture.store.load()).resolves.toMatchObject({ account: null });
    await expect(fixture.manager.accountAuthorizationLease()).resolves.toBeNull();
  });

  it("never attaches an unconfirmed revocation to the Account that signs in next", async () => {
    const revoke = deferred<void>();
    const fixture = await managerFixture({ revokeFailure: true, revokeGate: revoke.promise });
    await fixture.manager.initialize();
    await fixture.signInAccount();

    const signOut = fixture.manager.signOutAccount();
    await vi.waitFor(() => expect(fixture.revocations).toHaveLength(1));
    await fixture.signInAccount();
    revoke.resolve();
    await signOut;

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: null, status: "signed-in" },
    });
  });

  it("does not restore an Account credential when sign-out races a refresh", async () => {
    const refresh = deferred<void>();
    const fixture = await managerFixture({
      refreshGate: refresh.promise,
      tokenLifetimeSeconds: 61,
    });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");

    const header = fixture.manager.accountAuthorizationHeader();
    await vi.waitFor(() => expect(fixture.refreshes).toHaveLength(1));
    await fixture.manager.signOutAccount();
    refresh.resolve();

    await expect(header).resolves.toBeNull();
    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: { detail: null, identity: null, status: "signed-out" },
    });
    await expect(fixture.store.load()).resolves.toMatchObject({ account: null });
    expect(fixture.revocations.at(-1)?.form.get("token")).toMatch(/^account-refresh-2-/u);
  });

  it("refreshes an elevated Account credential back to its base scopes", async () => {
    const fixture = await managerFixture({ tokenLifetimeSeconds: 61 });
    await fixture.manager.initialize();
    await fixture.signInAccount();
    await fixture.manager.beginAccountReauthorization();
    const authorize = new URL(fixture.opened.at(-1)!);
    await fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "verification-code"),
    );
    await expect(fixture.store.load()).resolves.toMatchObject({
      account: { grantedScopes: expect.arrayContaining(["account:delete"]) },
    });

    fixture.clock.now = new Date("2026-08-11T19:00:02.000Z");
    await expect(fixture.manager.accountAuthorizationHeader()).resolves.toMatch(/^Bearer /u);

    expect(fixture.refreshes[0]?.form.get("scope")).toBe(opensteerAccountOAuthScopes.join(" "));
    const stored = await fixture.store.load();
    expect(stored.account?.grantedScopes).not.toContain("account:delete");
  });

  it("refuses a token response that grants more than the request asked for", async () => {
    const fixture = await managerFixture({
      grantedScope: [...opensteerAccountOAuthScopes, "account:delete"].join(" "),
    });
    await fixture.manager.initialize();
    await fixture.manager.beginAccountSignIn();
    const authorize = new URL(fixture.opened[0]!);

    await fixture.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "account-code"),
    );

    await expect(fixture.manager.state()).resolves.toMatchObject({
      account: {
        detail: expect.stringMatching(/more than this request/u),
        status: "error",
      },
    });
    await expect(fixture.store.load()).resolves.toMatchObject({ account: null });
  });

  it("carries login_hint when requested and tracks signInProvider per active account session", async () => {
    const f = await managerFixture();
    await f.manager.initialize();
    await f.manager.beginAccountSignIn({ loginHint: "apple" });
    const authorize = new URL(f.opened[0]!);
    expect(authorize.searchParams.get("login_hint")).toBe("apple");
    await f.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "code"),
    );

    const identity = f.manager.accountIdentity();
    expect(identity).not.toBeNull();
    expect(identity?.signInProvider).toBeUndefined();

    const emitted: Array<string | undefined> = [];
    f.manager.subscribe((state) => emitted.push(state.account.identity?.signInProvider));
    await f.manager.setAccountSignInProvider(
      { issuer: identity!.issuer, subject: identity!.subject },
      "apple",
    );
    expect((await f.manager.state()).account.identity?.signInProvider).toBe("apple");
    expect(emitted).toEqual(["apple"]);

    await f.manager.signOutAccount();
    expect((await f.manager.state()).account.identity).toBeNull();
    f.manager.dispose();
  });

  it("goes straight to the provider the person chose, and opens or names that page again", async () => {
    const f = await managerFixture();
    await f.manager.initialize();
    expect(f.manager.accountSignInUrl()).toBeNull();
    await expect(f.manager.reopenAccountSignIn()).rejects.toThrow(/No sign-in is waiting/u);

    await f.manager.beginAccountSignIn({ provider: "google" });
    const authorize = new URL(f.opened[0]!);
    expect(authorize.searchParams.get("provider")).toBe("google");
    expect(authorize.searchParams.get("login_hint")).toBe("google");
    // The same page, with the same state, so its answer still finishes this sign-in.
    expect(f.manager.accountSignInUrl()).toBe(f.opened[0]);
    await f.manager.reopenAccountSignIn();
    expect(f.opened).toEqual([f.opened[0], f.opened[0]]);

    await f.manager.handleCallback(
      callbackUrl("account", authorize.searchParams.get("state")!, "code"),
    );
    expect(f.manager.accountIdentity()).not.toBeNull();
    expect(f.manager.accountSignInUrl()).toBeNull();
    f.manager.dispose();
  });

  it("never sends a remembered hint as the provider", async () => {
    const f = await managerFixture();
    await f.manager.initialize();
    await f.manager.beginAccountSignIn({ loginHint: "apple" });
    expect(new URL(f.opened[0]!).searchParams.has("provider")).toBe(false);
    f.manager.dispose();
  });
});

async function managerFixture(
  options: {
    readonly beforeAccountIdentityChange?: (
      next: AccountDeploymentConnectionSource | null,
    ) => Promise<void>;
    readonly accountOrigin?: string | null;
    readonly beforeHostChange?: () => Promise<void>;
    readonly capabilities?: readonly string[];
    readonly exchangeGate?: Promise<void>;
    readonly fetch?: typeof globalThis.fetch;
    readonly grantedScope?: string;
    readonly idTokenClaims?: { readonly authTime?: string; readonly expiresAt?: string };
    readonly networkTimeoutMs?: number;
    /** What the system browser came to; it opened and nothing more, without it. */
    readonly openExternal?: () => Promise<void>;
    readonly refreshGate?: Promise<void>;
    /** One scripted answer per refresh, in order; an empty queue answers with tokens. */
    readonly refreshStatuses?: (number | { readonly status: number; readonly body: unknown })[];
    readonly revokeFailure?: boolean;
    readonly revokeGate?: Promise<void>;
    /** Answers JSON calls (Account grants, team exchange) before the OAuth fake sees them. */
    readonly route?: (url: string, init: RequestInit | undefined) => Response | undefined;
    readonly setHostGate?: Promise<void>;
    readonly storage?: { available: boolean; detail?: string };
    readonly tokenLifetimeSeconds?: number;
    readonly writeFailure?: string;
  } = {},
) {
  const connection = deploymentConnection("personal", options.capabilities ?? []);
  const catalog = {
    upsert: async (
      input: import("../connections/deployment-catalog.js").DeploymentConnectionInput,
    ) => {
      catalog.current = {
        ...catalog.current,
        deployments: [DeploymentConnectionSchema.parse({ ...connection, ...input })],
      };
      return catalog.current;
    },
    remove: async () => catalog.current,
    current: catalogFor(connection),
    load: async () => catalog.current,
    removeAccountDeployments: vi.fn(
      async (_source: AccountDeploymentConnectionSource) => catalog.current,
    ),
  };
  const accountSubject = {
    current: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
  };
  const opened: string[] = [];
  const exchanges: { readonly form: URLSearchParams; readonly url: string }[] = [];
  const refreshes: { readonly form: URLSearchParams; readonly url: string }[] = [];
  const revocations: { readonly form: URLSearchParams; readonly url: string }[] = [];
  const clock = { now: new Date("2026-08-11T19:00:00.000Z") };
  let randomSequence = 0;
  let tokenSequence = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    // The saved Home proves it still answers at its address before anything is sent to it.
    const proof = testHostIdentityProofAnswer(url, connection.authority, discoveryKeys);
    if (proof) return proof;
    const routed = options.route?.(url, init);
    if (routed) return routed;
    const form = new URLSearchParams(String(init?.body ?? ""));
    if (url.endsWith("/revoke")) {
      revocations.push({ form, url });
      await options.revokeGate;
      return new Response(null, { status: options.revokeFailure ? 500 : 200 });
    }
    if (form.get("grant_type") === "refresh_token") {
      refreshes.push({ form, url });
      // Like a real fetch, a stalled refresh still ends when its caller aborts it.
      await Promise.race([
        options.refreshGate,
        new Promise<never>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        ),
      ]);
      const answer = options.refreshStatuses?.shift();
      if (typeof answer === "object") return Response.json(answer.body, { status: answer.status });
      if (answer !== undefined && answer !== 200) {
        return Response.json(
          { error: answer === 400 ? "invalid_grant" : answer === 401 ? "invalid_client" : "busy" },
          { status: answer },
        );
      }
    } else {
      exchanges.push({ form, url });
      await options.exchangeGate;
    }
    tokenSequence += 1;
    const service = url.includes("/v1/auth/native/") ? "host" : "account";
    return Response.json({
      access_token: `${service}-access-${tokenSequence}-${"a".repeat(20)}`,
      expires_in: options.tokenLifetimeSeconds ?? 3_600,
      ...(service === "account"
        ? { id_token: accountIdToken(accountSubject.current, options.idTokenClaims ?? {}) }
        : {}),
      refresh_token: `${service}-refresh-${tokenSequence}-${"r".repeat(20)}`,
      ...(options.grantedScope === undefined ? {} : { scope: options.grantedScope }),
      token_type: "Bearer",
    });
  };
  const memoryStore = new MemoryProtectedAuthStore({
    ...(options.storage === undefined ? {} : { availability: options.storage }),
    ...(options.writeFailure === undefined ? {} : { writeFailure: options.writeFailure }),
  });
  const hostWrites: string[] = [];
  const store: ProtectedAuthStore = {
    assertAvailable: () => memoryStore.assertAvailable(),
    clearAccount: () => memoryStore.clearAccount(),
    setHostSignOutSuppression: (deploymentId, suppressed) =>
      memoryStore.setHostSignOutSuppression(deploymentId, suppressed),
    clearHost: (deploymentId) => memoryStore.clearHost(deploymentId),
    clearHosts: (deploymentIds) => memoryStore.clearHosts(deploymentIds),
    load: () => memoryStore.load(),
    setAccount: (credential) => memoryStore.setAccount(credential),
    setHost: async (credential) => {
      hostWrites.push(credential.deploymentId);
      await options.setHostGate;
      return memoryStore.setHost(credential);
    },
  };
  const accountSessions = {
    removeAllAccountIdentities: vi.fn(async () => undefined),
    removeOtherAccountIdentities: vi.fn(
      async (_source: AccountDeploymentConnectionSource) => undefined,
    ),
  };
  const launch = () =>
    new NativeOAuthManager({
      ...(options.beforeAccountIdentityChange
        ? { beforeAccountIdentityChange: options.beforeAccountIdentityChange }
        : {}),
      ...(options.beforeHostChange ? { beforeHostChange: options.beforeHostChange } : {}),
      accountOrigin:
        options.accountOrigin === undefined
          ? "https://accounts.opensteer.test"
          : options.accountOrigin,
      accountSessions,
      catalog,
      fetch: options.fetch ?? fetch,
      ...(options.networkTimeoutMs === undefined
        ? {}
        : { networkTimeoutMs: options.networkTimeoutMs }),
      now: () => clock.now,
      oauth: {
        accountCallback: "com.opensteer.opensteer:/oauth/account-callback",
        application: "desktop" as const,
        clientId: "opensteer-desktop",
        hostCallback: "com.opensteer.opensteer:/oauth/host-callback",
      },
      openExternal: async (url) => {
        opened.push(url);
        await options.openExternal?.();
      },
      randomBytes: (size) => new Uint8Array(size).fill(size === 32 ? ++randomSequence : 2),
      store,
    });
  const manager = launch();
  return {
    accountSubject,
    accountSessions,
    catalog,
    clock,
    connection,
    exchanges,
    hostWrites,
    manager,
    opened,
    refreshes,
    /** The app opened again over what the last one saved. */
    relaunch: launch,
    revocations,
    async signInAccount() {
      await manager.beginAccountSignIn();
      const authorize = new URL(opened.at(-1)!);
      await manager.handleCallback(
        callbackUrl("account", authorize.searchParams.get("state")!, "account-code"),
      );
    },
    store,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

const discoveryKeys = testHostAuthorityKeys();

function signDiscovery(document: HostDiscoveryDocument): HostDiscoveryEnvelope {
  return signTestDiscoveryEnvelope(document, discoveryKeys);
}

function deploymentConnection(
  kind: "personal",
  capabilities: readonly string[] = [],
  origin = "https://host.opensteer.test",
): DeploymentConnection {
  const deploymentId = createId("deployment");
  return DeploymentConnectionSchema.parse({
    capabilities,
    authority: signDiscovery({
      canonicalOrigin: origin,
      deploymentId,
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: {
        kind: "personal" as const,
      },
    }),
    bootstrapMethods: ["password"],
    createdAt: "2026-08-11T18:00:00.000Z",
    endpoints: [
      {
        kind: "canonical",
        origin,
        verifiedAt: "2026-08-11T18:00:00.000Z",
      },
    ],
    kind,
    lastUsedAt: "2026-08-11T18:00:00.000Z",
    name: "Home Host",
    reachability: "canonical",
    source: { kind: "manual" },
    updatedAt: "2026-08-11T18:00:00.000Z",
  });
}

function catalogFor(connection: DeploymentConnection): DeploymentCatalog {
  return {
    deployments: [connection],
    revision: 1,
    schemaVersion: DeploymentCatalogSchema.shape.schemaVersion.value,
    selectedDeploymentId: connection.authority.document.deploymentId,
    updatedAt: "2026-08-11T18:00:00.000Z",
  };
}

function accountIdToken(
  subject: string,
  claims: {
    readonly authTime?: string;
    readonly expiresAt?: string;
  } = {},
): string {
  const header = base64UrlJson({ alg: "EdDSA", typ: "JWT" });
  const payload = base64UrlJson({
    aud: "opensteer-desktop",
    auth_time: epochSeconds(claims.authTime ?? "2026-08-11T19:00:00.000Z"),
    email: "alex@opensteer.test",
    exp: epochSeconds(claims.expiresAt ?? "2026-08-11T20:00:00.000Z"),
    iss: "https://accounts.opensteer.test",
    sub: subject,
  });
  return `${header}.${payload}.${"s".repeat(86)}`;
}

function base64UrlJson(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function epochSeconds(value: string): number {
  return Math.floor(Date.parse(value) / 1_000);
}

function callbackUrl(kind: "account" | "host", state: string, code: string): string {
  const url = new URL(`com.opensteer.opensteer:/oauth/${kind}-callback`);
  url.searchParams.set("code", code);
  url.searchParams.set(
    "iss",
    kind === "account" ? "https://accounts.opensteer.test" : "https://host.opensteer.test",
  );
  url.searchParams.set("state", state);
  return url.toString();
}
