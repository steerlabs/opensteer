// @vitest-environment happy-dom

import { MockHostClient, MockPersonalHost, type MockPersonalSocket } from "@opensteer/client/mock";
import {
  DeploymentAccessSnapshotSchema,
  DesktopDeploymentSummarySchema,
  DesktopPersonalDeploymentStatusSchema,
  type DeploymentAccessDeployment,
  type DeploymentAccessSnapshot,
  type DesktopHostWebSocketEvent,
  type DesktopLocalExecutionInput,
  type DesktopPersonalDeploymentStatus,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { createId } from "@opensteer/core";
import { IDBFactory } from "fake-indexeddb";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Preload the lazy app bundle outside per-test timeouts.
import "../app.js";
import { composerField, typeInto } from "../components/composer-editor.test-support.js";
import { taskPath } from "../components/workspace/paths.js";
import { DesktopApp } from "./desktop-app.js";
import { desktopPreviewBridge } from "./desktop-preview-bridge.js";

const origin = "http://127.0.0.1:45000";
const ada = { available: true, issuer: "https://accounts.opensteer.test", subject: "ada" } as const;
const disposals: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  for (const dispose of disposals.splice(0).toReversed()) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

/** One Home, which answers only while `up`, and the desktop windows opened on it. */
function desktop() {
  const seed = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(seed);
  disposals.push(() => host.dispose());
  const id = seed.getSnapshot().deploymentId!;
  const { title } = seed.getSnapshot().threads.find((thread) => thread.purpose === "task")!;
  const state = {
    up: true,
    /** How the Home ends a socket as it opens, when it refuses it. */
    refusal: null as { readonly code: number; readonly reason: string } | null,
    /** Another viewer's session and tasks, once the Home answers as theirs. */
    viewer: null as { readonly sessionId: string; readonly title: string } | null,
    /** The Host takes a socket and says nothing on it. */
    silent: false,
    attaches: 0,
    /** Main has attached the Host, so this window may ask it. */
    attached: false,
  };
  /** The words of every message this Mac's windows sent to the Home. */
  const messages: string[] = [];
  let revision = 0;

  /** What main says of this Mac's own Opensteer. `starting` is every launch until its Host is up. */
  const at = (
    phase: "starting" | "attaching" | "connected",
    row: Partial<DeploymentAccessDeployment> = {},
    rest: Partial<DeploymentAccessSnapshot> = {},
    setup: Partial<DesktopPersonalDeploymentStatus> = {},
  ) =>
    DeploymentAccessSnapshotSchema.parse({
      account: { ...ada, status: "signed-in" },
      deployments: [
        {
          ...DesktopDeploymentSummarySchema.parse({
            access: phase === "starting" ? "native" : "owner",
            activeOrigin: origin,
            authorityKey: "this-host",
            canonicalOrigin: origin,
            id,
            kind: "personal",
            lastUsedAt: "2026-08-20T10:00:00.000Z",
            name: "Workshop",
            onThisComputer: true,
            routes: [{ kind: "canonical", origin, selected: true }],
          }),
          attachmentKey: phase === "starting" ? "loopback" : "owner",
          availableActions: [],
          ...(phase === "starting" ? {} : { capabilities: [], currentApiVersion: 1 }),
          failure: null,
          heldLogin: "sign-in-1",
          source: "this-device",
          status:
            phase === "starting" ? "idle" : phase === "attaching" ? "connecting" : "connected",
          statusInfo: { reason: null, status: phase === "starting" ? "starting" : "ready" },
          ...row,
        },
      ],
      personalAccountLink: {
        account: null,
        deploymentId: null,
        displayName: null,
        status: "unavailable",
        unlinkStep: null,
      },
      personalSetup: DesktopPersonalDeploymentStatusSchema.parse({
        canStart: false,
        components: Object.fromEntries(
          ["browser", "host", "messaging", "postgresql", "runner"].map((name) => [
            name,
            { state: "starting", version: null },
          ]),
        ),
        deploymentId: id,
        environmentId: null,
        issue: null,
        schemaVersion: 1,
        state: phase === "starting" ? "starting" : "ready",
        step: phase === "starting" ? "starting-host" : null,
        ...setup,
      }),
      revision: ++revision,
      selectedDeploymentId: id,
      ...rest,
    });

  const { sessionId } = seed.getSnapshot();
  const asViewer = (data: string) =>
    state.viewer
      ? data.replaceAll(sessionId!, state.viewer.sessionId).replaceAll(title, state.viewer.title)
      : data;

  const open = async (first: DeploymentAccessSnapshot) => {
    let access = first;
    const accessListeners = new Set<(next: DeploymentAccessSnapshot) => void>();
    const socketListeners = new Set<(event: DesktopHostWebSocketEvent) => void>();
    const sockets = new Map<string, MockPersonalSocket>();
    const tell = (event: DesktopHostWebSocketEvent) => {
      for (const listener of socketListeners) listener(event);
    };
    const listen =
      <T,>(listeners: Set<T>) =>
      (listener: T) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
    const runnerId = createId("runner");
    const preview = desktopPreviewBridge("?desktop-preview=first-run", true)!;
    const bridge = {
      ...preview,
      cancel: vi.fn(async () => undefined),
      cancelHostRequest: async () => undefined,
      checkDeployments: async () => undefined,
      closeHostWebSocket: async ({ connectionId }: { connectionId: string }) => {
        sockets.get(connectionId)?.close();
      },
      getDeploymentAccessSnapshot: async () => access,
      // A Mac that has joined every Opensteer it opens.
      getLocalExecutionStatus: async (input: DesktopLocalExecutionInput) => {
        const status = await preview.getLocalExecutionStatus(input);
        const joined = { enrolled: true, runnerId, state: "active" as const };
        return { ...status, membership: { ...status.membership!, ...joined } };
      },
      openHostWebSocket: async ({ path }: { path: string }) => {
        if (!state.up || !path.startsWith("/v1/realtime")) throw new Error("Unreachable.");
        const connectionId = crypto.randomUUID();
        if (state.refusal) {
          const { refusal } = state;
          queueMicrotask(() => {
            tell({ connectionId, type: "open" });
            tell({ ...refusal, connectionId, type: "close" });
          });
          return { connectionId };
        }
        const socket = host.connect();
        sockets.set(connectionId, socket);
        socket.addEventListener("message", ({ data }: { data: string }) =>
          state.silent ? undefined : tell({ connectionId, data: asViewer(data), type: "text" }),
        );
        socket.addEventListener("close", () =>
          tell({ code: 1_000, connectionId, reason: "", type: "close" }),
        );
        queueMicrotask(() => tell({ connectionId, type: "open" }));
        return { connectionId };
      },
      sendHostWebSocket: async ({ connectionId, data }: { connectionId: string; data: string }) => {
        const frame = JSON.parse(data);
        if (frame.type === "client.attach") state.attaches++;
        // A Home resumes nothing for a session that isn't the one asking.
        if (state.viewer && frame.type === "client.attach")
          for (const saved of [frame, frame.selected ?? {}]) delete saved.cursor;
        sockets.get(connectionId)?.send(JSON.stringify(frame));
      },
      onDeploymentAccessSnapshotChanged: listen(accessListeners),
      onHostWebSocketEvent: listen(socketListeners),
      onLocalExecutionStatusChanged: () => () => undefined,
      onNotificationActivated: () => () => undefined,
      reverifyHome: async () => ({ capabilities: [], currentApiVersion: 1 }),
      retry: vi.fn(async () => undefined),
      signOut: async () => undefined,
    } as unknown as OpensteerDesktopBridge;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), "app://opensteer");
      const prefix = `/host/${id}`;
      if (!url.pathname.startsWith(prefix)) return new Response(null, { status: 404 });
      const path = url.pathname.slice(prefix.length);
      if (!state.up) throw new TypeError("Unreachable.");
      const body = await (input instanceof Request ? input : new Response(init?.body)).text();
      if (path.endsWith("/commands.dispatch")) {
        const command = JSON.parse(body) as { type: string; content?: { text?: string }[] };
        if (command.type === "thread.sendMessage") messages.push(command.content?.[0]?.text ?? "");
      }
      const request = [
        `${origin}${path}${url.search}`,
        { ...init, ...(body ? { body } : {}) },
      ] as const;
      return host.fetch(...request);
    });
    const container = document.body.appendChild(document.createElement("div"));
    // Everything ever drawn, so one frame of what must not show is enough to fail.
    const drawn: { readonly attached: boolean; readonly text: string }[] = [];
    const watch = new MutationObserver(() =>
      drawn.push({ attached: state.attached, text: container.textContent ?? "" }),
    );
    watch.observe(container, { characterData: true, childList: true, subtree: true });
    const root = createRoot(container);
    const isAttached = (snapshot: DeploymentAccessSnapshot) =>
      snapshot.deployments[0]?.status === "connected";
    state.attached = isAttached(first);
    root.render(<DesktopApp bridge={bridge} />);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      watch.disconnect();
      root.unmount();
      container.remove();
    };
    disposals.push(close);
    return {
      bridge,
      close,
      container,
      drawn,
      /** The Host goes away under this window. */
      drop: () => {
        for (const connectionId of sockets.keys())
          tell({ code: 1006, connectionId, reason: "", type: "close" });
        sockets.clear();
      },
      /** Main's next word, on screen by the time this returns. */
      emit: (next: DeploymentAccessSnapshot) => {
        access = next;
        state.attached = isAttached(next);
        flushSync(() => {
          for (const listener of accessListeners) listener(next);
        });
      },
      shows: (text: string) =>
        vi.waitFor(() => expect(container.textContent).toContain(text), 4_000),
    };
  };

  /** The Host comes up, and main attaches it: the app is live once a tab only the Home knows shows. */
  const goLive = async (
    opened: Awaited<ReturnType<typeof open>>,
    row: Partial<DeploymentAccessDeployment> = {},
  ) => {
    state.up = true;
    opened.emit(at("attaching", row));
    opened.emit(at("connected", row));
    await opened.shows("Launch plan");
  };

  return { at, goLive, messages, open, seed, state, title };
}

/** Saved records on disk, in every database here. */
async function savedCount(): Promise<number> {
  let count = 0;
  for (const { name } of await indexedDB.databases()) {
    if (!name?.startsWith("opensteer-personal-stream-v")) continue;
    count += await new Promise<number>((resolve, reject) => {
      const request = indexedDB.open(name);
      // Erased since it was listed: opening it must not make it again.
      let erased = false;
      request.onupgradeneeded = () => {
        erased = true;
        request.transaction!.abort();
      };
      request.onerror = () => (erased ? resolve(0) : reject(request.error));
      request.onsuccess = () => {
        const db = request.result;
        const read = db.transaction("checkpoints").objectStore("checkpoints").count();
        read.onsuccess = () => {
          db.close();
          resolve(read.result);
        };
      };
    });
  }
  return count;
}

/** What main says once the person has signed out, by how that went. This Mac's Host keeps its session. */
const signedOut = {
  online: { account: { available: true, status: "signed-out" as const }, here: "parked" as const },
  offline: {
    account: { available: true, detail: "Couldn’t confirm it.", status: "error" as const },
    here: "parked" as const,
  },
  "of an Opensteer unlinked from the account": {
    account: { available: true, status: "signed-out" as const },
    here: "unlinked" as const,
  },
};
const out = (mac: ReturnType<typeof desktop>, how: keyof typeof signedOut) => {
  const { account, here } = signedOut[how];
  // One that isn't the account's goes on running, and its window stays attached to it.
  return mac.at(
    here === "parked" ? "starting" : "connected",
    { heldLogin: null },
    {
      account,
      mainComputer: {
        accountKnown: false,
        elsewhere: null,
        here,
        hereName: "Workshop",
        online: true,
      },
    },
  );
};
const hows = Object.keys(signedOut) as (keyof typeof signedOut)[];

/** A window whose Host went away before the message written in it was sent. */
async function leftWaiting(row: Partial<DeploymentAccessDeployment> = {}) {
  const mac = desktop();
  const { threads } = mac.seed.getSnapshot();
  const { id } = threads.find((each) => each.title === "Weekly inbox triage")!;
  window.history.replaceState(null, "", taskPath(id));
  const opened = await mac.open(mac.at("connected", row));
  await opened.shows("Launch plan");
  const composer = await vi.waitFor(() => composerField(opened.container), 4_000);
  // The Host goes away, and the message waits.
  mac.state.up = false;
  opened.drop();
  typeInto(composer, "written while the Host was away");
  await vi.waitFor(() => {
    const send = opened.container.querySelector<HTMLButtonElement>("button[aria-label^=Send]");
    expect(send?.disabled).toBe(false);
    send!.click();
  }, 4_000);
  await opened.shows("Waiting to send");
  return { mac, opened };
}

describe("a message still waiting", () => {
  let mac: ReturnType<typeof desktop>;
  let opened: Awaited<ReturnType<ReturnType<typeof desktop>["open"]>>;
  beforeEach(async () => {
    ({ mac, opened } = await leftWaiting());
  });

  it.each(hows)("is never sent under the next sign-in after a sign-out %s", async (how) => {
    opened.emit(out(mac, how));
    // The Host is there again, also while nobody is signed in.
    mac.state.up = true;
    await savedCount();
    await mac.goLive(opened, { heldLogin: "sign-in-2" });
    // Every read that sending what waits would take, on a connection that is live.
    for (let reads = 0; reads < 12; reads++) await savedCount();
    expect(mac.messages).toEqual([]);
    expect(opened.container.textContent).not.toContain("written while the Host was away");
  });

  it("goes out once the Host is back, through confirming it's you", async () => {
    // Asked to confirm, the person is still signed in, by the same name.
    opened.emit(mac.at("connected", {}, { account: { ...ada, status: "authorizing" } }));
    await mac.goLive(opened);
    await vi.waitFor(
      () => expect(mac.messages).toEqual(["written while the Host was away"]),
      4_000,
    );
  });
});

describe("a message left waiting by the version before this one, whose main named no sign-in", () => {
  let mac: ReturnType<typeof desktop>;
  let opened: Awaited<ReturnType<ReturnType<typeof desktop>["open"]>>;
  beforeEach(async () => {
    ({ mac, opened } = await leftWaiting({ heldLogin: undefined }));
  });

  it("goes out once, for the first sign-in named since", async () => {
    await mac.goLive(opened);
    await vi.waitFor(
      () => expect(mac.messages).toEqual(["written while the Host was away"]),
      4_000,
    );
    // Taken over, it isn't there for the next one.
    await mac.goLive(opened, { heldLogin: "sign-in-2" });
    for (let reads = 0; reads < 6; reads++) await savedCount();
    expect(mac.messages).toHaveLength(1);
  });
});

describe("saved tasks", () => {
  let mac: ReturnType<typeof desktop>;
  let opened: Awaited<ReturnType<ReturnType<typeof desktop>["open"]>>;
  beforeEach(async () => {
    mac = desktop();
    opened = await mac.open(mac.at("connected"));
    await opened.shows("Launch plan");
    await vi.waitFor(async () => {
      window.dispatchEvent(new Event("pagehide"));
      expect(await savedCount()).toBeGreaterThan(0);
    }, 4_000);
    // From here the Host takes a socket and says nothing on it: only saved state can show.
    mac.state.silent = true;
  });
  const reads = async (before: number) => {
    await vi.waitFor(() => expect(mac.state.attaches).toBeGreaterThan(before), 4_000);
    for (let round = 0; round < 6; round++) await savedCount();
  };

  it.each(hows)("are not shown under the next sign-in after a sign-out %s", async (how) => {
    opened.emit(out(mac, how));
    opened.drawn.length = 0;
    const before = mac.state.attaches;
    opened.emit(mac.at("connected", { heldLogin: "sign-in-2" }));
    await reads(before);
    expect(opened.drawn.filter(({ text }) => text.includes(mac.title))).toEqual([]);
  });

  it("are not shown when the sign-out was over before this window opened", async () => {
    opened.close();
    const before = mac.state.attaches;
    const next = await mac.open(mac.at("connected", { heldLogin: "sign-in-2" }));
    await reads(before);
    expect(next.drawn.filter(({ text }) => text.includes(mac.title))).toEqual([]);
  });

  it("are shown at once to the sign-in they were saved under", async () => {
    opened.close();
    const next = await mac.open(mac.at("connected"));
    await next.shows(mac.title);
  });
});
