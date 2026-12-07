import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import {
  browserSourceInvitationSigningBytes,
  browserSourcePairChallengeBytes,
  encodeBrowserSourceInvitation,
  hostDiscoverySigningBytes,
} from "@opensteer/deployment-authority";
import { opensteerChromeNativeHostName } from "@opensteer/browser-source-wire/native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestNativeInvitation } from "./host.js";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

async function makeSignedInvitation(
  origin: string,
  deploymentId: string,
  deploymentName = "Tim's Mac",
) {
  const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const spki = toBase64Url(
    new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey)),
  );
  const signBytes = async (bytes: Uint8Array): Promise<string> => {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return toBase64Url(
      new Uint8Array(await crypto.subtle.sign("Ed25519", keyPair.privateKey, buffer)),
    );
  };
  const discoveryDoc = {
    canonicalOrigin: origin,
    deploymentId: DeploymentIdSchema.parse(deploymentId),
    hostInstanceId: HostInstanceIdSchema.parse("hst_22222222-2222-4222-8222-222222222222"),
    hostKey: { algorithm: "Ed25519" as const },
    deploymentShape: { kind: "personal" as const },
  };
  const authority = {
    document: discoveryDoc,
    publicKey: { algorithm: "Ed25519" as const, spki },
    signature: await signBytes(hostDiscoverySigningBytes(discoveryDoc)),
  };
  const doc = {
    authority,
    code: `code-${"x".repeat(32)}`,
    deploymentName,
    destinations: [{ origin, route: null }],
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    version: 2 as const,
  };
  return {
    invitation: encodeBrowserSourceInvitation({
      ...doc,
      signature: await signBytes(browserSourceInvitationSigningBytes(doc)),
    }),
    signBytes,
    spki,
  };
}

describe("requestNativeInvitation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends connect v1 to com.opensteer.chrome and parses a valid reply", async () => {
    const sendNativeMessage = vi.fn(async () => ({
      defaultName: "Chrome on Test Mac",
      invitation: "opensteer-browser-source:abc",
      ok: true,
    }));
    vi.stubGlobal("chrome", { runtime: { sendNativeMessage } });

    await expect(requestNativeInvitation()).resolves.toEqual({
      defaultName: "Chrome on Test Mac",
      invitation: "opensteer-browser-source:abc",
      ok: true,
    });
    expect(sendNativeMessage).toHaveBeenCalledWith(opensteerChromeNativeHostName, {
      type: "connect",
      version: 1,
    });
  });

  it("returns not-running when Chrome reports the native host is absent", async () => {
    const sendNativeMessage = vi.fn(async () => {
      throw new Error("Specified native messaging host not found.");
    });
    vi.stubGlobal("chrome", { runtime: { sendNativeMessage } });

    await expect(requestNativeInvitation()).resolves.toEqual({
      ok: false,
      reason: "not-running",
    });
  });
});

describe("worker native messaging auto-connect", () => {
  let stored: Record<string, unknown>;
  let messageListener:
    | ((
        request: unknown,
        sender: { frameId?: number; id?: string; url?: string },
        sendResponse: (response: unknown) => void,
      ) => boolean | void)
    | null;
  let sendNativeMessage: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  let fetchMock: ReturnType<
    typeof vi.fn<(input: URL | string, init?: RequestInit) => Promise<Response>>
  >;
  let openedSockets: string[];

  beforeEach(() => {
    vi.resetModules();
    stored = {};
    messageListener = null;
    openedSockets = [];
    sendNativeMessage = vi.fn<() => Promise<unknown>>(async () => ({
      ok: false,
      reason: "not-signed-in",
    }));
    fetchMock = vi.fn<(input: URL | string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(null, { status: 404 }),
    );

    class FakeWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      readyState = FakeWebSocket.CONNECTING;
      readonly #listeners = new Map<string, Array<() => void>>();
      constructor(url: string) {
        openedSockets.push(url);
        queueMicrotask(() => {
          for (const listener of this.#listeners.get("close") ?? []) listener();
        });
      }
      addEventListener(event: string, listener: () => void): void {
        const list = this.#listeners.get(event) ?? [];
        list.push(listener);
        this.#listeners.set(event, list);
      }
      close(): void {}
      send(): void {}
    }

    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("chrome", {
      action: {
        setBadgeBackgroundColor: vi.fn(async () => undefined),
        setBadgeText: vi.fn(async () => undefined),
        setBadgeTextColor: vi.fn(async () => undefined),
      },
      alarms: {
        create: vi.fn(async () => undefined),
        onAlarm: { addListener: vi.fn() },
      },
      notifications: {
        clear: vi.fn(async () => true),
        create: vi.fn(async () => "n"),
        getAll: vi.fn(async () => ({})),
        onButtonClicked: { addListener: vi.fn() },
      },
      permissions: { contains: vi.fn(async () => true) },
      runtime: {
        getManifest: () => ({ version: "0.1.0" }),
        getPlatformInfo: async () => ({ os: "mac" }),
        getURL: (p: string) => `chrome-extension://oikoblakkddmchfnkdmhfcnljnadohkp/${p}`,
        id: "oikoblakkddmchfnkdmhfcnljnadohkp",
        onInstalled: { addListener: vi.fn() },
        onMessage: {
          addListener: (listener: NonNullable<typeof messageListener>) => {
            messageListener = listener;
          },
        },
        onStartup: { addListener: vi.fn() },
        reload: vi.fn(),
        sendNativeMessage,
      },
      storage: {
        local: {
          get: async () => structuredClone(stored),
          set: async (items: Record<string, unknown>) => {
            Object.assign(stored, structuredClone(items));
          },
          setAccessLevel: vi.fn(async () => undefined),
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function ask(request: unknown): Promise<unknown> {
    return await new Promise((resolve) => {
      messageListener!(
        request,
        {
          frameId: 0,
          id: "oikoblakkddmchfnkdmhfcnljnadohkp",
          url: "chrome-extension://oikoblakkddmchfnkdmhfcnljnadohkp/popup.html",
        },
        resolve,
      );
    });
  }

  it("reports needs-desktop when native host is unavailable and connects when it succeeds, preserving earlier connections", async () => {
    const earlier = {
      canonicalOrigin: "https://older.opensteer.test",
      connectedAt: 1,
      deploymentId: "dep_99999999-9999-4999-8999-999999999999",
      deploymentName: "Older Opensteer",
      excludedOrigins: ["https://older.opensteer.test"],
      name: "Earlier Chrome",
      newShares: [],
      origin: "https://older.opensteer.test",
      publicKey: "A".repeat(59),
      routeGeneration: null,
      schema: 2,
      sharedSites: {},
      sourceId: "bsr_99999999-9999-4999-8999-999999999999",
      stoppedSites: [],
      token: "T".repeat(43),
    };
    stored.connections = [earlier];

    await import("./worker.js");
    await vi.waitFor(async () => {
      const reply = (await ask({ type: "ui.status" })) as {
        ok: boolean;
        value: { connections: { sourceId: string }[]; nativeState: string };
      };
      expect(reply.ok).toBe(true);
      expect(reply.value.connections.map((item) => item.sourceId)).toEqual([earlier.sourceId]);
    });

    // Now simulate native host returning a signed invitation for this Mac's Opensteer.
    const origin = "http://127.0.0.1:4310";
    const signed = await makeSignedInvitation(origin, "dep_11111111-1111-4111-8111-111111111111");
    sendNativeMessage.mockResolvedValue({
      defaultName: "Chrome on Device Mac",
      invitation: signed.invitation,
      ok: true,
    });
    fetchMock.mockImplementation(async (input: URL | string, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.href;
      if (url.endsWith("/internal/v1/browser-sources/pair/challenge")) {
        const body = JSON.parse(String(init?.body)) as {
          nonce: string;
          origin: string;
          routeGeneration: number | null;
        };
        return new Response(
          JSON.stringify({
            signature: await signed.signBytes(browserSourcePairChallengeBytes(body)),
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      if (url.endsWith("/internal/v1/browser-sources/pair")) {
        const body = JSON.parse(String(init?.body)) as { name: string };
        expect(body.name).toBe("Chrome on Device Mac");
        return new Response(
          JSON.stringify({
            sourceId: "bsr_11111111-1111-4111-8111-111111111111",
            token: "N".repeat(43),
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    });

    const connectedReply = (await ask({ type: "ui.connect.local" })) as {
      ok: boolean;
      value: { connections: { name: string; sourceId: string }[]; nativeState: string };
    };
    expect(connectedReply.ok).toBe(true);
    expect(connectedReply.value.connections.map((item) => item.sourceId)).toEqual([
      earlier.sourceId,
      "bsr_11111111-1111-4111-8111-111111111111",
    ]);
    expect(openedSockets.some((url) => url.startsWith("ws://127.0.0.1:4310/"))).toBe(true);
  });
});
