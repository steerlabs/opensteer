import {
  CreatePluginOAuthRevocationRequestSchema,
  HostedOAuthAttemptIdSchema,
} from "@opensteer/control-plane-protocol";
import { OpensteerError } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { HostedOAuthBrokerClient } from "./hosted-oauth-broker-client.js";

function client(respond: (input: RequestInfo | URL) => Response) {
  return new HostedOAuthBrokerClient({
    fetch: async (input) => respond(input),
    hostCredential: "osc_test-credential",
    issuer: new URL("https://accounts.example.test"),
  });
}

describe("HostedOAuthBrokerClient refusals", () => {
  it("ends status reads at shutdown but lets a result pull update its retry generation", async () => {
    const stopping = new AbortController();
    const requests: AbortSignal[] = [];
    const broker = new HostedOAuthBrokerClient({
      fetch: async (_, init) => {
        requests.push(init!.signal!);
        throw new Error("offline");
      },
      readSignal: stopping.signal,
      hostCredential: "osc_host",
      issuer: new URL("https://accounts.example.test"),
    });
    const id = HostedOAuthAttemptIdSchema.parse(`hoa_${crypto.randomUUID()}`);
    await expect(broker.status(id)).rejects.toMatchObject({ retryable: true });
    await expect(broker.pull(id)).rejects.toMatchObject({ retryable: true });
    await expect(broker.acknowledge(id)).rejects.toMatchObject({ retryable: true });
    stopping.abort();
    expect(requests.map((signal) => signal.aborted)).toEqual([true, false, false]);
  });

  it("redeems only a valid app return with the Host credential and validates the status", async () => {
    const attemptId = HostedOAuthAttemptIdSchema.parse(`hoa_${crypto.randomUUID()}`);
    const result = {
      attemptId,
      expiresAt: "2030-01-01T00:00:00.000Z",
      failureCode: null,
      retryGeneration: 0,
      status: "sealed",
    };
    const fetch = vi.fn(async () => Response.json(result));
    const broker = new HostedOAuthBrokerClient({
      fetch,
      hostCredential: "osc_host",
      issuer: new URL("https://accounts.example.test"),
    });
    await expect(broker.returnAttempt(attemptId, "r".repeat(43))).resolves.toEqual(result);
    const [url, init] = fetch.mock.calls[0]! as unknown as [URL, RequestInit];
    expect(url.toString()).toBe(
      `https://accounts.example.test/v1/host/oauth-broker/attempts/${attemptId}/return`,
    );
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer osc_host");
    expect(JSON.parse(String(init.body))).toEqual({ attemptId, returnProof: "r".repeat(43) });
    await expect(broker.returnAttempt(attemptId, "bad")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(Response.json({ ...result, status: "held" }));
    await expect(broker.returnAttempt(attemptId, "r".repeat(43))).rejects.toThrow();
  });

  it.each(["request", "response"])(
    "makes %s transport failures retryable without exposing the return proof",
    async (phase) => {
      const broker = new HostedOAuthBrokerClient({
        fetch: async () => {
          if (phase === "request") throw new Error("network");
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("response interrupted"));
              },
            }),
          );
        },
        hostCredential: "osc_host",
        issuer: new URL("https://accounts.example.test"),
      });
      await expect(
        broker.returnAttempt(
          HostedOAuthAttemptIdSchema.parse(`hoa_${crypto.randomUUID()}`),
          "r".repeat(43),
        ),
      ).rejects.toMatchObject({
        retryable: true,
        code: "conflict",
        message: "Opensteer hosted OAuth service is unavailable",
      });
    },
  );
  it("authenticates and validates hosted revocation requests and responses", async () => {
    const transactionId = `hov_${crypto.randomUUID()}`;
    const request = CreatePluginOAuthRevocationRequestSchema.parse({
      kind: "plugin" as const,
      binding: {
        accountSubject: {
          issuer: "https://accounts.example.test",
          subject: `acct_${crypto.randomUUID()}`,
        },
        accountLinkGeneration: "g".repeat(43),
        deploymentAuthorityDigest: "d".repeat(43),
        hostPublicKey: "h".repeat(43),
        requirementDigest: "r".repeat(43),
        redirectUrl: "https://accounts.example.test/v1/oauth-broker/callback/discord",
      },
      brokerSealedCredential: {
        ciphertext: "Y2lwaGVydGV4dA",
        ephemeralPublicKey: "A".repeat(43),
        nonce: "B".repeat(16),
        tag: "C".repeat(22),
        version: 1 as const,
      },
      expiresAt: "2030-01-01T00:00:00.000Z",
      provider: "discord",
      registryRevision: 1,
      requestedScopes: ["identify"],
      transactionId,
    });
    let calls = 0;
    const broker = new HostedOAuthBrokerClient({
      fetch: async (input, init) => {
        calls += 1;
        expect(input.toString()).toBe(
          "https://accounts.example.test/v1/host/oauth-broker/revocations",
        );
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers)).toMatchObject(
          new Headers({
            accept: "application/json",
            authorization: "Bearer osc_test-credential",
            "content-type": "application/json",
          }),
        );
        expect(JSON.parse(String(init?.body))).toEqual(request);
        return Response.json({ revoked: true, transactionId });
      },
      hostCredential: "osc_test-credential",
      issuer: new URL("https://accounts.example.test"),
    });

    await expect(broker.revokePlugin(request)).resolves.toEqual({ revoked: true, transactionId });
    const untrusted = { ...request, untrusted: true };
    await expect(broker.revokePlugin(untrusted)).rejects.toThrow();
    expect(calls).toBe(1);

    const invalidResponse = client(() => Response.json({ revoked: false, transactionId }));
    await expect(invalidResponse.revokePlugin(request)).rejects.toThrow();
  });

  it("keeps the public issuer in bindings while using the configured control API transport", async () => {
    let requestedOrigin = "";
    let requestedPath = "";
    const broker = new HostedOAuthBrokerClient({
      fetch: async (input) => {
        const requestedUrl = new URL(input instanceof Request ? input.url : input.toString());
        requestedOrigin = requestedUrl.origin;
        requestedPath = `${requestedUrl.pathname}${requestedUrl.search}`;
        return Response.json({
          pluginProviders: {},
          pluginOAuth: 1,
          pluginCallbackRelay: 1,
          appFinish: 1,
          appReturnPort: 1,
          encryptionPublicKey: "A".repeat(43),
          issuer: "https://accounts.example.test",
        });
      },
      hostCredential: "osc_test-credential",
      issuer: new URL("https://accounts.example.test"),
      serviceOrigin: new URL("https://account-control.internal.test"),
    });
    await expect(broker.metadata()).resolves.toMatchObject({
      issuer: "https://accounts.example.test",
    });
    expect(requestedOrigin).toBe("https://account-control.internal.test");
    expect(requestedPath).toBe("/v1/oauth-broker/metadata?version=5");
    expect(broker.callbackUrl("slack")).toBe(
      "https://accounts.example.test/v1/oauth-broker/callback/slack",
    );
  });

  it("falls back to v4 when the live broker only supports legacy metadata", async () => {
    const versions: string[] = [];
    const broker = client((input) => {
      const version = new URL(input.toString()).searchParams.get("version")!;
      versions.push(version);
      if (version === "5")
        return Response.json(
          { error: { code: "bad_request", message: "Unsupported" } },
          { status: 400 },
        );
      return Response.json({
        pluginProviders: {},
        pluginOAuth: 1,
        appFinish: 1,
        appReturnPort: 1,
        encryptionPublicKey: "A".repeat(43),
        issuer: "https://accounts.example.test",
      });
    });
    await expect(broker.metadata()).resolves.toMatchObject({ pluginProviders: {} });
    expect(versions).toEqual(["5", "4"]);
  });

  it("surfaces the Account service's code and sentence instead of a 500", async () => {
    const broker = client(
      () =>
        new Response(
          JSON.stringify({
            error: { code: "forbidden", message: "Hosted OAuth deployment authority changed" },
          }),
          { headers: { "content-type": "application/json" }, status: 403 },
        ),
    );
    const error = await broker.metadata().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OpensteerError);
    expect(error).toMatchObject({
      code: "forbidden",
      message:
        "Opensteer Account refused the hosted OAuth request: Hosted OAuth deployment authority changed",
      retryable: false,
    });
  });

  it("keeps an unrecognised refusal actionable and marks server faults retryable", async () => {
    const broker = client(() => new Response("upstream down", { status: 503 }));
    const error = await broker.metadata().catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: "conflict", retryable: true });
    expect((error as Error).message).toContain("HTTP 503");
  });
});
