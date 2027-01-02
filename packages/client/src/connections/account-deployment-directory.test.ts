import {
  AccountDeploymentDirectoryEntrySchema,
  ControlPlaneAccountIdSchema,
  maximumAccountDeployments,
  type AccountDeploymentDirectoryEntry,
  type PersonalHostAccessRouteEnvelope,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import {
  hostApiVersion,
  hostKeyFingerprint,
  type HostDiscoveryDocument,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import { describe, expect, it, vi } from "vitest";
import { AccountDeploymentDirectoryService } from "./account-deployment-directory.js";
import { HostAttachmentFence } from "./host-attachment-fence.js";
import { DeploymentCatalogStore } from "./deployment-catalog.js";
import {
  MemoryPrivateFilesystem,
  signTestDiscoveryEnvelope,
  signTestPersonalAccessRoute,
  testHostAuthorityKeys,
  testHostDescriptor,
} from "../test-support/index.js";

const deploymentId = createId("deployment");
const hostInstanceId = createId("hostInstance");
const canonicalOrigin = "https://d-11111111-1111-4111-8111-111111111111.opensteer.test";
const catalogPath = "/private/deployment-catalog.json";
const discoveryKeys = testHostAuthorityKeys();
const discoveryFingerprint = hostKeyFingerprint(discoveryKeys.spki);
const accountSubject = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
const accountSource = {
  issuer: "https://accounts.opensteer.test",
  kind: "account" as const,
  subject: accountSubject,
};

function accountAuthorization(
  header: string | null = "Bearer account",
  controller = new AbortController(),
) {
  return {
    accountAuthorizationLease: async () =>
      header === null
        ? null
        : {
            authorization: header,
            issuer: accountSource.issuer,
            signal: controller.signal,
            subject: accountSource.subject,
          },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
const discovery: HostDiscoveryDocument = {
  canonicalOrigin,
  deploymentId,
  hostInstanceId,
  hostKey: { algorithm: "Ed25519" },
  deploymentShape: {
    kind: "personal" as const,
  },
};
const personalDeploymentId = createId("deployment");
const personalHostInstanceId = createId("hostInstance");
const personalCanonicalOrigin = "http://127.0.0.1:4310";
const personalKeys = testHostAuthorityKeys();
const personalFingerprint = hostKeyFingerprint(personalKeys.spki);
const personalDiscovery: HostDiscoveryDocument = {
  canonicalOrigin: personalCanonicalOrigin,
  deploymentId: personalDeploymentId,
  hostInstanceId: personalHostInstanceId,
  hostKey: { algorithm: "Ed25519" },
  deploymentShape: {
    kind: "personal" as const,
  },
};
describe("AccountDeploymentDirectoryService", () => {
  it("learns which Homes may sleep from ordinary directory answers and forgets an absent hint", async () => {
    let advertised = true;
    const session = new AbortController();
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization("Bearer account", session),
      catalog: { reconcileAccountDeployments: vi.fn() },
      wakesHome: true,
      fetch: async (input) => {
        const url = String(input);
        expect(url).not.toContain("wakesHome");
        const r = json({ deployments: [] }, url);
        if (advertised) r.headers.set("x-opensteer-home-sleep", deploymentId);
        return r;
      },
    });
    expect(service.canWakeHome(deploymentId)).toBeUndefined();
    const changes = vi.fn();
    const unsubscribe = service.onHomeSleep(changes);
    await service.sync();
    expect(changes).toHaveBeenLastCalledWith([deploymentId]);
    expect(service.canWakeHome(deploymentId)).toBe(true);
    expect(service.canWakeHome("mac")).toBe(false);
    advertised = false;
    await service.sync();
    expect(service.canWakeHome(deploymentId)).toBe(false);
    expect(changes).toHaveBeenLastCalledWith([]);
    session.abort();
    expect(service.canWakeHome(deploymentId)).toBeUndefined();
    expect(changes).toHaveBeenLastCalledWith(undefined);
    unsubscribe();
  });
  it("uses Account metadata only as a hint and stores a separately verified Host", async () => {
    const reconcileAccountDeployments = vi.fn();
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      if (
        url ===
        "https://accounts.opensteer.test/v1/account/deployments?understands=canonical-personal&understands=one-opensteer"
      ) {
        expect(headers?.authorization).toBe("Bearer account");
        return json({ deployments: [directoryDeployment()] }, url);
      }
      expect(url).toBe(`${canonicalOrigin}/.well-known/opensteer`);
      expect(headers?.authorization).toBeUndefined();
      expect(init?.credentials).toBe("omit");
      return json(testHostDescriptor(signDiscovery(discovery), ["password"]), url);
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments },
      fetch,
    });

    await expect(service.sync()).resolves.toEqual({
      ownedDeploymentIds: [deploymentId],
      mainComputers: [
        {
          deploymentId,
          name: "Home",
          epoch: 1,
          activeHostInstanceId: hostInstanceId,
          mainComputer: null,
          kind: "server",
          leaseExpired: false,
          transfer: null,
        },
      ],
      syncedDeploymentIds: [deploymentId],
      unavailable: [],
      destination: expect.any(Object),
    });
    expect(reconcileAccountDeployments).toHaveBeenCalledWith({
      connections: [
        {
          authority: signDiscovery(discovery),
          bootstrapMethods: ["password"],
          capabilities: [],
          currentApiVersion: hostApiVersion,
          endpoints: [expect.objectContaining({ kind: "canonical", origin: canonicalOrigin })],
          kind: "personal",
          name: "Home",
          reachability: "canonical",
          source: accountSource,
        },
      ],
      directoryDeployments: [directoryDeployment()],
      source: accountSource,
    });
  });

  it("lists a ready Cloud Computer as a personal Home reached at its own address", async () => {
    const home: HostDiscoveryDocument = {
      ...discovery,
      deploymentShape: { kind: "personal" },
    };
    const entry = AccountDeploymentDirectoryEntrySchema.parse({
      ...directoryDeployment(),
      authorityEnvelope: signDiscovery(home),
      name: "Cloud Computer",
    });
    const reconcileAccountDeployments = vi.fn();
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments },
      fetch: vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        return url ===
          "https://accounts.opensteer.test/v1/account/deployments?understands=canonical-personal&understands=one-opensteer"
          ? json({ deployments: [entry] }, url)
          : json(testHostDescriptor(signDiscovery(home), ["oidc"]), url);
      }),
    });

    await expect(service.sync()).resolves.toMatchObject({ syncedDeploymentIds: [deploymentId] });
    expect(reconcileAccountDeployments).toHaveBeenCalledWith(
      expect.objectContaining({
        connections: [
          expect.objectContaining({
            bootstrapMethods: ["oidc"],
            endpoints: [expect.objectContaining({ kind: "canonical", origin: canonicalOrigin })],
            kind: "personal",
            name: "Cloud Computer",
            reachability: "canonical",
          }),
        ],
      }),
    );
  });

  it("says a Cloud Computer that doesn't answer isn't responding, never that it's asleep", async () => {
    const entry = AccountDeploymentDirectoryEntrySchema.parse({
      ...directoryDeployment(),
      mainComputer: {
        kind: "cloud-computer",
        lastSeenAt: "2026-08-11T19:00:00.000Z",
        name: "Cloud Computer",
      },
      name: "Cloud Computer",
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        return url.includes("/v1/account/deployments")
          ? json({ deployments: [entry] }, url)
          : new Response(null, { status: 503 });
      }),
    });

    await expect(service.sync()).resolves.toMatchObject({
      unavailable: [{ deploymentId, kind: "cloud", reason: "host-unavailable" }],
      destination: {
        kind: "cant-open",
        opensteer: { cantOpen: "not-responding", deploymentId, kind: "cloud" },
      },
    });
  });

  it("tells a stopped or still-preparing Cloud Computer from one that doesn't answer, from the same answer", async () => {
    const entry = AccountDeploymentDirectoryEntrySchema.parse({
      ...directoryDeployment(),
      mainComputer: {
        kind: "cloud-computer",
        lastSeenAt: "2026-08-11T19:00:00.000Z",
        name: "Cloud Computer",
      },
      name: "Cloud Computer",
    });
    const id = `cc_${crypto.randomUUID()}`;
    const suspended = {
      deploymentId,
      egress: "assigned",
      id,
      reason: "Payment didn’t go through.",
      status: "suspended",
    };
    const syncWith = (body: unknown) =>
      new AccountDeploymentDirectoryService({
        accountOrigin: "https://accounts.opensteer.test",
        authorization: accountAuthorization(),
        catalog: { reconcileAccountDeployments: vi.fn() },
        fetch: vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          return url.includes("/v1/account/deployments")
            ? json(body, url)
            : new Response(null, { status: 503 });
        }),
      }).sync();

    await expect(
      syncWith({ deployments: [entry], cloudComputers: [suspended] }),
    ).resolves.toMatchObject({
      unavailable: [{ deploymentId, kind: "cloud", reason: "host-unavailable" }],
      // With what its own page says of it, as the website says it.
      destination: {
        kind: "cant-open",
        opensteer: {
          cantOpen: "cloud-stopped",
          cloudReason: "Payment didn’t go through.",
          kind: "cloud",
        },
      },
    });
    // No Opensteer yet: one being set up, or stopped, says where it stands; never "set one up".
    await expect(
      syncWith({
        deployments: [],
        cloudComputers: [{ egress: "pending", id, status: "preparing" }],
      }),
    ).resolves.toMatchObject({ destination: { kind: "cloud-setup" } });
    await expect(
      syncWith({ deployments: [], cloudComputers: [{ ...suspended, deploymentId: undefined }] }),
    ).resolves.toMatchObject({
      destination: { kind: "cloud-stopped", cloudReason: "Payment didn’t go through." },
    });
    // The app's own sentence for a reason it knows, over the Account's.
    await expect(
      syncWith({
        deployments: [],
        cloudComputers: [
          { ...suspended, deploymentId: undefined, reasonCode: "cloud-computer-owner-suspended" },
        ],
      }),
    ).resolves.toMatchObject({
      destination: { kind: "cloud-stopped", cloudReason: "You suspended this Cloud Computer." },
    });
    // One this app can't read costs only its words, never the list.
    await expect(
      syncWith({ deployments: [entry], cloudComputers: [{ ...suspended, status: "hibernating" }] }),
    ).resolves.toMatchObject({
      destination: { kind: "cant-open", opensteer: { cantOpen: "not-responding" } },
    });
  });

  it("drops a team server an older Account still lists before counting or reconciling", async () => {
    const entry = AccountDeploymentDirectoryEntrySchema.parse({
      ...directoryDeployment(),
      authorityEnvelope: signDiscovery(discovery),
    });
    const signed = signDiscovery(discovery);
    // As a release that served team servers listed them; more than the list may hold.
    const retired = Array.from({ length: 3 }, () => {
      const id = createId("deployment");
      return {
        ...entry,
        id,
        authority: { ...entry.authority, deploymentId: id },
        authorityEnvelope: {
          ...signed,
          document: { ...signed.document, deploymentId: id, deploymentShape: { kind: "team" } },
        },
      };
    });
    const reconcileAccountDeployments = vi.fn();
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments },
      fetch: vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        return url ===
          "https://accounts.opensteer.test/v1/account/deployments?understands=canonical-personal&understands=one-opensteer"
          ? json({ deployments: [...retired, entry] }, url)
          : json(testHostDescriptor(signed, ["oidc"]), url);
      }),
    });

    await expect(service.sync()).resolves.toMatchObject({
      ownedDeploymentIds: [deploymentId],
      mainComputers: expect.any(Array),
      syncedDeploymentIds: [deploymentId],
      unavailable: [],
    });
    expect(reconcileAccountDeployments).toHaveBeenCalledWith(
      expect.objectContaining({
        connections: [expect.objectContaining({ kind: "personal", reachability: "canonical" })],
      }),
    );
  });

  it("never commits a directory result after its Account authorization is invalidated", async () => {
    const authorization = new AbortController();
    const response = deferred<Response>();
    const reconcileAccountDeployments = vi.fn();
    const fetch = vi.fn(() => response.promise);
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: accountSource.issuer,
      authorization: accountAuthorization("Bearer account", authorization),
      catalog: { reconcileAccountDeployments },
      fetch,
    });

    const sync = service.sync();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    authorization.abort(new Error("Account signed out."));
    response.resolve(json({ deployments: [] }, `${accountSource.issuer}/v1/account/deployments`));

    await expect(sync).rejects.toThrow(/Account signed out/u);
    expect(reconcileAccountDeployments).not.toHaveBeenCalled();
  });

  it("verifies a Personal Connect route without treating loopback as remotely reachable", async () => {
    const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
    const deployment = personalDirectoryDeployment(route, "ready");
    const reconcileAccountDeployments = vi.fn();
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (
        url ===
        "https://accounts.opensteer.test/v1/account/deployments?understands=canonical-personal&understands=one-opensteer"
      ) {
        return json({ deployments: [deployment] }, url);
      }
      expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
      return url.endsWith("/personal-access-route")
        ? json(route, url)
        : json(testHostDescriptor(signDiscovery(personalDiscovery), ["connect-grant"]), url);
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments },
      fetch,
    });

    await expect(service.sync()).resolves.toEqual({
      ownedDeploymentIds: [personalDeploymentId],
      mainComputers: expect.any(Array),
      syncedDeploymentIds: [personalDeploymentId],
      unavailable: [],
      destination: expect.any(Object),
    });
    expect(reconcileAccountDeployments).toHaveBeenCalledWith({
      connections: [
        expect.objectContaining({
          authority: expect.objectContaining({ document: personalDiscovery }),
          endpoints: [
            expect.objectContaining({ kind: "direct", origin: route.document.route.origin }),
          ],
          kind: "personal" as const,
          personalAccessRoute: route,
          source: accountSource,
          preferredEndpointOrigin: route.document.route.origin,
        }),
      ],
      directoryDeployments: [deployment],
      source: accountSource,
    });
  });

  it("keeps a linked Personal deployment listed when remote access is disabled", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const catalog = new DeploymentCatalogStore({ filePath: catalogPath, privateFiles });
    const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
    let deployment = personalDirectoryDeployment(route, "offline");
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (
        url ===
        "https://accounts.opensteer.test/v1/account/deployments?understands=canonical-personal&understands=one-opensteer"
      ) {
        return json({ deployments: [deployment] }, url);
      }
      // Liveness-expired routes are probed before being marked asleep; when the
      // Host is unreachable, sync falls back cleanly to the asleep projection.
      expect(url.startsWith("https://studio.connect.opensteer.test/.well-known/opensteer")).toBe(
        true,
      );
      return new Response(null, { status: 503 });
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog,
      fetch,
    });

    await expect(service.sync()).resolves.toEqual({
      ownedDeploymentIds: [personalDeploymentId],
      mainComputers: expect.any(Array),
      syncedDeploymentIds: [personalDeploymentId],
      unavailable: [],
      destination: expect.any(Object),
    });
    const restarted = new DeploymentCatalogStore({ filePath: catalogPath, privateFiles });
    await expect(restarted.load()).resolves.toMatchObject({
      deployments: [
        {
          accountLivenessExpiresAt: "2026-08-11T20:02:00.000Z",
          endpoints: [{ kind: "canonical", origin: personalCanonicalOrigin }],
          kind: "personal" as const,
          personalAccessRoute: route,
          source: accountSource,
          preferredEndpointOrigin: null,
        },
      ],
      selectedDeploymentId: personalDeploymentId,
    });

    deployment = personalDirectoryDeployment(route, "disabled");
    await expect(service.sync()).resolves.toEqual({
      ownedDeploymentIds: [personalDeploymentId],
      mainComputers: expect.any(Array),
      syncedDeploymentIds: [personalDeploymentId],
      unavailable: [],
      destination: expect.any(Object),
    });
    await expect(restarted.load()).resolves.toMatchObject({
      deployments: [
        {
          authority: expect.objectContaining({ document: personalDiscovery }),
          createdAt: expect.any(String),
          endpoints: [
            {
              kind: "canonical",
              origin: personalCanonicalOrigin,
              verifiedAt: "2026-08-11T20:00:00.000Z",
            },
          ],
          kind: "personal" as const,
          lastUsedAt: null,
          name: "Studio Mac",
          personalAccessRoute: null,
          preferredEndpointOrigin: null,
          source: accountSource,
          updatedAt: expect.any(String),
        },
      ],
      selectedDeploymentId: personalDeploymentId,
    });
    // 1 directory GET + 2 parallel route-probe GETs for the liveness-expired sync,
    // plus 1 directory GET (and 0 route probes) once remote access is disabled.
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("offers only routed entries to the platform's Personal projection", async () => {
    const personal = personalDirectoryDeployment(
      personalAccessRoute("https://unused.connect.opensteer.test", 1),
      "disabled",
    );
    const cloud = directoryDeployment();
    // The projection is the owner computer's local metadata maintenance, and
    // it owns its own failures; this service only decides which entries reach it.
    for (const [listed, id, projected] of [
      [personal, personalDeploymentId, true],
      [cloud, deploymentId, false],
    ] as const) {
      const reconcileAccountDeployments = vi.fn();
      const personalProjection = vi.fn(async () => undefined);
      const fetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (
          url ===
          `${accountSource.issuer}/v1/account/deployments?understands=canonical-personal&understands=one-opensteer`
        ) {
          return json({ deployments: [listed] }, url);
        }
        expect(url).toBe(`${canonicalOrigin}/.well-known/opensteer`);
        return json(testHostDescriptor(signDiscovery(discovery), ["password"]), url);
      });
      const service = new AccountDeploymentDirectoryService({
        accountOrigin: accountSource.issuer,
        authorization: accountAuthorization(),
        catalog: { reconcileAccountDeployments },
        fetch,
        personalProjection,
      });

      await expect(service.sync()).resolves.toEqual({
        ownedDeploymentIds: [id],
        mainComputers: expect.any(Array),
        syncedDeploymentIds: [id],
        unavailable: [],
        destination: expect.any(Object),
      });
      if (projected)
        expect(personalProjection).toHaveBeenCalledExactlyOnceWith(
          listed,
          accountSource,
          expect.any(AbortSignal),
        );
      else expect(personalProjection).not.toHaveBeenCalled();
      expect(reconcileAccountDeployments).toHaveBeenCalledWith({
        connections: [expect.objectContaining({ kind: "personal" as const })],
        directoryDeployments: [listed],
        source: accountSource,
      });
    }
  });

  it("refuses a listing past the maximum Account deployment count", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) =>
      json(
        {
          deployments: Array.from({ length: maximumAccountDeployments + 1 }, () =>
            directoryDeployment(),
          ),
        },
        String(input),
      ),
    );
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: accountSource.issuer,
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch,
    });
    await expect(service.sync()).rejects.toThrow();
  });

  it.each([1, 15, 600])(
    "keeps the selected Cloud Computer through %i min suspended",
    async (minutes) => {
      const catalog = new DeploymentCatalogStore({
        filePath: catalogPath,
        privateFiles: new MemoryPrivateFilesystem(),
      });
      const fence = new HostAttachmentFence({
        catalog,
        localRuntime: { current: async () => null },
      });
      const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      let suspended = false;
      let version = hostApiVersion;
      const computer = {
        deploymentId: personalDeploymentId,
        egress: "assigned",
        id: `cc_${crypto.randomUUID()}`,
        status: "suspended",
        reason: "Payment didn’t go through.",
      };
      const service = new AccountDeploymentDirectoryService({
        accountOrigin: accountSource.issuer,
        authorization: accountAuthorization(),
        catalog,
        fetch: async (input) => {
          const url = String(input);
          if (url.includes("/v1/account/deployments")) {
            const seen = suspended ? now : Date.now();
            const entry = {
              ...personalDirectoryDeployment(route, "ready"),
              // A clean stop clears the heartbeat at once. Otherwise the last one expires.
              lastSeenAt:
                suspended && minutes === 1
                  ? null
                  : {
                      observedAt: new Date(seen).toISOString(),
                      expiresAt: new Date(seen + 120_000).toISOString(),
                    },
              mainComputer: {
                kind: "cloud-computer",
                name: "Cloud Computer",
                lastSeenAt: new Date(seen).toISOString(),
              },
            };
            return json({ deployments: [entry], cloudComputers: suspended ? [computer] : [] }, url);
          }
          if (suspended) return new Response(null, { status: minutes === 15 ? 530 : 503 });
          return url.endsWith("/personal-access-route")
            ? json(route, url)
            : json(
                {
                  ...testHostDescriptor(signDiscovery(personalDiscovery), ["connect-grant"]),
                  currentApiVersion: version,
                },
                url,
              );
        },
      });
      await service.sync();
      const first = await fence.current();
      suspended = true;
      clock.mockReturnValue(now + minutes * 60_000);
      await expect(service.sync()).resolves.toMatchObject({
        destination: { kind: "cant-open", opensteer: { cantOpen: "cloud-stopped", kind: "cloud" } },
      });
      expect((await catalog.load()).selectedDeploymentId).toBe(personalDeploymentId);
      expect((await fence.current()).resolved.key).toBe(first.resolved.key);
      expect((await catalog.load()).deployments[0]?.mainComputerAsleep).toBe(true);
      suspended = false;
      version++;
      await service.sync();
      const returned = await fence.current();
      expect(returned.resolved.key).toBe(first.resolved.key);
      expect(returned.connection.currentApiVersion).toBe(version);
      expect(returned.connection.mainComputerAsleep).toBeUndefined();
      expect(fence.generation).toBe(0);
    },
  );

  it.each(["rotated", "invalid", "signed out", "disabled"])(
    "drops the verified endpoint when the route is %s",
    async (change) => {
      const catalog = new DeploymentCatalogStore({
        filePath: catalogPath,
        privateFiles: new MemoryPrivateFilesystem(),
      });
      const origin = "https://studio.connect.opensteer.test";
      const route = personalAccessRoute(origin, 7);
      let entry = personalDirectoryDeployment(route, "ready");
      let away = false;
      const service = new AccountDeploymentDirectoryService({
        accountOrigin: accountSource.issuer,
        authorization: accountAuthorization(),
        catalog,
        fetch: async (input) => {
          const url = String(input);
          if (url.includes("/v1/account/deployments")) return json({ deployments: [entry] }, url);
          if (away)
            return change === "invalid" ? json({}, url) : new Response(null, { status: 503 });
          return url.endsWith("/personal-access-route")
            ? json(route, url)
            : json(testHostDescriptor(signDiscovery(personalDiscovery), ["connect-grant"]), url);
        },
      });
      await service.sync();
      expect((await catalog.load()).deployments[0]?.preferredEndpointOrigin).toBe(origin);
      away = true;
      entry = personalDirectoryDeployment(
        change === "rotated" ? personalAccessRoute(origin, 8) : route,
        change === "disabled" ? "disabled" : "offline",
      );
      if (change === "signed out")
        entry = {
          ...entry,
          mainComputer: {
            kind: "mac",
            name: "Studio Mac",
            lastSeenAt: entry.updatedAt,
            signedOut: true,
          },
        };
      await service.sync();
      expect((await catalog.load()).deployments[0]?.preferredEndpointOrigin).toBeNull();
    },
  );

  it("atomically replaces a rotated Personal route instead of retaining stale direct access", async () => {
    const catalog = new DeploymentCatalogStore({
      filePath: catalogPath,
      privateFiles: new MemoryPrivateFilesystem(),
    });
    let route = personalAccessRoute("https://old.connect.opensteer.test", 7);
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (
        url ===
        "https://accounts.opensteer.test/v1/account/deployments?understands=canonical-personal&understands=one-opensteer"
      ) {
        return json({ deployments: [personalDirectoryDeployment(route, "ready")] }, url);
      }
      return url.endsWith("/personal-access-route")
        ? json(route, url)
        : json(testHostDescriptor(signDiscovery(personalDiscovery), ["connect-grant"]), url);
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog,
      fetch,
    });

    await service.sync();
    const staleOrigin = route.document.route.origin;
    route = personalAccessRoute("https://new.connect.opensteer.test", 8);
    await service.sync();

    const persisted = await catalog.load();
    expect(persisted.deployments[0]).toMatchObject({
      endpoints: [{ kind: "direct", origin: route.document.route.origin }],
      personalAccessRoute: route,
      preferredEndpointOrigin: route.document.route.origin,
    });
    expect(JSON.stringify(persisted)).not.toContain(staleOrigin);
  });

  it("refuses a reachable route whose signing key is not pinned by Account", async () => {
    const reconcileAccountDeployments = vi.fn();
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return url.includes("/v1/account/deployments")
        ? json(
            {
              deployments: [
                directoryDeployment({
                  hostKeyFingerprint: `sha256:${"b".repeat(43)}`,
                }),
              ],
            },
            url,
          )
        : json(testHostDescriptor(signDiscovery(discovery), ["password"]), url);
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments },
      fetch,
    });

    await expect(service.sync()).resolves.toEqual({
      ownedDeploymentIds: [deploymentId],
      mainComputers: expect.any(Array),
      syncedDeploymentIds: [],
      unavailable: [
        {
          computer: null,
          deploymentId,
          kind: "server",
          name: "Home",
          reason: "identity-mismatch",
        },
      ],
      // A record whose identity doesn't hold up is never somewhere to go.
      destination: { kind: "where" },
    });
    expect(reconcileAccountDeployments).toHaveBeenCalledWith({
      connections: [],
      directoryDeployments: [
        directoryDeployment({ hostKeyFingerprint: `sha256:${"b".repeat(43)}` }),
      ],
      source: accountSource,
    });
  });

  it("distinguishes a Host on another protocol epoch from one that did not answer", async () => {
    const reconcileAccountDeployments = vi.fn();
    const directoryFetch = (descriptor: Readonly<Record<string, unknown>>) =>
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        return url.includes("/v1/account/deployments")
          ? json({ deployments: [directoryDeployment()] }, url)
          : json(descriptor, url);
      });
    const service = (descriptor: Readonly<Record<string, unknown>>) =>
      new AccountDeploymentDirectoryService({
        accountOrigin: "https://accounts.opensteer.test",
        authorization: accountAuthorization(),
        catalog: { reconcileAccountDeployments },
        fetch: directoryFetch(descriptor),
      });
    const compatible = testHostDescriptor(signDiscovery(discovery), ["password"]);

    await expect(
      service({ ...compatible, apiVersion: compatible.apiVersion + 1 }).sync(),
    ).resolves.toMatchObject({ unavailable: [{ deploymentId, reason: "client-too-old" }] });
    await expect(
      service({ authority: compatible.authority, bootstrapMethods: ["password"] }).sync(),
    ).resolves.toMatchObject({ unavailable: [{ deploymentId, reason: "host-too-old" }] });
  });

  it("requires Account authorization, bounds responses, and serializes concurrent sync", async () => {
    const unsigned = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(null),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: vi.fn(),
    });
    await expect(unsigned.sync()).rejects.toThrow("Sign in");

    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = vi.fn(async (input: string | URL | Request) => {
      await pending;
      return json({ deployments: [] }, String(input));
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch,
    });
    const first = service.sync();
    const second = service.sync();
    release?.();
    await expect(Promise.all([first, second])).resolves.toEqual([
      {
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [],
        unavailable: [],
        destination: { kind: "where" },
      },
      {
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [],
        unavailable: [],
        destination: { kind: "where" },
      },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);

    const oversized = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: async () =>
        new Response("x".repeat(1_024 * 1_024 + 1), {
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(oversized.sync()).rejects.toThrow("too large");
  });

  it("reads the account profile including signInProvider and returns null on refusal", async () => {
    const receipt = `${"a".repeat(24)}.${"b".repeat(24)}.${"c".repeat(24)}`;
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: async (input) => {
        expect(String(input)).toBe("https://accounts.opensteer.test/v1/account/profile");
        return json(
          { name: "Tim", revision: 1, receipt, signInProvider: "apple" },
          "https://accounts.opensteer.test/v1/account/profile",
        );
      },
    });
    await expect(service.readAccountProfile()).resolves.toEqual({
      identity: { issuer: accountSource.issuer, subject: accountSource.subject },
      profile: { name: "Tim", revision: 1, receipt, signInProvider: "apple" },
    });

    const unavailable = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: async () => new Response(null, { status: 503 }),
    });
    await expect(unavailable.readAccountProfile()).resolves.toBeNull();
  });

  it("leaves the profile alone for a sign-in newer than this app", async () => {
    const newer = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch: async (input) =>
        json(
          {
            name: "Tim",
            revision: 1,
            receipt: `${"a".repeat(24)}.${"b".repeat(24)}.${"c".repeat(24)}`,
            signInProvider: "company",
          },
          String(input),
        ),
    });
    await expect(newer.readAccountProfile()).resolves.toBeNull();
  });

  it("carries mainComputer.signedOut into the catalog without probing a stopped routed Host", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const catalog = new DeploymentCatalogStore({ filePath: catalogPath, privateFiles });
    const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
    const deployment = {
      ...personalDirectoryDeployment(route, "ready"),
      mainComputer: {
        kind: "mac" as const,
        name: "Studio Mac",
        lastSeenAt: "2026-08-11T20:00:00.000Z",
        signedOut: true,
      },
    };
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (
        url ===
        "https://accounts.opensteer.test/v1/account/deployments?understands=canonical-personal&understands=one-opensteer"
      ) {
        return json({ deployments: [deployment] }, url);
      }
      // Liveness-expired routes are probed before being marked asleep; when the
      // Host is unreachable, sync falls back cleanly to the asleep projection.
      expect(url.startsWith("https://studio.connect.opensteer.test/.well-known/opensteer")).toBe(
        true,
      );
      return new Response(null, { status: 503 });
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog,
      fetch,
    });

    await expect(service.sync()).resolves.toEqual({
      mainComputers: [
        expect.objectContaining({
          deploymentId: personalDeploymentId,
          mainComputer: expect.objectContaining({ signedOut: true }),
        }),
      ],
      ownedDeploymentIds: [personalDeploymentId],
      syncedDeploymentIds: [personalDeploymentId],
      unavailable: [],
      // Signed out there: paused, said as such, with nothing tried.
      destination: {
        kind: "cant-open",
        opensteer: {
          cantOpen: "paused",
          computer: "Studio Mac",
          deploymentId: personalDeploymentId,
          kind: "computer",
          name: expect.any(String),
        },
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const loaded = await catalog.load();
    expect(loaded.deployments[0]).toMatchObject({
      accountLivenessExpiresAt: null,
      mainComputerSignedOut: true,
    });
    expect(loaded.deployments[0]?.mainComputerAsleep).toBeUndefined();
  });

  it("marks mainComputerAsleep only when a routed Mac has a connect route whose liveness lapsed", async () => {
    const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
    const asleepCatalog = new DeploymentCatalogStore({
      filePath: catalogPath,
      privateFiles: new MemoryPrivateFilesystem(),
    });
    const asleepService = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: asleepCatalog,
      fetch: vi.fn(async (input: string | URL | Request) =>
        json({ deployments: [personalDirectoryDeployment(route, "offline")] }, String(input)),
      ),
    });
    await expect(asleepService.sync()).resolves.toMatchObject({
      destination: { kind: "cant-open", opensteer: { cantOpen: "asleep", kind: "computer" } },
    });
    expect((await asleepCatalog.load()).deployments[0]?.mainComputerAsleep).toBe(true);

    // Remote access disabled (no connect route) is not asleep.
    const disabledCatalog = new DeploymentCatalogStore({
      filePath: catalogPath,
      privateFiles: new MemoryPrivateFilesystem(),
    });
    const disabledService = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: disabledCatalog,
      fetch: vi.fn(async (input: string | URL | Request) =>
        json({ deployments: [personalDirectoryDeployment(route, "disabled")] }, String(input)),
      ),
    });
    // Its only record still says why it can't open, instead of offering a new one.
    await expect(disabledService.sync()).resolves.toMatchObject({
      destination: { kind: "cant-open", opensteer: { cantOpen: "unreachable", kind: "computer" } },
    });
    expect((await disabledCatalog.load()).deployments[0]?.mainComputerAsleep).toBeUndefined();

    // A networked Home at its canonical origin is never marked asleep by the directory.
    const canonicalCatalog = new DeploymentCatalogStore({
      filePath: catalogPath,
      privateFiles: new MemoryPrivateFilesystem(),
    });
    const canonicalService = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: canonicalCatalog,
      fetch: vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith("https://accounts.opensteer.test/")) {
          return json({ deployments: [directoryDeployment()] }, url);
        }
        return json(signDiscovery(discovery), url);
      }),
    });
    await canonicalService.sync();
    expect((await canonicalCatalog.load()).deployments[0]?.mainComputerAsleep).toBeUndefined();
  });

  it("keeps a routed Mac live when Account liveness lapsed but its signed Connect route verifies", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const catalog = new DeploymentCatalogStore({ filePath: catalogPath, privateFiles });
    const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
    const deployment = personalDirectoryDeployment(route, "offline");
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://accounts.opensteer.test/")) {
        return json({ deployments: [deployment] }, url);
      }
      if (
        url === "https://studio.connect.opensteer.test/.well-known/opensteer/personal-access-route"
      ) {
        return json(route, url);
      }
      if (url === "https://studio.connect.opensteer.test/.well-known/opensteer") {
        return json(testHostDescriptor(signDiscovery(personalDiscovery), ["connect-grant"]), url);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog,
      fetch,
    });

    // It answered, which beats the account's lapsed last-seen time.
    await expect(service.sync()).resolves.toMatchObject({
      destination: { kind: "open", opensteer: { cantOpen: null, kind: "computer" } },
    });
    const loaded = await catalog.load();
    const saved = loaded.deployments[0];
    expect(saved).toMatchObject({
      preferredEndpointOrigin: "https://studio.connect.opensteer.test",
      reachability: "routed",
    });
    expect(saved?.mainComputerAsleep).toBeUndefined();
    // Refreshes projected liveness so desktop and mobile both observe the verified Host as awake.
    if (saved?.reachability === "routed") {
      expect(Date.parse(saved.accountLivenessExpiresAt!)).toBeGreaterThan(Date.now());
    }
  });

  it("preserves HostVersionMismatchError instead of marking asleep when a liveness-expired route speaks another epoch", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const catalog = new DeploymentCatalogStore({ filePath: catalogPath, privateFiles });
    const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
    const deployment = personalDirectoryDeployment(route, "offline");
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://accounts.opensteer.test/")) {
        return json({ deployments: [deployment] }, url);
      }
      if (url.endsWith("/personal-access-route")) {
        return json(route, url);
      }
      return json(
        {
          ...testHostDescriptor(signDiscovery(personalDiscovery), ["connect-grant"]),
          apiVersion: hostApiVersion + 1,
        },
        url,
      );
    });
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog,
      fetch,
    });

    await expect(service.sync()).resolves.toMatchObject({
      syncedDeploymentIds: [],
      unavailable: [{ deploymentId: personalDeploymentId, reason: "client-too-old" }],
    });
  });

  it("propagates caller abort signal into issuePersonalHostSessionGrant", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        }),
    );
    const route = personalAccessRoute("https://studio.connect.opensteer.test", 7);
    const service = new AccountDeploymentDirectoryService({
      accountOrigin: "https://accounts.opensteer.test",
      authorization: accountAuthorization(),
      catalog: { reconcileAccountDeployments: vi.fn() },
      fetch,
    });
    const pending = service.issuePersonalHostSessionGrant(
      personalDeploymentId,
      {
        clientSurface: "native",
        expectedAuthority: personalDiscovery,
        expectedRoute: route,
        targetKind: "personal-connect",
      },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const reason = new Error("handover");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});

function directoryDeployment(overrides: { hostKeyFingerprint?: string } = {}) {
  const authority = discovery;
  return AccountDeploymentDirectoryEntrySchema.parse({
    access: "owner",
    authorityEnvelope: signDiscovery(authority),
    authority: {
      canonicalOrigin: authority.canonicalOrigin,
      deploymentId: authority.deploymentId,
      hostInstanceId: authority.hostInstanceId,
      hostKeyFingerprint: overrides.hostKeyFingerprint ?? discoveryFingerprint,
    },
    canonicalOrigin: authority.canonicalOrigin,
    generation: 1,
    epoch: 1,
    lastBackupAt: null,
    leaseExpired: false,
    mainComputer: null,
    transfer: null,
    id: deploymentId,
    lifecycle: "active",
    name: "Home",
    reachability: "canonical",
    updatedAt: "2026-08-11T20:00:00.000Z",
  });
}

function personalDirectoryDeployment(
  route: PersonalHostAccessRouteEnvelope,
  state: "disabled" | "offline" | "ready",
): AccountDeploymentDirectoryEntry {
  const reachable = state === "offline" || state === "ready";
  return AccountDeploymentDirectoryEntrySchema.parse({
    access: "owner",
    accountLink: {
      generation: "a".repeat(43),
      issuer: accountSource.issuer,
      subject: accountSource.subject,
    },
    authorityEnvelope: signDiscovery(personalDiscovery),
    authority: {
      canonicalOrigin: personalDiscovery.canonicalOrigin,
      deploymentId: personalDiscovery.deploymentId,
      hostInstanceId: personalDiscovery.hostInstanceId,
      hostKeyFingerprint: personalFingerprint,
    },
    connectResourceState: reachable ? "ready" : "disabled",
    connectRoute: reachable ? route : null,
    generation: 1,
    epoch: 1,
    lastBackupAt: null,
    leaseExpired: false,
    mainComputer: null,
    transfer: null,
    id: personalDeploymentId,
    lastSeenAt: reachable
      ? {
          expiresAt: state === "ready" ? "2099-08-11T20:02:00.000Z" : "2026-08-11T20:02:00.000Z",
          observedAt: "2026-08-11T20:00:00.000Z",
        }
      : null,
    lifecycle: "active",
    name: "Studio Mac",
    reachability: "routed",
    updatedAt: "2026-08-11T20:00:00.000Z",
  });
}

function personalAccessRoute(origin: string, generation: number): PersonalHostAccessRouteEnvelope {
  const document = {
    authority: personalDiscovery,
    documentVersion: 2 as const,
    purpose: "opensteer-personal-access-route" as const,
    route: { generation, kind: "connect" as const, origin },
  };
  return signTestPersonalAccessRoute(document, personalKeys);
}

function json(value: unknown, url: string): Response {
  const response = Response.json(value);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function signDiscovery(document: HostDiscoveryDocument): HostDiscoveryEnvelope {
  return signTestDiscoveryEnvelope(
    document,
    document.deploymentId === personalDeploymentId ? personalKeys : discoveryKeys,
  );
}
