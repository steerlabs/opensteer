import { BrowserRuntime, type BrowserAttachment } from "@opensteer/browser-runtime-core";
import {
  FakeContext,
  FakeLaunchedBrowser,
  FakeLauncher,
  FakePage,
  FakeTicketVerifier,
  flushMicrotasks,
  testSessionFilesRoot,
  validClaims,
} from "@opensteer/browser-runtime-core/test-support";
import { BrowserWatchStore, type WebSocketClient } from "@opensteer/client/host";
import { BrowserSessionIdSchema } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { BaselineViewerHost } from "./baseline-viewer-host.js";

const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000800");

/** The viewer's socket, joined in memory to the fixture's end of it. */
class ViewerSocket implements WebSocketClient {
  binaryType: "arraybuffer" | "blob" = "blob";
  readyState = 0;
  #handle: ((data: string) => void) | undefined;
  readonly #listeners = new Map<string, Set<(event: never) => void>>();

  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.#listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(type, listeners);
  }

  open(host: BaselineViewerHost): void {
    this.readyState = 1;
    this.#emit("open", {});
    // The viewer answers the snapshot at once, before `connect` returns.
    const early: string[] = [];
    this.#handle = (data) => early.push(data);
    const handle = host.connect(
      {
        get readyState() {
          return 1;
        },
        send: (data) =>
          this.#emit("message", {
            data:
              typeof data === "string"
                ? data
                : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
          }),
      },
      `/v1/browser-sessions/${sessionId}/connect?editing=2`,
    );
    this.#handle = handle;
    for (const data of early) handle(data);
  }

  send(data: unknown): void {
    if (typeof data !== "string") throw new Error("A viewer sends text.");
    this.#handle?.(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#emit("close", { code, reason });
  }

  #emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}

it("admits a targeted viewer and carries its input, with no picture on its socket, as the Host does", async () => {
  const page = new FakePage();
  const claims = validClaims({
    sessionId,
    identity: { kind: "fresh" },
    editingVersion: 2,
    clipboard: false,
    viewport: { width: 900, height: 600 },
  });
  const runtime = new BrowserRuntime({
    launcher: new FakeLauncher(new FakeLaunchedBrowser(new FakeContext([page]))),
    runtimeId: claims.runtimeId,
    sessionFilesRoot: testSessionFilesRoot(),
    ticketVerifier: new FakeTicketVerifier(claims),
  });
  const failures: unknown[] = [];
  let attachment: BrowserAttachment | undefined;
  const host = new BaselineViewerHost(
    (message) => attachment!.handle(message),
    (error) => failures.push(error),
  );
  attachment = await runtime.attach("baseline", {
    sendServer: async (message) => host.runtimeMessage(message),
  });
  const surfaceId = host.tabStream.meta!.activeId!;
  const socket = new ViewerSocket();
  const store = new BrowserWatchStore(
    () => socket,
    "control",
    undefined,
    () => 60_000,
    undefined,
    undefined,
    () => true,
  );
  const release = store.retain(sessionId, surfaceId);
  try {
    socket.open(host);
    await vi.waitFor(() =>
      expect(store.get(sessionId, surfaceId)).toMatchObject({ admitted: true, error: null }),
    );
    for (let turn = 0; turn < 10; turn++) await flushMicrotasks();
    // Following the page asks it for no picture: pictures come over the media link.
    expect(page.cdpSession.sent.map(({ method }) => method)).not.toContain("Page.startScreencast");
    const surface = host.tabStream.rows.get(surfaceId)!;
    store.send(sessionId, surfaceId, {
      type: "input.pointer",
      action: "move",
      button: "none",
      surfaceId,
      x: 0.5,
      y: 0.5,
      viewportWidth: 900,
      viewportHeight: 600,
      geometryRevision: surface.geometryRevision,
      modifiers: [],
    });
    await vi.waitFor(() =>
      expect(
        page.cdpSession.sent.findLast(({ method }) => method === "Input.dispatchMouseEvent")
          ?.parameters,
      ).toMatchObject({ type: "mouseMoved", x: 450, y: 300 }),
    );
    expect(failures).toEqual([]);
  } finally {
    release();
    store.dispose();
    await attachment.close();
    await runtime.shutdown();
  }
});
