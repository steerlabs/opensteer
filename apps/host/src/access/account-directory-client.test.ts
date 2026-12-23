import {
  AccountLinkGenerationSchema,
  ConnectOperationIdSchema,
  PersonalHostAccessRouteEnvelopeSchema,
  PersonalHostAccountLinkChallengeIdSchema,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import { HostDiscoveryEnvelopeSchema } from "@opensteer/deployment-authority";
import { describe, expect, it, vi } from "vitest";
import {
  AccountDirectoryClient as NativeAccountDirectoryClient,
  AccountRequestError,
} from "./account-directory-client.js";

const deployment = {
  activeHostInstanceId: createId("hostInstance"),
  lifecycle: "active",
} as const;
const authorityEnvelope = HostDiscoveryEnvelopeSchema.parse({
  document: {
    canonicalOrigin: "https://host.opensteer.test",
    deploymentId: createId("deployment"),
    hostInstanceId: deployment.activeHostInstanceId,
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: {
      kind: "personal" as const,
    },
  },
  publicKey: { algorithm: "Ed25519", spki: "a".repeat(59) },
  signature: "a".repeat(86),
});
class AccountDirectoryClient extends NativeAccountDirectoryClient {
  constructor(
    options: Omit<
      ConstructorParameters<typeof NativeAccountDirectoryClient>[0],
      "authorityEnvelope"
    > & {
      readonly authorityEnvelope?: typeof authorityEnvelope;
    },
  ) {
    super({ authorityEnvelope, ...options });
  }
}
const personalAccessRoute = PersonalHostAccessRouteEnvelopeSchema.parse({
  document: {
    authority: {
      ...authorityEnvelope.document,
      canonicalOrigin: "http://127.0.0.1:4310",
      deploymentShape: {
        kind: "personal" as const,
      },
    },
    documentVersion: 2,
    purpose: "opensteer-personal-access-route",
    route: {
      generation: 3,
      kind: "connect",
      origin: "https://personal.connect.opensteer.test",
    },
  },
  publicKey: { algorithm: "Ed25519", spki: "a".repeat(59) },
  schemaVersion: 1,
  signature: "a".repeat(86),
});

describe("AccountDirectoryClient", () => {
  it.each([
    [400, null, false],
    [401, null, false],
    [404, null, false],
    [409, null, false],
    [422, null, false],
    [408, null, false],
    [425, null, false],
    [429, null, false],
    [500, null, false],
    [503, null, false],
    [
      409,
      {
        error: { code: "conflict", message: "Revoke first", reason: "connect-revocation-required" },
      },
      true,
    ],
    [409, { error: { code: "conflict", message: "Unknown", reason: "unknown" } }, false],
    [409, { error: { reason: "connect-revocation-required" } }, false],
    [
      409,
      {
        error: { code: "conflict", message: "Superseded", reason: "connect-operation-superseded" },
      },
      false,
    ],
    [
      409,
      {
        error: {
          code: "conflict",
          message: "Completed",
          reason: "connect-operation-completed-superseded",
        },
      },
      false,
    ],
    [
      409,
      { error: { code: "conflict", message: "Unlink refused", reason: "connect-resource-active" } },
      false,
    ],
    [
      503,
      {
        error: { code: "conflict", message: "Revoke first", reason: "connect-revocation-required" },
      },
      false,
    ],
    [
      404,
      {
        error: {
          code: "not_found",
          message: "Revoke first",
          reason: "connect-revocation-required",
        },
      },
      false,
    ],
    [
      409,
      {
        error: {
          code: "not_found",
          message: "Revoke first",
          reason: "connect-revocation-required",
        },
      },
      false,
    ],
  ] as const)(
    "retires only an explicit projection refusal at HTTP %s (%j)",
    async (status, body, refused) => {
      const credential = `osc_${"b".repeat(43)}`;
      const client = new AccountDirectoryClient({
        controlApiOrigin: new URL("https://control.opensteer.test"),
        deployment,
        fetch: async () =>
          body ? Response.json(body, { status }) : new Response(credential, { status }),
        hostCredential: credential,
      });
      const error: unknown = await client
        .publishPersonalConnect({ accessRoute: null, generation: 1, state: "disabled" })
        .catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(AccountRequestError);
      expect((error as AccountRequestError).refuses("projection")).toBe(refused);
      expect((error as AccountRequestError).refuses("revoke")).toBe(false);
      expect(String(error)).not.toContain(credential);
    },
  );

  it.each(["matching", "other-operation", "other-kind", "missing-result", "malformed-result"])(
    "reconciles only a matching completed revocation: %s",
    async (outcome) => {
      const operationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
      const client = new AccountDirectoryClient({
        controlApiOrigin: new URL("https://control.opensteer.test"),
        deployment,
        fetch: async () =>
          Response.json(
            {
              error: {
                code: "conflict",
                message: "Completed operation was superseded",
                reason: "connect-operation-completed-superseded",
                ...(outcome === "missing-result"
                  ? {}
                  : {
                      completedOperation: {
                        operationId:
                          outcome === "other-operation"
                            ? `cop_${crypto.randomUUID()}`
                            : operationId,
                        operationKind: outcome === "other-kind" ? "rotate" : "revoke",
                        generation: outcome === "malformed-result" ? "7" : 7,
                      },
                    }),
              },
            },
            { status: 409 },
          ),
        hostCredential: `osc_${"a".repeat(43)}`,
      });
      const request = client.revokePersonalConnect({
        hostInstanceId: deployment.activeHostInstanceId,
        operationId,
      });
      if (outcome === "matching")
        await expect(request).resolves.toEqual({ generation: 7, revoked: true });
      else await expect(request).rejects.toMatchObject({ status: 409 });
    },
  );

  it("rejects a Host authority acknowledgement for another Deployment", async () => {
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () => Response.json({ deploymentId: createId("deployment"), published: true }),
      hostCredential: `osc_${"a".repeat(43)}`,
    });

    await expect(client.publishAuthority()).rejects.toThrow(/different Deployment/);
  });

  it("keeps a refused Host authority publication retryable without leaking the credential", async () => {
    const credential = `osc_${"b".repeat(43)}`;
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () => new Response(credential, { status: 404 }),
      hostCredential: credential,
    });

    let failure: unknown;
    try {
      await client.publishAuthority();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      request: "Host authority publication API returned HTTP 404",
    });
    expect(String(failure)).not.toContain(credential);
  });

  it("publishes Personal Connect route authority without a caller-owned liveness timestamp", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(input.toString()).toBe("https://control.opensteer.test/v1/host/connect");
      expect(JSON.parse(String(init?.body))).toEqual({
        accessRoute: personalAccessRoute,
        generation: 3,
        hostInstanceId: deployment.activeHostInstanceId,
        origin: "https://personal.connect.opensteer.test",
        state: "ready",
      });
      return Response.json({
        accessRoute: personalAccessRoute,
        generation: 3,
        lastSeenAt: "2026-08-22T22:30:00.000Z",
        origin: "https://personal.connect.opensteer.test",
        state: "ready",
      });
    });
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch,
      hostCredential: `osc_${"a".repeat(43)}`,
    });

    await expect(
      client.publishPersonalConnect({
        accessRoute: personalAccessRoute,
        generation: 3,
        state: "ready",
      }),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    {
      code: "not_found",
      error: "PersonalAccountLinkNotFoundError",
      reason: "personal-account-link-not-found",
      status: 404,
    },
    {
      code: "conflict",
      error: "PersonalAccountLinkActivationExpiredError",
      reason: "personal-account-link-reservation-expired",
      status: 409,
    },
    {
      code: "conflict",
      error: "PersonalAccountLinkCancelledError",
      reason: "personal-account-link-cancelled",
      status: 409,
    },
  ])("classifies the $reason activation refusal as a durable answer", async (expected) => {
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () =>
        Response.json(
          { error: { code: expected.code, message: "refused", reason: expected.reason } },
          { status: expected.status },
        ),
      hostCredential: `osc_${"a".repeat(43)}`,
    });

    await expect(
      client.activatePersonalAccountLink({
        challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
        linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
      }),
    ).rejects.toMatchObject({ name: expected.error, refusalReason: expected.reason });
  });

  it("keeps an unreasoned activation refusal a transport failure", async () => {
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () =>
        Response.json({ error: { code: "conflict", message: "refused" } }, { status: 409 }),
      hostCredential: `osc_${"a".repeat(43)}`,
    });

    await expect(
      client.activatePersonalAccountLink({
        challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
        linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
      }),
    ).rejects.toMatchObject({
      refusalReason: null,
      request: expect.stringMatching(/returned HTTP 409/),
    });
  });

  it("reports a Personal unlink the Account has no record of as not found", async () => {
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "not_found",
              message: "no link",
              reason: "personal-account-link-not-found",
            },
          },
          { status: 404 },
        ),
      hostCredential: `osc_${"a".repeat(43)}`,
    });

    await expect(
      client.unlinkPersonalHost({
        challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
        linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
      }),
    ).rejects.toMatchObject({
      name: "PersonalAccountLinkNotFoundError",
      refusalReason: "personal-account-link-not-found",
    });
  });

  it("keeps an unreasoned Personal unlink failure retryable", async () => {
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () => new Response(null, { status: 503 }),
      hostCredential: `osc_${"a".repeat(43)}`,
    });

    await expect(
      client.unlinkPersonalHost({
        challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
        linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
      }),
    ).rejects.toMatchObject({
      message: "Opensteer isn't answering right now. Try again in a few minutes.",
      refusalReason: null,
      retryable: true,
    });
  });

  it("rejects a Personal unlink acknowledgement for another Deployment", async () => {
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () =>
        Response.json({
          deploymentId: createId("deployment"),
          unlinked: true,
        }),
      hostCredential: `osc_${"a".repeat(43)}`,
    });

    await expect(
      client.unlinkPersonalHost({
        challengeId: PersonalHostAccountLinkChallengeIdSchema.parse(`phc_${crypto.randomUUID()}`),
        linkGeneration: AccountLinkGenerationSchema.parse("g".repeat(43)),
      }),
    ).rejects.toThrow(/different Deployment/);
  });

  it("rejects inactive authority and oversized response bodies", async () => {
    expect(
      () =>
        new AccountDirectoryClient({
          controlApiOrigin: new URL("https://control.opensteer.test"),
          deployment: { ...deployment, lifecycle: "transferring" },
          hostCredential: `osc_${"a".repeat(43)}`,
        }),
    ).toThrow(/active Deployment authority/);

    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () =>
        new Response(JSON.stringify({ content: "x".repeat(20_000) }), { status: 200 }),
      hostCredential: `osc_${"a".repeat(43)}`,
    });
    await expect(client.publishAuthority()).rejects.toThrow(/size limit/);
  });

  it("does not expose its Host credential when the network layer fails", async () => {
    const credential = `osc_${"a".repeat(43)}`;
    const client = new AccountDirectoryClient({
      controlApiOrigin: new URL("https://control.opensteer.test"),
      deployment,
      fetch: async () => {
        throw new Error(`request failed with Bearer ${credential}`);
      },
      hostCredential: credential,
    });

    let failure: unknown;
    try {
      await client.publishAuthority();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      message: "Couldn't reach your Opensteer account. Check this computer's internet connection.",
    });
    expect(String(failure)).not.toContain(credential);
  });
});
