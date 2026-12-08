import { generateKeyPairSync } from "node:crypto";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { signHostDiscovery, signMainComputerTransferProof } from "../identity/host-keys.js";
import {
  MainComputerAccountClient,
  MainComputerAccountError,
  MainComputerAccountUnreachable,
  accountUnavailable,
} from "./main-computer-account-client.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const hostCredential = `osc_${"a".repeat(43)}`;
const deploymentCredential = `osc_${"b".repeat(43)}`;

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
      json({ status: "current", epoch: 1, leaseSeconds: 3600, leaseGeneration: 1, transfer: null }),
    );
    const answer = await account.lease({
      deploymentId,
      hostInstanceId,
      epoch: 1,
      mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
    });
    expect(answer).toEqual({
      status: "current",
      epoch: 1,
      leaseSeconds: 3600,
      leaseGeneration: 1,
      transfer: null,
    });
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
        return json({ deploymentCredential, epoch: 2 });
      }) as typeof globalThis.fetch,
    });
    const keys = generateKeyPairSync("ed25519");
    const completionToken = `otc_${"t".repeat(43)}`;
    const request = {
      completionToken,
      authorityEnvelope: signHostDiscovery(keys, {
        canonicalOrigin: "http://127.0.0.1:4310",
        deploymentId,
        hostInstanceId,
        hostKey: { algorithm: "Ed25519" },
        deploymentShape: { kind: "personal" },
      }),
      proof: signMainComputerTransferProof(keys, {
        transferId: "trf/9",
        deploymentId,
        fromEpoch: 1,
        hostInstanceId,
        completionToken,
      }),
      mainComputer: { kind: "mac" as const, name: "Studio Mac" },
    };
    const answer = await account.completeTransfer("trf/9", request);
    expect(answer).toEqual({ deploymentCredential, epoch: 2 });
    expect(requests).toEqual([
      {
        url: "https://account.example/v1/host/transfers/trf%2F9/complete",
        method: "POST",
        auth: null,
        body: request,
      },
    ]);
  });

  it("reads a main-computer refusal reason only from a 409 conflict", async () => {
    const refusal = (status: number, code: string) =>
      client(() =>
        json({ error: { code, message: "moved", reason: "main-computer-epoch-moved" } }, status),
      )
        .account.abortBackup("bkp_1")
        .catch((cause: unknown) => cause);
    const moved = await refusal(409, "conflict");
    expect(moved).toBeInstanceOf(MainComputerAccountError);
    expect(moved).toMatchObject({ status: 409, refusal: "main-computer-epoch-moved" });
    expect(await refusal(403, "forbidden")).toMatchObject({ status: 403, refusal: null });
    expect(await refusal(409, "forbidden")).toMatchObject({ status: 409, refusal: null });
  });
});
