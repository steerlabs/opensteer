// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { controlledClientSession } from "@opensteer/client/test-support";
import { clientScopeKey } from "@opensteer/client/connections";
import { createId } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createMessageOutboxStorage,
  messageStorageFingerprint,
  disposeMessageOutbox,
  HostClientRequestError,
  hostMessageOutbox,
  initializeMessageOutbox,
  type StoredCommand,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  DeploymentAccessSnapshotSchema,
  type DeploymentAccessSnapshot,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { afterEach, expect, it, vi } from "vitest";
import { DesktopApp } from "../../desktop/desktop-app.js";
import { initializeBrowserMessageOutbox, sendMessageCommand } from "../../host/message-outbox.js";
import { browserMessageRecords } from "../../host/message-outbox-records.js";
import { BrowserAccount } from "../browser-account.js";
import { composerDraftKey, composerDrafts } from "../composer-drafts.js";
import { resetQuestionSessionsForTests, updateQuestionSession } from "../question-session.js";
import { useSignOutRequest } from "./place-account.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const connectAddress = "https://connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test/";
const portalOrigin = "https://app.opensteer.test";

let root: Root | undefined;
let client: MockHostClient | undefined;

afterEach(async () => {
  act(() => root?.unmount());
  root = undefined;
  if (client) {
    disposeMessageOutbox(client);
    client.dispose();
    client = undefined;
  }
  const records = browserMessageRecords({ notify: false });
  for (const key of await records.keys!()) await records.remove(key);
  await composerDrafts.clearAll().catch(() => undefined);
  document.body.innerHTML = "";
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetQuestionSessionsForTests();
  vi.restoreAllMocks();
});

function Screen() {
  const requestSignOut = useSignOutRequest();
  return (
    <button disabled={!requestSignOut} onClick={() => requestSignOut?.()} type="button">
      Sign out…
    </button>
  );
}

function findButton(label: string) {
  return [...document.querySelectorAll("button")].find((b) => b.textContent === label);
}

function button(label: string) {
  const match = findButton(label);
  if (!match) throw new Error(`Missing ${label} in ${document.body.textContent ?? ""}`);
  return match;
}

async function mountBrowserAccount(withOutbox = true) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
    connectAddress,
  );
  client = new MockHostClient({ latencyMs: 0, portalOrigin });
  await client.load();
  await vi.waitFor(() => expect(client!.connection.getSnapshot().phase).toBe("ready"));
  if (withOutbox) {
    initializeBrowserMessageOutbox(client);
    const outbox = hostMessageOutbox(client)!;
    await vi.waitFor(() => expect(outbox.getSnapshot().loading).toBe(false));
  }
  const submitted: { action: string }[] = [];
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
    this: HTMLFormElement,
  ) {
    submitted.push({ action: this.action });
  });
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
  await act(async () =>
    root!.render(
      <BrowserAccount hostClient={client!} leaving={<p>Signing out…</p>}>
        <Screen />
      </BrowserAccount>,
    ),
  );
  return { client, outbox: hostMessageOutbox(client), submitted };
}

it("names waiting messages and begun drafts, clears them, and keeps Favorites and settings", async () => {
  const { client: host, outbox, submitted } = await mountBrowserAccount();
  const threadId = host.getSnapshot().threads[0]!.id;
  host.goOffline();
  host.connection.stop();
  await outbox!.enqueue(
    sendMessageCommand(threadId, {
      body: "Waiting while offline",
      attachments: [],
      idempotencyKey: "wait-clear-1",
    }),
  );

  const draftKey = composerDraftKey(
    { deploymentId: "studio", userId: "alex" },
    { kind: "thread", threadId },
  );
  await composerDrafts.update(draftKey, { text: "Unsent draft" });
  window.localStorage.setItem(
    "opensteer.workspace.last-place.v1:studio:alex",
    '{"kind":"launcher"}',
  );
  window.localStorage.setItem("opensteer.search-suggestions.v1:studio:alex", "false");
  window.localStorage.setItem("opensteer.pinned.v1:studio:alex:0", "plugin:trip");
  window.localStorage.setItem("opensteer.device-notifications.v1:studio:alex", "off");
  window.localStorage.setItem("opensteer.task-groups-collapsed:studio:alex", '["g1"]');
  window.localStorage.setItem("opensteer.setup.v1:starting", "https://acct.test:alex");
  window.localStorage.setItem("opensteer.sign-in-invite.v1:studio", "not-now");
  window.localStorage.setItem("opensteer:home-key:v1", "k");
  window.localStorage.setItem("interface-update:src:1", "1");
  window.sessionStorage.setItem("opensteer.left-to-sign-in", '[1,"/threads/t1"]');
  window.localStorage.setItem("opensteer.sidebar-width", "320");
  window.localStorage.setItem("opensteer.sidebar-collapsed", "true");
  window.localStorage.setItem("opensteer.sidebar-tabs-height", "240");
  window.localStorage.setItem("opensteer.dock-width", "420");
  window.sessionStorage.setItem("opensteer.oidc.auto-attempt", "123");

  await act(async () => button("Sign out…").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await vi.waitFor(() => {
    expect(dialog.textContent).toContain("1 message and 1 draft haven't been sent yet.");
    expect(dialog.textContent).not.toContain("You may lose unsent drafts");
  });

  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(submitted).toHaveLength(1));

  expect(await browserMessageRecords({ notify: false }).keys!()).toEqual([]);
  await vi.waitFor(() => expect(outbox!.getSnapshot().messages).toEqual([]));
  expect(composerDrafts.read(draftKey)).toBeNull();
  expect(window.localStorage.getItem("opensteer.setup.v1:starting")).toBeNull();
  expect.soft(window.localStorage.getItem("opensteer.pinned.v1:studio:alex:0")).toBe("plugin:trip");
  expect
    .soft(window.localStorage.getItem("opensteer.device-notifications.v1:studio:alex"))
    .toBe("off");
  expect(window.localStorage.getItem("opensteer.workspace.last-place.v1:studio:alex")).toBe(
    '{"kind":"launcher"}',
  );
  expect(window.localStorage.getItem("opensteer.search-suggestions.v1:studio:alex")).toBe("false");
  expect(window.localStorage.getItem("opensteer.task-groups-collapsed:studio:alex")).toBe('["g1"]');
  expect(window.localStorage.getItem("opensteer.sign-in-invite.v1:studio")).toBe("not-now");
  expect(window.localStorage.getItem("opensteer:home-key:v1")).toBe("k");
  expect(window.localStorage.getItem("interface-update:src:1")).toBe("1");
  expect(window.sessionStorage.getItem("opensteer.left-to-sign-in")).toBe('[1,"/threads/t1"]');

  expect(window.localStorage.getItem("opensteer.signed-out-here")).toBe("1");
  expect(window.localStorage.getItem("opensteer.sidebar-width")).toBe("320");
  expect(window.localStorage.getItem("opensteer.sidebar-collapsed")).toBe("true");
  expect(window.localStorage.getItem("opensteer.sidebar-tabs-height")).toBe("240");
  expect(window.localStorage.getItem("opensteer.dock-width")).toBe("420");
  expect(window.sessionStorage.getItem("opensteer.oidc.auto-attempt")).toBe("123");
});

it("names a message that waits for another Opensteer before it is cleared", async () => {
  const { client: host, submitted } = await mountBrowserAccount();
  const here = host.connection.getSnapshot().scope!;
  // Written to an Opensteer that was asleep, before the person switched to this one.
  const asleep = {
    ...here,
    authorityKey: "https://asleep.test",
    deploymentId: createId("deployment"),
  };
  const storage = createMessageOutboxStorage(browserMessageRecords({ notify: false }));
  await storage.put(asleep, {
    localId: "waits-elsewhere",
    command: sendMessageCommand(createId("thread"), {
      body: "For the other one",
      attachments: [],
      idempotencyKey: "waits-elsewhere",
    }) as StoredCommand,
    createdAt: new Date().toISOString(),
    order: 1,
    attempted: false,
    phase: "waiting",
  });

  await act(async () => button("Sign out…").click());
  await vi.waitFor(() => {
    const text = document.querySelector('[role="dialog"]')!.textContent ?? "";
    expect(text).toContain("1 message hasn't been sent yet.");
    expect(text).toContain("1 message is waiting for another Opensteer.");
  });
  expect(submitted).toEqual([]);
  expect(await storage.load(asleep)).toHaveLength(1);
});

it("counts picture-only drafts with messages, hides draft wording when sure and empty, and keeps general wording while loading", async () => {
  const { client: host, outbox } = await mountBrowserAccount();
  await act(async () => button("Sign out…").click());
  await vi.waitFor(() => {
    const emptyText = document.querySelector('[role="dialog"]')!.textContent ?? "";
    expect(emptyText).not.toContain("been sent yet");
    expect(emptyText).not.toContain("You may lose unsent drafts");
  });
  await act(async () => button("Cancel").click());

  const threadId = host.getSnapshot().threads[0]!.id;
  host.goOffline();
  host.connection.stop();
  await outbox!.enqueue(
    sendMessageCommand(threadId, { body: "First", attachments: [], idempotencyKey: "count-1" }),
  );
  await outbox!.enqueue(
    sendMessageCommand(threadId, { body: "Second", attachments: [], idempotencyKey: "count-2" }),
  );
  const pictureDraft = composerDraftKey(
    { deploymentId: "studio", userId: "alex" },
    { kind: "task", draftId: "home" },
  );
  await composerDrafts.update(pictureDraft, {
    text: "",
    files: [{ mediaType: "image/png", name: "photo.png", part: null, sizeBytes: 128 }],
  });
  await act(async () => button("Sign out…").click());
  await vi.waitFor(() => {
    const combined = document.querySelector('[role="dialog"]')!.textContent ?? "";
    expect(combined).toContain("2 messages and 1 draft haven't been sent yet.");
    expect(combined).not.toContain("You may lose unsent drafts");
    expect(combined).not.toContain("waiting for another Opensteer");
  });
  await act(async () => button("Cancel").click());

  const neverRead = new Promise<string | null>(() => {});
  disposeMessageOutbox(host);
  initializeMessageOutbox(host, {
    storage: createMessageOutboxStorage({
      read: () => neverRead,
      write: async () => undefined,
      remove: async () => undefined,
    }),
    drafts: { restore: async () => "restored" },
  });
  await act(async () => button("Sign out…").click());
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
    "You may lose unsent drafts and their attachments in this browser.",
  );
});

async function waitingMessage() {
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const records = browserMessageRecords({ notify: false });
  const storage = createMessageOutboxStorage(records);
  const command = sendMessageCommand(createId("thread"), {
    body: "Keep this reading",
    attachments: [],
    idempotencyKey: "kept",
  }) as StoredCommand;
  await storage.put(scope, {
    localId: "kept",
    command,
    createdAt: new Date().toISOString(),
    order: 1,
    attempted: false,
    phase: "waiting",
  });
  return { records, storage, scope, command };
}

function desktopFixture() {
  const snap = (
    account: DeploymentAccessSnapshot["account"],
    revision: number,
  ): DeploymentAccessSnapshot =>
    DeploymentAccessSnapshotSchema.parse({
      account,
      deployments: [],
      personalAccountLink: {
        account: null,
        deploymentId: null,
        displayName: null,
        status: "unavailable",
        unlinkStep: null,
      },
      personalSetup: null,
      revision,
      selectedDeploymentId: null,
    });

  let current = snap(
    {
      available: true,
      email: "ada@example.test",
      issuer: "https://acct.test",
      status: "signed-in",
      subject: "ada",
    },
    1,
  );
  const listeners = new Set<(next: DeploymentAccessSnapshot) => void>();
  const bridge = {
    accountSignOutPreview: vi.fn(async () => []),
    addThisMac: vi.fn(async () => ({ opened: false })),
    cancel: vi.fn(async () => undefined),
    retryMoveHere: vi.fn(async () => undefined),
    cancelMoveHere: vi.fn(async () => undefined),
    dismissMainComputerNotice: vi.fn(async () => undefined),
    reauthorize: vi.fn(async () => undefined),
    startNewHere: vi.fn(async () => ({ outcome: "started" as const })),
    checkDeployments: vi.fn(async () => undefined),
    cloudComputerRead: vi.fn(async () => ({
      ok: false,
      failure: { kind: "unavailable", message: "none" },
    })),
    createPersonalDeployment: vi.fn(async () => undefined),
    getDeploymentAccessSnapshot: async () => current,
    onHostWebSocketEvent: () => () => undefined,
    onDeploymentAccessSnapshotChanged: (listener: (next: DeploymentAccessSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onNotificationActivated: () => () => undefined,
    getLocalExecutionStatus: async () => {
      throw new Error("unused");
    },
    onLocalExecutionStatusChanged: () => () => undefined,
    personalDataReset: {
      prepareErase: vi.fn(async () => ({ entries: [] })),
      cancelErase: vi.fn(async () => undefined),
      startFresh: vi.fn(async () => undefined),
    },
    select: vi.fn(async () => undefined),
    signIn: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
  };
  const emit = async (next: DeploymentAccessSnapshot) => {
    current = next;
    await act(async () => {
      for (const listener of listeners) listener(next);
    });
  };

  const mount = async (initial: Partial<DeploymentAccessSnapshot> = {}) => {
    current = { ...current, ...initial };
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.querySelector("#root")!);
    await act(async () =>
      root!.render(<DesktopApp bridge={bridge as unknown as OpensteerDesktopBridge} />),
    );
    for (let i = 0; i < 3; i++) await act(async () => undefined);
  };
  return { bridge, mount, emit, snap };
}

it("keeps drafts when desktop becomes signed-out on its own, and clears them when another account signs in, also after a restart", async () => {
  const { bridge, mount, emit, snap } = desktopFixture();
  const draftKey = composerDraftKey(
    { deploymentId: "studio", userId: "ada" },
    { kind: "task", draftId: "home" },
  );
  await composerDrafts.update(draftKey, { text: "Keep if sign-in expires" });

  await mount();
  const waiting = await waitingMessage();
  const favorite = "opensteer.pinned.v1:studio:ada:0";
  window.localStorage.setItem(favorite, "plugin:trip");
  await emit(snap({ available: true, status: "signed-out" }, 2));
  expect(composerDrafts.read(draftKey)?.text).toBe("Keep if sign-in expires");

  await emit(
    snap(
      {
        available: true,
        email: "ada@example.test",
        issuer: "https://acct.test",
        status: "signed-in",
        subject: "ada",
      },
      3,
    ),
  );
  expect(composerDrafts.read(draftKey)?.text).toBe("Keep if sign-in expires");

  // The sign-in runs out, and the app is closed and opened again.
  await vi.waitFor(() =>
    expect(window.localStorage.getItem("opensteer.last-account")).toMatch(/^[\w-]{43,}$/u),
  );
  const ada = window.localStorage.getItem("opensteer.last-account");
  await emit(snap({ available: true, status: "signed-out" }, 4));
  await act(async () => root!.unmount());
  root = createRoot(document.querySelector("#root")!);
  await act(async () =>
    root!.render(<DesktopApp bridge={bridge as unknown as OpensteerDesktopBridge} />),
  );
  for (let i = 0; i < 3; i++) await act(async () => undefined);
  expect(composerDrafts.read(draftKey)?.text).toBe("Keep if sign-in expires");

  expect(await waiting.storage.load(waiting.scope)).toHaveLength(1);
  expect(window.localStorage.getItem(favorite)).toBe("plugin:trip");
  const held = Promise.withResolvers<void>();
  const clearAll = composerDrafts.clearAll;
  vi.spyOn(composerDrafts, "clearAll").mockImplementation(async () => {
    await held.promise;
    await clearAll();
  });
  const before = document.body.textContent;
  await emit(
    snap(
      {
        available: true,
        email: "bea@example.test",
        issuer: "https://acct.test",
        status: "signed-in",
        subject: "bea",
      },
      5,
    ),
  );
  // Nothing of the new account is shown or opened before the other one's things are gone.
  expect(document.body.textContent).toBe(before);
  held.resolve();
  await vi.waitFor(() => expect(composerDrafts.read(draftKey)).toBeNull());
  await vi.waitFor(() => expect(document.body.textContent).not.toBe(before));
  expect(await waiting.storage.load(waiting.scope)).toEqual([]);
  expect(window.localStorage.getItem(favorite)).toBeNull();
  // The next start compares with the account signed in now.
  await vi.waitFor(() => {
    const bea = window.localStorage.getItem("opensteer.last-account");
    expect(bea).toMatch(/^[\w-]{43,}$/u);
    expect(bea).not.toBe(ada);
  });
});

it("sends waiting messages when Send first is pressed and stays signed in", async () => {
  const { client: host, outbox, submitted } = await mountBrowserAccount();
  const threadId = host.getSnapshot().threads[0]!.id;
  const dispatch = vi.spyOn(host, "dispatch").mockRejectedValue(
    new HostClientRequestError({
      code: "unavailable",
      message: "Temporarily busy",
      retryable: true,
      status: 503,
    }),
  );
  await outbox!.enqueue(
    sendMessageCommand(threadId, {
      body: "First waiting message",
      attachments: [],
      idempotencyKey: "send-first-1",
    }),
  );
  await outbox!.enqueue(
    sendMessageCommand(threadId, {
      body: "Second waiting message",
      attachments: [],
      idempotencyKey: "send-first-2",
    }),
  );
  await vi.waitFor(() => {
    expect(dispatch).toHaveBeenCalled();
    expect(outbox!.getSnapshot().messages).toHaveLength(2);
    expect(outbox!.getSnapshot().messages.every((m) => m.phase === "waiting")).toBe(true);
  });
  dispatch.mockRestore();
  const retry = vi.spyOn(outbox!, "retry");

  await act(async () => button("Sign out…").click());
  expect(findButton("Send first")).toBeDefined();

  await act(async () => button("Send first").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await vi.waitFor(() => expect(outbox!.getSnapshot().messages).toEqual([]));
  expect(retry).toHaveBeenCalledTimes(2);
  expect(submitted).toEqual([]);
  expect(host.getSnapshot().session).toBe("authenticated");
});

it("says it could not send and signs nobody out when Send first is pressed with no connection", async () => {
  const { client: host, outbox, submitted } = await mountBrowserAccount();
  const threadId = host.getSnapshot().threads[0]!.id;
  host.goOffline();
  host.connection.stop();
  await outbox!.enqueue(
    sendMessageCommand(threadId, {
      body: "Waiting while offline",
      attachments: [],
      idempotencyKey: "unreachable-1",
    }),
  );

  await act(async () => button("Sign out…").click());
  expect(findButton("Send first")).toBeDefined();

  await act(async () => button("Send first").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Couldn’t send your messages right now.");
  expect(submitted).toEqual([]);
  expect(host.getSnapshot().session).toBe("authenticated");
  expect(outbox!.getSnapshot().messages).toHaveLength(1);
});

it("keeps the general unsent warning when no outbox is attached yet", async () => {
  await mountBrowserAccount(false);
  await act(async () => button("Sign out…").click());
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
    "You may lose unsent drafts and their attachments in this browser.",
  );
});

it("leaves unreadable and newly arrived messages in this browser after confirmation", async () => {
  const { client: host, submitted } = await mountBrowserAccount();
  const scope = { ...host.connection.getSnapshot().scope!, deploymentId: createId("deployment") };
  const records = browserMessageRecords({ notify: false });
  const storage = createMessageOutboxStorage(records);
  const put = (key: string) =>
    storage.put(scope, {
      localId: key,
      command: sendMessageCommand(createId("thread"), {
        body: key,
        attachments: [],
        idempotencyKey: key,
      }) as StoredCommand,
      createdAt: new Date().toISOString(),
      order: 1,
      attempted: false,
      phase: "waiting",
    });
  const damaged = "message-outbox-v1-unreadable";
  await put("first");
  await records.write(damaged, "{");
  await act(async () => button("Sign out…").click());
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      "1 message hasn't been sent",
    ),
  );
  expect.soft(document.querySelector('[role="dialog"]')!.textContent).toContain("couldn't be read");
  await put("later");
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(submitted).toHaveLength(1));
  expect.soft(await records.read(damaged)).toBe("{");
  expect((await storage.load(scope)).map((row) => row.localId)).toEqual(["later"]);
});

it("reads a waiting task in ~/x beside a reply in local storage", async () => {
  const { client: host } = await mountBrowserAccount();
  const records = browserMessageRecords({ notify: false });
  const storage = createMessageOutboxStorage(records);
  const scope = { ...host.connection.getSnapshot().scope!, deploymentId: createId("deployment") };
  const owner = clientScopeKey(scope)!;
  const key = `message-outbox-v1-${messageStorageFingerprint(owner)}`;
  const waiting = { createdAt: new Date().toISOString(), attempted: false, phase: "waiting" };
  const content = [{ type: "text", text: "Save both readings" }];
  const entries = [
    {
      ...waiting,
      order: 1,
      localId: "new",
      command: { type: "thread.start", idempotencyKey: "new", folder: "~/x", content },
    },
    {
      ...waiting,
      order: 2,
      localId: "reply",
      command: {
        type: "thread.sendMessage",
        threadId: createId("thread"),
        idempotencyKey: "reply",
        delivery: "queue",
        content,
      },
    },
  ];
  const raw = JSON.stringify({ version: 1, scope: owner, entries });
  await records.write(key, raw);
  expect.soft(await storage.count!({ only: scope.deploymentId })).toBe(2);
  expect(await storage.load(scope)).toEqual(entries);
});

it("keeps pending messages from before the outbox when signing out", async () => {
  const { submitted } = await mountBrowserAccount();
  const threadId = createId("thread");
  const key = `opensteer:pending-send:v1:${createId("deployment")}:${createId("user")}:${threadId}`;
  const saved = JSON.stringify(
    sendMessageCommand(threadId, {
      body: "Keep this reading",
      attachments: [],
      idempotencyKey: "earlier",
    }),
  );
  window.localStorage.setItem(key, saved);
  await act(async () => button("Sign out…").click());
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(submitted).toHaveLength(1));
  expect(window.localStorage.getItem(key)).toBe(saved);
});

it.each(["Sign in with it", "Try again"])(
  "keeps waiting messages when %s finishes desktop sign-out without a message count",
  async (label) => {
    const { bridge, mount } = desktopFixture();
    await mount(
      label === "Try again"
        ? {
            account: { available: true, status: "signed-out" },
            signOutState: "incomplete",
          }
        : {
            mainComputer: {
              accountKnown: true,
              elsewhere: null,
              here: "other-account",
              hereName: null,
              online: true,
            },
          },
    );
    await vi.waitFor(() => expect(findButton(label)).toBeDefined());
    const { records, storage, scope, command } = await waitingMessage();
    const cleared = vi.fn();
    const stop = records.subscribe!(cleared);
    try {
      await act(async () => button(label).click());
      await vi.waitFor(() => expect(cleared).toHaveBeenCalled());
      expect(bridge.signOut).toHaveBeenCalledOnce();
      expect((await storage.load(scope)).map((row) => row.command)).toEqual([command]);
    } finally {
      stop();
    }
  },
);

it.each(["tab storage", "memory"])(
  "warns about a begun answer in %s without adding it to the draft count",
  async (where) => {
    const { submitted } = await mountBrowserAccount();
    await waitingMessage();
    const key = "opensteer:question:example";
    const drafts = { first: { typed: "First part", selected: [] } };
    if (where === "tab storage")
      window.sessionStorage.setItem(key, JSON.stringify({ drafts, index: 0, typing: true }));
    await act(async () => button("Sign out…").click());
    const detail = () => document.querySelector('[role="dialog"]')!.textContent;
    const warning = "You may lose unsent drafts and their attachments in this browser.";
    await vi.waitFor(() => expect(detail()).toContain("1 message hasn't been sent yet."));
    if (where === "memory") {
      await vi.waitFor(() => expect(detail()).not.toContain(warning));
      act(() => updateQuestionSession("example", { drafts }));
    }
    await vi.waitFor(() => expect(detail()).toContain(warning));
    expect(detail()).not.toContain("1 draft");
    await act(async () => button("Sign out").click());
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(window.sessionStorage.getItem(key)).toBeNull();
  },
);

it("keeps Favorites when clearing saved drafts without the shared transaction", async () => {
  const { submitted } = await mountBrowserAccount();
  const key = composerDraftKey(
    { deploymentId: "studio", userId: "ada" },
    { kind: "task", draftId: "reading" },
  );
  await composerDrafts.update(key, { text: "Draft to clear" });
  const favorite = "opensteer.pinned.v1:studio:ada:0";
  window.localStorage.setItem(favorite, "plugin:trip");
  vi.spyOn(composerDrafts, "clearAll").mockRejectedValueOnce(new Error("Unavailable"));
  await act(async () => button("Sign out…").click());
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("1 draft"),
  );
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(submitted).toHaveLength(1));
  expect(composerDrafts.read(key)).toBeNull();
  expect(window.localStorage.getItem(favorite)).toBe("plugin:trip");
});
