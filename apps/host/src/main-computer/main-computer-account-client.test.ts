import { generateKeyPairSync } from "node:crypto";
import { hostOffersCloudComputerHeader } from "@opensteer/control-plane-protocol/main-computer";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { AccountUnreachable } from "../access/account-directory-client.js";
import { signHostDiscovery, signMainComputerTransferProof } from "../identity/host-keys.js";
import {
  MainComputerAccountClient,
  MainComputerAccountError,
  accountUnavailable,
} from "./main-computer-account-client.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const hostCredential = `osc_${"a".repeat(43)}`;
const deploymentCredential = `osc_${"b".repeat(43)}`;

function client(answer: (url: URL, init: RequestInit) => Response) {
  const requests: {
    url: string;
    method: string;
    auth: string | null;
    offers?: string;
    ahead?: string | undefined;
    aiPlans?: string | undefined;
    body: unknown;
  }[] = [];
  const fetch = (async (input: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const offers = headers.get(hostOffersCloudComputerHeader);
    requests.push({
      url: input.toString(),
      method: init.method ?? "GET",
      auth: headers.get("authorization"),
      ...(offers === null
        ? {}
        : {
            offers,
            ahead: headers.get("x-opensteer-copies-ahead") ?? undefined,
            aiPlans: headers.get("x-opensteer-reads-ai-plans") ?? undefined,
          }),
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
  it("accepts a wake answer from an Account five seconds away", async () => {
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        ms <= 5100 ? AbortSignal.abort() : new AbortController().signal,
      );
    try {
      const { account } = client((_url, init) => {
        init.signal?.throwIfAborted();
        return json({ phase: "wake", token: "held" });
      });
      expect(await account.idle("poll", "held")).toEqual({ phase: "wake", token: "held" });
    } finally {
      timeout.mockRestore();
    }
  });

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
        // Beside the body: an earlier Account refuses a lease whose body says more than this.
        offers: "1",
        ahead: "1",
        aiPlans: "1",
        body: {
          deploymentId,
          hostInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
        },
      },
    ]);
  });

  it("cancels a transfer with DELETE, accepting an empty answer", async () => {
    const { account, requests } = client(() => new Response(null, { status: 204 }));
    await account.cancelTransfer("trf/1");
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "DELETE https://account.example/v1/host/transfers/trf%2F1",
    ]);
  });

  it("begins a transfer that serves its own archive, and says when that archive is ready", async () => {
    const { account, requests } = client((url) =>
      url.pathname.endsWith("/archive")
        ? new Response(null, { status: 204 })
        : json({ transferId: "dtr_1", state: "preparing" }),
    );
    expect(
      await account.beginTransfer({
        deploymentId,
        hostInstanceId,
        epoch: 1,
        target: { kind: "cloud-computer", computerId: "cc_1" },
        archive: "source",
      }),
    ).toEqual({ transferId: "dtr_1", state: "preparing" });
    const ready = {
      dataKey: Buffer.alloc(32, 7).toString("base64"),
      downloadToken: `otd_${"d".repeat(43)}`,
      sizeBytes: 1234,
      manifest: {
        archiveId: "arc_1",
        createdAt: "2026-12-09T12:00:00.000Z",
        quiesced: true,
        sourceEpoch: 1,
        hostVersion: "0.1.900",
        postgresMajor: 17,
        latestMigration: "0001",
      },
    };
    await account.attachTransferArchive("dtr_1", ready);
    expect(requests).toEqual([
      {
        url: "https://account.example/v1/host/transfers",
        method: "POST",
        auth: `Bearer ${hostCredential}`,
        body: {
          deploymentId,
          hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: "cc_1" },
          archive: "source",
        },
      },
      {
        url: "https://account.example/v1/host/transfers/dtr_1/archive",
        method: "POST",
        auth: `Bearer ${hostCredential}`,
        body: ready,
      },
    ]);
  });

  it("reads an unreachable Account and a 5xx as unknown, a 4xx as a refusal", async () => {
    const { account } = client(() => json({ error: { code: "conflict", message: "no" } }, 409));
    const refused = await account.cancelTransfer("dtr_1").catch((error: unknown) => error);
    expect(accountUnavailable(refused)).toBe(false);
    const offline = new MainComputerAccountClient({
      accountLink: async () => ({ issuer: "https://account.example", hostCredential }),
      fetch: (async () => {
        throw new TypeError("network down");
      }) as typeof globalThis.fetch,
    });
    const error = await offline.cancelTransfer("dtr_1").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AccountUnreachable);
    expect(accountUnavailable(error)).toBe(true);
    const busy = client(() => json({}, 503));
    expect(
      accountUnavailable(
        await busy.account.cancelTransfer("dtr_1").catch((cause: unknown) => cause),
      ),
    ).toBe(true);
  });

  it("reads an answer cut short as an unreachable Account, and one it can’t use as an error", async () => {
    const request = {
      deploymentId,
      hostInstanceId,
      epoch: 1,
      mainComputer: { kind: "mac", name: "Mac" },
    } as const;
    const cut = (status: number) =>
      client(
        () =>
          new Response(
            new ReadableStream({
              start: (body) => body.enqueue(new TextEncoder().encode('{"status":')),
              pull: (body) => body.error(new TypeError("terminated")),
            }),
            { status },
          ),
      ).account.lease(request);
    await expect(cut(200)).rejects.toBeInstanceOf(AccountUnreachable);
    // A refusal was answered, though its reason was lost.
    await expect(cut(409)).rejects.toMatchObject({ status: 409, refusal: null });
    const garbled = client(() => new Response('{"status":'));
    await expect(garbled.account.lease(request)).rejects.toThrow(/invalid JSON/u);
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
        .account.cancelTransfer("dtr_1")
        .catch((cause: unknown) => cause);
    const moved = await refusal(409, "conflict");
    expect(moved).toBeInstanceOf(MainComputerAccountError);
    expect(moved).toMatchObject({ status: 409, refusal: "main-computer-epoch-moved" });
    expect(await refusal(403, "forbidden")).toMatchObject({ status: 403, refusal: null });
    expect(await refusal(409, "forbidden")).toMatchObject({ status: 409, refusal: null });
  });
});
