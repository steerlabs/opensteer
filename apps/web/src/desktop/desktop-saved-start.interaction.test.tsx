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
import { expectedMutationSessionHeader } from "@opensteer/protocol";
import { IDBFactory } from "fake-indexeddb";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Preload the lazy app bundle outside per-test timeouts.
import "../app.js";
import {
  composerField,
  composerText,
  typeInto,
} from "../components/composer-editor.test-support.js";
import { taskPath } from "../components/workspace/paths.js";
import { clearLocalDraftsAndSetup } from "../components/places/place-account.js";
import { forgetSavedState } from "../host/personal-checkpoint-storage.js";
import { createBrowserHostClient } from "../host/browser-host-client.js";
import { DesktopApp } from "./desktop-app.js";
import { desktopPreviewBridge } from "./desktop-preview-bridge.js";

vi.mock("../host/browser-host-client.js", async (original) => {
  const real = await original<typeof import("../host/browser-host-client.js")>();
  return { ...real, createBrowserHostClient: vi.fn(real.createBrowserHostClient) };
});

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
  const { id: taskId, title } = seed
    .getSnapshot()
    .threads.find((thread) => thread.purpose === "task")!;
  const state = {
    up: true,
    /** How the Home ends a socket as it opens, when it refuses it. */
    refusal: null as { readonly code: number; readonly reason: string } | null,
    /** Another viewer's session and tasks, once the Home answers as theirs. */
    viewer: null as { readonly sessionId: string; readonly title: string } | null,
    /** The session the Home renews this Mac's to as it starts, as it does every two weeks. */
    renewed: null as string | null,
    /** The Host takes a socket and says nothing on it. */
    silent: false,
    /** Main has attached the Host, so this window may ask it. */
    attached: false,
  };
  /** What the Home was asked before main attached it: always nothing. */
  const early: string[] = [];
  const ask = (path: string) => void (state.attached || early.push(path));
  /** Every command this Mac's windows sent to the Home, by type, and the messages' own words. */
  const commands: string[] = [];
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
          heldAccount: "ada",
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
  const asViewer = (data: string) => {
    if (state.renewed) return data.replaceAll(sessionId!, state.renewed);
    return state.viewer
      ? data.replaceAll(sessionId!, state.viewer.sessionId).replaceAll(title, state.viewer.title)
      : data;
  };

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
        ask(path);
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
        // A Home resumes nothing for a session that isn't the one asking.
        if ((state.viewer || state.renewed) && frame.type === "client.attach")
          for (const saved of [frame, frame.selected ?? {}]) delete saved.cursor;
        if (state.renewed) delete frame.expectedSessionId;
        sockets.get(connectionId)?.send(JSON.stringify(frame));
      },
      onDeploymentAccessSnapshotChanged: listen(accessListeners),
      onHostWebSocketEvent: listen(socketListeners),
      onLocalExecutionStatusChanged: () => () => undefined,
      onNotificationActivated: () => () => undefined,
      reauthorize: vi.fn(async () => undefined),
      reopenSignIn: vi.fn(async () => undefined),
      reverifyHome: async () => ({
        capabilities: access.deployments[0]?.capabilities ?? [],
        currentApiVersion: access.deployments[0]?.currentApiVersion ?? 1,
      }),
      retry: vi.fn(async () => undefined),
      signOut: async () => undefined,
    } as unknown as OpensteerDesktopBridge;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), "app://opensteer");
      const prefix = `/host/${id}`;
      if (!url.pathname.startsWith(prefix)) return new Response(null, { status: 404 });
      const path = url.pathname.slice(prefix.length);
      // The place list's own badge read is not the window's connection.
      if (!path.endsWith("/attention.get")) ask(path);
      if (!state.up) throw new TypeError("Unreachable.");
      const body = await (input instanceof Request ? input : new Response(init?.body)).text();
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      const expected = headers.get(expectedMutationSessionHeader);
      // As the Home does: a message naming another session than the one it holds is refused.
      if (expected && expected !== (state.renewed ?? sessionId))
        return Response.json({ ok: false, error: { code: "forbidden" } }, { status: 403 });
      headers.delete(expectedMutationSessionHeader);
      if (path.endsWith("/commands.dispatch")) {
        const command = JSON.parse(body) as { type: string; content?: { text?: string }[] };
        commands.push(command.type);
        if (command.type === "thread.sendMessage") messages.push(command.content?.[0]?.text ?? "");
      }
      const request = [
        `${origin}${path}${url.search}`,
        { ...init, headers, ...(body ? { body } : {}) },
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
        state.up = false;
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

  /** A run that reached the Home and saved what it showed. */
  const usedBefore = async (row: Partial<DeploymentAccessDeployment> = {}, read = title) => {
    state.up = true;
    // The task list, and with a conversation open, that too.
    const records = window.location.pathname === "/" ? 1 : 2;
    const window_ = await open(at("connected", row));
    await window_.shows(read);
    await vi.waitFor(async () => {
      window.dispatchEvent(new Event("pagehide"));
      expect(await savedCount()).toBeGreaterThanOrEqual(records);
    }, 4_000);
    window_.close();
    state.up = false;
    state.attached = false;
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

  return {
    at,
    commands,
    early,
    goLive,
    host,
    messages,
    id,
    open,
    seed,
    state,
    taskId,
    title,
    usedBefore,
  };
}

/** Writes one message in the open conversation and sends it, after `written`. */
const send = async (
  opened: Awaited<ReturnType<ReturnType<typeof desktop>["open"]>>,
  text: string,
  written?: () => void,
) => {
  const composer = await vi.waitFor(() => composerField(opened.container), 4_000);
  typeInto(composer, text);
  written?.();
  await vi.waitFor(() => {
    const button = opened.container.querySelector<HTMLButtonElement>("button[aria-label^=Send]");
    expect(button?.disabled).toBe(false);
    button!.click();
  }, 4_000);
  await opened.shows(text);
};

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

function remote(mac: ReturnType<typeof desktop>, asleep: boolean, currentApiVersion = 1) {
  return mac.at(
    "connected",
    {
      access: "connect",
      activeOrigin: "https://studio.connect.opensteer.test",
      attachmentKey: "same-route",
      computer: "Cloud Computer",
      heldAccount: undefined,
      onThisComputer: false,
      source: "account",
      mainComputerAsleep: asleep,
      currentApiVersion,
      capabilities: currentApiVersion === 1 ? [] : ["agent-images-v1"],
    },
    { personalSetup: null },
  );
}

it("leaves the old task when the Home really moves and names the new computer", async () => {
  const mac = desktop();
  const opened = await mac.open(remote(mac, false));
  await opened.shows(mac.title);
  opened.drop();
  opened.emit(remote(mac, true));
  const moved = mac.at(
    "connected",
    {
      access: "connect",
      activeOrigin: "https://other.connect.opensteer.test",
      authorityKey: "another-host",
      attachmentKey: "another-route",
      computer: "Studio Mac",
      heldAccount: undefined,
      onThisComputer: false,
      source: "account",
      status: "idle",
      availableActions: ["retry"],
    },
    { personalSetup: null },
  );
  opened.emit(moved);
  await opened.shows("Your agents run on Studio Mac.");
  expect(opened.container.textContent).not.toContain(mac.title);
  expect(opened.container.textContent).not.toContain("Your agents run on Workshop");
  expect(opened.bridge.retry).not.toHaveBeenCalled();
});

it.each([1, 15, 600])(
  "keeps the open task and draft through %i min away and a Home update",
  async (minutes) => {
    const mac = desktop();
    await mac.seed.load();
    window.history.replaceState(null, "", taskPath(mac.taskId));
    const opened = await mac.open(remote(mac, false));
    await opened.shows(mac.title);
    const composer = await vi.waitFor(() => composerField(opened.container), 4_000);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    typeInto(composer, "half a thought");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    composer.focus();
    expect(document.activeElement === composer).toBe(true);
    const client = vi.mocked(createBrowserHostClient).mock.results.at(-1)!.value;
    expect(client.getSnapshot().agentImagesAvailable).toBe(false);
    const ready = client.connection.getSnapshot().readyRevision;
    expect(ready).toBeGreaterThan(0);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    opened.drop();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(client.connection.getSnapshot().showInterruption).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.connection.getSnapshot().showInterruption).toBe(true);
    if (minutes === 600) {
      document.dispatchEvent(new Event("freeze"));
      vi.setSystemTime(Date.now() + minutes * 60_000 - 5_000);
      document.dispatchEvent(new Event("resume"));
    } else await vi.advanceTimersByTimeAsync(minutes * 60_000 - 5_000);
    opened.emit(remote(mac, true));
    expect(composer.isConnected).toBe(true);
    expect(composerText(composer)).toBe("half a thought");
    mac.state.up = true;
    opened.emit(remote(mac, false, 2));
    expect(composer.isConnected).toBe(true);
    await vi.advanceTimersByTimeAsync(13_000);
    vi.useRealTimers();
    await vi.waitFor(() =>
      expect(client.connection.getSnapshot().readyRevision).toBeGreaterThan(ready),
    );
    expect(client.getSnapshot().agentImagesAvailable).toBe(true);
    expect(composerField(opened.container)).toBe(composer);
    expect(composerText(composer)).toBe("half a thought");
    expect(document.activeElement === composer).toBe(true);
    expect(opened.bridge.retry).not.toHaveBeenCalled();
    expect(opened.drawn.some(({ text }) => text.includes("Open Opensteer"))).toBe(false);
  },
);

describe("a Mac last used on its list of tasks", () => {
  let mac: ReturnType<typeof desktop>;
  beforeEach(async () => {
    mac = desktop();
    await mac.usedBefore();
  });

  it("opens on the saved tasks while this Mac's Host is still starting, and asks it nothing", async () => {
    const opened = await mac.open(mac.at("starting"));
    await opened.shows(mac.title);
    expect(opened.container.textContent).not.toContain("Starting Opensteer");
    // The models here weren't read yet, which is not the same as there being none.
    expect(opened.container.innerHTML).not.toContain("Choose an available model");
    await mac.goLive(opened);
    expect(mac.early).toEqual([]);
  });

  it("goes live in place: the same rows, the draft, its focus and the scroll position", async () => {
    const opened = await mac.open(mac.at("starting"));
    await opened.shows(mac.title);
    const row = [...opened.container.querySelectorAll("a, button")].find((each) =>
      each.textContent?.includes(mac.title),
    )!;
    const composer = await vi.waitFor(() => composerField(opened.container), 4_000);
    typeInto(composer, "half a thought");
    composer.focus();
    const scroller = row.closest("[class*=scroll], nav, aside") ?? row.parentElement!;
    scroller.scrollTop = 40;
    opened.drawn.length = 0;

    // The Host comes up at another address of its own, as main then says.
    await mac.goLive(opened, { activeOrigin: "http://127.0.0.1:45001" });
    expect(row.isConnected).toBe(true);
    expect(composer.isConnected).toBe(true);
    expect(composerText(composer)).toContain("half a thought");
    expect(document.activeElement).toBe(composer);
    expect(scroller.scrollTop).toBe(40);
    expect(mac.host.sockets.size).toBe(1);
    // No frame between the two was anything but the app.
    expect(opened.drawn.filter(({ text }) => !text.includes(mac.title))).toEqual([]);
  });

  it("another account meets nothing a window in use saved, and the first finds it again at once", async () => {
    // Before the window opens, so that its client reads this clock.
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    const opened = await mac.open(mac.at("starting"));
    await mac.goLive(opened);
    // Main names another account; the Host is away, so it has confirmed nothing to that one.
    mac.state.up = false;
    opened.emit(mac.at("connected", { heldAccount: "bea" }));
    // Past the hourly renewal of what a window may save under, with something new to save.
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1_000);
    await mac.seed.renameThread(mac.taskId, "Written after the change");
    for (let flushes = 0; flushes < 6; flushes++) {
      window.dispatchEvent(new Event("pagehide"));
      await savedCount();
    }
    opened.close();
    const next = await mac.open(mac.at("starting", { heldAccount: "bea" }));
    await next.shows("Starting Opensteer");
    next.close();
    expect(next.drawn.filter(({ text }) => text.includes(mac.title))).toEqual([]);
    const again = await mac.open(mac.at("starting"));
    await again.shows(mac.title);
    expect(again.container.textContent).not.toContain("Written after the change");
  });

  it("clears what it showed when the Host answers as another viewer's session", async () => {
    const opened = await mac.open(mac.at("starting"));
    await opened.shows(mac.title);
    mac.state.viewer = { sessionId: createId("authSession"), title: "Somebody else’s task" };
    await mac.goLive(opened);
    await opened.shows("Somebody else’s task");
    expect(opened.container.textContent).not.toContain(mac.title);
    // Never the two together, in any frame.
    expect(
      opened.drawn.filter(
        ({ text }) => text.includes(mac.title) && text.includes("Somebody else’s task"),
      ),
    ).toEqual([]);
    opened.close();
    mac.state.up = false;
    const next = await mac.open(mac.at("starting"));
    await mac.goLive(next);
    expect(saved(next.drawn, mac.title)).toEqual([]);
  });
});

describe("a Mac last used on a task waiting for an approval", () => {
  let mac: ReturnType<typeof desktop>;
  beforeEach(async () => {
    mac = desktop();
    await mac.seed.load();
    // A task waiting on a write to approve, open when the app was last used.
    const { threads } = mac.seed.getSnapshot();
    const asking = threads.find(({ title }) => title === "Close ENG-412 in Linear")!;
    window.history.replaceState(null, "", taskPath(asking.id));
    await mac.usedBefore({}, "ENG-412 shipped yesterday");
  });

  it("answers no approval from what was saved, and offers it again once the Host is there", async () => {
    const opened = await mac.open(mac.at("starting"));
    const answers = () =>
      [...opened.container.querySelectorAll("button")].filter((each) =>
        /^(Allow|Approve|Deny|Decline|Don’t allow)/u.test(each.textContent ?? ""),
      );
    // Its place is held by the connection: whether it still waits is the Host's to say.
    await opened.shows("ENG-412 shipped yesterday");
    await opened.shows("Connecting to your computer…");
    expect(answers()).toEqual([]);
    expect(opened.container.textContent).not.toContain("Offline");
    await mac.goLive(opened);
    await vi.waitFor(() => expect(answers().length).toBeGreaterThan(0), 4_000);
    expect(mac.early).toEqual([]);
    expect(mac.commands).not.toContain("request.respond");
  });
});

describe("a Mac last used on a conversation", () => {
  let mac: ReturnType<typeof desktop>;
  beforeEach(async () => {
    mac = desktop();
    await mac.seed.load();
    const { threads } = mac.seed.getSnapshot();
    const task = threads.find(({ title }) => title === "Weekly inbox triage")!;
    window.history.replaceState(null, "", taskPath(task.id));
    await mac.usedBefore();
  });
  type Opened = Awaited<ReturnType<typeof mac.open>>;
  const sendButton = ({ container }: Opened) =>
    container.querySelector<HTMLButtonElement>("button[aria-label^=Send]")!;
  const write = async (opened: Opened, text: string) => {
    const composer = await vi.waitFor(() => composerField(opened.container), 4_000);
    typeInto(composer, text);
    // Each keystroke is kept as it is made; here they all come in one moment.
    await vi.waitFor(
      () => expect(Object.values({ ...localStorage }).join()).toContain(text),
      4_000,
    );
    return composer;
  };
  /** Sending is off and says why, and pressing it all the same does nothing. */
  const cannotSend = async (opened: Opened, composer: HTMLElement, text: string) => {
    expect(sendButton(opened).disabled).toBe(true);
    expect(opened.container.textContent).toContain("Connecting to your computer…");
    sendButton(opened).click();
    composer.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    for (let reads = 0; reads < 4; reads++) await savedCount();
    expect(composerText(composer)).toBe(text);
    expect(opened.container.textContent).not.toContain("Waiting to send");
    expect(mac.messages).toEqual([]);
  };

  it.each([
    ["the session it had", null],
    ["a session renewed as it started", createId("authSession")],
  ])("writes meanwhile, and sends once the Host answers with %s", async (_, renewed) => {
    const opened = await mac.open(mac.at("starting"));
    const composer = await write(opened, "written while it started");
    await cannotSend(opened, composer, "written while it started");
    mac.state.renewed = renewed;
    const live = mac.goLive(opened);
    // The moment it comes on.
    await vi.waitFor(() => expect(sendButton(opened).disabled).toBe(false), {
      interval: 1,
      timeout: 4_000,
    });
    const now = composerField(opened.container)!;
    // The same field with the same session; one renewed opens the task again, with its words.
    if (!renewed) expect(now).toBe(composer);
    expect(composerText(now)).toBe("written while it started");
    sendButton(opened).click();
    await live;
    await vi.waitFor(() => expect(mac.messages).toEqual(["written while it started"]), 4_000);
    await vi.waitFor(() => {
      expect(composerText(composerField(opened.container)!)).toBe("");
      expect(opened.container.textContent).not.toContain("Waiting to send");
    }, 4_000);
    expect(mac.messages).toHaveLength(1);
    expect(mac.early).toEqual([]);
  });

  it("keeps the words and Send off for as long as the Host never answers", async () => {
    const opened = await mac.open(mac.at("starting"));
    const composer = await write(opened, "still here");
    await cannotSend(opened, composer, "still here");
    // Main attached it, and it takes a socket and says nothing.
    mac.state.up = true;
    mac.state.silent = true;
    opened.emit(mac.at("attaching"));
    opened.emit(mac.at("connected"));
    await cannotSend(opened, composer, "still here");
    expect(opened.container.textContent).toContain(mac.title);
  });

  /** What was typed is there again once the app is, and can be sent. */
  const sendsWhatWasTyped = async (opened: Opened, text: string) => {
    await mac.goLive(opened);
    await vi.waitFor(() => {
      expect(composerText(composerField(opened.container))).toBe(text);
      expect(sendButton(opened).disabled).toBe(false);
    }, 4_000);
    sendButton(opened).click();
    await vi.waitFor(() => expect(mac.messages).toEqual([text]), 4_000);
  };

  it("gives way at once to a database upgrade, and doesn't come back before the Host does", async () => {
    const opened = await mac.open(mac.at("starting"));
    await write(opened, "typed before the upgrade");
    opened.emit(mac.at("starting", {}, {}, { step: "upgrading-database" }));
    expect(opened.container.textContent).toContain("Upgrading your private database");
    expect(opened.container.textContent).not.toContain(mac.title);
    opened.emit(mac.at("starting", {}, {}, { step: "connecting-computer" }));
    expect(opened.container.textContent).toContain("Connecting this computer");
    expect(opened.container.textContent).not.toContain(mac.title);
    await sendsWhatWasTyped(opened, "typed before the upgrade");
  });

  it("gives way to main's own screen once a start has taken 30 seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    const opened = await mac.open(mac.at("starting"));
    await write(opened, "typed before a slow start");
    expect(opened.container.textContent).not.toContain("Starting Opensteer");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(opened.container.textContent).toContain("Starting Opensteer");
    expect(opened.container.textContent).not.toContain(mac.title);
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    await sendsWhatWasTyped(opened, "typed before a slow start");
    expect(mac.early).toEqual([]);
  });

  it("opens and closes Settings and Shortcuts with the mouse, and starts no Voice", async () => {
    const opened = await mac.open(mac.at("starting"));
    await write(opened, "meanwhile");
    const button = (label: RegExp) =>
      [...document.querySelectorAll("button")].find((each) =>
        label.test(each.getAttribute("aria-label") ?? each.textContent ?? ""),
      );
    const voice = button(/^Talk to Opensteer$/u)!;
    expect(voice.disabled).toBe(true);
    voice.click();
    expect(document.body.textContent).not.toContain("Update your computer");
    const press = (init: KeyboardEventInit) =>
      document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    const task = window.location.pathname;
    for (const [keys, title] of [
      [{ code: "Slash", key: "?", shiftKey: true }, "Keyboard shortcuts"],
      [{ code: "Comma", key: ",", metaKey: true }, "General"],
    ] as const) {
      press(keys);
      const dialog = await vi.waitFor(() => {
        const found = document.querySelector('[role="dialog"]');
        expect(found?.textContent).toContain(title);
        return found!;
      }, 4_000);
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull(), 4_000);
      expect(window.location.pathname).toBe(task);
    }
    await mac.goLive(opened);
    await vi.waitFor(() => expect(button(/^Talk to Opensteer$/u)!.disabled).toBe(false), 4_000);
  });

  it("neither shows nor sends a message still waiting until the Host answers, then sends it once", async () => {
    mac.state.up = true;
    const before = await mac.open(mac.at("connected"));
    await before.shows("Launch plan");
    await send(before, "left waiting", before.drop);
    await before.shows("Waiting to send");
    before.close();
    const opened = await mac.open(mac.at("starting"));
    await opened.shows(mac.title);
    for (let reads = 0; reads < 4; reads++) await savedCount();
    expect(opened.container.textContent).not.toContain("left waiting");
    await mac.goLive(opened);
    await vi.waitFor(() => expect(mac.messages).toEqual(["left waiting"]), 4_000);
    expect(mac.early).toEqual([]);
  });
});

it("forgets what was saved with the drafts when someone signs out, even where storage refuses it", async () => {
  const mac = desktop();
  await mac.usedBefore();
  localStorage.setItem("opensteer.agents-row.v1:first:one", "true");
  localStorage.setItem("opensteer.agents-row.v1:second:two", "false");
  localStorage.setItem("other-preference", "keep");
  await clearLocalDraftsAndSetup();
  expect(localStorage.getItem("opensteer.agents-row.v1:first:one")).toBeNull();
  expect(localStorage.getItem("opensteer.agents-row.v1:second:two")).toBeNull();
  expect(localStorage.getItem("other-preference")).toBe("keep");
  expect(await savedCount()).toBe(0);
  const opened = await mac.open(mac.at("starting"));
  await opened.shows("Starting Opensteer");
  opened.close();
  vi.stubGlobal(
    "localStorage",
    new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("Refused.");
        },
      },
    ),
  );
  await expect(forgetSavedState()).resolves.toBeUndefined();
});

it("starts as with nothing saved when the copy can't be read", async () => {
  const mac = desktop();
  await mac.usedBefore();
  vi.spyOn(indexedDB, "open").mockImplementation(() => {
    throw new Error("The disk refused.");
  });
  const opened = await mac.open(mac.at("starting"));
  await opened.shows("Starting Opensteer");
  await mac.goLive(opened);
  expect(saved(opened.drawn, mac.title)).toEqual([]);
});

it.each([
  ["another account", "bea"],
  ["nobody main can name", null],
  ["an app that can't say", undefined],
])("shows nothing saved before the Host answers to %s", async (_, heldAccount) => {
  const mac = desktop();
  // An older app saved without naming an account, and may still resume from it once confirmed.
  await mac.usedBefore(heldAccount === undefined ? { heldAccount } : {});
  const kept = await savedCount();
  const opened = await mac.open(mac.at("starting", { heldAccount }));
  await opened.shows("Starting Opensteer");
  expect(await savedCount()).toBe(kept);
  await mac.goLive(opened, { heldAccount });
  expect(saved(opened.drawn, mac.title)).toEqual([]);
});

it.each([
  [
    "a Sign out",
    { heldAccount: null },
    { account: { available: true, status: "signed-out" }, signOutState: "finishing" },
  ],
  [
    "another account signing in",
    {},
    { deployments: [], personalSetup: null, selectedDeploymentId: null },
  ],
  ["Opensteer moving to another main computer", { authorityKey: "the-other-host" }, {}],
] as const)("takes saved tasks off the screen at once on %s", async (_, row, rest) => {
  const mac = desktop();
  await mac.usedBefore();
  const opened = await mac.open(mac.at("starting"));
  await opened.shows(mac.title);
  opened.drawn.length = 0;
  opened.emit(mac.at("starting", row, rest as Partial<DeploymentAccessSnapshot>));
  // The very commit that carries the news, and every one after it until the Host is there.
  expect(opened.container.textContent).not.toContain(mac.title);
  opened.emit(mac.at("starting", row, rest as Partial<DeploymentAccessSnapshot>));
  await vi.waitFor(() => expect(opened.drawn.length).toBeGreaterThan(0));
  expect(saved(opened.drawn, mac.title)).toEqual([]);
  expect(mac.early).toEqual([]);
});

it.each([
  [
    "Opensteer moved to another computer while this Mac was off",
    {
      access: "connect",
      authorityKey: "the-other-host",
      heldAccount: undefined,
      onThisComputer: false,
    },
  ],
  ["main can't name the account any more", { heldAccount: null }],
] as const)("goes live on a client made for what main says by then: %s", async (_, row) => {
  const mac = desktop();
  await mac.usedBefore();
  const opened = await mac.open(mac.at("starting"));
  await opened.shows(mac.title);
  const waiting = vi.mocked(createBrowserHostClient).mock.lastCall![0];
  expect(waiting).toMatchObject({
    arrival: expect.any(Promise),
    authorityKey: "this-host",
    presentation: { route: "same-computer" },
  });
  mac.state.up = true;
  opened.emit(mac.at("connected", row));
  await opened.shows("Launch plan");
  const live = vi.mocked(createBrowserHostClient).mock.lastCall![0];
  expect(live.arrival).toBeUndefined();
  expect(live.savedCopy).toBe(row.heldAccount);
  expect(live.authorityKey).toBe("authorityKey" in row ? row.authorityKey : "this-host");
  expect(live.presentation?.route).toBe("access" in row ? row.access : "same-computer");
});

it("shows nothing saved again once the Host said this Mac lost access", async () => {
  const mac = desktop();
  await mac.usedBefore();
  const opened = await mac.open(mac.at("starting"));
  await opened.shows(mac.title);
  mac.state.up = true;
  mac.state.refusal = { code: 4403, reason: "Access ended" };
  opened.emit(mac.at("connected"));
  await vi.waitFor(() => expect(opened.container.textContent).not.toContain(mac.title), 4_000);
  opened.close();
  mac.state.up = false;
  mac.state.refusal = null;
  const next = await mac.open(mac.at("starting"));
  await next.shows("Starting Opensteer");
  await mac.goLive(next);
  expect(saved(next.drawn, mac.title)).toEqual([]);
});

it("still explains a start that failed, at once, over whatever was saved", async () => {
  const mac = desktop();
  await mac.usedBefore();
  const opened = await mac.open(mac.at("starting"));
  await opened.shows(mac.title);
  const restarting = {
    canStart: true,
    issue: {
      code: "host-unavailable",
      component: "host",
      detail: "Restarting Host in 2 seconds.",
      repairAction: "restart-opensteer",
    },
    state: "degraded",
    step: null,
  } as const;
  opened.emit(mac.at("starting", { status: "connecting" }, {}, restarting));
  expect(opened.container.textContent).toContain("Restarting Host in 2 seconds.");
  expect(opened.container.textContent).toContain("Try again");
  expect(opened.container.textContent).not.toContain(mac.title);
  const failure = { code: "connection-failed", detail: "It didn’t answer.", retryable: true };
  opened.emit(
    mac.at("starting", { failure, status: "offline" }, {}, { state: "ready", step: null }),
  );
  expect(opened.container.textContent).toContain("It didn’t answer.");
  expect(opened.container.textContent).not.toContain(mac.title);
});

it("keeps the starting screen for a Mac with nothing saved", async () => {
  const mac = desktop();
  const opened = await mac.open(mac.at("starting"));
  await opened.shows("Starting Opensteer");
  await mac.goLive(opened);
  expect(mac.early).toEqual([]);
});

it("stays open through a switch to this computer, with the sign-in it asks for above the message box", async () => {
  const mac = desktop();
  const opened = await mac.open(mac.at("connected"));
  await opened.shows(mac.title);
  type Move = NonNullable<NonNullable<DeploymentAccessSnapshot["mainComputer"]>["move"]>;
  const switches = (
    problem: Move["problem"],
    status: DeploymentAccessSnapshot["account"]["status"] = "signed-in",
  ) => {
    const move = { kind: "change", step: "fetching", until: null, problem } as const;
    const main = { accountKnown: true, elsewhere: null, here: "none", hereName: null } as const;
    opened.emit(
      mac.at(
        "connected",
        {},
        { account: { ...ada, status }, mainComputer: { ...main, online: true, move } },
      ),
    );
    expect(opened.container.textContent).toContain(mac.title);
  };
  const says = async (words: string) =>
    vi.waitFor(() => expect(document.querySelector(".composer-notice")?.textContent).toBe(words));
  const press = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".composer-notice button")]
      .find(({ textContent }) => textContent === label)!
      .click();

  switches("sign-in");
  await says("Sign in to Opensteer to finish switchingSign in");
  // The one way on can't be closed.
  expect(document.querySelectorAll(".composer-notice button")).toHaveLength(1);
  press("Sign in");
  await vi.waitFor(() => expect(opened.bridge.reauthorize).toHaveBeenCalledOnce());
  switches("sign-in", "authorizing");
  await says("Finish signing in to Opensteer in your browserOpen again");
  press("Open again");
  await vi.waitFor(() => expect(opened.bridge.reopenSignIn).toHaveBeenCalledOnce());
  switches(null);
  await vi.waitFor(() => expect(document.querySelector(".composer-notice")).toBeNull());
});

/** The frames that showed `title` before main attached the Host: only saved state could. */
function saved(
  drawn: readonly { readonly attached: boolean; readonly text: string }[],
  title: string,
) {
  return drawn.filter(({ attached, text }) => !attached && text.includes(title));
}
