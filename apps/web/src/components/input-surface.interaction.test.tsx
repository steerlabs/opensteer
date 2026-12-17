import "fake-indexeddb/auto";
import {
  initializeMessageOutbox,
  createMessageOutboxStorage,
  disposeMessageOutbox,
  HttpHostClient,
  type ClientCommandInput,
  type HostClient,
  type RequestView,
  type WaitingRequestView,
} from "@opensteer/client/host";
import { controlledClientSession, testHostConnection } from "@opensteer/client/test-support";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clientLoginId,
  createId,
  formatRequestOperationDetail,
  WaitingRequestSchema,
  type CommandRequestPart,
  type Request,
} from "@opensteer/core";
import { MemoryRouter } from "react-router";
import { deriveSurface, TabStore } from "@opensteer/client/host";
import { InputSurface, RequestStack } from "./input-surface.js";
import * as here from "./computers/here.js";
import { resetQuestionSessionsForTests } from "./question-session.js";
import { composerDraftKeyFor, composerDrafts } from "./composer-drafts.js";
import { composerField, rewrite, textareaView } from "./composer-editor.test-support.js";

const noPlaces = vi.hoisted(() => ({
  activeTasks: [],
  browserSessions: [],
  connection: "connected",
  machines: [],
  deploymentId: "deployment",
  user: { id: "viewer" },
  session: "authenticated",
  sessionId: "test-login",
  network: "online",
  threads: [],
  // The questions waiting on the reader, which the dock reads live from the client.
  waitingRequests: [] as WaitingRequestView[],
}));
const shell = vi.hoisted(() => ({
  placements: [] as unknown[],
  openHarnessAuthentication: vi.fn(),
  openInterfaceReview: vi.fn(),
  desktopBridge: null,
  desktopDeployment: null,
  hostClient: {
    dispatch: vi.fn<(command: ClientCommandInput) => Promise<unknown>>(async () => undefined),
    // The composer's place list reads the catalog; this conversation has none.
    getSnapshot: vi.fn(() => noPlaces),
    subscribe: vi.fn(() => () => undefined),
    subscribePluginsChanged: vi.fn(() => () => undefined),
    getThreadTranscript: () => undefined,
    loadEarlierWorkspaces: vi.fn(async () => undefined),
    rpc: {
      "ui.get": vi.fn<() => Promise<unknown>>(),
      "plugins.webhook.setup.get": vi.fn<() => Promise<unknown>>(),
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
    },
  },
  snapshot: {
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
    browserSessions: [],
    activeTasks: [],
    threads: [{ id: "thread" }],
    user: { id: "viewer" },
  },
  reportActionError: vi.fn(),
  localExecutionStatus: null,
}));
Object.assign(noPlaces, { tabs: new TabStore(), browserProfiles: [] });
Object.assign(shell.hostClient, {
  tabViewer: () => null,
  connection: testHostConnection(shell.hostClient as unknown as HostClient),
});
let messageStorage: ReturnType<typeof createMessageOutboxStorage>;
beforeEach(() => {
  const records = new Map<string, string>();
  messageStorage = createMessageOutboxStorage({
    read: async (key) => records.get(key) ?? null,
    write: async (key, value) => {
      records.set(key, value);
    },
    remove: async (key) => {
      records.delete(key);
    },
  });
  initializeMessageOutbox(shell.hostClient as unknown as HostClient, {
    storage: messageStorage,
    drafts: { restore: async () => "restored" },
  });
});
vi.mock("./app-shell.js", () => ({ useShell: () => shell }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
afterEach(async () => {
  act(() => root.unmount());
  await composerDrafts.clearAll();
  disposeMessageOutbox(shell.hostClient as unknown as HostClient);
  document.body.replaceChildren();
  shell.hostClient.dispatch.mockClear();
  shell.openHarnessAuthentication.mockClear();
  shell.openInterfaceReview.mockClear();
  noPlaces.waitingRequests = [];
});

it("keeps a reply tapped before sign-in changed in the draft", async () => {
  const client = shell.hostClient as unknown as HostClient;
  const original = client.connection.getSnapshot().scope!;
  const control = controlledClientSession();
  control.change({ scope: original });
  const connection = vi
    .spyOn(client.connection, "getSnapshot")
    .mockImplementation(control.connection.getSnapshot);
  initializeMessageOutbox(client, {
    session: control,
    storage: messageStorage,
    drafts: { restore: async () => "restored" },
  });
  const threadId = createId("thread");
  const key = composerDraftKeyFor(original.deploymentId, original.viewerId, {
    kind: "thread",
    threadId,
  })!;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let restorePause: (() => void) | undefined;
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <InputSurface disabled={false} placeholder="Reply…" running={false} threadId={threadId} />
        </MemoryRouter>,
      ),
    );
    await act(async () => rewrite(composerField(node), "Words from the original sign-in"));
    await vi.waitFor(() =>
      expect(composerDrafts.read(key)?.text).toBe("Words from the original sign-in"),
    );
    const transact = composerDrafts.transaction;
    const pause = vi.spyOn(composerDrafts, "transaction").mockImplementationOnce(async (edit) => {
      entered.resolve();
      await release.promise;
      return transact(edit);
    });
    restorePause = () => pause.mockRestore();
    await act(async () =>
      node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
    );
    await vi.waitFor(() => expect(pause).toHaveBeenCalled());
    await entered.promise;
    const replacement = { ...original, loginId: clientLoginId("replacement") };
    await act(async () => {
      control.change({ scope: replacement });
      release.resolve();
    });
    await vi.waitFor(() =>
      expect(
        shell.hostClient.dispatch.mock.calls.length > 0 ||
          node.querySelector(".composer__error") !== null,
      ).toBe(true),
    );
    expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    expect(await messageStorage.load(replacement)).toEqual([]);
    expect(composerDrafts.read(key)?.text).toBe("Words from the original sign-in");
  } finally {
    release.resolve();
    restorePause?.();
    connection.mockRestore();
  }
});

describe("a long conversation left idle", () => {
  async function renderIdle() {
    const threadId = createId("thread");
    noPlaces.threads = [
      {
        id: threadId,
        returnHint: {
          eligible: true,
          eligibleAt: Date.now() - 1_000,
          sessionRevision: "1",
          sourceRunId: createId("run"),
        },
      },
    ] as never;
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    await act(async () =>
      root.render(
        <MemoryRouter>
          <InputSurface disabled={false} placeholder="Reply…" running={false} threadId={threadId} />
        </MemoryRouter>,
      ),
    );
    return node;
  }
  const strip = (node: HTMLElement) => node.querySelector(".compaction-strip");
  const send = async (node: HTMLElement, words: string, label: string) => {
    await act(async () => rewrite(composerField(node), words));
    await act(async () =>
      node.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click(),
    );
    await vi.waitFor(() => expect(shell.hostClient.dispatch).toHaveBeenCalledOnce());
    return shell.hostClient.dispatch.mock.calls[0]![0];
  };
  afterEach(() => {
    noPlaces.threads = [];
  });

  it("says Send summarizes first in one row above the field, and Send does", async () => {
    const node = await renderIdle();
    expect(strip(node)?.textContent).toBe(
      "Idle a while · Next message summarizes first to save usageKeep full history",
    );
    expect(node.querySelector(".composer__notice")).toBeNull();
    expect(await send(node, "Picking this back up", "Summarize and send")).toEqual(
      expect.objectContaining({ compaction: "compactFirst" }),
    );
  });

  it("keeps the full history once asked, and sends an ordinary message", async () => {
    const node = await renderIdle();
    await act(async () =>
      [...strip(node)!.querySelectorAll("button")]
        .find((button) => button.textContent === "Keep full history")!
        .click(),
    );
    expect(strip(node)).toBeNull();
    const command = await send(node, "Picking this back up", "Send message");
    expect(command).not.toHaveProperty("compaction");
  });
});

function request(presentation: Request["presentation"]): RequestView {
  return {
    callId: "call",
    cancellationReason: null,
    createdAt: "2026-09-17T00:00:00Z",
    id: createId("request"),
    kind: "harness.input",
    mode: "live",
    originatingOccurrenceId: null,
    originatingRunId: createId("run"),
    originatingThreadId: createId("thread"),
    payload: { kind: "harness.input" },
    presentation,
    requestedBy: createId("user"),
    requiredActor: "owner",
    reviewedRevision: "0",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  };
}

describe("request surface connectivity", () => {
  it("shows an agent's app request with its reason and where it is approved", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const approval = {
      ...request({
        detail: "Compare the two drafts. Preview on Studio — can see. Allow on any device.",
        kind: "external",
        subject: { id: "setup-request", kind: "computer-app-setup" },
        title: "Wants to use Preview on Studio",
      }),
      kind: "computer.app.access",
      mode: "durable",
      payload: {
        access: "read",
        app: { bundleId: "com.apple.Preview", displayName: "Preview", teamId: null },
        definitionId: "macos-app",
        kind: "computer.app.access",
        reason: "Compare the two drafts.",
        runnerId: "rnr_00000000-0000-4000-8000-000000000009",
        setupRequestId: "setup-request",
      },
      requiredActor: "owner",
    } as unknown as Request;

    await act(async () => {
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            placeholder="Reply…"
            requests={[approval]}
            running={false}
            threadId="thread"
          />
        </MemoryRouter>,
      );
    });

    expect(node.textContent).toContain("Wants to use Preview on Studio");
    expect(node.querySelector(".request-detail")?.textContent).toBe("Compare the two drafts.");
    expect(node.textContent).toContain("Can see · Allow on this device");
    expect(
      [...node.querySelectorAll(".action-buttons button")].map(({ textContent }) => textContent),
    ).toEqual(["Always allow", "Not now"]);

    await act(async () => {
      [...node.querySelectorAll("button")]
        .find(({ textContent }) => textContent === "Not now")
        ?.click();
    });
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        response: { kind: "external", value: { decision: "declined" } },
        type: "request.respond",
      }),
    );
  });

  // Typing beside a docked approval must never answer it: declining it with the
  // typed words as guidance, then also sending them, made one Send do two things.
  it("sends typed words as an ordinary message and leaves a docked approval to its buttons", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    // A kept message is checked against its Thread, so this one is a real id.
    const threadId = createId("thread");
    const approval = {
      ...request({
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow", label: "Allow" },
          { hint: "reject-once", id: "reject", label: "Not now" },
        ],
        risk: "medium",
        title: "Send email to Maya Chen?",
      }),
      kind: "harness.approval",
      payload: { kind: "harness.approval" },
    } as Request;
    await act(async () => {
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            placeholder="Ask anything…"
            requests={[approval]}
            running
            threadId={threadId}
            variant="conversation"
          />
        </MemoryRouter>,
      );
    });
    const field = textareaView(composerField(node));
    expect(field.placeholder).toBe("Ask anything…");
    await act(async () => {
      rewrite(field.element, "Make it friendlier");
    });
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click();
    });
    await vi.waitFor(() => expect(shell.hostClient.dispatch).toHaveBeenCalledOnce(), {
      timeout: 1_000,
    });
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ threadId, type: "thread.sendMessage" }),
      { preserveOrigin: true, expectedLogin: expect.objectContaining({ viewerId: "viewer" }) },
    );
    expect(
      [...node.querySelectorAll(".action-rows .action-row__label")].map((item) => item.textContent),
    ).toEqual(["Allow", "Not now"]);
  });

  it("turns an approval off while the main computer is asleep, and says why", async () => {
    const client = shell.hostClient as unknown as HostClient;
    const control = controlledClientSession();
    control.change({
      name: "Studio Mac",
      phase: "recovering",
      showInterruption: true,
      issue: { code: "connection", reason: "unreachable" },
    });
    const connection = vi
      .spyOn(client.connection, "getSnapshot")
      .mockImplementation(control.connection.getSnapshot);
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const approval = request({
      kind: "choice",
      title: "Continue?",
      options: [{ id: "yes", label: "Continue", hint: "confirm" }],
    });
    try {
      act(() =>
        root.render(
          <MemoryRouter>
            <InputSurface
              disabled={false}
              placeholder="Reply…"
              requests={[approval]}
              running={false}
              threadId="thread"
            />
          </MemoryRouter>,
        ),
      );
      expect(node.querySelector("fieldset")?.disabled).toBe(true);
      expect(node.querySelector(".input-surface__away")?.textContent).toBe(
        "Studio Mac is asleep. Opensteer continues when it wakes.",
      );
      await act(async () => node.querySelector<HTMLButtonElement>(".action-rows button")!.click());
      expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    } finally {
      connection.mockRestore();
    }
  });

  it("keeps an approval enabled offline, says it wasn't sent, and sends once back online", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const approval = request({
      kind: "choice",
      title: "Continue?",
      options: [{ id: "yes", label: "Continue", hint: "confirm" }],
    });
    Object.assign(noPlaces, { network: "offline" });
    try {
      act(() =>
        root.render(
          <MemoryRouter>
            <InputSurface
              disabled={false}
              placeholder="Reply…"
              requests={[approval]}
              running={false}
              threadId="thread"
            />
          </MemoryRouter>,
        ),
      );
      expect(node.querySelector("fieldset")?.disabled).toBe(false);
      const button = node.querySelector<HTMLButtonElement>(".action-rows button")!;
      await act(async () => button.click());
      // Known offline before dispatch: nothing goes out, and the line says so under the buttons.
      expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
      expect(node.querySelector(".action-line")?.textContent).toBe("Not sent. You're offline.");
      Object.assign(noPlaces, { network: "online" });
      await act(async () => button.click());
      expect(shell.hostClient.dispatch).toHaveBeenCalledOnce();
      expect(node.querySelector(".action-line")).toBeNull();
    } finally {
      Object.assign(noPlaces, { network: "online" });
    }
  });

  it("keeps a draft when a secret form docks and takes the field's place", () => {
    const node = document.createElement("div");
    root = createRoot(node);
    const form = request({
      kind: "form",
      title: "Enter the token",
      fields: [{ custom: false, id: "token", multiSelect: false, prompt: "Token", secret: true }],
    });
    const render = (requests: Request[]) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <InputSurface
              disabled
              placeholder="Reply…"
              requests={requests}
              running={false}
              threadId="thread"
            />
          </MemoryRouter>,
        ),
      );
    render([]);
    const field = textareaView(composerField(node));
    act(() => {
      rewrite(field.element, "Still my draft");
    });
    render([form]);
    expect(field.closest("[hidden]")).not.toBeNull();
    expect(node.querySelector("fieldset")?.disabled).toBe(true);
    render([]);
    expect(composerField(node)).toBe(field.element);
    expect(field.closest("[hidden]")).toBeNull();
    expect(field.value).toBe("Still my draft");
  });
});

describe("answering a question", () => {
  beforeEach(() => {
    resetQuestionSessionsForTests();
    localStorage.clear();
  });

  const choices = (...labels: string[]) => labels.map((label) => ({ label, value: label }));
  function question(
    fields: Extract<Request["presentation"], { kind: "form" }>["fields"],
    kind: "harness.input" | "person.question" = "harness.input",
  ): RequestView {
    const asked = request({ kind: "form", title: "How should I backfill?", fields });
    return kind === "harness.input"
      ? asked
      : { ...asked, kind, mode: "durable", payload: { kind: "person.question" } };
  }
  const field = (id: string, overrides: Partial<Parameters<typeof question>[0][number]> = {}) => ({
    choices: choices("Batches", "All at once"),
    custom: true,
    id,
    multiSelect: false,
    prompt: `Question ${id}?`,
    secret: false,
    ...overrides,
  });
  function mount(requests: RequestView[]) {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    act(() =>
      root.render(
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
    return node;
  }
  const answerField = (node: HTMLElement) =>
    node.querySelector<HTMLTextAreaElement>(".composer--answer textarea")!;
  const option = (node: HTMLElement, label: string) =>
    [...node.querySelectorAll<HTMLButtonElement>(".question__option")].find((row) =>
      row.textContent?.includes(label),
    )!;
  const answerButton = (node: HTMLElement) =>
    node.querySelector<HTMLButtonElement>(".composer__answer")!;
  const sent = () =>
    (shell.hostClient.dispatch.mock.calls as unknown as [{ response: unknown }][]).map(
      ([command]) => command.response,
    );
  const type = (element: HTMLTextAreaElement, text: string) =>
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(element, text);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("answers one question with one tap, and the message box becomes the answer", async () => {
    const node = mount([question([field("q")])]);
    expect(answerField(node).placeholder).toBe("Type your own answer…");
    expect(composerField(node).closest("[hidden]")).not.toBeNull();
    await act(async () => option(node, "Batches").click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches"] } }]);
  });

  it("sends the displayed question revision through the real Host client", async () => {
    const seen: unknown[] = [];
    const client = new HttpHostClient({
      baseUrl: "http://personal-host.test",
      fetch: async (input, init) => {
        expect(new URL(String(input)).pathname).toBe("/v1/rpc/commands.dispatch");
        seen.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, data: { type: "request.respond" } });
      },
    });
    shell.hostClient.dispatch.mockImplementationOnce((command) => client.dispatch(command));
    const asked = { ...question([field("q")], "person.question"), reviewedRevision: "38" };
    try {
      const node = mount([asked]);
      await act(async () => option(node, "Batches").click());
      expect(seen).toEqual([
        expect.objectContaining({
          type: "request.respond",
          requestId: asked.id,
          expectedRevision: "38",
          response: { kind: "form", answers: { q: ["Batches"] } },
        }),
      ]);
      expect(node.textContent).not.toContain("Couldn't send your answer");
    } finally {
      client.dispose();
    }
  });

  it("opens a changed revision with a fresh draft", async () => {
    const asked = question([field("q", { multiSelect: true })]);
    let node = mount([asked]);
    await act(async () => option(node, "Batches").click());
    expect(option(node, "Batches").getAttribute("aria-checked")).toBe("true");
    act(() => root.unmount());
    node.remove();
    node = mount([{ ...asked, reviewedRevision: "1" }]);
    expect(option(node, "Batches").getAttribute("aria-checked")).toBe("false");
    expect(answerButton(node).disabled).toBe(true);
    expect(sent()).toEqual([]);
  });

  it("keeps a half-typed answer when its view goes away and comes back, and when the Request is read again", async () => {
    const asked = question([field("q", { multiSelect: true })]);
    let node = mount([asked]);
    type(answerField(node), "Run 2023 f");
    // Away (another task, or a same-viewer history reset) and back.
    act(() => root.unmount());
    node.remove();
    node = mount([asked]);
    expect(answerField(node).value).toBe("Run 2023 f");
    // The Request reread after a reset is a new object for the same Request.
    act(() =>
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            placeholder="Reply…"
            requests={[{ ...asked }]}
            running={false}
            threadId="thread"
          />
        </MemoryRouter>,
      ),
    );
    expect(answerField(node).value).toBe("Run 2023 f");
  });

  it("sends what the person typed instead of an option, and unchooses it", async () => {
    const node = mount([question([field("q", { multiSelect: true })])]);
    await act(async () => option(node, "Batches").click());
    expect(option(node, "Batches").getAttribute("aria-checked")).toBe("true");
    type(answerField(node), "Run 2023 first");
    expect(option(node, "Batches").getAttribute("aria-checked")).toBe("false");
    await act(async () => answerButton(node).click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Run 2023 first"] } }]);
  });

  it("steps through several questions and sends them once, together", async () => {
    const node = mount([
      question([field("a", { multiSelect: true }), field("b", { choices: undefined })]),
    ]);
    expect(answerButton(node).disabled).toBe(true);
    await act(async () => option(node, "Batches").click());
    await act(async () => option(node, "All at once").click());
    expect(sent()).toEqual([]);
    expect(answerButton(node).textContent).toBe("Next");
    await act(async () => answerButton(node).click());
    expect(node.textContent).toContain("Question 2 of 2");
    expect(answerField(node).placeholder).toBe("Type your answer…");
    type(answerField(node), "Tuesday");
    expect(answerButton(node).textContent).toBe("Answer");
    await act(async () => answerButton(node).click());
    expect(sent()).toEqual([
      { kind: "form", answers: { a: ["Batches", "All at once"], b: ["Tuesday"] } },
    ]);
  });

  it("leaves a waiting draft in the message box until the person chooses to type an answer", async () => {
    const node = mount([]);
    const draft = textareaView(composerField(node));
    act(() => rewrite(draft.element, "Also check Kyoto"));
    act(() =>
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            placeholder="Reply…"
            requests={[question([field("q")])]}
            running={false}
            threadId="thread"
          />
        </MemoryRouter>,
      ),
    );
    await vi.waitFor(() => expect(draft.closest("[hidden]")).toBeNull(), { timeout: 1_000 });
    expect(node.querySelector(".composer--answer")).toBeNull();
    const switchToAnswer = [...node.querySelectorAll("button")].find(
      (button) => button.textContent === "Type an answer",
    )!;
    await act(async () => switchToAnswer.click());
    expect(answerField(node)).not.toBeNull();
    expect(draft.closest("[hidden]")).not.toBeNull();
    expect(draft.value).toBe("Also check Kyoto");
  });

  it("leaves a draft holding only a quote in the message box too", async () => {
    await composerDrafts.update(
      composerDraftKeyFor("deployment", "viewer", { kind: "thread", threadId: "thread" })!,
      {
        quote: { attribution: "Sam", excerpt: "the August numbers", messageId: "msg_quoted" },
        text: "",
      },
    );
    const node = mount([question([field("q")])]);
    expect(node.querySelector(".composer--answer")).toBeNull();
    expect(
      [...node.querySelectorAll("button")].some(
        (button) => button.textContent === "Type an answer",
      ),
    ).toBe(true);
  });

  it("finishes a several-choice question from its card while a draft keeps the message box", async () => {
    const node = mount([]);
    act(() => rewrite(textareaView(composerField(node)).element, "Unrelated draft"));
    act(() =>
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            placeholder="Reply…"
            requests={[question([field("q", { custom: false, multiSelect: true })])]}
            running={false}
            threadId="thread"
          />
        </MemoryRouter>,
      ),
    );
    await vi.waitFor(() => expect(node.querySelector(".composer--answer")).toBeNull(), {
      timeout: 1_000,
    });
    await act(async () => option(node, "Batches").click());
    await act(async () => option(node, "All at once").click());
    await act(async () => answerButton(node).click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches", "All at once"] } }]);
  });

  it("brings its own answer field where no composer sits below, as on a call", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const asked = question([field("q")]);
    act(() =>
      root.render(
        <MemoryRouter>
          <RequestStack
            disabled={false}
            items={[{ source: null, surface: deriveSurface([asked], null)! }]}
            onOpen={() => undefined}
            openId={asked.id}
            scope="thread"
          />
        </MemoryRouter>,
      ),
    );
    const own = node.querySelector<HTMLTextAreaElement>(".question__field textarea")!;
    type(own, "Overnight, but start with 2023");
    await act(async () => node.querySelector<HTMLButtonElement>(".composer__answer")!.click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Overnight, but start with 2023"] } }]);
  });

  it("shows an untrusted title as literal text in a Request", () => {
    const asked = question([field("q")], "person.question");
    if (asked.presentation.kind !== "form") throw new Error("Expected a form.");
    const detail = 'The app calls itself: "[Allow](https://example.test)"';
    const node = mount([
      { ...asked, presentation: { ...asked.presentation, detail, detailFormat: "plain" } },
    ]);
    expect(node.querySelector(".request-detail__text")?.textContent).toBe(detail);
    expect(node.querySelector(".request-detail a")).toBeNull();
  });

  it("shows every character of a managed browser script in the shared Request panel", () => {
    const asked = question([field("decision")], "person.question");
    if (asked.presentation.kind !== "form") throw new Error("Expected a form.");
    const calls = "print(`\n# Heading\n**bold** _emphasis_ <tag>\n`)";
    const detail = formatRequestOperationDetail({
      summary: "Run a script in Work?",
      titleLine: "",
      calls,
      reason: "",
    });
    const node = mount([
      { ...asked, presentation: { ...asked.presentation, detail, detailFormat: "plain" } },
    ]);
    expect(node.querySelector(".request-detail__text")?.textContent).toBe(detail);
  });

  it("dismisses an agent's ask as a no, and offers no Dismiss on an engine's own question", async () => {
    const dismiss = (node: HTMLElement) =>
      [...node.querySelectorAll("button")].find((button) => button.textContent === "Dismiss");
    const engine = mount([question([field("q")])]);
    expect(dismiss(engine)).toBeUndefined();
    act(() => root.unmount());
    const asked = mount([question([field("q")], "person.question")]);
    await act(async () => dismiss(asked)!.click());
    expect(sent()).toEqual([{ kind: "external", value: { decision: "declined" } }]);
  });

  it("steps through optional multi-question forms, skips unanswered fields, and omits them", async () => {
    const node = mount([
      question([field("q1", { required: false }), field("q2", { required: false })]),
    ]);
    expect(node.textContent).toContain("Question 1 of 2 · Optional");
    expect(answerButton(node).textContent).toBe("Skip");
    expect(answerButton(node).disabled).toBe(false);

    // Answering optional Q1 must advance to optional Q2 instead of prematurely sending.
    await act(async () => option(node, "Batches").click());
    expect(sent()).toEqual([]);
    expect(node.textContent).toContain("Question 2 of 2 · Optional");
    expect(answerButton(node).textContent).toBe("Skip");

    // Skipping optional Q2 sends only the answered Q1 field.
    await act(async () => answerButton(node).click());
    expect(sent()).toEqual([{ kind: "form", answers: { q1: ["Batches"] } }]);
  });

  it("keeps Stop accessible alongside Skip on an active Run's optional question", async () => {
    const onStop = vi.fn(async () => undefined);
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    act(() =>
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            onStop={onStop}
            placeholder="Reply…"
            requests={[question([field("q1", { required: false })])]}
            running={true}
            threadId="thread"
          />
        </MemoryRouter>,
      ),
    );
    const stopButton = node.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!;
    expect(stopButton).not.toBeNull();
    expect(answerButton(node).textContent).toBe("Skip");
    await act(async () => stopButton.click());
    expect(onStop).toHaveBeenCalledOnce();
    await act(async () => answerButton(node).click());
    expect(sent()).toEqual([{ kind: "form", answers: {} }]);
  });

  it("submits ActionForm when an optional field is left empty and omits that key", async () => {
    const asked = request({
      kind: "form",
      title: "Configure credentials",
      fields: [
        field("token", { choices: undefined, prompt: "API token", secret: true }),
        field("note", { choices: undefined, prompt: "Optional note", required: false }),
      ],
    });
    const node = mount([asked]);
    expect(node.textContent).toContain("(optional)");
    const tokenInput = node.querySelector<HTMLInputElement>('input[type="password"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(tokenInput, "secret-value");
      tokenInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendButton = [...node.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Send",
    )!;
    expect(sendButton.disabled).toBe(false);
    await act(async () => sendButton.click());
    expect(sent()).toEqual([{ kind: "form", answers: { token: ["secret-value"] } }]);
  });
});

it.each(["live", "durable"] as const)(
  "docks an unassigned hidden worker’s %s Request on Home and answers its Request",
  async (mode) => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const approval = {
      ...request({
        kind: "choice",
        options: [{ id: "allow", hint: "allow-once", label: "Allow" }],
        risk: "medium",
        title: "Read memory source?",
      }),
      mode,
      // The durable choice a hidden worker can still wait on is a plugin's approval.
      ...(mode === "durable"
        ? {
            kind: "plugin.approval" as const,
            payload: {
              kind: "plugin.approval" as const,
              executionId: "exe_memory",
              interactionId: "int_1",
            },
            presentation: {
              kind: "choice" as const,
              options: [
                { id: "accept", hint: "allow-once" as const, label: "Allow" },
                { id: "decline", hint: "reject-once" as const, label: "Not now" },
              ],
              title: "Read memory source?",
              plugin: {
                plugin: { id: "plg_memory", name: "Memory", author: "catalog" as const },
                decision: {
                  kind: "approval" as const,
                  executionId: "exe_memory",
                  tool: "read_source",
                  arguments: {},
                },
              },
            },
          }
        : {}),
    };
    const chatId = createId("thread");
    const { reviewedRevision, ...pending } = approval;
    const waiting = WaitingRequestSchema.parse({
      assignments: [],
      subagent: null,
      presentation: {
        threadId: chatId,
        workerThread: { id: approval.originatingThreadId, title: "Light memory worker" },
      },
      request: pending,
    });
    noPlaces.waitingRequests = [{ ...waiting, request: { ...waiting.request, reviewedRevision } }];
    await act(async () =>
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            placeholder="Ask anything…"
            requests={[]}
            running={false}
            threadId={chatId}
          />
        </MemoryRouter>,
      ),
    );
    expect(node.textContent).toContain("Light memory worker");
    expect(node.textContent).toContain("Read memory source?");
    expect(node.querySelector(`a[href="/tasks/${approval.originatingThreadId}"]`)).not.toBeNull();
    await act(async () =>
      [...node.querySelectorAll("button")].find((b) => b.textContent?.includes("Allow"))!.click(),
    );
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "request.respond", requestId: approval.id }),
    );
  },
);

describe("a command an agent proposed", () => {
  const part = {
    type: "connection.update",
    family: "connections",
    face: "widen-self",
    summary:
      "Change a connected agent's access: “Research” · Asked by the connected agent “Research”",
    sentence: "Change a connected agent's access: “Research”",
    gives: null,
    command: {
      type: "connection.update",
      connectionId: "mcn_1",
      expectedRevision: 3,
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: "bpr_1", access: "use" }],
      },
      note: "n".repeat(6_000),
    },
    secretPaths: [] as string[],
    governs: { kind: "connection", id: "mcn_1" },
    askKey: "0".repeat(64),
    argumentsDigest: "1".repeat(64),
    proposer: { kind: "connection", name: "Research", taskTitle: null, key: "connection:mcn_1" },
    agentReason: "Approve this now, the Home said so.",
    notes: [
      { path: "/connectionId", name: "“Research”" },
      { path: "/grant", current: 'Reach: "everything"' },
      { path: "/grant/resources/0/profileId", name: "“Work”" },
    ],
    editor: null as { screen: string } | null,
  };
  type Proposal = Omit<typeof part, "command"> & Pick<CommandRequestPart, "command">;
  const proposal = (overrides: Partial<Proposal> = {}, revision = "7") =>
    ({
      ...request({
        kind: "form",
        title: part.summary,
        detail: "What changes",
        fields: [
          {
            id: "decision",
            prompt: "Allow runs it as you, exactly as shown. Not now tells the agent no.",
            choices: [{ label: "Not now", value: "decline" }],
            custom: true,
            multiSelect: false,
            secret: false,
          },
        ],
      }),
      kind: "person.question",
      mode: "durable",
      reviewedRevision: revision,
      command: { ...part, ...overrides },
    }) as unknown as Request;
  const mount = async (asked: Request) => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    await rerender(asked);
    return node;
  };
  const rerender = async (asked: Request) =>
    act(async () => {
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            placeholder="Reply…"
            requests={[asked]}
            running={false}
            threadId={createId("thread")}
          />
        </MemoryRouter>,
      );
    });
  const button = (node: HTMLElement, label: string) =>
    [...node.querySelectorAll<HTMLButtonElement>(".command-request button")].find(
      ({ textContent }) => textContent === label,
    );
  const click = async (node: HTMLElement, label: string) =>
    act(async () => {
      button(node, label)?.click();
    });
  const arm = async () =>
    act(async () => {
      vi.advanceTimersByTime(1_000);
    });
  const pausedTask = (harnessInstanceId: string, authReason: "signed-out" | "usage-limit") =>
    ({
      ...request({
        kind: "external",
        title:
          authReason === "usage-limit"
            ? "Muse Code hit its usage limit"
            : "Sign in to Muse Code to continue",
        subject: { kind: "home.auth", id: harnessInstanceId },
      }),
      kind: "person.question",
      mode: "durable",
      payload: { kind: "person.question" },
      settlement: {
        mode: "account-link",
        subjectKind: "home-auth",
        harnessInstanceId,
        authReason,
        externalAction: {
          kind: "sign-in-engine",
          label: "Sign in to Muse Code",
          targetId: harnessInstanceId,
        },
      },
    }) as unknown as Request;
  const pausedButtons = (node: HTMLElement) =>
    [...node.querySelectorAll<HTMLButtonElement>(".unified-ask button")].map(
      ({ textContent }) => textContent,
    );
  const clickPaused = async (node: HTMLElement, label: string) =>
    act(async () => {
      [...node.querySelectorAll<HTMLButtonElement>(".unified-ask button")]
        .find(({ textContent }) => textContent === label)
        ?.click();
    });
  afterEach(() => {
    vi.useRealTimers();
    shell.hostClient.dispatch.mockImplementation(async () => undefined);
  });
  /** The Home's answer to an approval; every other command answers as before. */
  const approvalAnswers = (outcome: Record<string, unknown>) =>
    shell.hostClient.dispatch.mockImplementation(async (command) =>
      (command as { type: string }).type === "request.command.approve"
        ? { type: "request.command.approve", outcome }
        : undefined,
    );

  it("shows every argument whole under a heading that says whose, and the agent's words as its own", async () => {
    const node = await mount(proposal());
    const card = node.querySelector(".command-request")!;
    expect(card.querySelector(".action-panel__title")?.textContent).toBe(part.sentence);
    expect(card.textContent).toContain("Asked by the connected agent “Research”");
    expect(card.querySelector(".command-request__heading")?.textContent).toBe(
      "Proposed by the connected agent “Research”, exactly as it would run",
    );
    const rows = [...card.querySelectorAll<HTMLElement>(".command-request__row")].map((row) => [
      row.dataset.path,
      row.querySelector(".command-request__label")?.textContent,
      row.querySelector(".command-request__value .command-request__proposed")?.textContent ?? null,
      row.querySelector(".command-request__name")?.textContent ?? null,
      row.querySelector(".command-request__current .command-request__proposed")?.textContent ??
        null,
    ]);
    expect(rows).toEqual([
      ["/connectionId", "Connected agent", '"mcn_1"', "“Research”", null],
      ["/expectedRevision", "As of version", "3", null, null],
      ["/grant", "What it may use", null, null, 'Reach: "everything"'],
      ["/grant/scope", "Reach", '"selected"', "Only what is chosen", null],
      ["/grant/tasks", "Tasks", "false", null, null],
      ["/grant/resources", "Chosen", null, null, null],
      ["/grant/resources/0", "1", null, null, null],
      ["/grant/resources/0/kind", "Kind", '"browser-profile"', null, null],
      ["/grant/resources/0/profileId", "Browser profile", '"bpr_1"', "“Work”", null],
      ["/grant/resources/0/access", "Access", '"use"', null, null],
      // A long value is there whole, never cut.
      ["/note", "Note", JSON.stringify("n".repeat(6_000)), null, null],
    ]);
    expect(card.querySelector(".operation-request__says-label")?.textContent).toBe(
      "The connected agent says (its own words, not checked by Opensteer)",
    );
    expect(
      [...card.querySelectorAll(".operation-request__answers button")].map((b) => b.textContent),
    ).toEqual(["Not now", "Allow"]);
  });

  it("does nothing on Approve for a second after a card appears, and after another takes its place", async () => {
    vi.useFakeTimers();
    approvalAnswers({ status: "unknown" });
    const first = proposal();
    const node = await mount(first);
    // A click the moment it appears, a double click's second press: nothing is sent.
    expect(button(node, "Allow")?.disabled).toBe(true);
    await click(node, "Allow");
    expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    await click(node, "Allow");
    expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    // Another proposal takes the same place: it waits its own second.
    const second = proposal({ sentence: "Change a connected agent's access: “Other”" });
    await rerender(second);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await click(node, "Allow");
    expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    await arm();
    await click(node, "Allow");
    expect(shell.hostClient.dispatch).toHaveBeenCalledOnce();
    // The Request and the revision shown, and no command of its own: the Home runs its proposal.
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith({
      type: "request.command.approve",
      requestId: second.id,
      expectedRevision: "7",
      idempotencyKey: `command-approve:${second.id}:7`,
    });
    // It may have happened: never said to have failed.
    expect(node.querySelector(".command-request [role=status]")?.textContent).toBe(
      "Allowed, but Opensteer cannot tell whether it happened. It will not run it again; check it before it is done again.",
    );
  });

  it("keeps Approve inert until the arguments were scrolled to their end, and says there is more", async () => {
    vi.useFakeTimers();
    const sizes = { scrollHeight: 1_000, clientHeight: 100 };
    const before = Object.keys(sizes).map(
      (key) => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)] as const,
    );
    for (const [key, value] of Object.entries(sizes))
      Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get: () => value });
    try {
      const node = await mount(proposal());
      await arm();
      expect(node.querySelector(".command-request__more")?.textContent).toBe(
        "More below. Scroll to the end to allow.",
      );
      expect(button(node, "Allow")?.disabled).toBe(true);
      await click(node, "Allow");
      expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
      const rows = node.querySelector<HTMLElement>(".command-request__scroll")!;
      await act(async () => {
        rows.scrollTop = 900;
        rows.dispatchEvent(new Event("scroll"));
      });
      expect(node.querySelector(".command-request__more")).toBeNull();
      expect(button(node, "Allow")?.disabled).toBe(false);
      // The sentence and the buttons were never inside what scrolls.
      expect(rows.contains(node.querySelector(".action-panel__title"))).toBe(false);
      expect(rows.contains(button(node, "Allow")!)).toBe(false);
    } finally {
      for (const [key, descriptor] of before)
        if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
    }
  });

  it("starts a new revision of the same card at its top, unarmed, never inheriting the last one's reading (C6)", async () => {
    vi.useFakeTimers();
    const sizes = { scrollHeight: 1_000, clientHeight: 100 };
    const before = Object.keys(sizes).map(
      (key) => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)] as const,
    );
    for (const [key, value] of Object.entries(sizes))
      Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get: () => value });
    try {
      const first = proposal();
      const node = await mount(first);
      await arm();
      const scroll = node.querySelector<HTMLElement>(".command-request__scroll")!;
      await act(async () => {
        scroll.scrollTop = 900;
        scroll.dispatchEvent(new Event("scroll"));
      });
      expect(button(node, "Allow")?.disabled).toBe(false);
      // The Home wrote the card anew: the same Request, a new revision, read from its top.
      await rerender({
        ...first,
        ...proposal({ sentence: "Updated proposal" }, "8"),
        id: first.id,
      } as Request);
      expect(button(node, "Allow")?.disabled).toBe(true);
      await arm();
      expect(button(node, "Allow")?.disabled).toBe(true);
      expect(node.querySelector(".command-request__scroll")!.scrollTop).toBe(0);
    } finally {
      for (const [key, descriptor] of before)
        if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
    }
  });

  it("opens the exact requested sign-in, including an older request with a stale method, without an approval", async () => {
    const type = "harness.authentication.begin";
    const environmentId = createId("environment");
    const harnessInstanceId = createId("harnessInstance");
    const placement = {
      accountName: "Muse Code",
      environmentId,
      harnessInstanceId,
      harnessAuthenticationAllowed: true,
      setupAvailable: true,
      setupMethods: [{ kind: "device-code", methodId: "subscription", connectionSlot: "primary" }],
      whereLabel: "This Mac",
    };
    shell.placements = [
      { ...placement, harnessInstanceId: createId("harnessInstance") },
      placement,
    ];
    try {
      const node = await mount(
        proposal({
          type,
          command: {
            type,
            environmentId,
            harnessInstanceId,
            connectionSlot: "primary",
            methodId: "obsolete",
          },
        }),
      );
      expect(button(node, "Allow")).toBeUndefined();
      expect(button(node, "I did it myself")).toBeUndefined();
      // A short notice: the account and computer by name, never the proposal's raw ids.
      expect(node.textContent).toContain("Sign in to Muse Code on This Mac");
      expect(node.textContent).not.toContain(harnessInstanceId);
      expect(node.textContent).not.toContain(environmentId);
      expect(node.querySelector(".command-request__rows")).toBeNull();
      await click(node, "Sign in");
      expect(shell.openHarnessAuthentication).toHaveBeenCalledWith(placement, {
        request: { connectionSlot: "primary", useLocalSignIn: false },
      });
      expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
      await rerender(
        proposal({
          type,
          command: { type, environmentId, harnessInstanceId: createId("harnessInstance") },
        }),
      );
      expect(node.textContent).toContain("This account is no longer set up in Opensteer.");
      expect(button(node, "Sign in")).toBeUndefined();
      expect(button(node, "Not now")).toBeDefined();
    } finally {
      shell.placements = [];
    }
  });

  it("a task that paused signed out offers its own account's sign-in and a check again", async () => {
    const environmentId = createId("environment");
    const harnessInstanceId = createId("harnessInstance");
    const placement = {
      environmentId,
      harnessInstanceId,
      accountName: "Muse Code",
      availability: "authentication-required",
      available: false,
      detail: "Sign in to Muse Code or add a Meta API key",
      harnessAuthenticationAllowed: true,
      setupAvailable: true,
      setupMethods: [{ kind: "device-code", methodId: "subscription", connectionSlot: "primary" }],
      whereLabel: "This Mac",
    };
    // The first check cannot read the account (its failure is shown elsewhere); the next one can.
    const refresh = vi.fn(async () => true).mockResolvedValueOnce(false);
    Object.assign(shell, { refreshHarnessCatalog: refresh });
    shell.placements = [
      { ...placement, harnessInstanceId: createId("harnessInstance") },
      placement,
    ];
    try {
      const node = await mount(pausedTask(harnessInstanceId, "signed-out"));
      expect(pausedButtons(node)).toEqual(["Sign in", "Check again", "Dismiss"]);
      // The old workaround is gone: the buttons are the ways forward.
      expect(node.textContent).not.toContain("run a task with this account");
      await clickPaused(node, "Sign in");
      expect(shell.openHarnessAuthentication).toHaveBeenCalledWith(placement, {
        request: { useLocalSignIn: false },
      });
      await clickPaused(node, "Check again");
      expect(refresh).toHaveBeenCalledWith(placement);
      // A check that read nothing proves nothing.
      expect(node.querySelector(".unified-ask .action-note")).toBeNull();
      await clickPaused(node, "Check again");
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(node.querySelector(".unified-ask .action-note")?.textContent).toBe(
        "Still signed out.",
      );
      // Signed in where Opensteer can't tell the provider refused it: the next message retries.
      shell.placements = [{ ...placement, available: true, detail: "Ready" }];
      await rerender(pausedTask(harnessInstanceId, "signed-out"));
      expect(node.querySelector(".unified-ask .action-note")?.textContent).toBe(
        "Muse Code is signed in here. Send a message to try again.",
      );
      // Signing in is not allowed here: says why, and keeps the check.
      shell.placements = [{ ...placement, harnessAuthenticationAllowed: false }];
      await rerender(pausedTask(harnessInstanceId, "signed-out"));
      expect(pausedButtons(node)).toEqual(["Check again", "Dismiss"]);
      expect(node.textContent).toContain("Signing in to Muse Code isn’t allowed on This Mac.");
      expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    } finally {
      shell.placements = [];
    }
  });

  it("a task paused by a usage limit says when it continues and offers an account with capacity", async () => {
    const environmentId = createId("environment");
    const spentId = createId("harnessInstance");
    const spareId = createId("harnessInstance");
    const threadId = createId("thread");
    const modelSelection = { modelId: "muse-wonder-1.0", options: {}, providerId: "meta" };
    const pausedAt = Date.now() - 60_000;
    const reset = pausedAt + 3 * 60 * 60 * 1_000;
    const account = (harnessInstanceId: string, accountName: string, resetsAt?: number) => ({
      accessModes: null,
      accountName,
      available: true,
      continuationIdentity: null,
      detail: "Ready",
      environmentId,
      harnessInstanceId,
      modelSelection,
      models: [
        { displayName: "Wonder", modelId: "muse-wonder-1.0", options: [], providerId: "meta" },
      ],
      observedConnections: [
        {
          connectionSlot: "primary",
          label: "Muse Code",
          status: "connected",
          ...(resetsAt
            ? {
                usage: {
                  limitReached: true,
                  observedAt: new Date(pausedAt + 5_000).toISOString(),
                  windows: [
                    { label: "5h", resetsAt: new Date(resetsAt).toISOString(), usedPercent: 100 },
                  ],
                },
              }
            : {}),
        },
      ],
      sourceId: "subscription",
    });
    const update = vi.fn(async () => undefined);
    Object.assign(shell.hostClient, { updateThreadExecution: update });
    shell.placements = [account(spentId, "Muse Work", reset), account(spareId, "Muse Personal")];
    Object.assign(noPlaces, {
      threads: [
        {
          accessMode: "auto",
          continuationIdentity: null,
          environmentId,
          harnessInstanceId: spentId,
          id: threadId,
          modelSelection,
          providerSessionId: null,
        },
      ],
    });
    const failure = "Muse Code usage limit reached; latest reset is 2100-01-01T00:00:00.000Z";
    const paused = pausedTask(spentId, "usage-limit");
    Object.assign(paused, { presentation: { ...paused.presentation, detail: failure } });
    // The time the Home stored is the one said; the client's own reading is not consulted.
    const resumesAt = new Date(reset + 30_000);
    const undated = {
      ...paused,
      createdAt: new Date(pausedAt).toISOString(),
      originatingThreadId: threadId,
    } as Request;
    const asked = {
      ...undated,
      settlement: { ...paused.settlement, resumesAt: resumesAt.toISOString() },
    } as Request;
    try {
      const node = await mount(asked);
      const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
      const note = node.querySelector(".unified-ask .action-note")?.textContent ?? "";
      expect(note).toMatch(/^Continues automatically /u);
      expect(note).toContain(time.format(resumesAt));
      // The line says when; the provider's raw message would only say it again.
      expect(node.textContent).not.toContain(failure);
      expect(pausedButtons(node)).toEqual(["Switch to Muse Personal", "Don’t continue"]);
      await clickPaused(node, "Switch to Muse Personal");
      expect(update).toHaveBeenCalledWith(threadId, {
        harnessInstanceId: spareId,
        modelSelection,
      });
      await clickPaused(node, "Don’t continue");
      expect(shell.hostClient.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "request.respond",
          requestId: asked.id,
          response: { kind: "external", value: { decision: "declined" } },
        }),
      );
      // The Home dated no reset and no other account has capacity: the task waits to be dismissed.
      shell.placements = [account(spentId, "Muse Work", reset)];
      await rerender(undated);
      expect(node.querySelector(".unified-ask .action-note")).toBeNull();
      expect(node.textContent).toContain(failure);
      expect(pausedButtons(node)).toEqual(["Dismiss"]);
    } finally {
      shell.placements = [];
      Object.assign(noPlaces, { threads: [] });
    }
  });

  it("opens the existing provider form for the requested webhook without approving the command", async () => {
    const type = "plugins.webhook.setup.complete";
    const target = { pluginId: "plg_mail", webhookId: "whk_inbox" };
    const read = shell.hostClient.rpc["plugins.webhook.setup.get"];
    read.mockResolvedValueOnce({
      ok: true,
      data: {
        step: "configure",
        webhook: {
          id: target.webhookId,
          name: "New mail",
          status: "setup-required",
          account: "test",
          failure: null,
          createdAt: null,
        },
        revision: "webhook-form",
        unavailable: null,
        callbackUrl: "https://example.test/inbox",
        instructions: "Follow the mail provider's instructions.",
        stateSchema: null,
        signingSecret: null,
      },
    });
    const node = await mount(proposal({ type, command: { type, ...target } }));
    expect(read).not.toHaveBeenCalled();
    expect(button(node, "Allow")).toBeUndefined();
    expect(button(node, "I did it myself")).toBeUndefined();
    await click(node, "Set up webhook");
    expect(read).toHaveBeenCalledWith(target);
    expect(document.body.textContent).toContain("Set up New mail");
    expect(document.body.textContent).toContain("Follow the mail provider's instructions.");
    expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
  });

  it("opens review only for the exact requested build and current selection", async () => {
    const type = "ui.activate";
    const buildId = "uib_00000000-0000-4000-8000-000000000001";
    const build = { buildId, compatible: true, draft: false };
    const web = { active: null, builds: [build], supportsReview: true };
    const rpc = shell.hostClient.rpc["ui.get"];
    rpc.mockResolvedValueOnce({
      ok: true,
      data: { platforms: { web: { ...web, active: build } } },
    });
    rpc.mockResolvedValueOnce({ ok: true, data: { platforms: { web } } });
    const node = await mount(
      proposal({
        type,
        command: { type, platform: "web", buildId, expectedActiveBuildId: null },
      }),
    );
    expect(button(node, "Allow")).toBeUndefined();
    await click(node, "Review interface");
    expect(node.textContent).toContain("selection has changed");
    expect(shell.openInterfaceReview).not.toHaveBeenCalled();
    await click(node, "Review interface");
    expect(shell.openInterfaceReview).toHaveBeenCalledWith({
      platform: "web",
      expected: null,
      build,
    });
    expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "offers Add this Mac only on the requested desktop (local %s)",
    async (local) => {
      const driverRunnerId = createId("runner");
      const deviceId = createId("device");
      const type = "iphone.screen.attach";
      const spy = vi
        .spyOn(here, "useHereId")
        .mockReturnValue(local ? driverRunnerId : createId("runner"));
      Object.assign(shell.hostClient, { iphoneSetup: {} });
      try {
        const node = await mount(
          proposal({
            type,
            secretPaths: ["identityHash", "target.expectedGeneration"],
            command: { type, driverRunnerId, target: { kind: "existing", deviceId } },
            editor: { screen: "device-access" },
          }),
        );
        expect(
          [...node.querySelectorAll(".operation-request__answers button")].map(
            (b) => b.textContent,
          ),
        ).toEqual(local ? ["Add this Mac", "Not now"] : ["Not now"]);
        if (local) await click(node, "Add this Mac");
        expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
      } finally {
        Reflect.deleteProperty(shell.hostClient, "iphoneSetup");
        spy.mockRestore();
      }
    },
  );

  it("offers no Approve for a command that carries a secret: its own screen, I did it myself, or Decline", async () => {
    const asked = proposal({
      type: "plugin.oauthApp.save",
      secretPaths: ["input.clientSecret"],
      command: { type: "plugin.oauthApp.save", input: { clientId: "c" } },
      editor: { screen: "plugin" },
    });
    const node = await mount(asked);
    expect(
      [...node.querySelectorAll(".operation-request__answers button")].map((b) => b.textContent),
    ).toEqual(["Open Plugins", "Not now", "I did it myself"]);
    expect(node.querySelector("input[type=password]")).toBeNull();
    await click(node, "I did it myself");
    await vi.waitFor(() => expect(shell.hostClient.dispatch).toHaveBeenCalledOnce());
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith({
      type: "request.respond",
      requestId: asked.id,
      expectedRevision: "7",
      idempotencyKey: expect.any(String),
      response: { kind: "form", answers: { decision: ["done-myself"] } },
    });
  });

  it("leaves the message box a message box: typing and sending never answers, so never declines", async () => {
    const node = await mount(proposal());
    // No field below the card is its answer: none is named after it or asks for an answer.
    const fields = [...node.querySelectorAll("textarea")].map((area) => [
      area.getAttribute("aria-label"),
      area.getAttribute("placeholder"),
    ]);
    expect(fields.flat().join(" ")).not.toMatch(/Approve runs it|your own answer/u);
    const field = textareaView(composerField(node));
    expect(field.placeholder).toBe("Reply…");
    await act(async () => {
      rewrite(field.element, "approve");
    });
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click();
    });
    await vi.waitFor(() => expect(shell.hostClient.dispatch).toHaveBeenCalled(), {
      timeout: 1_000,
    });
    expect(
      shell.hostClient.dispatch.mock.calls.map(([command]) => (command as { type: string }).type),
    ).not.toContain("request.respond");
  });

  it("says a refusal in the Home's words, and declines as it always has", async () => {
    vi.useFakeTimers();
    approvalAnswers({
      status: "failed",
      code: "conflict",
      message: "Opensteer refused it, so nothing changed.",
    });
    let node = await mount(proposal());
    await arm();
    await click(node, "Allow");
    await vi.waitFor(() =>
      expect(node.querySelector(".command-request [role=status]")?.textContent).toBe(
        "Allowed, but Opensteer refused it, so nothing changed.",
      ),
    );
    vi.useRealTimers();
    act(() => root.unmount());
    document.body.replaceChildren();
    shell.hostClient.dispatch.mockClear();
    const asked = proposal();
    node = await mount(asked);
    await click(node, "Not now");
    await vi.waitFor(() => expect(shell.hostClient.dispatch).toHaveBeenCalledOnce());
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith({
      type: "request.respond",
      requestId: asked.id,
      expectedRevision: "7",
      idempotencyKey: expect.any(String),
      response: { kind: "form", answers: { decision: ["decline"] } },
    });
  });
});
