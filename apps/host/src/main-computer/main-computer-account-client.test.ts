import { generateKeyPairSync, sign } from "node:crypto";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import {
  HostDiscoveryDocumentSchema,
  hostDiscoverySigningBytes,
} from "@opensteer/deployment-authority";
import { describe, expect, it } from "vitest";
import {
  MainComputerAccountClient,
  MainComputerAccountUnreachable,
  accountUnavailable,
} from "./main-computer-account-client.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const hostCredential = `osc_${"a".repeat(43)}`;

function client(answer: (url: URL, init: RequestInit) => Response) {
  const requests: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const fetch = (async (input: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    requests.push({
      url: input.toString(),
      method: init.method ?? "GET",
      auth: headers.get("authorization"),
      body: typeof init.body === "string" ? JSON.parse(init.body) : (init.body ?? null),
    });
    return answer(input, init);
  }) as typeof globalThis.fetch;
  return {
    requests,
    account: new MainComputerAccountClient({
      accountLink: async () => ({ issuer: "https://account.example", hostCredential }),
      fetch,
    }),
  };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("MainComputerAccountClient", () => {
  it("renews the lease with the Host credential at the contract's path", async () => {
    const { account, requests } = client(() =>
      json({ status: "current", epoch: 1, leaseSeconds: 3600, transfer: null }),
    );
    const answer = await account.lease({
      deploymentId,
      hostInstanceId,
      epoch: 1,
      mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
    });
    expect(answer).toEqual({ status: "current", epoch: 1, leaseSeconds: 3600, transfer: null });
    expect(requests).toEqual([
      {
        url: "https://account.example/v1/host/lease",
        method: "POST",
        auth: `Bearer ${hostCredential}`,
        body: {
          deploymentId,
          hostInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
        },
      },
    ]);
  });

  it("aborts a backup and cancels a transfer with DELETE, accepting an empty answer", async () => {
    const { account, requests } = client(() => new Response(null, { status: 204 }));
    await account.abortBackup("bkp_1");
    await account.cancelTransfer("trf/1");
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "DELETE https://account.example/v1/host/backups/bkp_1",
      "DELETE https://account.example/v1/host/transfers/trf%2F1",
    ]);
  });

  it("returns a part's ETag, and reads an unreachable Account and a 5xx as unknown, a 4xx as a refusal", async () => {
    const { account } = client((url) =>
      url.hostname === "storage.example"
        ? new Response(null, { status: 200, headers: { etag: '"e1"' } })
        : json({ error: { code: "conflict", message: "no" } }, 409),
    );
    expect(
      await account.uploadPart(
        { url: "https://storage.example/part/1", headers: {} },
        new Uint8Array([1]),
      ),
    ).toBe('"e1"');
    const refused = await account
      .beginBackup({
        deploymentId,
        hostInstanceId,
        epoch: 1,
        archiveId: "arc_1",
        quiesced: false,
      })
      .catch((error: unknown) => error);
    expect(accountUnavailable(refused)).toBe(false);
    const offline = new MainComputerAccountClient({
      accountLink: async () => ({ issuer: "https://account.example", hostCredential }),
      fetch: (async () => {
        throw new TypeError("network down");
      }) as typeof globalThis.fetch,
    });
    const error = await offline.abortBackup("bkp_1").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(MainComputerAccountUnreachable);
    expect(accountUnavailable(error)).toBe(true);
    const busy = client(() => json({}, 503));
    expect(
      accountUnavailable(await busy.account.abortBackup("bkp_1").catch((cause: unknown) => cause)),
    ).toBe(true);
  });

  it("completes a transfer without a Host bearer credential using the account issuer", async () => {
    const requests: { url: string; method: string; auth: string | null; body: unknown }[] = [];
    const account = new MainComputerAccountClient({
      accountLink: async () => null,
      accountIssuer: async () => "https://account.example",
      fetch: (async (input: URL, init: RequestInit) => {
        const headers = new Headers(init.headers);
        requests.push({
          url: input.toString(),
          method: init.method ?? "GET",
          auth: headers.get("authorization"),
          body: typeof init.body === "string" ? JSON.parse(init.body) : null,
        });
        return json({ deploymentCredential: "cred_target", epoch: 2, leaseSeconds: 3600 });
      }) as typeof globalThis.fetch,
    });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const document = HostDiscoveryDocumentSchema.parse({
      canonicalOrigin: "http://127.0.0.1:4310",
      deploymentId,
      hostInstanceId,
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    });
    const proof = {
      document,
      publicKey: {
        algorithm: "Ed25519" as const,
        spki: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      },
      signature: sign(null, hostDiscoverySigningBytes(document), privateKey).toString("base64url"),
    };
    const answer = await account.completeTransfer("trf/9", {
      completionToken: "tok_secret",
      hostInstanceId,
      epoch: 2,
      proof,
      mainComputer: { kind: "mac", name: "Studio Mac" },
    });
    expect(answer).toEqual({ deploymentCredential: "cred_target", epoch: 2, leaseSeconds: 3600 });
    expect(requests).toEqual([
      {
        url: "https://account.example/v1/host/transfers/trf%2F9/complete",
        method: "POST",
        auth: null,
        body: {
          completionToken: "tok_secret",
          hostInstanceId,
          epoch: 2,
          proof,
          mainComputer: { kind: "mac", name: "Studio Mac" },
        },
      },
    ]);
  });
});
