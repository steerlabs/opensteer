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
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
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
  const { id: taskId, title } = seed
    .getSnapshot()
    .threads.find((thread) => thread.purpose === "task")!;
  const state = {
    up: true,
    /** How the Home ends a socket as it opens, when it refuses it. */
    refusal: null as { readonly code: number; readonly reason: string } | null,
    /** Another viewer's session and tasks, once the Home answers as theirs. */
    viewer: null as { readonly sessionId: string; readonly title: string } | null,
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
          tell({ connectionId, data: asViewer(data), type: "text" }),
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
      // The place list's own badge read is not the window's connection.
      if (!path.endsWith("/attention.get")) ask(path);
      if (!state.up) throw new TypeError("Unreachable.");
      const body = await (input instanceof Request ? input : new Response(init?.body)).text();
      if (path.endsWith("/commands.dispatch")) {
        const command = JSON.parse(body) as { type: string; content?: { text?: string }[] };
        commands.push(command.type);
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
    await opened.shows("Connecting to Workshop…");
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

  it("keeps a message sent before the Host is there, and sends it once when it is", async () => {
    const opened = await mac.open(mac.at("starting"));
    await send(opened, "while you were away");
    await opened.shows("Waiting to send");
    expect(mac.messages).toEqual([]);
    await mac.goLive(opened);
    await vi.waitFor(() => {
      expect(mac.messages.length).toBeGreaterThan(0);
      expect(opened.container.textContent).not.toContain("Waiting to send");
    }, 4_000);
    expect(mac.messages).toEqual(["while you were away"]);
    expect(mac.early).toEqual([]);
  });

  /** The next message in the same conversation would wait behind one that is this account's too. */
  const sendsOnly = async (opened: Awaited<ReturnType<typeof mac.open>>, text: string) => {
    await send(opened, text);
    await vi.waitFor(() => expect(mac.messages).toContain(text), 4_000);
    expect(mac.messages).toEqual([text]);
    expect(opened.container.textContent).not.toContain("from Ada");
  };

  it.each([
    ["confirming it's them", { ...ada, status: "authorizing" }],
    [
      "their sign-in ending on its own, whose window stays open",
      { available: true, detail: "Sign in again.", status: "error" },
    ],
  ] as const)("still shows it and sends it once, through %s", async (_, account) => {
    const opened = await mac.open(mac.at("starting"));
    await send(opened, "from Ada");
    await opened.shows("Waiting to send");
    // Main still names the account: the message is theirs to see, and to have sent.
    opened.emit(mac.at("starting", {}, { account }));
    expect(opened.container.textContent).toContain("from Ada");
    opened.emit(mac.at("starting"));
    await mac.goLive(opened);
    await vi.waitFor(() => expect(mac.messages).toEqual(["from Ada"]), 4_000);
  });

  it.each([
    ["a sign-out", "starting", "parked"],
    // One no account has runs on, in the very same session, whoever signs in next.
    ["unlinking it from the account and signing out", "connected", "unlinked"],
  ] as const)(
    "neither shows nor sends it to anyone else after %s, and sends it once for the same account again",
    async (_, phase, here) => {
      const opened = await mac.open(mac.at("starting"));
      await send(opened, "from Ada");
      await opened.shows("Waiting to send");
      const out = () =>
        mac.at(
          phase,
          { heldAccount: null },
          {
            account: { available: true, status: "signed-out" },
            mainComputer: {
              accountKnown: false,
              elsewhere: null,
              here,
              hereName: "Workshop",
              online: true,
            },
          },
        );
      mac.state.up = phase === "connected";
      opened.emit(out());
      // As the dialog does once the person has signed out.
      await clearLocalDraftsAndSetup();
      expect(await savedCount()).toBe(0);
      expect(opened.container.textContent).not.toContain("from Ada");
      await mac.goLive(opened, { heldAccount: "bea" });
      await sendsOnly(opened, "from Bea");
      opened.emit(out());
      await mac.goLive(opened);
      await vi.waitFor(() => expect(mac.messages).toEqual(["from Bea", "from Ada"]), 4_000);
      expect(mac.early).toEqual([]);
    },
  );
});

describe("a message left waiting by the version before this one, whose main named no account", () => {
  let mac: ReturnType<typeof desktop>;
  beforeEach(async () => {
    mac = desktop();
    await mac.seed.load();
    const { threads } = mac.seed.getSnapshot();
    const task = threads.find(({ title }) => title === "Weekly inbox triage")!;
    window.history.replaceState(null, "", taskPath(task.id));
    mac.state.up = true;
    const before = await mac.open(mac.at("connected", { heldAccount: undefined }));
    await before.shows("Launch plan");
    await send(before, "from before the update", before.drop);
    await before.shows("Waiting to send");
    before.close();
  });

  it("is kept while main can't say who is signed in, and goes out once, for the account it then names", async () => {
    // A keychain that can't be read, on a Host that isn't there yet either.
    const locked = { account: { available: false, detail: "Locked.", status: "error" as const } };
    const opened = await mac.open(mac.at("starting", { heldAccount: null }, locked));
    await opened.shows("Starting Opensteer");
    expect(mac.messages).toEqual([]);
    opened.emit(mac.at("starting"));
    await mac.goLive(opened);
    await vi.waitFor(() => expect(mac.messages).toEqual(["from before the update"]), 4_000);
    await vi.waitFor(() => expect(opened.container.textContent).not.toContain("Waiting to send"));
    // Taken over, it isn't there for the next account.
    await mac.goLive(opened, { heldAccount: "bea" });
    await send(opened, "from Bea");
    await vi.waitFor(() => expect(mac.messages).toContain("from Bea"), 4_000);
    expect(mac.messages).toEqual(["from before the update", "from Bea"]);
  });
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
  ["this computer being removed", { heldAccount: null }, {}],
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

it("opens an Opensteer on another computer on its saved tasks too, until this Mac is removed from it", async () => {
  const mac = desktop();
  const elsewhere = {
    access: "connect",
    attachmentKey: "connect",
    onThisComputer: false,
    source: "account",
  } as const;
  const none = { personalSetup: null };
  await mac.usedBefore(elsewhere);
  const opened = await mac.open(mac.at("attaching", elsewhere, none));
  await opened.shows(mac.title);
  opened.drawn.length = 0;
  opened.emit(mac.at("attaching", { ...elsewhere, heldAccount: null }, none));
  expect(opened.container.textContent).not.toContain(mac.title);
  await opened.shows("Opening Opensteer");
  expect(saved(opened.drawn, mac.title)).toEqual([]);
});

it("shows nothing saved again once the Host said this Mac lost access, even if erasing it failed", async () => {
  const mac = desktop();
  await mac.usedBefore();
  const opened = await mac.open(mac.at("starting"));
  await opened.shows(mac.title);
  // The disk refuses every deletion from here on.
  vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (this: IDBObjectStore) {
    this.transaction.abort();
    return {} as IDBRequest<undefined>;
  });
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

it("can stop connecting from the saved workspace, as from the loading screen it stands in for", async () => {
  const mac = desktop();
  await mac.usedBefore();
  const connecting = { availableActions: ["cancel" as const] };
  const opened = await mac.open(mac.at("attaching", connecting));
  await opened.shows(mac.title);
  const menu = () => document.querySelector<HTMLElement>("button.sidebar__me")!;
  const button = (label: string) =>
    [...document.querySelectorAll<HTMLElement>("button")].find((each) =>
      each.textContent?.startsWith(label),
    );
  menu().click();
  await vi.waitFor(() => expect(button("Choose another computer")).toBeDefined());
  button("Choose another computer")!.click();
  await vi.waitFor(() => expect(opened.bridge.cancel).toHaveBeenCalledOnce());
  opened.emit(mac.at("attaching", { availableActions: ["retry"], status: "idle" }));
  expect(opened.container.textContent).not.toContain(mac.title);
  // Once the Host is there, there is nothing left to stop.
  const live = await mac.open(mac.at("starting"));
  await mac.goLive(live);
  menu().click();
  await vi.waitFor(() => expect(button("Settings")).toBeDefined());
  expect(button("Choose another computer")).toBeUndefined();
});

it("keeps the starting screen for a Mac with nothing saved", async () => {
  const mac = desktop();
  const opened = await mac.open(mac.at("starting"));
  await opened.shows("Starting Opensteer");
  await mac.goLive(opened);
  expect(mac.early).toEqual([]);
});

/** The frames that showed `title` before main attached the Host: only saved state could. */
function saved(
  drawn: readonly { readonly attached: boolean; readonly text: string }[],
  title: string,
) {
  return drawn.filter(({ attached, text }) => !attached && text.includes(title));
}
