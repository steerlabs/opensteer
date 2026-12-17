import { createId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { HostSession, type SelectedAttachment } from "../auth/host-session.js";
import { credentialKindFor } from "../auth/host-session-exchange.js";
import type { ResolvedConnection } from "../connections/connection-resolver.js";
import {
  DeploymentCatalogSchema,
  DeploymentConnectionSchema,
  type DeploymentCatalog,
  type DeploymentConnection,
} from "../connections/deployment-catalog.js";
import { HostTransport } from "../connections/host-transport.js";
import { establishedCookieSession, testDiscoveryEnvelope } from "../test-support/index.js";

/**
 * A computer app that hosts no agents, at its Opensteer's Connect address, whose Host session
 * ended without it: the website sign-in upgrade ends every such cookie session, since the Home
 * can't tell it from a browser's. The app must get a new one from its Opensteer account at once,
 * with nothing on screen and no sign-out.
 */
describe("An app whose Host session ended under it", () => {
  it("gets a new session from its Opensteer account on its next request, unseen", async () => {
    const connection = connectAttachedComputer();
    let established = false;
    const requests: string[] = [];
    const exchange = {
      establish: vi.fn(async (_resolved: ResolvedConnection) => {
        established = true;
        return establishedCookieSession();
      }),
      probe: vi.fn(async () => "authenticated" as const),
      supports: (resolved: ResolvedConnection) =>
        credentialKindFor(resolved.access, resolved.bootstrapMethods) !== null,
    };
    const onUnauthorized = vi.fn(async (_attachment: SelectedAttachment) => undefined);
    const accountCredentialRejected = vi.fn();
    const observations: string[] = [];
    const transport = new HostTransport({
      catalog: { load: async () => catalogOf(connection), subscribe: () => () => undefined },
      localRuntime: { current: async () => null },
      network: {
        request: async () => {
          requests.push(established ? "renewed" : "ended");
          return established
            ? Response.json({ ok: true, data: { shell: "ready" } })
            : Response.json(
                { ok: false, error: { code: "unauthorized", message: "Authentication required" } },
                { status: 401 },
              );
        },
        openWebSocket: () => {
          throw new Error("Unexpected WebSocket");
        },
      },
      sessions: (attachment) => {
        const sessions = new HostSession({
          attachment,
          accountCredentialRejected,
          clearDeploymentSession: async () => undefined,
          exchange,
          localOwner: { ownsHostSession: () => false, recoverOwnerSession: async () => false },
          oauth: signedOutHostOAuth(),
          onUnauthorized,
        });
        sessions.subscribe((observation) => observations.push(observation.outcome));
        return sessions;
      },
    });

    const answer = await transport.exchange(
      { method: "POST", path: "/v1/rpc/personal.shell.get", headers: {} },
      (response) => response.json() as Promise<unknown>,
    );

    // The caller never saw the refusal: one new session, and the same request answered.
    expect(answer).toEqual({ ok: true, data: { shell: "ready" } });
    expect(requests).toEqual(["ended", "renewed"]);
    expect(exchange.establish).toHaveBeenCalledOnce();
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(accountCredentialRejected).not.toHaveBeenCalled();
    expect(observations).not.toContain("needs-sign-in");
    expect(observations).not.toContain("blocked");
  });
});

function connectAttachedComputer(): DeploymentConnection {
  const canonicalOrigin = "http://127.0.0.1:4310";
  const routeOrigin = "https://connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test";
  const base = DeploymentConnectionSchema.parse({
    authority: testDiscoveryEnvelope({
      canonicalOrigin,
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" as const },
    }),
    bootstrapMethods: ["password"],
    createdAt: "2026-12-17T10:00:00.000Z",
    endpoints: [
      { kind: "canonical", origin: canonicalOrigin, verifiedAt: "2026-12-17T10:00:00.000Z" },
    ],
    kind: "personal",
    lastUsedAt: null,
    name: "Opensteer",
    reachability: "canonical",
    source: { kind: "manual" },
    updatedAt: "2026-12-17T10:00:00.000Z",
  });
  return {
    ...base,
    accountLivenessExpiresAt: null,
    bootstrapMethods: ["connect-grant"],
    endpoints: [{ kind: "direct", origin: routeOrigin, verifiedAt: "2026-12-17T10:00:00.000Z" }],
    personalAccessRoute: {
      document: { route: { generation: 1, kind: "connect", origin: routeOrigin } },
    } as never,
    preferredEndpointOrigin: routeOrigin,
    reachability: "routed",
  } as DeploymentConnection;
}

function catalogOf(connection: DeploymentConnection): DeploymentCatalog {
  return {
    deployments: [connection],
    revision: 1,
    schemaVersion: DeploymentCatalogSchema.shape.schemaVersion.value,
    selectedDeploymentId: connection.authority.document.deploymentId,
    updatedAt: "2026-12-17T10:00:00.000Z",
  };
}

/** An app signed in to its Opensteer account, with no Home-native sign-in of its own. */
function signedOutHostOAuth(): ConstructorParameters<typeof HostSession>[0]["oauth"] {
  return {
    abandonHostSignIn: () => undefined,
    hostCredentialState: (connection: DeploymentConnection) => ({
      connection,
      detail: null,
      key: connection.authority.document.deploymentId,
      status: "signed-out" as const,
    }),
    recoverHostAuthorization: async () => false,
    signInHome: async () => {
      throw new Error("An app at a Connect address never signs in to the Home itself");
    },
    signOutHost: async (connection: DeploymentConnection) => ({
      connection,
      detail: null,
      key: connection.authority.document.deploymentId,
      status: "signed-out" as const,
    }),
    subscribe: () => () => undefined,
    subscribeHostCredentials: () => () => undefined,
  } as unknown as ConstructorParameters<typeof HostSession>[0]["oauth"];
}
