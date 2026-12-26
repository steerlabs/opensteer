import { BrowserSourceIdSchema, DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import {
  browserSourceChallengeBytes,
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
  const issue = async (code: string) =>
    encodeBrowserSourceInvitation({
      ...doc,
      code,
      signature: await signBytes(browserSourceInvitationSigningBytes({ ...doc, code })),
    });
  return {
    invitation: await issue(doc.code),
    issue,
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

  it("uses the original request with an older desktop that rejects the new field", async () => {
    const sendNativeMessage = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" })
      .mockResolvedValueOnce({ ok: true, invitation: "older" });
    vi.stubGlobal("chrome", { runtime: { sendNativeMessage } });
    const profiles = [
      {
        deploymentId: DeploymentIdSchema.parse("dep_11111111-1111-4111-8111-111111111111"),
        sourceId: BrowserSourceIdSchema.parse("bsr_11111111-1111-4111-8111-111111111111"),
      },
    ];
    await expect(requestNativeInvitation(profiles)).resolves.toEqual({
      ok: true,
      invitation: "older",
    });
    expect(sendNativeMessage).toHaveBeenCalledTimes(2);
    expect(sendNativeMessage).toHaveBeenLastCalledWith(opensteerChromeNativeHostName, {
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
  let answer: ((frame: Record<string, unknown>) => Promise<unknown>) | undefined;
  let lastSocket: { receive(frame: unknown): void } | null;
  let notificationClickListener: ((id: string) => void) | null;
  let sentFrames: Record<string, unknown>[];
  let fakeCookies: Array<{
    domain: string;
    hostOnly: boolean;
    httpOnly: boolean;
    name: string;
    partitionKey?: { hasCrossSiteAncestor?: boolean; topLevelSite?: string };
    path: string;
    sameSite: "no_restriction" | "lax" | "strict" | "unspecified";
    secure: boolean;
    session: boolean;
    value: string;
  }>;
  let blockedOrigins: Set<string>;

  beforeEach(() => {
    // A stopped worker loses its timers. A previous boot must never poll the next profile.
    vi.useFakeTimers();
    vi.resetModules();
    stored = {};
    messageListener = null;
    openedSockets = [];
    answer = undefined;
    lastSocket = null;
    notificationClickListener = null;
    sentFrames = [];
    fakeCookies = [];
    blockedOrigins = new Set();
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
      readonly #listeners = new Map<string, Array<(event?: unknown) => void>>();
      constructor(url: string) {
        openedSockets.push(url);
        lastSocket = { receive: (frame) => this.receive(frame) };
        queueMicrotask(() => {
          if (answer) this.readyState = FakeWebSocket.OPEN;
          for (const listener of this.#listeners.get(answer ? "open" : "close") ?? []) listener();
        });
      }
      addEventListener(event: string, listener: () => void): void {
        const list = this.#listeners.get(event) ?? [];
        list.push(listener);
        this.#listeners.set(event, list);
      }
      close(): void {}
      receive(frame: unknown): void {
        for (const listener of this.#listeners.get("message") ?? []) {
          listener({ data: JSON.stringify(frame) });
        }
      }
      send(raw: string): void {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        sentFrames.push(parsed);
        void answer!(parsed).then((reply) => {
          if (reply === undefined) return;
          for (const listener of this.#listeners.get("message") ?? []) {
            listener({ data: JSON.stringify(reply) });
          }
        });
      }
    }

    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("chrome", {
      action: {
        openPopup: vi.fn(async () => undefined),
        setBadgeBackgroundColor: vi.fn(async () => undefined),
        setBadgeText: vi.fn(async () => undefined),
        setBadgeTextColor: vi.fn(async () => undefined),
      },
      alarms: {
        create: vi.fn(async () => undefined),
        onAlarm: { addListener: vi.fn() },
      },
      cookies: {
        getAll: vi.fn(async (details: { domain?: string }) =>
          details.domain
            ? fakeCookies.filter(
                (c) =>
                  c.domain.replace(/^\./u, "") === details.domain ||
                  c.domain.replace(/^\./u, "").endsWith(`.${details.domain}`),
              )
            : [...fakeCookies],
        ),
      },
      notifications: {
        clear: vi.fn(async () => true),
        create: vi.fn(async () => "n"),
        getAll: vi.fn(async () => ({})),
        onButtonClicked: { addListener: vi.fn() },
        onClicked: {
          addListener: (listener: (id: string) => void) => {
            notificationClickListener = listener;
          },
        },
      },
      permissions: {
        contains: vi.fn(async ({ origins }: { origins: string[] }) =>
          origins.every((o) => !blockedOrigins.has(o)),
        ),
      },
      runtime: {
        getManifest: () => ({
          action: { default_popup: "b/build123/popup.html" },
          version: "0.1.0",
        }),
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
      tabs: {
        create: vi.fn(async () => ({})),
        get: vi.fn(async () => ({})),
        getCurrent: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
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

  const origin = "http://127.0.0.1:4310";
  const deploymentId = "dep_11111111-1111-4111-8111-111111111111";
  const sourceId = BrowserSourceIdSchema.parse("bsr_11111111-1111-4111-8111-111111111111");

  function savedEnd(schema: number, spki: string) {
    return {
      schema,
      origin,
      sourceId,
      token: "T".repeat(43),
      name: "Helium",
      connectedAt: 1,
      deploymentName: "Home",
      stoppedSites: [],
      sharedSites: {},
      ...(schema === 1
        ? {
            ended: true,
            authority: { publicKey: { spki }, document: { deploymentId, canonicalOrigin: origin } },
          }
        : { held: { state: "ended" }, publicKey: spki, deploymentId, canonicalOrigin: origin }),
    };
  }

  async function proof(
    signed: Awaited<ReturnType<typeof makeSignedInvitation>>,
    nonce: string,
    id = sourceId,
  ) {
    const signature = await signed.signBytes(
      browserSourceChallengeBytes({ nonce, origin, routeGeneration: null, sourceId: id }),
    );
    return { type: "source.proof", nonce, signature, wire: 5 };
  }

  it.each([
    { schema: 1, upgrade: true },
    { schema: 2, upgrade: true },
    { schema: 1, upgrade: false },
    { schema: 2, upgrade: false },
    { schema: 2, upgrade: false, hint: "stored" },
    { schema: 2, upgrade: true, hint: "stored" },
    { schema: 2, upgrade: false, hint: "hello" },
    { schema: 2, upgrade: true, hint: "hello" },
  ])(
    "checks a schema $schema end once, including across restarts (upgrade=$upgrade, hint=$hint)",
    async ({ schema, upgrade, hint }) => {
      const signed = await makeSignedInvitation(origin, deploymentId);
      const saved = savedEnd(schema, signed.spki);
      stored.connections = [
        hint === "stored"
          ? { ...saved, held: { state: "ended", connectAgain: true } }
          : hint === "hello"
            ? { ...saved, held: undefined }
            : saved,
      ];
      const frames: unknown[] = [];
      answer = async (frame) => {
        frames.push(frame.type);
        if (frame.type === "source.challenge") {
          return proof(signed, String(frame.nonce));
        }
        return {
          type: "source.error",
          code: "source-unauthorized",
          ...(upgrade || frame.type === "source.hello" ? { connectAgain: true } : {}),
        };
      };
      for (const boot of [1, 2]) {
        vi.clearAllTimers();
        vi.resetModules();
        await import("./worker.js");
        await vi.waitFor(async () => {
          expect(await ask({ type: "ui.status" })).toMatchObject({
            value: { connections: [{ state: upgrade ? "waiting-for-desktop" : "ended" }] },
          });
          expect(sendNativeMessage).toHaveBeenCalledTimes(upgrade ? boot : 0);
        });
        expect(stored.connections).toMatchObject([
          { held: { state: "ended", endReason: upgrade ? "upgrade" : "disconnected" } },
        ]);
        expect(frames).toEqual([
          ...(hint === "hello" ? ["source.challenge", "source.hello"] : []),
          "source.challenge",
          "source.check",
        ]);
        expect(chrome.notifications?.create).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps an unanswered check pending until a later wake, even if the Host sends ready", async () => {
    const signed = await makeSignedInvitation(origin, deploymentId);
    stored.connections = [savedEnd(2, signed.spki)];
    let checks = 0;
    answer = async (frame) => {
      if (frame.type === "source.challenge") return proof(signed, String(frame.nonce));
      expect(frame.type).toBe("source.check");
      checks += 1;
      return checks === 1
        ? { type: "source.ready", sourceId }
        : { type: "source.error", code: "source-unauthorized", connectAgain: true };
    };
    await import("./worker.js");
    await vi.waitFor(async () => {
      expect(await ask({ type: "ui.status" })).toMatchObject({
        value: { connections: [{ state: "offline" }] },
      });
    });
    expect(sendNativeMessage).not.toHaveBeenCalled();
    expect(stored.connections).toMatchObject([{ held: { state: "ended" } }]);
    const wake = vi.mocked(chrome.alarms.onAlarm.addListener).mock.calls[0]![0];
    wake({ name: "reconnect" });
    await vi.waitFor(() => expect(sendNativeMessage).toHaveBeenCalledOnce());
    expect(checks).toBe(2);
  });

  it("keeps a legacy end on an unproven request to connect again", async () => {
    stored.connections = [savedEnd(2, "A".repeat(59))];
    answer = vi.fn(async () => ({
      type: "source.error",
      code: "source-unauthorized",
      connectAgain: true,
    }));
    await import("./worker.js");
    await vi.waitFor(() => expect(answer).toHaveBeenCalledOnce());
    expect(await ask({ type: "ui.status" })).toMatchObject({
      value: { connections: [{ state: "offline" }] },
    });
    expect(sendNativeMessage).not.toHaveBeenCalled();
    expect(stored.connections).toMatchObject([{ held: { state: "ended" } }]);
  });

  it("keeps recovery pinned to the same Opensteer when another desktop answers", async () => {
    stored.connections = [
      { ...savedEnd(2, "A".repeat(59)), held: { state: "ended", endReason: "upgrade" } },
    ];
    const other = await makeSignedInvitation(origin, deploymentId);
    sendNativeMessage.mockResolvedValue({ ok: true, invitation: other.invitation });
    await import("./worker.js");
    await vi.waitFor(async () => {
      expect(await ask({ type: "ui.status" })).toMatchObject({
        value: { nativeState: "needs-desktop" },
      });
    });
    expect(fetchMock).toHaveBeenCalledOnce(); // Only the local manifest, no pairing.
    expect(openedSockets).toEqual([]);
  });

  it.each([
    { scenario: "the desktop confirms replacement", confirmed: true },
    { scenario: "the desktop does not confirm replacement" },
    { scenario: "the person reconnects an ended profile", reconnect: true },
    { scenario: "an older desktop needs an update", older: true, confirmed: true },
  ])(
    "after a move, $scenario and Chrome keeps the saved site choices",
    async ({ confirmed, reconnect, older }) => {
      const before = await makeSignedInvitation(origin, deploymentId);
      const after = await makeSignedInvitation(origin, deploymentId);
      const previous = {
        ...savedEnd(2, before.spki),
        held: reconnect ? { state: "ended", endReason: "disconnected" } : undefined,
        connectedAt: Date.now() - 7 * 24 * 60 * 60 * 1000,
        stoppedSites: ["https://stopped.test"],
      };
      stored.connections = [previous];
      const nextId = BrowserSourceIdSchema.parse("bsr_22222222-2222-4222-8222-222222222222");
      const moved = { ok: true, invitation: after.invitation };
      if (older) {
        // A shipped desktop rejects the extended request. The original request succeeds,
        // but its signed invitation cannot establish that the new key succeeds this one.
        sendNativeMessage
          .mockResolvedValueOnce({ ok: false, reason: "unavailable" })
          .mockResolvedValueOnce(moved);
      }
      sendNativeMessage.mockResolvedValue(confirmed ? { ...moved, replaces: sourceId } : moved);
      const pair = vi.fn();
      fetchMock.mockImplementation(async (input, init) => {
        const path = new URL(input).pathname;
        if (path.endsWith("/pair/challenge")) {
          const challenge = JSON.parse(String(init?.body));
          return Response.json({
            signature: await after.signBytes(browserSourcePairChallengeBytes(challenge)),
          });
        }
        if (path.endsWith("/pair")) {
          pair(JSON.parse(String(init?.body)));
          answer = async (frame) =>
            frame.type === "source.challenge"
              ? proof(after, String(frame.nonce), nextId)
              : { type: "source.ready", sourceId: nextId };
          return Response.json({ sourceId: nextId, token: "N".repeat(43) });
        }
        return new Response(null, { status: 404 });
      });
      await import("./worker.js");
      await vi.advanceTimersByTimeAsync(5_000);
      if (older) {
        expect(sendNativeMessage).toHaveBeenCalledTimes(2);
        expect(sendNativeMessage).toHaveBeenLastCalledWith(opensteerChromeNativeHostName, {
          type: "connect",
          version: 1,
        });
        expect(pair).not.toHaveBeenCalled();
        expect(stored.connections).toMatchObject([
          { sourceId, publicKey: before.spki, stoppedSites: previous.stoppedSites },
        ]);
        expect(await ask({ type: "ui.status" })).toMatchObject({
          value: { connections: [{ state: "move-unconfirmed", sourceId }] },
        });
        sendNativeMessage.mockClear();
      }
      if (reconnect) expect(sendNativeMessage).not.toHaveBeenCalled();
      const requested = reconnect || older ? ask({ type: "ui.connect.local" }) : undefined;
      await vi.waitFor(async () => {
        expect(sendNativeMessage).toHaveBeenCalledOnce();
        expect(await ask({ type: "ui.status" })).toMatchObject({
          value: { nativeState: confirmed || reconnect ? "idle" : "needs-desktop" },
        });
      });
      if (confirmed || reconnect) {
        expect(await (requested ?? ask({ type: "ui.status" }))).toMatchObject({
          value: { connections: [{ state: "connected", sourceId: nextId }] },
        });
        expect(stored.connections).toMatchObject([
          {
            sourceId: nextId,
            publicKey: after.spki,
            name: previous.name,
            stoppedSites: previous.stoppedSites,
          },
        ]);
        expect(pair).toHaveBeenCalledWith(expect.objectContaining({ replaces: null }));
      } else {
        expect(pair).not.toHaveBeenCalled();
        expect(stored.connections).toMatchObject([{ sourceId, publicKey: before.spki }]);
      }
      expect(sendNativeMessage).toHaveBeenLastCalledWith(opensteerChromeNativeHostName, {
        type: "connect",
        version: 1,
        ...(reconnect ? {} : { profiles: [{ deploymentId, sourceId }] }),
      });
    },
  );

  it("recovers the exact replacement on Try again when the Home paired but the reply was lost", async () => {
    const before = await makeSignedInvitation(origin, deploymentId);
    const after = await makeSignedInvitation(origin, deploymentId);
    const previous = {
      ...savedEnd(2, before.spki),
      held: undefined,
      stoppedSites: ["https://stopped.test"],
    };
    stored.connections = [previous];
    const pending = { targetId: sourceId, pairingId: "first" };
    const replacement = BrowserSourceIdSchema.parse("bsr_22222222-2222-4222-8222-222222222222");
    const recovered = BrowserSourceIdSchema.parse("bsr_33333333-3333-4333-8333-333333333333");
    const invitation = { ok: true, invitation: after.invitation, replaces: sourceId };
    sendNativeMessage.mockResolvedValueOnce({ ...invitation, pending });
    const pair = vi.fn();
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(input).pathname;
      if (path.endsWith("/pair/challenge")) {
        return Response.json({
          signature: await after.signBytes(
            browserSourcePairChallengeBytes(JSON.parse(String(init?.body))),
          ),
        });
      }
      if (!path.endsWith("/pair")) return new Response(null, { status: 404 });
      pair(JSON.parse(String(init?.body)), stored.connections);
      if (pair.mock.calls.length === 1) throw new Error("Lost the response after retirement");
      answer = async (frame) =>
        frame.type === "source.challenge"
          ? proof(after, String(frame.nonce), recovered)
          : { type: "source.ready", sourceId: recovered };
      return Response.json({ sourceId: recovered, token: "N".repeat(43) });
    });
    await import("./worker.js");
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(pair).toHaveBeenCalledOnce());
    expect(pair.mock.calls[0]?.[1]).toMatchObject([{ sourceId, pending }]);
    expect(await ask({ type: "ui.status" })).toMatchObject({
      value: { connections: [{ state: "pairing-incomplete" }] },
    });
    vi.clearAllTimers();
    vi.resetModules();
    await import("./worker.js");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendNativeMessage).toHaveBeenCalledOnce();
    expect(await ask({ type: "ui.status" })).toMatchObject({
      value: { connections: [{ state: "pairing-incomplete" }] },
    });
    const next = { targetId: replacement, pairingId: "second" };
    sendNativeMessage.mockResolvedValueOnce({
      ...invitation,
      invitation: await after.issue(`code-${"y".repeat(32)}`),
      pending: next,
    });
    const retry = ask({ type: "ui.connect.local" });
    await vi.waitFor(() => expect(pair).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(500);
    expect(await retry).toMatchObject({
      value: { connections: [{ state: "connected", sourceId: recovered }] },
    });
    expect(sendNativeMessage).toHaveBeenLastCalledWith(opensteerChromeNativeHostName, {
      type: "connect",
      version: 1,
      profiles: [{ deploymentId, sourceId, pending }],
    });
    expect(pair.mock.calls[1]?.[1]).toMatchObject([{ sourceId, pending: next }]);
    expect(pair.mock.calls[1]?.[0].code).not.toBe(pair.mock.calls[0]?.[0].code);
    expect(pair.mock.calls.map(([body]) => body.replaces)).toEqual([null, null]);
    expect(stored.connections).toMatchObject([
      {
        sourceId: recovered,
        name: previous.name,
        stoppedSites: previous.stoppedSites,
        publicKey: after.spki,
      },
    ]);
    expect(stored.connections).toEqual([
      expect.not.objectContaining({ pending: expect.anything() }),
    ]);
  });

  it("adopts the on-disk worker before a stale worker can check or pair", async () => {
    stored.connections = [savedEnd(1, "A".repeat(59))];
    fetchMock.mockImplementation(async () =>
      Response.json({ background: { service_worker: "b/replacement/worker.js" } }),
    );
    await import("./worker.js");
    await vi.waitFor(() => expect(chrome.runtime.reload).toHaveBeenCalledOnce());
    expect(openedSockets).toEqual([]);
    expect(sendNativeMessage).not.toHaveBeenCalled();
    expect(stored.connections).toEqual([savedEnd(1, "A".repeat(59))]);
  });

  it("reports needs-desktop when native host is unavailable and connects when it succeeds, preserving earlier connections", async () => {
    const earlier = {
      canonicalOrigin: "https://older.opensteer.test",
      connectedAt: 1,
      deploymentId: "dep_99999999-9999-4999-8999-999999999999",
      deploymentName: "Older Opensteer",
      excludedOrigins: ["https://older.opensteer.test"],
      name: "Earlier Chrome",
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

  it("surfaces nativeState busy when pairing returns HTTP 429", async () => {
    const origin = "http://127.0.0.1:4310";
    const signed = await makeSignedInvitation(origin, "dep_22222222-2222-4222-8222-222222222222");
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
        return new Response(
          JSON.stringify({ error: { code: "resource_exhausted", message: "Wait a minute" } }),
          { headers: { "content-type": "application/json" }, status: 429 },
        );
      }
      return new Response(null, { status: 404 });
    });

    await import("./worker.js");
    await vi.waitFor(async () => {
      expect(await ask({ type: "ui.status" })).toMatchObject({
        ok: true,
        value: { nativeState: "busy" },
      });
    });
  });

  it("advertises canListSites, lists only permitted non-stopped non-refused sites on source.sites, and exports >20 sites with no daily limit", async () => {
    const signed = await makeSignedInvitation("https://my-opensteer.test", deploymentId);
    stored.connections = [
      {
        schema: 2,
        deploymentId,
        publicKey: signed.spki,
        canonicalOrigin: "https://my-opensteer.test",
        excludedOrigins: ["https://my-opensteer.test"],
        routeGeneration: null,
        connectedAt: 1,
        deploymentName: "Home",
        name: "Chrome",
        origin: "https://my-opensteer.test",
        sharedSites: {},
        sourceId,
        stoppedSites: ["https://stopped.example"],
        token: "T".repeat(43),
      },
    ];
    blockedOrigins.add("https://blocked.example/*");
    const makeFakeCookie = (domain: string) => ({
      domain,
      hostOnly: true,
      httpOnly: true,
      name: "sid",
      path: "/",
      sameSite: "lax" as const,
      secure: true,
      session: true,
      value: "secret",
    });
    fakeCookies = [
      makeFakeCookie("github.com"),
      makeFakeCookie("stopped.example"),
      makeFakeCookie("blocked.example"),
      makeFakeCookie("my-opensteer.test"),
      makeFakeCookie("127.0.0.1"),
      makeFakeCookie("localhost"),
      ...Array.from({ length: 22 }, (_, i) => makeFakeCookie(`bulk-${i + 1}.example`)),
    ];
    answer = async (frame) => {
      if (frame.type === "source.challenge") {
        const signature = await signed.signBytes(
          browserSourceChallengeBytes({
            nonce: String(frame.nonce),
            origin: "https://my-opensteer.test",
            routeGeneration: null,
            sourceId,
          }),
        );
        return { type: "source.proof", nonce: frame.nonce, signature, wire: 5 };
      }
      if (frame.type === "source.hello") {
        return { type: "source.ready", sourceId };
      }
      return undefined;
    };

    await import("./worker.js");
    await vi.waitFor(async () => {
      expect(await ask({ type: "ui.status" })).toMatchObject({
        value: { connections: [{ state: "connected" }] },
      });
    });

    // source.hello advertised canListSites: true.
    expect(sentFrames.find((f) => f.type === "source.hello")).toMatchObject({
      canListSites: true,
      canConnectAgain: true,
      version: 5,
    });

    // source.sites excludes stoppedSites, chrome-blocked, excludedOrigins, and loopback.
    const listOpId = "11111111-1111-4111-8111-111111111111";
    lastSocket!.receive({ type: "source.sites", operationId: listOpId });
    await vi.waitFor(() => {
      expect(
        sentFrames.find((f) => f.type === "source.sites.result" && f.operationId === listOpId),
      ).toBeDefined();
    });
    const sitesReply = sentFrames.find(
      (f) => f.type === "source.sites.result" && f.operationId === listOpId,
    ) as { sites: string[] };
    expect(sitesReply.sites).toContain("https://github.com");
    expect(sitesReply.sites).toContain("https://bulk-22.example");
    expect(sitesReply.sites).not.toContain("https://stopped.example");
    expect(sitesReply.sites).not.toContain("https://blocked.example");
    expect(sitesReply.sites).not.toContain("https://my-opensteer.test");
    expect(sitesReply.sites).not.toContain("https://127.0.0.1");
    expect(sitesReply.sites).not.toContain("https://localhost");

    // All 22 bulk sites + github.com (>20 new sites in one day) export cleanly with no "limit".
    for (let i = 0; i < 22; i++) {
      const opId = `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`;
      lastSocket!.receive({
        type: "source.export",
        operationId: opId,
        site: `https://bulk-${i + 1}.example`,
      });
      await vi.waitFor(() => {
        expect(
          sentFrames.find((f) => f.type === "source.export.result" && f.operationId === opId),
        ).toMatchObject({ result: { status: "exported" } });
      });
    }
  });

  it("shows one non-blocking Chrome copy notification for 143 sites (click opens popup), none for a single site, and one once >20 new sites are shared in a day without source.sites", async () => {
    const signed = await makeSignedInvitation("https://my-opensteer.test", deploymentId);
    const makeFakeCookie = (domain: string) => ({
      domain,
      hostOnly: true,
      httpOnly: true,
      name: "sid",
      path: "/",
      sameSite: "lax" as const,
      secure: true,
      session: true,
      value: "secret",
    });
    const setupConnected = async (domains: readonly string[]) => {
      vi.resetModules();
      sentFrames = [];
      notificationClickListener = null;
      (chrome.notifications!.create as ReturnType<typeof vi.fn>).mockClear();
      (chrome.notifications!.clear as ReturnType<typeof vi.fn>).mockClear();
      (chrome.action!.openPopup as ReturnType<typeof vi.fn>).mockClear();
      stored.connections = [
        {
          schema: 2,
          deploymentId,
          publicKey: signed.spki,
          canonicalOrigin: "https://my-opensteer.test",
          excludedOrigins: ["https://my-opensteer.test"],
          routeGeneration: null,
          connectedAt: 1,
          deploymentName: "Home",
          name: "Chrome",
          origin: "https://my-opensteer.test",
          sharedSites: {},
          sourceId,
          stoppedSites: [],
          token: "T".repeat(43),
        },
      ];
      fakeCookies = domains.map(makeFakeCookie);
      answer = async (frame) => {
        if (frame.type === "source.challenge") {
          const signature = await signed.signBytes(
            browserSourceChallengeBytes({
              nonce: String(frame.nonce),
              origin: "https://my-opensteer.test",
              routeGeneration: null,
              sourceId,
            }),
          );
          return { type: "source.proof", nonce: frame.nonce, signature, wire: 5 };
        }
        if (frame.type === "source.hello") return { type: "source.ready", sourceId };
        return undefined;
      };
      await import("./worker.js");
      await vi.waitFor(async () => {
        expect(await ask({ type: "ui.status" })).toMatchObject({
          value: { connections: [{ state: "connected" }] },
        });
      });
    };

    // 1. All-sites copy of 143 sites -> exactly 1 Chrome notification total, and clicking opens the popup.
    const domains143 = Array.from({ length: 143 }, (_, i) => `site-${i + 1}.example`);
    await setupConnected(domains143);
    const listOpId = "33333333-3333-4333-8333-333333333333";
    lastSocket!.receive({ type: "source.sites", operationId: listOpId });
    await vi.waitFor(() => {
      expect(
        sentFrames.find((f) => f.type === "source.sites.result" && f.operationId === listOpId),
      ).toBeDefined();
    });
    for (let i = 0; i < domains143.length; i++) {
      const opId = `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`;
      lastSocket!.receive({
        type: "source.export",
        operationId: opId,
        site: `https://${domains143[i]}`,
      });
    }
    await vi.waitFor(() => {
      const exported = sentFrames.filter(
        (f) =>
          f.type === "source.export.result" &&
          String(f.operationId ?? "").startsWith("44444444-") &&
          (f.result as { status?: string } | undefined)?.status === "exported",
      );
      expect(exported).toHaveLength(domains143.length);
    });
    const createMock = chrome.notifications!.create as ReturnType<typeof vi.fn>;
    expect(createMock).toHaveBeenCalledTimes(1);
    const [notifId, notifOpts] = createMock.mock.calls[0] as [
      string,
      { title: string; message: string },
    ];
    expect(notifId).toBe(`copy\n${sourceId}`);
    expect(notifOpts.title).toBe("Copying your sign-ins (143 sites)");
    expect(notifOpts.message).toBe(
      "Opensteer is copying from this Chrome. Click to view shared sites or stop.",
    );
    notificationClickListener!(notifId);
    await vi.waitFor(() => {
      expect(chrome.action!.openPopup).toHaveBeenCalledTimes(1);
      expect(chrome.notifications!.clear).toHaveBeenCalledWith(notifId);
    });

    // When openPopup rejects (e.g. no active browser window), fallback opens the built popup path
    // from manifest.action.default_popup, never bare "popup.html".
    (chrome.action!.openPopup as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("no active window"),
    );
    notificationClickListener!(notifId);
    await vi.waitFor(() => {
      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "chrome-extension://oikoblakkddmchfnkdmhfcnljnadohkp/b/build123/popup.html",
      });
    });

    // 2. Single site export (no source.sites) -> zero copy notifications.
    await setupConnected(["single.example"]);
    const singleOpId = "55555555-5555-4555-8555-555555555555";
    lastSocket!.receive({
      type: "source.export",
      operationId: singleOpId,
      site: "https://single.example",
    });
    await vi.waitFor(() => {
      expect(
        sentFrames.find((f) => f.type === "source.export.result" && f.operationId === singleOpId),
      ).toMatchObject({ result: { status: "exported" } });
    });
    const copyCallsForSingle = createMock.mock.calls.filter(([id]) =>
      String(id).startsWith("copy\n"),
    );
    expect(copyCallsForSingle).toHaveLength(0);

    // 3. Explicit >20 first-time sites within a day without source.sites -> 1 copy notification on site #21, not repeated on #22.
    const domains22 = Array.from({ length: 22 }, (_, i) => `burst-${i + 1}.example`);
    await setupConnected(domains22);
    for (let i = 0; i < domains22.length; i++) {
      const opId = `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`;
      lastSocket!.receive({
        type: "source.export",
        operationId: opId,
        site: `https://${domains22[i]}`,
      });
    }
    await vi.waitFor(() => {
      const exported = sentFrames.filter(
        (f) =>
          f.type === "source.export.result" &&
          String(f.operationId ?? "").startsWith("66666666-") &&
          (f.result as { status?: string } | undefined)?.status === "exported",
      );
      expect(exported).toHaveLength(domains22.length);
    });
    const copyCallsForBurst = createMock.mock.calls.filter(([id]) =>
      String(id).startsWith("copy\n"),
    );
    expect(copyCallsForBurst).toHaveLength(1);
    expect((copyCallsForBurst[0]![1] as { title: string }).title).toBe(
      "Copying your sign-ins (21 sites)",
    );

    // 4. Chrome "On specific sites" granting https:// only (missing http:// or subdomains) flags
    // partialPermissions: true on wire-5 exports (both exported and no-state).
    await setupConnected(["limited.example"]);
    blockedOrigins.add("http://limited.example/*");
    blockedOrigins.add("http://hidden-only.example/*");
    const limitedOpId = "77777777-7777-4777-8777-777777777777";
    lastSocket!.receive({
      type: "source.export",
      operationId: limitedOpId,
      site: "https://limited.example",
    });
    const hiddenOnlyOpId = "88888888-8888-4888-8888-888888888888";
    lastSocket!.receive({
      type: "source.export",
      operationId: hiddenOnlyOpId,
      site: "https://hidden-only.example",
    });
    await vi.waitFor(() => {
      expect(
        sentFrames.find((f) => f.type === "source.export.result" && f.operationId === limitedOpId),
      ).toMatchObject({
        result: { status: "exported", partialPermissions: true },
      });
      expect(
        sentFrames.find(
          (f) => f.type === "source.export.result" && f.operationId === hiddenOnlyOpId,
        ),
      ).toMatchObject({
        result: { status: "no-state", partialPermissions: true },
      });
    });
  });
});
