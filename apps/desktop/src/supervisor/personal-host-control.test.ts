import { createId } from "@opensteer/core";
import { companyGateReason, hostApi } from "@opensteer/protocol";
import { hostKeyFingerprint, apiVersionHeaders } from "@opensteer/deployment-authority";
import {
  AccountLinkGenerationSchema,
  PersonalHostAccountLinkChallengeIdSchema,
  ConnectOperationIdSchema,
} from "@opensteer/control-plane-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonalDeploymentManifest } from "../secrets/personal-deployment-store.js";
import {
  NativePersonalHostControl,
  NativePersonalRemoteHostControl,
  PersonalHostRefusalError,
} from "./personal-host-control.js";
import type { PersonalHostRuntimeRecord } from "./personal-host-runtime.js";
import { testPersonalHostRuntime } from "./personal-host-runtime-test-support.js";

const hostOrigin = "http://127.0.0.1:4310";
/** The typed client's GET spelling: the member is the route, the empty payload the query. */
const shellUrl = `${hostOrigin}/v1/rpc/personal.shell.get?input=${encodeURIComponent(
  JSON.stringify(hostApi["personal.shell.get"].payload.parse({})),
)}`;

describe("NativePersonalHostControl bootstrap", () => {
  it("claims on first boot and returns enrollment before reading agent home readiness", async () => {
    const requests: Array<{ readonly credentials: RequestCredentials; readonly request: Request }> =
      [];
    let localBootstrapReads = 0;
    const fetch = vi.fn(
      async (_deploymentId: string, input: URL | RequestInfo, init: RequestInit) => {
        const request = new Request(input, init);
        requests.push({ credentials: init.credentials ?? "same-origin", request });
        if (request.url.endsWith("/v1/rpc/auth.setup.claim")) {
          return ownerClaimRpcData();
        }
        if (request.url.endsWith("/v1/local-bootstrap")) {
          localBootstrapReads += 1;
          return json({
            runnerEnrollmentToken: "runner-enrollment-token-12345",
            setupUrl:
              localBootstrapReads === 1 ? `${hostOrigin}/setup#token=${"a".repeat(43)}` : null,
          });
        }
        return new Response(null, { status: 404 });
      },
    );
    const control = new NativePersonalHostControl({ fetch, requestTimeoutMs: 1_000 });
    const token = "a".repeat(43);
    await expect(
      control.bootstrap(hostOrigin, manifest(), token, new AbortController().signal),
    ).resolves.toEqual({ runnerEnrollmentToken: "runner-enrollment-token-12345" });

    expect(requests.map(({ request }) => `${request.method} ${request.url}`)).toEqual([
      `GET ${hostOrigin}/v1/local-bootstrap`,
      `POST ${hostOrigin}/v1/rpc/auth.setup.claim`,
      `GET ${hostOrigin}/v1/local-bootstrap`,
    ]);
    expect(requests[0]?.request.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(requests[2]?.request.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(requests[1]?.request.headers.get("content-type")).toBe("application/json");
    expect(requests[1]?.request.headers.get("origin")).toBe(hostOrigin);
    await expect(requests[1]?.request.json()).resolves.toEqual({
      kind: "local-machine-owner",
      token,
    });
    expect(requests[0]?.credentials).toBe("omit");
    expect(requests.slice(1).every(({ credentials }) => credentials === "include")).toBe(true);
    for (const { request } of requests)
      expect(Object.fromEntries(request.headers)).toMatchObject(apiVersionHeaders());
  });

  it("re-establishes the desktop's owner session on restart", async () => {
    const requests: Request[] = [];
    const token = "a".repeat(43);
    const control = new NativePersonalHostControl({
      fetch: async (_deploymentId, input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        if (request.url.endsWith("/v1/rpc/auth.setup.claim")) {
          return ownerClaimRpcData();
        }
        if (request.url.endsWith("/v1/local-bootstrap")) {
          return json({
            runnerEnrollmentToken: "runner-enrollment-token-12345",
            setupUrl: null,
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    await expect(
      control.bootstrap(hostOrigin, manifest(), token, new AbortController().signal),
    ).resolves.toEqual({ runnerEnrollmentToken: "runner-enrollment-token-12345" });
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET ${hostOrigin}/v1/local-bootstrap`,
      `POST ${hostOrigin}/v1/rpc/auth.setup.claim`,
      `GET ${hostOrigin}/v1/local-bootstrap`,
    ]);
    await expect(requests[1]?.json()).resolves.toEqual({
      kind: "local-machine-owner",
      token,
    });
    expect(requests[1]?.headers.get("origin")).toBe(hostOrigin);
    expect(requests.map((request) => request.credentials)).toEqual(["omit", "include", "include"]);
    expect(
      requests
        .filter((request) => request.url.endsWith("/v1/local-bootstrap"))
        .every((request) => request.headers.get("authorization") === `Bearer ${token}`),
    ).toBe(true);
  });

  it("verifies the Personal agent home only when the supervisor asks after Runner attachment", async () => {
    const requests: Request[] = [];
    const deployment = manifest();
    const control = new NativePersonalHostControl({
      fetch: async (_deploymentId, input, init) => {
        requests.push(new Request(input, init));
        return shellData();
      },
    });

    await expect(
      control.ensureAgentHome(hostOrigin, deployment.deploymentId, new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(requests.map(({ url }) => url)).toEqual([shellUrl]);
  });

  it("starts a Home that waits for its company, and no other that refuses", async () => {
    const start = (reason: string) =>
      new NativePersonalHostControl({
        fetch: async () =>
          json(
            { ok: false, error: { code: "conflict", message: "Join.", reason, retryable: false } },
            409,
          ),
      }).ensureAgentHome(hostOrigin, manifest().deploymentId, new AbortController().signal);

    await expect(start(companyGateReason)).resolves.toBeUndefined();
    await expect(start("something-else")).rejects.toThrow("refused the setup read");
  });

  describe("on a busy computer", () => {
    // The clock runs on by itself; a test that needs hours of it moves it.
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const token = "a".repeat(43);
    const answers = (request: Request): Response => {
      if (request.url.endsWith("/v1/rpc/auth.setup.claim")) return ownerClaimRpcData();
      if (request.url.endsWith("/v1/local-bootstrap"))
        return json({ runnerEnrollmentToken: "runner-enrollment-token-12345", setupUrl: null });
      return shellData();
    };

    /** A Host that takes `tookMs` over every answer, and gives none to a question given up before. */
    function slowHost(tookMs: number, claimMs = tookMs) {
      const asked: string[] = [];
      const fetch = (_deploymentId: string, input: URL | RequestInfo, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const request = new Request(input, init);
          asked.push(new URL(request.url).pathname);
          const timer = setTimeout(
            () => resolve(answers(request)),
            request.url.endsWith("/v1/rpc/auth.setup.claim") ? claimMs : tookMs,
          );
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          });
        });
      return { asked, fetch };
    }

    it("waits for a Host that takes longer than two seconds over each answer", async () => {
      const deployment = manifest();
      const host = slowHost(5_000);
      const control = new NativePersonalHostControl({ fetch: host.fetch });
      const { signal } = new AbortController();

      const claims = () => host.asked.filter((path) => path.endsWith("auth.setup.claim")).length;
      for (const ownerInitialized of [false, true]) {
        const before = claims();
        const bootstrap = expect(
          control.bootstrap(hostOrigin, { ...deployment, ownerInitialized }, token, signal),
        ).resolves.toEqual({ runnerEnrollmentToken: "runner-enrollment-token-12345" });
        await vi.advanceTimersByTimeAsync(60_000);
        await bootstrap;
        // The claim that makes the owner is never put twice: the Host refuses the second for good.
        expect(claims() - before).toBe(ownerInitialized ? 3 : 1);
      }

      const home = expect(
        control.ensureAgentHome(hostOrigin, deployment.deploymentId, signal),
      ).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(20_000);
      await home;
      // Asked again with twice the time after 2 s and 4 s, not over and over.
      expect(host.asked.filter((path) => path.endsWith("personal.shell.get"))).toHaveLength(3);
    });

    it("waits for the claim that makes the owner for as long as the start does, and puts it once", async () => {
      const deployment = { ...manifest(), ownerInitialized: false };
      const host = slowHost(10, 240_000);
      const control = new NativePersonalHostControl({ fetch: host.fetch });
      const claims = () => host.asked.filter((path) => path.endsWith("auth.setup.claim")).length;

      const claimed = expect(
        control.bootstrap(hostOrigin, deployment, token, new AbortController().signal),
      ).resolves.toEqual({ runnerEnrollmentToken: "runner-enrollment-token-12345" });
      await vi.advanceTimersByTimeAsync(241_000);
      await claimed;
      expect(claims()).toBe(1);

      const start = new AbortController();
      const ended = expect(
        control.bootstrap(hostOrigin, deployment, token, start.signal),
      ).rejects.toThrow("The start ended.");
      await vi.advanceTimersByTimeAsync(100_000);
      start.abort(new Error("The start ended."));
      await ended;
      expect(claims()).toBe(2);
    });

    it("asks a starting Host again when a connection to it broke, and no other failure", async () => {
      const deployment = manifest();
      const seen: string[] = [];
      let refusal: Response | undefined;
      const control = new NativePersonalHostControl({
        fetch: async (_deploymentId, input, init) => {
          const request = new Request(input, init);
          const route = `${request.method} ${new URL(request.url).pathname}`;
          seen.push(route);
          // Each question's first connection breaks, as when the network changes under it.
          if (seen.filter((entry) => entry === route).length % 2 === 1)
            throw new TypeError("net::ERR_NETWORK_CHANGED");
          return refusal ?? answers(request);
        },
        pollIntervalMs: 1,
      });
      const { signal } = new AbortController();
      const returning = { ...deployment, ownerInitialized: true };

      await expect(control.bootstrap(hostOrigin, returning, token, signal)).resolves.toEqual({
        runnerEnrollmentToken: "runner-enrollment-token-12345",
      });
      await expect(
        control.ensureAgentHome(hostOrigin, deployment.deploymentId, signal),
      ).resolves.toBeUndefined();

      seen.length = 0;
      refusal = json(
        { error: { code: "forbidden", message: "No.", retryable: false }, ok: false },
        403,
      );
      await expect(
        control.ensureAgentHome(hostOrigin, deployment.deploymentId, signal),
      ).rejects.toMatchObject({ code: "forbidden", name: "PersonalHostBootstrapRefusedError" });
      expect(seen).toHaveLength(2);
    });

    it("ends the wait with the start it belongs to", async () => {
      const deployment = manifest();
      const host = slowHost(600_000);
      const control = new NativePersonalHostControl({ fetch: host.fetch });
      const start = new AbortController();
      const ended = expect(
        control.ensureAgentHome(hostOrigin, deployment.deploymentId, start.signal),
      ).rejects.toThrow("The start ended.");
      await vi.advanceTimersByTimeAsync(10_000);
      start.abort(new Error("The start ended."));
      await ended;
      const asked = host.asked.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(host.asked).toHaveLength(asked);
    });
  });

  it("recovers a cleared owner session with one typed claim request", async () => {
    const requests: Request[] = [];
    const token = "a".repeat(43);
    const control = new NativePersonalHostControl({
      fetch: async (_deploymentId, input, init) => {
        requests.push(new Request(input, init));
        return ownerClaimRpcData();
      },
    });

    await expect(
      control.claimOwner(hostOrigin, manifest(), token, new AbortController().signal),
    ).resolves.toMatch(/^ses_/u);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${hostOrigin}/v1/rpc/auth.setup.claim`);
    expect(requests[0]?.headers.get("origin")).toBe(hostOrigin);
    await expect(requests[0]?.json()).resolves.toEqual({ kind: "local-machine-owner", token });
    // After the person signed in to their account again, the claim says so, and nothing else.
    await control.claimOwner(hostOrigin, manifest(), token, new AbortController().signal, {
      present: true,
    });
    await expect(requests[1]?.json()).resolves.toEqual({
      kind: "local-machine-owner",
      token,
      present: true,
    });
  });

  it("names the rejected session instead of hanging when the Host refuses bootstrap", async () => {
    const deployment = manifest();
    let requests = 0;
    const control = new NativePersonalHostControl({
      fetch: async () => {
        requests += 1;
        return rpcError({ code: "unauthorized", message: "Authentication required" }, 401);
      },
      pollIntervalMs: 1,
      requestTimeoutMs: 1_000,
    });

    await expect(
      control.waitForRunner(
        hostOrigin,
        deployment.deploymentId,
        deployment.environmentId,
        deployment.runnerId,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: "unauthorized",
      name: "PersonalHostBootstrapRefusedError",
    });
    // A settled refusal ends the wait on the first answer, never on a deadline.
    expect(requests).toBe(1);
  });

  it("checks plugin Stop proof once per call, rejecting stale proof and permanent refusals", async () => {
    const deployment = manifest();
    const stoppedSince = "2026-11-20T09:00:00.000Z";
    const responses = [
      json({ ok: true, data: { ready: true } }),
      json({
        ok: true,
        data: { ready: true, pluginAgentWorkStoppedSince: "2026-11-20T08:00:00.000Z" },
      }),
      json({ ok: true, data: { ready: true, pluginAgentWorkStoppedSince: stoppedSince } }),
      rpcError({ code: "unauthorized", message: "Sign in required" }, 401),
    ];
    let index = 0;
    const control = new NativePersonalHostControl({
      fetch: async () => responses[index++]!,
      pollIntervalMs: 1,
    });
    const check = () =>
      control.checkPluginAgentWorkStopped(
        hostOrigin,
        deployment.deploymentId,
        deployment.environmentId,
        deployment.runnerId,
        stoppedSince,
        new AbortController().signal,
      );
    await expect(check()).resolves.toBe(false);
    await expect(check()).resolves.toBe(false);
    await expect(check()).resolves.toBe(true);
    await expect(check()).rejects.toMatchObject({
      code: "unauthorized",
      name: "PersonalHostBootstrapRefusedError",
    });
  });

  it("keeps polling while a starting Host answers with a retryable fault", async () => {
    const deployment = manifest();
    let requests = 0;
    const control = new NativePersonalHostControl({
      fetch: async () => {
        requests += 1;
        if (requests === 1) {
          return rpcError({ code: "internal", message: "Host is starting" }, 500);
        }
        return readiness(true);
      },
      pollIntervalMs: 1,
      requestTimeoutMs: 1_000,
    });

    await expect(
      control.waitForRunner(
        hostOrigin,
        deployment.deploymentId,
        deployment.environmentId,
        deployment.runnerId,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(requests).toBe(2);
  });

  it("waits through a fresh Home that has not heard its Agent home yet, and says so", async () => {
    const deployment = manifest();
    const answers = [
      () =>
        json({
          data: hostApi["personal.readiness.get"].success.parse({
            ready: false,
            pending: "agent-home",
          }),
          ok: true,
        }),
      // The owner check's own answer for a Home without Personal settings: not ready, retryable.
      () =>
        json(
          {
            error: {
              code: "conflict",
              message: "The hosting computer is not ready.",
              retryable: true,
            },
            ok: false,
          },
          409,
        ),
      () => readiness(true),
    ];
    const pending: ("agent-home" | undefined)[] = [];
    const control = new NativePersonalHostControl({
      fetch: async () => answers.shift()!(),
      pollIntervalMs: 1,
      requestTimeoutMs: 1_000,
    });

    await expect(
      control.waitForRunner(
        hostOrigin,
        deployment.deploymentId,
        deployment.environmentId,
        deployment.runnerId,
        new AbortController().signal,
        (value) => pending.push(value),
      ),
    ).resolves.toBeUndefined();
    expect(answers).toEqual([]);
    expect(pending).toEqual(["agent-home", undefined]);
  });

  it.each([
    ["unreadable", () => json({ data: {}, ok: true }), "incompatible"],
    ["oversized", () => new Response("x".repeat(17 * 1_024 * 1_024)), "internal"],
  ] as const)(
    "waits out a bare server fault but stops at a bootstrap it cannot read: %s",
    async (_kind, settled, code) => {
      const deployment = manifest();
      let requests = 0;
      const control = new NativePersonalHostControl({
        fetch: async () => {
          requests += 1;
          return requests === 1 ? new Response("Bad gateway", { status: 502 }) : settled();
        },
        pollIntervalMs: 1,
        requestTimeoutMs: 5_000,
      });

      await expect(
        control.waitForRunner(
          hostOrigin,
          deployment.deploymentId,
          deployment.environmentId,
          deployment.runnerId,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code, name: "PersonalHostBootstrapRefusedError" });
      expect(requests).toBe(2);
    },
  );

  it("refuses a malformed claim capability and a Host that remains unclaimed", async () => {
    let localBootstrapReads = 0;
    const control = new NativePersonalHostControl({
      fetch: async (_deploymentId, input) => {
        const request = new Request(input);
        if (request.url.endsWith("/v1/rpc/auth.setup.claim")) return ownerClaimRpcData();
        localBootstrapReads += 1;
        return json({
          runnerEnrollmentToken: "runner-enrollment-token-12345",
          setupUrl: `${hostOrigin}/setup#token=${"a".repeat(43)}`,
        });
      },
    });
    await expect(
      control.bootstrap(
        "http://127.0.0.1:4310",
        manifest(),
        "too-short",
        new AbortController().signal,
      ),
    ).rejects.toThrow(/claim capability/u);
    await expect(
      control.bootstrap(
        "http://127.0.0.1:4310",
        manifest(),
        "a".repeat(43),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/passwordless local owner/u);
    expect(localBootstrapReads).toBe(2);
  });

  it("waits for the exact persisted Runner instead of a stale environment attachment", async () => {
    const deployment = manifest();
    let requests = 0;
    const control = new NativePersonalHostControl({
      fetch: async (_deploymentId, input) => {
        requests += 1;
        const url = new URL(new Request(input).url);
        expect(url.pathname).toBe("/v1/rpc/personal.readiness.get");
        const query = hostApi["personal.readiness.get"].payload.parse(
          JSON.parse(url.searchParams.get("input")!),
        );
        expect(query).toEqual({
          kind: "runner",
          environmentId: deployment.environmentId,
          runnerId: deployment.runnerId,
        });
        const attached = requests === 1 ? createId("runner") : deployment.runnerId;
        return readiness(query.kind === "runner" && query.runnerId === attached);
      },
      pollIntervalMs: 1,
      requestTimeoutMs: 1_000,
    });

    await expect(
      control.waitForRunner(
        hostOrigin,
        deployment.deploymentId,
        deployment.environmentId,
        deployment.runnerId,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(requests).toBe(2);
  });

  it("polls until this deployment's own Runner advertises the Browser placement", async () => {
    let requests = 0;
    const deployment = manifest();
    const control = new NativePersonalHostControl({
      fetch: async (_deploymentId, input) => {
        requests += 1;
        const url = new URL(new Request(input).url);
        expect(url.pathname).toBe("/v1/rpc/personal.readiness.get");
        const query = hostApi["personal.readiness.get"].payload.parse(
          JSON.parse(url.searchParams.get("input")!),
        );
        expect(query).toEqual({
          kind: "browser-placement",
          environmentId: deployment.environmentId,
          runtimeId: "desktop-browser",
        });
        const attached = requests === 1 ? createId("environment") : deployment.environmentId;
        return readiness(query.environmentId === attached);
      },
      pollIntervalMs: 1,
      requestTimeoutMs: 1_000,
    });

    await expect(
      control.waitForBrowserPlacement(
        hostOrigin,
        deployment.deploymentId,
        deployment.environmentId,
        "desktop-browser",
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(requests).toBe(2);
  });

  it("aborts Browser placement polling without another request", async () => {
    const abort = new AbortController();
    let requests = 0;
    const control = new NativePersonalHostControl({
      fetch: async () => {
        requests += 1;
        abort.abort(new Error("Personal setup cancelled"));
        return shellData();
      },
      pollIntervalMs: 1,
    });

    const deployment = manifest();
    await expect(
      control.waitForBrowserPlacement(
        hostOrigin,
        deployment.deploymentId,
        deployment.environmentId,
        "desktop-browser",
        abort.signal,
      ),
    ).rejects.toThrow("Personal setup cancelled");
    expect(requests).toBe(1);
  });

  it("calls the messaging service ready only once it says its Host connection authenticated", async () => {
    const messagingOrigin = "http://127.0.0.1:5410";
    const requests: Request[] = [];
    const answers = [
      new Response(null, { status: 503 }),
      json({ hostAuthenticated: false, ok: false }, 503),
      json({ hostAuthenticated: false, ok: false }),
      json({ hostAuthenticated: true, ok: true }),
    ];
    const control = new NativePersonalHostControl({
      fetch: async (_deploymentId, input, init) => {
        requests.push(new Request(input, init));
        return answers.shift() ?? json({ hostAuthenticated: true, ok: true });
      },
      pollIntervalMs: 1,
    });

    await expect(
      control.waitForMessaging(
        messagingOrigin,
        manifest().deploymentId,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    // A 200 that says the Host is not authenticated is still not readiness.
    expect(requests).toHaveLength(4);
    expect(requests.map(({ url }) => url)).toEqual(
      Array.from({ length: 4 }, () => `${messagingOrigin}/readyz`),
    );
    expect(requests[0]?.credentials).toBe("omit");
  });

  it("ends the messaging readiness poll when startup is cancelled", async () => {
    const abort = new AbortController();
    let requests = 0;
    const control = new NativePersonalHostControl({
      fetch: async () => {
        requests += 1;
        abort.abort(new Error("Personal setup cancelled"));
        return json({ hostAuthenticated: false, ok: false }, 503);
      },
      pollIntervalMs: 1,
    });

    await expect(
      control.waitForMessaging("http://127.0.0.1:5410", manifest().deploymentId, abort.signal),
    ).rejects.toThrow("Personal setup cancelled");
    expect(requests).toBe(1);
  });
});

describe("NativePersonalRemoteHostControl Account-link failures", () => {
  const runtime = testPersonalHostRuntime({
    discovery: {
      canonicalOrigin: "http://127.0.0.1:4310",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: {
        kind: "personal" as const,
      },
    },
    localOrigin: "http://127.0.0.1:4310",
    observedAt: "2026-08-20T12:00:00.000Z",
    ownership: "desktop-personal-host-supervisor",
    schemaVersion: 1,
    state: "ready",
    verification: "signed-loopback-discovery",
  });
  const consumeInput = {
    challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
    schemaVersion: 2,
    resultExpiresAt: new Date().toISOString(),
    sealedCompletion: {
      version: 1,
      ciphertext: "abc",
      ephemeralPublicKey: "k".repeat(43),
      nonce: "n".repeat(16),
      tag: "t".repeat(22),
    },
    linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
  } as const;
  const control = (body: unknown, status: number) =>
    new NativePersonalRemoteHostControl({
      fetch: async () => json(body, status),
      runtime: { current: async () => runtime },
    });
  const refusal = (reason: string, status: number) =>
    control({ error: { code: "conflict", message: "reworded prose", reason } }, status);

  it("obtains tunnel credentials only through the supervisor capability without session cookies", async () => {
    const capability = "Bearer local-process-capability";
    const credential = {
      canonicalOrigin: runtime.discovery.canonicalOrigin,
      deploymentId: runtime.discovery.deploymentId,
      connectorCredentialGeneration: 1,
      hostInstanceId: runtime.discovery.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(runtime.discoveryEnvelope.publicKey.spki),
      routeOrigin: "https://personal.connect.opensteer.test",
      tunnelToken: "tunnel-token".padEnd(43, "x"),
    };
    const requests: Request[] = [];
    const host = new NativePersonalRemoteHostControl({
      executorAuthorization: () => capability,
      runtime: { current: async () => runtime },
      fetch: async (_deploymentId, input, init) => {
        requests.push(new Request(input, init));
        return json(credential);
      },
    });
    for (const rotate of [false, true]) {
      await expect(
        host.connectCredential(
          runtime,
          {
            hostInstanceId: runtime.discovery.hostInstanceId,
            operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
            ...(rotate ? {} : { localOrigin: runtime.localOrigin }),
          },
          rotate,
        ),
      ).resolves.toEqual(credential);
    }
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/v1/personal-remote-access/executor/connect-provision",
      "/v1/personal-remote-access/executor/connect-rotate",
    ]);
    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe(capability);
      expect(request.credentials).toBe("omit");
      expect(Object.fromEntries(request.headers)).toMatchObject(apiVersionHeaders());
    }
  });

  it("sends main-computer lease release and renew requests with the supervisor capability", async () => {
    const capability = `Bearer ${"c".repeat(43)}`;
    const requests: Request[] = [];
    const host = new NativePersonalRemoteHostControl({
      executorAuthorization: () => capability,
      runtime: { current: async () => runtime },
      fetch: async (_deploymentId, input, init) => {
        requests.push(new Request(input, init));
        return new Response(null, { status: 204 });
      },
    });
    await host.releaseMainComputerLease(runtime, { timeoutMs: 3_000 });
    await host.renewMainComputerLease(runtime, { timeoutMs: 3_000 });
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        "DELETE /v1/personal-remote-access/executor/main-computer-lease",
        "POST /v1/personal-remote-access/executor/main-computer-lease/renew",
      ],
    );
    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe(capability);
      expect(request.credentials).toBe("omit");
    }
  });

  // Failure mode: Opensteer came back to this Mac at the same address, with the same sign-in. What
  // was still under way for the one before changed the new one.
  it("sends nothing to a Home that took the place of the one it is for", async () => {
    const discovery = { ...runtime.discovery, hostInstanceId: createId("hostInstance") };
    let running: PersonalHostRuntimeRecord | null = testPersonalHostRuntime({
      ...runtime,
      discovery,
    });
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const host = new NativePersonalRemoteHostControl({
      fetch,
      runtime: { current: async () => running },
    });
    await expect(host.removeAccountLinkForUnlink(runtime)).rejects.toMatchObject({
      code: "personal_host_authority_fenced",
    });
    running = null;
    await expect(host.removeAccountLinkForUnlink(runtime)).rejects.toThrow("isn’t running");
    expect(fetch).not.toHaveBeenCalled();
    // The same Home, started again.
    running = { ...runtime, observedAt: new Date().toISOString() };
    await host.removeAccountLinkForUnlink(runtime);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("maps a rejected grant to the refreshable recovery and nothing else to it", async () => {
    await expect(
      refusal("personal-account-link-grant-expired", 403).consumeAccountLink(runtime, consumeInput),
    ).rejects.toMatchObject({ code: "personal-account-link-completion-grant-rejected" });
  });

  it.each([
    "personal-account-link-reservation-expired",
    "personal-account-link-cancelled",
  ] as const)("surfaces %s as the lost-reservation error on consume and resume", async (reason) => {
    await expect(
      refusal(reason, 409).consumeAccountLink(runtime, consumeInput),
    ).rejects.toMatchObject({ code: reason, name: "PersonalAccountLinkReservationLostError" });
    const resumed = refusal(reason, 409).resumeAccountLink(runtime);
    await expect(resumed).rejects.toMatchObject({
      code: reason,
      message: expect.stringMatching(/^Adding this Mac to your account /u),
    });
    // The link coordinator starts afresh on its own, so the sentence names nothing to do.
    await expect(resumed).rejects.not.toMatchObject({
      message: expect.stringMatching(/Remove|remove/u),
    });
  });

  it("passes on the Host's own refusal and keeps an internal fault's message out", async () => {
    await expect(
      control({ error: { code: "conflict", message: "Already linked." } }, 409).consumeAccountLink(
        runtime,
        consumeInput,
      ),
    ).rejects.toThrow(new PersonalHostRefusalError("Already linked.", 409));
    const internal = control({ error: { code: "internal", message: "boom" } }, 500)
      .consumeAccountLink(runtime, consumeInput)
      .catch((error: unknown) => error);
    await expect(internal).resolves.not.toBeInstanceOf(PersonalHostRefusalError);
    await expect(internal).resolves.toMatchObject({ message: "Account-link completion failed." });
  });

  it.each([
    [
      "a validator's report",
      {
        code: "bad_request",
        reason: "invalid-request",
        message: "Request is invalid: expected string at input.grant",
      },
      400,
    ],
    [
      "a code that is not a refusal written for a person",
      { code: "harness_error", message: "spawn ENOENT /usr/local/bin/codex" },
      409,
    ],
  ])("never passes on %s as the Home's words", async (_what, error, status) => {
    const failed = control({ error }, status)
      .consumeAccountLink(runtime, consumeInput)
      .catch((reason: unknown) => reason);
    await expect(failed).resolves.not.toBeInstanceOf(PersonalHostRefusalError);
    await expect(failed).resolves.toMatchObject({ message: "Account-link completion failed." });
  });
});

function json(value: unknown, status = 200): Response {
  return Response.json(value, { headers: { "content-type": "application/json" }, status });
}

function readiness(ready: boolean): Response {
  return json({ data: hostApi["personal.readiness.get"].success.parse({ ready }), ok: true });
}

function shellData(): Response {
  const session = authenticatedSession();
  return json({
    ok: true,
    data: hostApi["personal.shell.get"].success.parse({
      deploymentId: createId("deployment"),
      viewerId: session.user.id,
      epoch: crypto.randomUUID(),
      session: {
        sessionId: session.id,
        user: session.user,
        sessionSurface: "canonical",
        can: {
          createTasks: true,
          useVoice: true,
          manageComputers: true,
          managePrivateResources: true,
        },
      },
      tasks: [],
      attention: [],
      attentionHasMore: false,
      visits: [],
      activeTaskIds: [],
      activeNextBefore: null,
      recentTaskIds: [],
      nextBefore: null,
      taskCounts: { active: 0, open: 0 },
      counts: {
        pendingRequestCount: 0,
        pendingRequestsRevision: "0",
        needsYouCount: 0,
        unreadTaskCount: 0,
      },
    }),
  });
}

function ownerClaimRpcData(): Response {
  return json({
    data: hostApi["auth.setup.claim"].success.parse({ session: authenticatedSession() }),
    ok: true,
  });
}

function rpcError(error: { readonly code: string; readonly message: string }, status: number) {
  return json({ error: { ...error, retryable: status >= 500 }, ok: false }, status);
}

function authenticatedSession() {
  return {
    absoluteExpiresAt: "2026-08-13T12:00:00.000Z",
    createdAt: "2026-08-12T12:00:00.000Z",
    expiresAt: "2026-08-12T13:00:00.000Z",
    id: createId("authSession"),
    user: {
      disabledAt: null,
      displayName: "You",
      email: "owner@personal.opensteer.local",
      emailVerified: true,
      id: createId("user"),
      image: null,
      instanceRole: "administrator",
    },
  };
}

function manifest(): PersonalDeploymentManifest {
  return {
    createdAt: "2026-08-12T12:00:00.000Z",
    databaseInitialized: true,
    deploymentId: createId("deployment"),
    environmentId: createId("environment"),
    hostInstanceId: createId("hostInstance"),
    hostKeyFingerprint: `sha256:${"a".repeat(43)}`,
    hostPort: 4310,
    name: "This computer",
    ownerInitialized: true,
    postgresPort: 5432,
    release: {
      architecture: "arm64",
      hostVersion: "1.2.3",
      manifestSha256: "a".repeat(64),
      operatingSystem: "darwin",
      postgresMajor: 17,
      postgresVersion: "17.4.0",
      runnerVersion: "2.3.4",
    },
    revision: 3,
    runnerId: createId("runner"),
    schemaVersion: 3,
    setupIntentId: "019ff6c2-309a-7380-9093-e126eb2bda4b",
    updatedAt: "2026-08-12T12:00:00.000Z",
  };
}
