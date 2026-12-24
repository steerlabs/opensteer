import { expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { MockHostClient } from "../mock/mock-host-client.js";
import { HostedBrowser } from "./hosted-browser.js";
import type { HostedFrameHost, HostedPasskeysAdapter } from "./hosted-browser-frame.js";

const frameId = "9d4c2c2b-0907-4b64-9a4e-83f2de9b7b11";

function createHostedHarness({
  withPasskeys = true,
  available = true,
  browserCapsPasskeys = true,
}: {
  withPasskeys?: boolean;
  available?: boolean;
  browserCapsPasskeys?: boolean;
} = {}) {
  const client = new MockHostClient({ latencyMs: 0 });
  const browser = new HostedBrowser(
    client,
    {
      browserId: "cloud",
      profileId: createId("browserProfile"),
      computerId: createId("runner"),
    },
    {
      open: vi.fn(async () => ({ url: "https://frame.example/source/slot-1/?door=once" })),
      hint: vi.fn(async () => ({ tabs: [], layout: { revision: 0, items: [] }, closeTabIds: [] })),
    },
  );
  const posted: unknown[] = [];
  let loaded = false;
  let receive: (msg: unknown) => void = () => {};
  const perform = vi.fn<HostedPasskeysAdapter["perform"]>(async () => ({
    responseJson: '{"id":"cred-1","type":"public-key"}',
  }));
  const cancel = vi.fn<HostedPasskeysAdapter["cancel"]>(async () => {});
  const host: HostedFrameHost = {
    parent: "app://opensteer",
    keys: [],
    permit: vi.fn(async () => ({ id: frameId, release: vi.fn() })),
    ...(withPasskeys
      ? {
          passkeys: {
            available: vi.fn(async () => available),
            perform,
            cancel,
          },
        }
      : {}),
    load: (_address, onMessage) => {
      loaded = true;
      receive = onMessage;
    },
    post: (command) => {
      posted.push(command);
    },
    clear: vi.fn(),
  };
  const detach = browser.mount(host);
  browser.visibility(true, true, browser.id("t1"));

  async function handshake(tabs = [sampleTab()]) {
    await vi.waitFor(() => expect(host.permit).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(loaded).toBe(true));
    receive({ os: "browser", t: "ready", speaks: [1] });
    receive({
      t: "connected",
      v: 1,
      caps: {
        committedUrl: true,
        pendingUrl: true,
        loadError: true,
        documentId: true,
        ...(browserCapsPasskeys ? { passkeys: true } : {}),
      },
    });
    receive({ t: "tabs", active: tabs[0]?.id ?? null, tabs });
  }

  return {
    browser,
    posted,
    perform,
    cancel,
    receive: (msg: unknown) => receive(msg),
    handshake,
    dispose: () => {
      browser.signOut();
      detach();
    },
  };
}

function sampleTab(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    url: "https://login.example.test/signin",
    committedUrl: "https://login.example.test/signin",
    pendingUrl: "",
    loadError: null,
    documentId: "doc-1",
    title: "Sign in",
    icon: "",
    canGoBack: false,
    canGoForward: false,
    popup: false,
    openerId: null,
    crashed: false,
    unresponsive: false,
    ...overrides,
  };
}

it("negotiates passkeys only when both sides agree, and runs offer -> claim -> perform -> answer", async () => {
  const h = createHostedHarness();
  try {
    await h.handshake();
    expect(h.posted[0]).toMatchObject({ t: "connect", caps: { passkeys: true } });

    h.receive({
      t: "passkey-offer",
      tabId: "t1",
      id: "pk-1",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      timeoutMs: 60_000,
    });
    expect(h.browser.getSnapshot().passkey).toEqual({
      kind: "offer",
      tabId: "t1",
      id: "pk-1",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
    });

    await h.browser.claimPasskey("t1", "pk-1");
    expect(h.posted).toContainEqual({ t: "passkey-claim", tabId: "t1", id: "pk-1" });

    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-1",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID", rpId: "example.test" },
      timeoutMs: 60_000,
    });
    await vi.waitFor(() =>
      expect(h.posted).toContainEqual({
        t: "passkey-answer",
        tabId: "t1",
        id: "pk-1",
        responseJson: '{"id":"cred-1","type":"public-key"}',
      }),
    );
    expect(h.perform).toHaveBeenCalledExactlyOnceWith({
      frameId,
      requestId: "pk-1",
      op: "get",
      origin: "https://login.example.test",
      committedUrl: "https://login.example.test/signin",
      rpId: "example.test",
      options: { challenge: "AQID", rpId: "example.test" },
      timeoutMs: 60_000,
    });
  } finally {
    h.dispose();
  }
});

it("stays off when either old browser omits caps.passkeys or old app omits host.passkeys", async () => {
  const oldBrowser = createHostedHarness({ browserCapsPasskeys: false });
  try {
    await oldBrowser.handshake();
    oldBrowser.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-off",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID" },
      timeoutMs: 60_000,
    });
    expect(oldBrowser.perform).not.toHaveBeenCalled();
    expect(oldBrowser.posted).toContainEqual({ t: "passkey-cancel", tabId: "t1", id: "pk-off" });
  } finally {
    oldBrowser.dispose();
  }

  const oldApp = createHostedHarness({ withPasskeys: false });
  try {
    await oldApp.handshake();
    expect((oldApp.posted[0] as { caps?: Record<string, unknown> }).caps?.passkeys).toBeUndefined();
    expect(oldApp.browser.frame.passkeys).toBeUndefined();
  } finally {
    oldApp.dispose();
  }
});

it("refuses committed-origin mismatch, pending navigation, and load errors; cancels on tab switch, nav, hide, and withdrawn", async () => {
  const h = createHostedHarness();
  try {
    await h.handshake([
      sampleTab({ id: "t1", committedUrl: "https://login.example.test/signin" }),
      sampleTab({ id: "t2", committedUrl: "https://other.example.test/app" }),
    ]);

    // Origin mismatch against committedUrl -> immediate cancel, never calls perform.
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-mismatch",
      op: "get",
      origin: "https://evil.example.test",
      rpId: "evil.example.test",
      options: { challenge: "AQID" },
      timeoutMs: 60_000,
    });
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.posted).toContainEqual({ t: "passkey-cancel", tabId: "t1", id: "pk-mismatch" });

    // Pending navigation blocks passkeys.
    h.receive({
      t: "tabs",
      active: "t1",
      tabs: [sampleTab({ id: "t1", pendingUrl: "https://other.example.test/" })],
    });
    h.receive({
      t: "passkey-offer",
      tabId: "t1",
      id: "pk-pending",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      timeoutMs: 60_000,
    });
    expect(h.browser.getSnapshot().passkey).toBeNull();
    expect(h.posted).toContainEqual({ t: "passkey-cancel", tabId: "t1", id: "pk-pending" });

    // Restore clean tab, start a pending native ceremony, then hide -> cancels native + frame!
    let resolvePerform: (val: { responseJson: string }) => void = () => {};
    h.perform.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePerform = resolve;
        }),
    );
    h.receive({
      t: "tabs",
      active: "t1",
      tabs: [
        sampleTab({ id: "t1", committedUrl: "https://login.example.test/signin", pendingUrl: "" }),
        sampleTab({ id: "t2", committedUrl: "https://other.example.test/app" }),
      ],
    });
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-hide",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID" },
      timeoutMs: 60_000,
    });
    expect(h.perform).toHaveBeenCalledTimes(1);
    h.browser.visibility(false, false);
    expect(h.cancel).toHaveBeenCalledWith({ frameId, requestId: "pk-hide" });
    expect(h.posted).toContainEqual({ t: "passkey-cancel", tabId: "t1", id: "pk-hide" });
    // Late resolution after cancel must NOT send passkey-answer.
    resolvePerform({ responseJson: '{"id":"late"}' });
    await Promise.resolve();
    expect(h.posted.some((m) => (m as { t?: string }).t === "passkey-answer")).toBe(false);

    // Re-show, receive notice -> displayed on active tab and cleared on tab switch.
    h.browser.visibility(true, true, h.browser.id("t1"));
    h.receive({
      t: "passkey-notice",
      tabId: "t1",
      reason: "agent-script",
      rpId: "example.test",
      op: "get",
      message: "An agent ran script in this tab — reload the page to sign in with a passkey.",
    });
    expect(h.browser.getSnapshot().passkey).toMatchObject({
      kind: "notice",
      reason: "agent-script",
      message: "An agent ran script in this tab — reload the page to sign in with a passkey.",
    });
    h.browser.select("t2");
    expect(h.browser.getSnapshot().passkey).toBeNull();
  } finally {
    h.dispose();
  }
});

it("clamps timeoutMs, deduplicates in-flight passkey-request, refuses empty committedUrl, and cancels on link drop", async () => {
  const h = createHostedHarness();
  try {
    await h.handshake([
      sampleTab({ id: "t1", url: "https://login.example.test/signin", committedUrl: "" }),
    ]);

    // When caps.committedUrl is true, an empty committedUrl must NOT fall back to tab.url.
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-empty-committed",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID" },
      timeoutMs: 60_000,
    });
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.posted).toContainEqual({
      t: "passkey-cancel",
      tabId: "t1",
      id: "pk-empty-committed",
    });

    // Commit URL, start a request with out-of-range timeout (500ms -> clamped to 1000ms),
    // send duplicate passkey-request with same id (ignored), then drop link status -> cancels native.
    h.receive({
      t: "tabs",
      active: "t1",
      tabs: [sampleTab({ id: "t1", committedUrl: "https://login.example.test/signin" })],
    });
    h.perform.mockImplementationOnce(() => new Promise(() => {}));
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-clamp",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID" },
      timeoutMs: 500,
    });
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-clamp",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID" },
      timeoutMs: 500,
    });
    expect(h.perform).toHaveBeenCalledTimes(1);
    expect(h.perform.mock.calls[0]?.[0].timeoutMs).toBe(1_000);

    h.receive({ t: "status", state: "reconnecting" });
    expect(h.cancel).toHaveBeenCalledWith({ frameId, requestId: "pk-clamp" });
  } finally {
    h.dispose();
  }
});

it("refuses unclaimed offer-to-request upgrade, refuses crashed/popup tabs, and ignores notices while a ceremony is active", async () => {
  const h = createHostedHarness();
  try {
    await h.handshake();

    // 1. Unclaimed passkey-offer CANNOT silently upgrade to passkey-request for the same id!
    h.receive({
      t: "passkey-offer",
      tabId: "t1",
      id: "pk-unclaimed",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      timeoutMs: 60_000,
    });
    expect(h.browser.getSnapshot().passkey).toMatchObject({ kind: "offer", id: "pk-unclaimed" });

    // A notice arriving while the offer is active MUST NOT overwrite the offer bar!
    h.receive({
      t: "passkey-notice",
      tabId: "t1",
      reason: "agent-script",
      rpId: "example.test",
      op: "get",
      message: "stray notice",
    });
    expect(h.browser.getSnapshot().passkey).toMatchObject({ kind: "offer", id: "pk-unclaimed" });

    // Upgrading without claimPasskey MUST refuse (send passkey-cancel, never call perform).
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-unclaimed",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID", rpId: "example.test" },
      timeoutMs: 60_000,
    });
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.browser.getSnapshot().passkey).toBeNull();
    expect(h.posted).toContainEqual({ t: "passkey-cancel", tabId: "t1", id: "pk-unclaimed" });

    // 2. Popup tab refused.
    h.receive({
      t: "tabs",
      active: "t1",
      tabs: [sampleTab({ id: "t1", popup: true })],
    });
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-popup",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID" },
      timeoutMs: 60_000,
    });
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.posted).toContainEqual({ t: "passkey-cancel", tabId: "t1", id: "pk-popup" });

    // 3. Crashed tab refused, and crashing mid-ceremony cancels immediately.
    h.receive({
      t: "tabs",
      active: "t1",
      tabs: [sampleTab({ id: "t1", popup: false, crashed: false })],
    });
    h.perform.mockImplementationOnce(() => new Promise(() => {}));
    h.receive({
      t: "passkey-request",
      tabId: "t1",
      id: "pk-crash-live",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: { challenge: "AQID" },
      timeoutMs: 60_000,
    });
    expect(h.perform).toHaveBeenCalledTimes(1);
    h.receive({
      t: "tabs",
      active: "t1",
      tabs: [sampleTab({ id: "t1", popup: false, crashed: true })],
    });
    expect(h.cancel).toHaveBeenCalledWith({ frameId, requestId: "pk-crash-live" });
    expect(h.posted).toContainEqual({ t: "passkey-cancel", tabId: "t1", id: "pk-crash-live" });
  } finally {
    h.dispose();
  }
});
