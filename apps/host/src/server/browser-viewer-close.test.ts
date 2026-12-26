import { createId, OpensteerError } from "@opensteer/core";
import { hostApiVersion, hostApiVersionHeader } from "@opensteer/deployment-authority";
import { browserViewerCloseCodes, createBrowserSessionId } from "@opensteer/protocol/browser";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer, type HostServerDependencies } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";

const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
  canonicalOrigin: "https://opensteer.example",
  deploymentId: createId("deployment"),
  deploymentShape: { kind: "personal" },
  hostInstanceId: createId("hostInstance"),
  hostKey: { algorithm: "Ed25519" },
});
const attach = vi.fn();
const closeAuthSession = vi.fn();
const authSessionId = createId("authSession");
let expiresAt: string;
let absoluteExpiresAt: string;
let app: Awaited<ReturnType<typeof createHostServer>>;

beforeEach(async () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  expiresAt = absoluteExpiresAt = later;
  app = await createHostServer(
    hostServerTestDependencies({
      authenticator: {
        authenticateSession: async () => ({
          absoluteExpiresAt,
          createdAt: later,
          expiresAt,
          id: authSessionId,
          user: { id: createId("user") },
        }),
      } as unknown as HostServerDependencies["authenticator"],
      discovery,
      browser: { attach, closeAuthSession } as unknown as HostServerDependencies["browser"],
    }),
  );
  await app.listen({ host: "127.0.0.1", port: 0 });
});
afterEach(async () => {
  await app.close();
  attach.mockReset();
  closeAuthSession.mockReset();
});

const refusal = (code: OpensteerError["code"], retryable = false) =>
  new OpensteerError({ code, message: "The browser said no.", retryable });

it.each([
  ["a browser that is not ready yet", refusal("conflict", true), "tryAgain"],
  ["a computer that is away", refusal("runner_offline"), "tryAgain"],
  // Nothing the viewer did: it comes back when the Home does.
  ["a database that went away", new Error("Connection terminated unexpectedly"), "tryAgain"],
  ["a message the protocol does not allow", refusal("bad_request"), "protocolViolation"],
  ["a session that has ended", refusal("conflict"), "protocolViolation"],
] as const)("answers a viewer after %s", async (_what, error, close) => {
  attach.mockRejectedValueOnce(error);
  const { port } = app.server.address() as AddressInfo;
  const viewer = new WebSocket(
    `ws://127.0.0.1:${port}/v1/browser-sessions/${createBrowserSessionId()}/connect`,
    { headers: { [hostApiVersionHeader]: String(hostApiVersion) } },
  );
  try {
    const [code, reason] = (await withTimeout(once(viewer, "close"), 5_000, {
      timeoutError: () => new Error("The viewer's socket stayed open."),
    })) as [number, Buffer];
    expect(code).toBe(browserViewerCloseCodes[close]);
    // The words of a fault are the log's, never the viewer's.
    expect(reason.toString()).not.toContain("Connection terminated");
  } finally {
    viewer.terminate();
  }
});

it("drops what a viewer sent before it heard that its access ended", async () => {
  const attachment = { handle: vi.fn(async () => undefined), close: vi.fn() };
  const attached = Promise.withResolvers<{ close(code: number, reason: string): void }>();
  attach.mockImplementationOnce(async (_owner, _session, peer) => {
    attached.resolve(peer);
    return attachment;
  });
  const { port } = app.server.address() as AddressInfo;
  const viewer = new WebSocket(
    `ws://127.0.0.1:${port}/v1/browser-sessions/${createBrowserSessionId()}/connect`,
    { headers: { [hostApiVersionHeader]: String(hostApiVersion) } },
  );
  try {
    await once(viewer, "open");
    const peer = await attached.promise;
    viewer.send("before");
    await vi.waitFor(() => expect(attachment.handle).toHaveBeenCalledOnce());
    const closed = once(viewer, "close");
    viewer.send("on its way");
    peer.close(browserViewerCloseCodes.accessEnded, "Browser login ended");
    // Its held keys and buttons are let go with it, before the socket has finished closing.
    expect(attachment.close).toHaveBeenCalled();
    expect((await closed)[0]).toBe(browserViewerCloseCodes.accessEnded);
    expect(attachment.handle).toHaveBeenCalledOnce();
  } finally {
    viewer.terminate();
  }
});

it.each([
  ["a credential that ran out", "loginEnded"],
  ["the login's own last moment", "accessEnded"],
] as const)("ends a viewer at %s with %s", async (what, close) => {
  const soon = new Date(Date.now() + 1_000).toISOString();
  expiresAt = soon;
  if (what === "the login's own last moment") absoluteExpiresAt = soon;
  const attachment = { handle: vi.fn(async () => undefined), close: vi.fn() };
  attach.mockImplementationOnce(async (_owner, _session, peer) => {
    // As the browser service does for every viewer of a login that is over.
    closeAuthSession.mockImplementation(() =>
      peer.close(browserViewerCloseCodes.accessEnded, "Browser login ended"),
    );
    return attachment;
  });
  const { port } = app.server.address() as AddressInfo;
  const viewer = new WebSocket(
    `ws://127.0.0.1:${port}/v1/browser-sessions/${createBrowserSessionId()}/connect`,
    { headers: { [hostApiVersionHeader]: String(hostApiVersion) } },
  );
  try {
    const [code] = await withTimeout(once(viewer, "close"), 5_000, {
      timeoutError: () => new Error("The viewer's socket stayed open."),
    });
    expect(code).toBe(browserViewerCloseCodes[close]);
    expect(closeAuthSession.mock.calls).toEqual(close === "accessEnded" ? [[authSessionId]] : []);
    await vi.waitFor(() => expect(attachment.close).toHaveBeenCalled());
  } finally {
    viewer.terminate();
  }
});
