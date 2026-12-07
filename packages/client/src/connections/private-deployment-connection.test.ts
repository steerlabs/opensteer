import { createId } from "@opensteer/core";
import {
  type HostDiscoveryDocument,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import { describe, expect, it, vi } from "vitest";
import { resolveConnection } from "./connection-resolver.js";
import { DeploymentCatalogStore } from "./deployment-catalog.js";
import { usesHostNativeOAuth, verifyDeploymentAddress } from "./home-address.js";
import { PrivateDeploymentConnectionService } from "./private-deployment-connection.js";
import {
  MemoryPrivateFilesystem,
  signTestDiscoveryEnvelope,
  testHostAuthorityKeys,
  testHostDescriptor,
} from "../test-support/index.js";

describe("PrivateDeploymentConnectionService", () => {
  it("adds a Home on its own server by address, pinned by its signed discovery", async () => {
    const catalog = newCatalog();
    const home = selfHostedDiscovery("https://home.example.test");
    const fetch = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("/v1/rpc/auth.config")
        ? setupStateResponse("complete")
        : discoveryResponse(home),
    );
    const service = new PrivateDeploymentConnectionService({ catalog, fetch });

    await service.connect({ kind: "address", origin: home.document.canonicalOrigin });

    expect(fetch).toHaveBeenCalledWith(
      `${home.document.canonicalOrigin}/.well-known/opensteer`,
      expect.objectContaining({ credentials: "omit", redirect: "error" }),
    );
    const stored = (await catalog.load()).deployments[0]!;
    expect(stored).toMatchObject({
      authority: home,
      endpoints: [{ kind: "canonical", origin: home.document.canonicalOrigin }],
      kind: "personal",
      name: "home.example.test",
      reachability: "canonical",
    });
    expect(usesHostNativeOAuth(stored)).toBe(true);
    expect(resolveConnection(stored, null, { authorization: null })).toMatchObject({
      access: "native",
      origin: home.document.canonicalOrigin,
      route: null,
    });
  });

  it("refuses a Home nobody has claimed yet, and a Mac Home reached only through the Account", async () => {
    const catalog = newCatalog();
    const unclaimed = selfHostedDiscovery("https://new-home.example.test");
    const unclaimedService = new PrivateDeploymentConnectionService({
      catalog,
      fetch: vi.fn(async (input: string | URL | Request) =>
        String(input).includes("/v1/rpc/auth.config")
          ? setupStateResponse("required")
          : discoveryResponse(unclaimed),
      ),
    });
    await expect(
      unclaimedService.connect({ kind: "address", origin: unclaimed.document.canonicalOrigin }),
    ).rejects.toThrow(/has no owner yet/u);

    const mac = selfHostedDiscovery("http://127.0.0.1:4310");
    const macService = new PrivateDeploymentConnectionService({
      catalog,
      fetch: vi.fn(async () => discoveryResponse(mac)),
    });
    await expect(
      macService.connect({ kind: "address", origin: mac.document.canonicalOrigin }),
    ).rejects.toThrow(/belongs to a Mac/u);

    await expect(
      verifyDeploymentAddress({ fetch: vi.fn(), origin: "http://home.example.test" }),
    ).rejects.toThrow(/needs https/u);
    await expect(catalog.load()).resolves.toMatchObject({ deployments: [], revision: 0 });
  });

  it("rejects retired personal-pairing inputs and invalid shapes before network I/O", async () => {
    const catalog = newCatalog();
    const fetch = vi.fn();
    const service = new PrivateDeploymentConnectionService({ catalog, fetch });

    await expect(
      service.connect({
        origin: "https://self-hosted.example.test",
        pairingCode: `osp_${"p".repeat(43)}`,
      }),
    ).rejects.toThrow();
    await expect(
      service.connect({
        kind: "address",
        origin: "https://self-hosted.example.test",
        pairingCode: `osp_${"p".repeat(43)}`,
      }),
    ).rejects.toThrow();
    await expect(
      service.connect({
        kind: "personal-pairing",
        origin: "https://personal.example.test",
        pairingCode: `osp_${"p".repeat(43)}`,
      }),
    ).rejects.toThrow();

    expect(fetch).not.toHaveBeenCalled();
    await expect(catalog.load()).resolves.toMatchObject({ deployments: [], revision: 0 });
  });
});

function newCatalog(): DeploymentCatalogStore {
  return new DeploymentCatalogStore({
    filePath: "/private/deployment-catalog.json",
    now: () => new Date("2026-08-12T10:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
}

function selfHostedDiscovery(
  canonicalOrigin = "https://self-hosted.example.test",
): HostDiscoveryEnvelope {
  const keys = testHostAuthorityKeys();
  const deploymentShape = { kind: "personal" as const };
  const document: HostDiscoveryDocument = {
    canonicalOrigin,
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: {
      algorithm: "Ed25519",
    },
    deploymentShape,
  };
  return signTestDiscoveryEnvelope(document, keys);
}

function setupStateResponse(setupState: "complete" | "required"): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      data: {
        deployment: { kind: "personal", name: "Test Home" },
        emailDeliveryAvailable: false,
        localPasswordEnabled: false,
        machineOwner: false,
        oidcProviders: [],
        passkeysEnabled: false,
        exposure: "networked",
        portalOrigin: null,
        publicOrigin: "https://home.example.test",
        setupState,
        signupPolicy: "closed",
      },
    }),
    {
      headers: { "content-type": "application/json" },
      status: 200,
    },
  );
}

function discoveryResponse(discovery: HostDiscoveryEnvelope): Response {
  return new Response(JSON.stringify(testHostDescriptor(discovery)), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}
