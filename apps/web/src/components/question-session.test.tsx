// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { HostTransportError } from "@opensteer/client/connections";
import {
  HostClientRequestError,
  TabStore,
  createMessageOutboxStorage,
  disposeMessageOutbox,
  initializeMessageOutbox,
  type ClientCommandInput,
  type HostClient,
  type RequestView,
  type WaitingRequestView,
} from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerDrafts } from "./composer-drafts.js";
import { InputSurface } from "./input-surface.js";
import { clearLocalDraftsAndSetup } from "./places/place-account.js";
import { hasQuestionDrafts, questionDraftPrefix } from "./question-drafts.js";
import { resetQuestionSessionsForTests } from "./question-session.js";

const noPlaces = vi.hoisted(() => ({
  activeTasks: [],
  browserSessions: [],
  connection: "connected",
  deploymentId: "deployment",
  machines: [],
  network: "online",
  session: "authenticated",
  sessionId: "test-login",
  threads: [],
  user: { id: "viewer" },
  waitingRequests: [] as WaitingRequestView[],
}));

const shell = vi.hoisted(() => ({
  desktopBridge: null,
  desktopDeployment: null,
  hostClient: {
    dispatch: vi.fn<(command: ClientCommandInput) => Promise<unknown>>(async () => undefined),
    getSnapshot: vi.fn(() => noPlaces),
    getThreadTranscript: () => undefined,
    loadEarlierWorkspaces: vi.fn(async () => undefined),
    rpc: {
      "integration.platform.get": vi.fn(async () => ({
        data: {
          authorizationSurface: "canonical",
          catalog: [],
          connections: [],
          installations: [],
        },
        ok: true,
      })),
      "integrations.get": vi.fn(async () => ({
        data: {
          applications: [],
          callbackUrls: {},
          connections: [],
          hostedOAuthDisclosure: "Disclosure",
          isAdministrator: true,
          providerAuthorizations: {},
          providers: [],
        },
        ok: true,
      })),
      "plugins.webhook.setup.get": vi.fn<() => Promise<unknown>>(),
      "ui.get": vi.fn<() => Promise<unknown>>(),
    },
    subscribe: vi.fn(() => () => undefined),
    subscribePluginsChanged: vi.fn(() => () => undefined),
  },
  localExecutionStatus: null,
  openHarnessAuthentication: vi.fn(),
  placements: [] as unknown[],
  reportFailure: vi.fn(),
  snapshot: {
    activeTasks: [],
    browserSessions: [],
    deploymentId: "deployment",
    deploymentShape: { kind: "personal" },
    machines: [
      {
        allowedModules: ["integrations"],
        id: "rnr_00000000-0000-4000-8000-000000000009",
        name: "Studio",
        ownership: "mine",
      },
    ],
    sessionId: "test-login",
    threads: [{ id: "thread" }],
    user: { id: "viewer" },
  },
}));

Object.assign(noPlaces, { browserProfiles: [], tabs: new TabStore() });

let sessionControl = controlledClientSession();
Object.assign(shell.hostClient, {
  connection: {
    getSnapshot: () => sessionControl.connection.getSnapshot(),
    retry: () => sessionControl.connection.retry(),
    subscribe: (listener: () => void) => sessionControl.connection.subscribe(listener),
  },
  tabViewer: () => null,
});

vi.mock("./app-shell.js", () => ({ useShell: () => shell }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

function goOffline() {
  act(() =>
    sessionControl.change({
      issue: { code: "connection", name: "My Home", reason: "offline", target: "computer" },
      network: "offline",
      phase: "recovering",
      showInterruption: true,
    }),
  );
}

function goOnline(readyRevision = 2) {
  act(() =>
    sessionControl.change({
      issue: null,
      network: "online",
      phase: "ready",
      readyRevision,
      showInterruption: false,
    }),
  );
}

function textQuestion(overrides: Partial<RequestView> = {}): RequestView {
  return {
    createdAt: "2027-01-08T19:10:00.000Z",
    id: createId("request"),
    kind: "person.question",
    mode: "durable",
    payload: { kind: "person.question" },
    presentation: {
      fields: [
        {
          custom: true,
          id: "q",
          multiSelect: false,
          prompt: "Which reading should we summarize first?",
          secret: false,
        },
      ],
      kind: "form",
      title: "Which reading first?",
    },
    requestedBy: { kind: "agent", label: "Researcher", name: "Researcher" },
    reviewedRevision: "1",
    status: "pending",
    threadId: "thread",
    ...overrides,
  } as unknown as RequestView;
}

function choiceQuestion(overrides: Partial<RequestView> = {}): RequestView {
  return textQuestion({
    presentation: {
      fields: [
        {
          choices: [
            { label: "Batches", value: "Batches" },
            { label: "All at once", value: "All at once" },
          ],
          custom: true,
          id: "q",
          multiSelect: false,
          prompt: "How should we proceed?",
          secret: false,
        },
      ],
      kind: "form",
      title: "How should we proceed?",
    },
    ...overrides,
  });
}

function readCard(ms = 1_000) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function draw(requests: RequestView[]) {
  act(() =>
    root!.render(
      <MemoryRouter>
        <InputSurface
          disabled={false}
          placeholder="Reply…"
          requests={requests}
          running={false}
          threadId="thread"
        />
      </MemoryRouter>,
    ),
  );
}

function mount(requests: RequestView[], elapsed = 1_000) {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  draw(requests);
  readCard(elapsed);
  return node;
}

function reloadSameTab(requests: RequestView[], elapsed = 1_000) {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  resetQuestionSessionsForTests();
  return mount(requests, elapsed);
}

const answerField = (node: HTMLElement) =>
  node.querySelector<HTMLTextAreaElement>(".composer--answer textarea")!;
const answerButton = (node: HTMLElement) =>
  node.querySelector<HTMLButtonElement>(".composer__answer")!;
const optionButton = (node: HTMLElement, label: string) =>
  [...node.querySelectorAll<HTMLButtonElement>(".question__option")].find((button) =>
    button.textContent?.includes(label),
  )!;
const typeAnswer = (element: HTMLTextAreaElement, text: string) =>
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(element, text);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
const questionStorageKeys = () =>
  Object.keys(sessionStorage).filter((key) => key.startsWith(questionDraftPrefix));
const dispatchedCommands = () =>
  shell.hostClient.dispatch.mock.calls.map(([command]) => command) as unknown as {
    idempotencyKey?: string;
    expectedRevision?: string;
    requestId?: string;
    response?: unknown;
    type?: string;
  }[];

describe("question-session offline answer draft persistence", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    sessionControl = controlledClientSession();
    shell.snapshot.user = { id: "viewer" };
    shell.snapshot.deploymentId = "deployment";
    resetQuestionSessionsForTests();
    sessionStorage.clear();
    localStorage.clear();
    const records = new Map<string, string>();
    const storage = createMessageOutboxStorage({
      read: async (key) => records.get(key) ?? null,
      remove: async (key) => {
        records.delete(key);
      },
      write: async (key, value) => {
        records.set(key, value);
      },
    });
    initializeMessageOutbox(shell.hostClient as unknown as HostClient, {
      drafts: { restore: async () => "restored" },
      session: sessionControl,
      storage,
    });
  });

  afterEach(async () => {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
    await composerDrafts.clearAll();
    disposeMessageOutbox(shell.hostClient as unknown as HostClient);
    document.body.replaceChildren();
    shell.hostClient.dispatch.mockReset();
    shell.hostClient.dispatch.mockImplementation(async () => undefined);
    shell.openHarnessAuthentication.mockClear();
    noPlaces.waitingRequests = [];
    resetQuestionSessionsForTests();
    sessionStorage.clear();
    localStorage.clear();
  });

  it("preserves a typed answer across same-tab reload after a first offline not-sent and recovers online without auto-sending", async () => {
    const asked = textQuestion();
    let node = mount([asked]);

    typeAnswer(answerField(node), "Resumo do capitulo 2 primeiro");
    expect(questionStorageKeys()).toHaveLength(1);

    // Pre-tap reload control restores the draft and dispatches nothing.
    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("Resumo do capitulo 2 primeiro");
    expect(dispatchedCommands()).toHaveLength(0);

    // Ordinary phone offline: Answer stays enabled (no away banner) and preflight returns not-sent.
    goOffline();
    expect(answerButton(node).disabled).toBe(false);
    expect(answerButton(node).textContent).toBe("Answer");

    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(0);
    expect(node.textContent).toContain("Not sent. You're offline.");
    expect(answerField(node).value).toBe("Resumo do capitulo 2 primeiro");
    expect(answerButton(node).disabled).toBe(false);
    expect(questionStorageKeys()).toHaveLength(1);

    // Same-tab reload keeps the typed draft and never sends automatically.
    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("Resumo do capitulo 2 primeiro");
    expect(dispatchedCommands()).toHaveLength(0);

    // Reconnecting also never sends automatically; one explicit click sends once and clears storage.
    goOnline();
    expect(dispatchedCommands()).toHaveLength(0);
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toEqual([
      expect.objectContaining({
        expectedRevision: "1",
        requestId: asked.id,
        response: { kind: "form", answers: { q: ["Resumo do capitulo 2 primeiro"] } },
        type: "request.respond",
      }),
    ]);
    expect(questionStorageKeys()).toHaveLength(0);
    expect(answerField(node).value).toBe("");
    expect(node.textContent).not.toContain("Not sent. You're offline.");
  });

  it("preserves later edits after a first offline not-sent across reload and deletes storage when cleared", async () => {
    const asked = textQuestion();
    let node = mount([asked]);

    typeAnswer(answerField(node), "Resumo do capitulo 2");
    goOffline();
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(0);
    expect(node.textContent).toContain("Not sent. You're offline.");

    typeAnswer(answerField(node), "Resumo do capitulo 2 + incluir palavras dificeis");
    expect(questionStorageKeys()).toHaveLength(1);

    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("Resumo do capitulo 2 + incluir palavras dificeis");
    expect(dispatchedCommands()).toHaveLength(0);

    // Clearing the typed reply back to empty deletes tab storage and stays empty after reload.
    typeAnswer(answerField(node), "");
    expect(questionStorageKeys()).toHaveLength(0);
    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("");
    expect(dispatchedCommands()).toHaveLength(0);
  });

  it("preserves a one-tap option selection after a first offline not-sent without auto-sending on reload", async () => {
    const asked = choiceQuestion();
    let node = mount([asked]);

    goOffline();
    await act(async () => optionButton(node, "Batches").click());
    expect(dispatchedCommands()).toHaveLength(0);
    expect(node.textContent).toContain("Not sent. You're offline.");
    expect(questionStorageKeys()).toHaveLength(1);

    node = reloadSameTab([asked]);
    expect(optionButton(node, "Batches").getAttribute("aria-checked")).toBe("true");
    expect(dispatchedCommands()).toHaveLength(0);
  });

  it("does not weaken an earlier uncertain outcome or its retry key after a subsequent offline not-sent", async () => {
    const asked = textQuestion();
    let node = mount([asked]);

    typeAnswer(answerField(node), "First answer");
    expect(questionStorageKeys()).toHaveLength(1);

    // First attempt actually dispatches and ends uncertain (unconfirmed).
    shell.hostClient.dispatch.mockRejectedValueOnce(new HostTransportError("timed-out"));
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(1);
    const firstKey = dispatchedCommands()[0]!.idempotencyKey;
    expect(firstKey).toBeTruthy();
    expect(node.textContent).toContain("your answer was sent");
    expect(questionStorageKeys()).toHaveLength(0);

    // Going offline and tapping Answer again must neither dispatch nor resurrect storage.
    goOffline();
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(1);
    expect(node.textContent).toContain("Not sent. You're offline.");
    expect(questionStorageKeys()).toHaveLength(0);

    // Editing and tapping offline must not resurrect storage or overwrite the held idempotency key.
    typeAnswer(answerField(node), "Edited while offline");
    expect(questionStorageKeys()).toHaveLength(0);
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(1);
    expect(questionStorageKeys()).toHaveLength(0);

    // Returning to the original answer and retrying online reuses the earlier uncertain idempotency key.
    typeAnswer(answerField(node), "First answer");
    goOnline();
    shell.hostClient.dispatch.mockRejectedValueOnce(new HostTransportError("timed-out"));
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(2);
    expect(dispatchedCommands()[1]!.idempotencyKey).toBe(firstKey);
    expect(questionStorageKeys()).toHaveLength(0);

    // Same-tab reload after an uncertain outcome does not restore the uncertain answer.
    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("");
    expect(dispatchedCommands()).toHaveLength(2);
  });

  it("keeps storage cleared after an online rejected dispatch", async () => {
    const asked = textQuestion();
    let node = mount([asked]);

    typeAnswer(answerField(node), "Rejected answer");
    shell.hostClient.dispatch.mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "Already answered.",
        retryable: false,
        status: 409,
      }),
    );
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(1);
    expect(questionStorageKeys()).toHaveLength(0);

    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("");
  });

  it("preserves sending controls, prevents duplicate dispatches, and clears storage before handoff", async () => {
    const asked = textQuestion();
    let resolveDispatch: (() => void) | undefined;
    shell.hostClient.dispatch.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDispatch = resolve;
        }),
    );
    let node = mount([asked]);

    typeAnswer(answerField(node), "In flight answer");
    expect(questionStorageKeys()).toHaveLength(1);

    await act(async () => {
      answerButton(node).click();
    });
    expect(dispatchedCommands()).toHaveLength(1);
    expect(answerButton(node).textContent).toBe("Sending…");
    expect(answerButton(node).disabled).toBe(true);
    expect(answerField(node).disabled).toBe(true);
    expect(questionStorageKeys()).toHaveLength(0);

    // Clicking again while in flight does not send a second command.
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(1);

    // Reloading mid-flight does not restore an already handed-off answer.
    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("");
    await act(async () => {
      resolveDispatch?.();
    });
  });

  it("isolates drafts by question and revision, deletes on sign-out, and keeps withdrawn questions inaccessible", async () => {
    const asked = textQuestion();
    const otherQuestion = textQuestion();
    let node = mount([asked]);

    typeAnswer(answerField(node), "Draft after offline tap");
    goOffline();
    await act(async () => answerButton(node).click());
    expect(dispatchedCommands()).toHaveLength(0);
    expect(questionStorageKeys()).toHaveLength(1);

    // Different question and bumped revision start blank without touching the original draft.
    draw([otherQuestion]);
    expect(answerField(node).value).toBe("");
    draw([{ ...asked, reviewedRevision: "2" }]);
    expect(answerField(node).value).toBe("");

    // Answered or withdrawn elsewhere removes the question from view: inaccessible in UI,
    // while tab storage stays untouched until sign-out or tab close (same as pre-tap drafts).
    draw([]);
    expect(node.querySelector(".composer--answer")).toBeNull();
    expect(questionStorageKeys()).toHaveLength(1);

    // Different viewer in the same tab without sign-out cannot read the prior viewer's draft
    // (inaccessible via key scoping, not yet deleted).
    shell.snapshot.user = { id: "other-viewer" };
    draw([asked]);
    expect(answerField(node).value).toBe("");
    expect(questionStorageKeys()).toHaveLength(1);

    // Explicit sign-out cleanup deletes both memory and tab storage while keeping unrelated keys.
    sessionStorage.setItem("unrelated", "keep");
    shell.snapshot.user = { id: "viewer" };
    draw([asked]);
    expect(answerField(node).value).toBe("Draft after offline tap");
    expect(hasQuestionDrafts()).toBe(true);

    await act(async () => clearLocalDraftsAndSetup());
    expect(answerField(node).value).toBe("");
    expect(hasQuestionDrafts()).toBe(false);
    expect(questionStorageKeys()).toHaveLength(0);
    expect(sessionStorage.getItem("unrelated")).toBe("keep");

    // Reloading after sign-out shows no text for either the prior viewer or another viewer.
    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("");
    shell.snapshot.user = { id: "other-viewer" };
    node = reloadSameTab([asked]);
    expect(answerField(node).value).toBe("");
  });
});
