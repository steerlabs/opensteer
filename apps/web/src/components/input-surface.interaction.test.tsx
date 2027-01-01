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
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { AutomationAsks } from "./asks-in-place.js";
import { InputSurface, RequestStack } from "./input-surface.js";
import * as here from "./computers/here.js";
import { resetQuestionSessionsForTests } from "./question-session.js";
import { clearLocalDraftsAndSetup } from "./places/place-account.js";
import { composerDraftKeyFor, composerDrafts } from "./composer-drafts.js";
import {
  composerField,
  pressKey,
  rewrite,
  textareaView,
  typeInto,
} from "./composer-editor.test-support.js";
import * as resizeObserver from "@opensteer/shared/resizeObserver";
import * as textWidth from "./text-width.js";
import { commandReviewFields } from "@opensteer/protocol/command-review";
import { loadTheRest } from "./later.js";

// What these tests are about comes after the first download.
beforeAll(loadTheRest);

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
    sessionId: "test-login",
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
  reportFailure: vi.fn(),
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
  vi.useRealTimers();
  await composerDrafts.clearAll();
  disposeMessageOutbox(shell.hostClient as unknown as HostClient);
  document.body.replaceChildren();
  shell.hostClient.dispatch.mockClear();
  shell.openHarnessAuthentication.mockClear();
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
          node.querySelector(".composer-notice--failed") !== null,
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

it("skips fitting while typing on a second line and resumes when the newline goes", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const threadId = createId("thread");
  const render = (toolbar: string) =>
    act(async () =>
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            footerExtras={<span>{toolbar}</span>}
            placeholder="Reply…"
            running={false}
            threadId={threadId}
            variant="conversation"
          />
        </MemoryRouter>,
      ),
    );
  const resize = vi.spyOn(resizeObserver, "observeResize");
  let letter = 10;
  const measure = vi
    .spyOn(textWidth, "textWidth")
    .mockImplementation((_, text) => text.length * letter);
  const originalFonts = document.fonts;
  const fonts = originalFonts ?? new EventTarget();
  if (!originalFonts)
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
  let mutations = 0;
  const observer = new MutationObserver((records) => {
    mutations += records.length;
  });
  try {
    await render("AI");
    const field = textareaView(composerField(node));
    const line = node.querySelector<HTMLElement>(".composer__entry")!;
    const row = line.querySelector<HTMLElement>("[data-fold-row]")!;
    const gauge = line.querySelector(".fold-to-fit__gauge");
    const fit = resize.mock.calls.find(([elements]) => elements[0] === gauge)![1];
    const folded = () => field.element.hasAttribute("data-folded");
    let width = 300;
    const lineWidth = vi.fn(() => width);
    const rowWidth = vi.fn(() => width);
    const scrollWidth = vi.fn(() => {
      const min = field.element.style.minWidth;
      const room = min === "100%" ? width : Number.parseFloat(min) || 0;
      return room + row.textContent!.length * 20;
    });
    Object.defineProperty(line, "clientWidth", { get: lineWidth });
    Object.defineProperty(row, "clientWidth", { get: rowWidth });
    Object.defineProperty(row, "scrollWidth", { get: scrollWidth });
    observer.observe(field.element, { attributeFilter: ["data-fold-text"] });
    expect(field.element.dataset.foldText).toBe("Reply…");
    await act(async () => rewrite(field.element, "a\nb"));
    expect(folded()).toBe(true);
    expect(node.querySelector('[aria-label="Send message"]')).not.toBeNull();
    expect(mutations).toBe(1);
    expect(lineWidth).toHaveBeenCalled();

    mutations = 0;
    lineWidth.mockClear();
    rowWidth.mockClear();
    scrollWidth.mockClear();
    // Separate commits and observer deliveries, with no resize or change to the toolbar.
    for (const character of "0123456789") {
      await act(async () => typeInto(field.element, character));
    }
    expect(field.value).toBe("a\nb0123456789");
    expect(field.selectionStart).toBe(field.value.length);
    expect(folded()).toBe(true);
    const typing = {
      mutations,
      line: lineWidth.mock.calls.length,
      row: rowWidth.mock.calls.length,
      scroll: scrollWidth.mock.calls.length,
    };

    field.setSelectionRange(2, 2);
    await act(async () => {
      pressKey(field.element, "Backspace");
    });
    expect(field.element.dataset.foldText).toBe("ab0123456789");
    expect(folded()).toBe(false);
    const long = "w".repeat(32);
    await act(async () => rewrite(field.element, long));
    expect(field.element.dataset.foldText).toBe(long);
    expect(folded()).toBe(true);
    width = 400;
    fit();
    expect(folded()).toBe(false);
    letter = 12;
    fonts.dispatchEvent(new Event("loadingdone"));
    expect(folded()).toBe(true);
    await act(async () => rewrite(field.element, "[File](/tmp/a.ts)"));
    expect(field.element.dataset.foldText).toBe("File  ");
    expect(folded()).toBe(false);
    await render("A much longer model");
    expect(folded()).toBe(true);
    await act(async () => rewrite(field.element, ""));
    expect(field.element.dataset.foldText).toBe("Reply…");
    expect(typing).toEqual({ mutations: 0, line: 0, row: 0, scroll: 0 });
  } finally {
    observer.disconnect();
    resize.mockRestore();
    measure.mockRestore();
    if (!originalFonts) Reflect.deleteProperty(document, "fonts");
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
  const strip = (node: HTMLElement) => node.querySelector('.composer-notice[data-about="next"]');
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

function readCard(ms = 1_000) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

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
  // Typing beside a docked approval must never answer it: declining it with the
  // typed words as guidance, then also sending them, made one Send do two things.
  it("sends typed words as an ordinary message and leaves a docked approval to its buttons", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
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
    readCard();
    // A digit answers it; with a modifier it is a shortcut, as Command+1 for the first tab.
    const press = (keys: KeyboardEventInit) =>
      act(async () => {
        const row = node.querySelector(".action-rows button")!;
        row.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "1", ...keys }));
      });
    for (const modifier of ["metaKey", "ctrlKey", "altKey"]) await press({ [modifier]: true });
    expect(shell.hostClient.dispatch).toHaveBeenCalledOnce();
    await press({});
    expect(shell.hostClient.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: approval.id, type: "request.respond" }),
    );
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
      expect(node.querySelector('.composer-notice[data-about="away"]')?.textContent).toBe(
        "Studio Mac is asleep. Wake it to use your agents.",
      );
      await act(async () => node.querySelector<HTMLButtonElement>(".action-rows button")!.click());
      expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    } finally {
      connection.mockRestore();
    }
  });

  it("keeps an approval enabled offline, says it wasn't sent, and sends once back online", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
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
      readCard();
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

it("keeps Stop while a secret form stands in the message box's place, and only while work runs", async () => {
  const node = document.createElement("div");
  root = createRoot(node);
  const form = request({
    kind: "form",
    title: "Enter the token",
    fields: [{ custom: false, id: "token", multiSelect: false, prompt: "Token", secret: true }],
  });
  const stop = vi.fn(async () => undefined);
  const render = (running: boolean) =>
    act(() =>
      root.render(
        <MemoryRouter>
          <InputSurface
            disabled={false}
            onStop={stop}
            placeholder="Reply…"
            requests={[form]}
            running={running}
            stopLabel="Stop the task"
            threadId="thread"
          />
        </MemoryRouter>,
      ),
    );
  const shown = () =>
    [...node.querySelectorAll<HTMLButtonElement>("button")].filter(
      (button) =>
        button.closest("[hidden]") === null &&
        (button.getAttribute("aria-label") ?? button.textContent) === "Stop the task",
    );
  render(true);
  expect(shown()).toHaveLength(1);
  await act(async () => shown()[0]!.click());
  expect(stop).toHaveBeenCalledOnce();
  render(false);
  expect(shown()).toHaveLength(0);
});

describe("answering a question", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    resetQuestionSessionsForTests();
    sessionStorage.clear();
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
  function mount(requests: RequestView[], elapsed = 1_000) {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    draw(requests);
    readCard(elapsed);
    return node;
  }
  function draw(requests: RequestView[]) {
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
  const type = (element: HTMLTextAreaElement, text: string, init?: InputEventInit) =>
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(element, text);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, ...init }));
    });

  function key(target: HTMLElement, key: string, repeat = false) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, repeat });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it("keeps question choices dimmed and unselected until a fresh press is safe", async () => {
    const node = mount([question([field("q")])], 0);
    const row = option(node, "Batches");
    readCard(999);
    expect(row.getAttribute("aria-disabled")).toBe("true");
    await act(async () => row.click());
    expect(row.getAttribute("aria-checked")).toBe("false");
    expect(sent()).toEqual([]);
    readCard(1);
    expect(row.getAttribute("aria-disabled")).toBe("false");
    await act(async () => row.click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches"] } }]);
  });

  it("leaves focus off the first choice and accepts a press at one second", async () => {
    const asked = request({
      kind: "choice",
      title: "Continue?",
      options: [
        { id: "yes", label: "Allow", hint: "allow-once" },
        { id: "no", label: "Not now", hint: "reject-once" },
      ],
    });
    const node = mount([asked], 0);
    const rows = node.querySelectorAll<HTMLButtonElement>(".action-rows button");
    expect(rows).toHaveLength(2);
    expect(document.activeElement).not.toBe(rows[0]);
    expect(rows[0]!.disabled).toBe(false);
    readCard(999);
    await act(async () => {
      rows[0]!.click();
      rows[1]!.click();
      key(rows[0]!, "1");
    });
    expect(sent()).toEqual([]);
    readCard(1);
    await act(async () => rows[0]!.click());
    expect(sent()).toEqual([{ kind: "choice", optionId: "yes" }]);
  });

  it.each(["empty", "closed", "revised", "replaced"])(
    "takes an answer after the card is drawn again (%s)",
    async (change) => {
      const first = question([field("q")], "person.question");
      const node = mount([first]);
      if (change === "empty") {
        draw([]);
        readCard(700);
      }
      if (change === "closed") act(() => root.render(null));
      const next =
        change === "closed"
          ? first
          : change === "revised"
            ? { ...first, reviewedRevision: "2" }
            : question([field("q")], "person.question");
      draw([next]);
      const row = option(node, "Batches");
      const input = answerField(node);
      type(input, "Tomorrow");
      readCard(999);
      await act(async () => {
        row.click();
        key(row, "1");
        key(input, "Enter");
        answerButton(node).click();
      });
      expect(sent()).toEqual([]);
      readCard(1);
      await act(async () => {
        key(input, "Enter");
      });
      expect(sent()).toEqual([{ kind: "form", answers: { q: ["Tomorrow"] } }]);
    },
  );

  it("lets Safari confirm a Japanese candidate and sends only the finished answer", async () => {
    const node = mount([question([field("q", { choices: undefined })], "person.question")]);
    const input = answerField(node);
    // macos2-safari-japanese-convert.json: the last Enter belongs to the IME even after compositionend.
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    type(input, "日本", { data: "日本", inputType: "insertCompositionText", isComposing: true });
    pressKey(input, "Enter", { isComposing: true, keyCode: 229 });
    type(input, "", { inputType: "deleteCompositionText", isComposing: true });
    type(input, "日本", { data: "日本", inputType: "insertFromComposition", isComposing: true });
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本" }));
    await act(async () => {
      pressKey(input, "Enter", { keyCode: 229 });
    });
    expect(sent()).toEqual([]);
    expect(input.value).toBe("日本");

    type(input, input.value + " 2027");
    await act(async () => {
      pressKey(input, "Enter", { keyCode: 13 });
    });
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["日本 2027"] } }]);
  });

  it("keeps held keys separate from a fresh answer", async () => {
    const node = mount([question([field("q")])]);
    const row = option(node, "Batches");
    const input = answerField(node);
    type(input, "Later");
    await act(async () => {
      expect(key(row, " ", true)).toBe(true);
      const release = new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: " " });
      row.dispatchEvent(release);
      expect(release.defaultPrevented).toBe(true);
      key(row, "1", true);
      key(input, "Enter", true);
    });
    expect(sent()).toEqual([]);
    await act(async () => {
      key(row, "1");
    });
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches"] } }]);
  });

  it("shares four checks a second and starts afresh when the page is seen again", async () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const show = (state: DocumentVisibilityState) =>
      act(() => {
        visibility.mockReturnValue(state);
        document.dispatchEvent(new Event("visibilitychange"));
      });
    try {
      const node = mount([question([field("q")])], 0);
      const row = option(node, "Batches");
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      const card = vi.spyOn(node.querySelector(".action-rows")!, "getBoundingClientRect");
      const box = vi.spyOn(answerButton(node), "getBoundingClientRect");
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(intervals.mock.calls.filter(([, ms]) => ms === 250)).toHaveLength(1);
      expect(card).toHaveBeenCalledTimes(4);
      expect(box).toHaveBeenCalledTimes(4);
      show("hidden");
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(card).toHaveBeenCalledTimes(4);
      expect(box).toHaveBeenCalledTimes(4);
      show("visible");
      expect(card).toHaveBeenCalledTimes(5);
      expect(box).toHaveBeenCalledTimes(5);
      readCard(999);
      await act(async () => row.click());
      expect(sent()).toEqual([]);
      readCard(1);
      await act(async () => row.click());
      expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches"] } }]);
    } finally {
      visibility.mockRestore();
      intervals.mockRestore();
    }
  });

  it("checks a move between ticks at the press itself", async () => {
    vi.useFakeTimers();
    const node = mount([question([field("q")])], 0);
    const row = option(node, "Batches");
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    const card = node.querySelector(".action-rows")!;
    const bounds = vi.spyOn(card, "getBoundingClientRect");
    bounds.mockReturnValue(new DOMRect(0, 80, 300, 110));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(bounds).not.toHaveBeenCalled();
    await act(async () => row.click());
    expect(bounds).toHaveBeenCalled();
    expect(sent()).toEqual([]);
    readCard(999);
    await act(async () => row.click());
    expect(sent()).toEqual([]);
    readCard(1);
    await act(async () => row.click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches"] } }]);
  });

  it.each(["width", "height"])("starts over when the answers change %s", async (side) => {
    const node = mount([question([field("q")])]);
    const row = option(node, "Batches");
    const bounds = vi.spyOn(node.querySelector(".action-rows")!, "getBoundingClientRect");
    bounds.mockReturnValue(new DOMRect(0, 0, 300, 60));
    readCard(1_250);
    bounds.mockReturnValue(
      new DOMRect(0, 0, side === "width" ? 304 : 300, side === "height" ? 64 : 60),
    );
    await act(async () => row.click());
    expect(sent()).toEqual([]);
    readCard();
    await act(async () => row.click());
    expect(sent()).toHaveLength(1);
  });

  it("counts only time in the foreground even if the page stays visible", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const row = option(mount([question([field("q")])]), "Batches");
      act(() => {
        focused.mockReturnValue(false);
        window.dispatchEvent(new Event("blur"));
      });
      readCard(2_000);
      await act(async () => row.click());
      expect(sent()).toEqual([]);
      act(() => {
        focused.mockReturnValue(true);
        window.dispatchEvent(new Event("focus"));
      });
      readCard(999);
      await act(async () => row.click());
      expect(sent()).toEqual([]);
      readCard(1);
      await act(async () => row.click());
      expect(sent()).toHaveLength(1);
    } finally {
      focused.mockRestore();
    }
  });

  it.each([1_100, -100])("starts again after a gap of %i ms between checks", async (gap) => {
    const row = option(mount([question([field("q")])]), "Batches");
    const now = performance.now() + gap;
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    try {
      await act(async () => row.click());
      expect(sent()).toEqual([]);
      clock.mockReturnValue(now + 1_000);
      await act(async () => row.click());
      expect(sent()).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([60_000, -60_000])(
    "starts a new second if only the wall clock jumps by %i ms",
    async (jump) => {
      vi.useFakeTimers();
      const row = option(mount([question([field("q")])]), "Batches");
      const before = performance.now();
      vi.setSystemTime(Date.now() + jump);
      expect(performance.now()).toBe(before);
      await act(async () => row.click());
      expect(sent()).toEqual([]);
      readCard(999);
      await act(async () => row.click());
      expect(sent()).toEqual([]);
      readCard(1);
      await act(async () => row.click());
      expect(sent()).toHaveLength(1);
    },
  );

  it.each(["revision", "move", "step"])(
    "rejects a pointer and Space held across a %s even after another second",
    async (change) => {
      const asked = question(
        change === "step" ? [field("a", { required: false }), field("q")] : [field("q")],
      );
      const node = mount([asked]);
      const row = option(node, "Batches");
      const pointer = (type: string) =>
        row.dispatchEvent(
          new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7 }),
        );
      pointer("pointerdown");
      key(row, " ");
      if (change === "revision") draw([{ ...asked, reviewedRevision: "2" }]);
      if (change === "move") {
        vi.spyOn(node.querySelector(".action-rows")!, "getBoundingClientRect").mockReturnValue(
          new DOMRect(0, 80, 0, 0),
        );
      }
      if (change === "step") {
        const next = node.querySelector<HTMLButtonElement>('[aria-label="Next question"]')!;
        await act(async () => next.click());
        expect(node.textContent).toContain("Question 2 of 2");
      }
      readCard(1_250);
      expect(option(node, "Batches")).toBe(row);
      const release = new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: " " });
      row.dispatchEvent(release);
      expect(release.defaultPrevented).toBe(true);
      await act(async () => {
        pointer("pointerup");
        pointer("click");
      });
      expect(sent()).toEqual([]);
      await act(async () => row.click());
      expect(sent()).toHaveLength(1);
    },
  );

  it("matches WebKit’s mouse click to the touch that lifted, including an early touch", async () => {
    const row = option(mount([question([field("q")])], 0), "Batches");
    const touch = (type: string) =>
      row.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerId: 0, pointerType: "touch" }),
      );
    const lift = async () => {
      await act(async () => {
        touch("pointerup");
        row.dispatchEvent(
          new PointerEvent("click", {
            bubbles: true,
            cancelable: true,
            detail: 1,
            pointerId: 1,
            pointerType: "mouse",
          }),
        );
      });
    };

    touch("pointerdown");
    readCard();
    await lift();
    expect(sent()).toEqual([]);
    touch("pointerdown");
    await lift();
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches"] } }]);
  });

  it("keeps each early press through Shift and a second pointer", async () => {
    const row = option(mount([question([field("q")])], 0), "Batches");
    const pointer = (type: string, pointerId: number) =>
      row.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId }));
    pointer("pointerdown", 7);
    key(row, " ");
    readCard();
    key(row, "Shift");
    pointer("pointerdown", 8);
    pointer("pointercancel", 8);
    const release = new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: " " });
    row.dispatchEvent(release);
    expect(release.defaultPrevented).toBe(true);
    await act(async () => {
      pointer("pointerup", 7);
      pointer("click", 7);
    });
    expect(sent()).toEqual([]);
    await act(async () => row.click());
    expect(sent()).toHaveLength(1);
  });

  it("measures a card in its list, including when the reader scrolls", async () => {
    const node = mount([question([field("q")])]);
    const card = node.querySelector<HTMLElement>(".action-rows")!;
    const pane = card.parentElement!;
    const row = option(node, "Batches");
    const bounds = vi.spyOn(card, "getBoundingClientRect");
    bounds.mockReturnValue(new DOMRect(0, 80, 300, 110));
    const input = answerField(node);
    type(input, "Later");
    await act(async () => {
      row.click();
    });
    expect(sent()).toEqual([]);
    readCard(1_000);
    Object.defineProperty(pane, "scrollTop", { configurable: true, value: 50 });
    bounds.mockReturnValue(new DOMRect(0, 30, 300, 110));
    await act(async () => row.click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Batches"] } }]);
  });

  it("forgets open and previous answers in memory and tab storage on sign-out", async () => {
    const first = question([field("q", { choices: undefined })]);
    const second = question([field("q", { choices: undefined })]);
    const node = mount([first]);
    type(answerField(node), "First draft");
    draw([second]);
    type(answerField(node), "Second draft");
    sessionStorage.setItem("unrelated", "keep");

    await act(async () => clearLocalDraftsAndSetup());
    expect(answerField(node).value).toBe("");
    draw([first]);
    expect(answerField(node).value).toBe("");
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.getItem("unrelated")).toBe("keep");
  });

  it("restores an answer when the same person signs in again without signing out", () => {
    const asked = question([field("q", { choices: undefined })]);
    type(answerField(mount([asked])), "Unfinished");
    act(() => root.unmount());
    resetQuestionSessionsForTests();
    const original = shell.snapshot.sessionId;
    try {
      shell.snapshot.sessionId = "renewed-login";
      expect(answerField(mount([asked])).value).toBe("Unfinished");
      expect(sent()).toEqual([]);
    } finally {
      shell.snapshot.sessionId = original;
    }
  });

  it("keeps a saved answer out of another person's view and a revised question", () => {
    const asked = question([field("q", { choices: undefined })]);
    type(answerField(mount([asked])), "Original draft");
    act(() => root.unmount());
    resetQuestionSessionsForTests();
    const original = shell.snapshot.user;
    try {
      shell.snapshot.user = { id: "other" };
      const node = mount([asked]);
      expect(answerField(node).value).toBe("");
      type(answerField(node), "Other draft");
      shell.snapshot.user = original;
      draw([{ ...asked, reviewedRevision: "2" }]);
      expect(answerField(node).value).toBe("");
      draw([asked]);
      expect(answerField(node).value).toBe("Original draft");
      expect(sent()).toEqual([]);
    } finally {
      shell.snapshot.user = original;
    }
  });

  it("recovers a draft after a reload without a page exit event and never sends it on its own", async () => {
    const asked = question([field("q", { choices: undefined })]);
    const node = mount([asked]);
    type(answerField(node), "Pine needles by East Creek");
    act(() => root.unmount());
    resetQuestionSessionsForTests();
    const restored = mount([asked]);
    expect(answerField(restored).value).toBe("Pine needles by East Creek");
    expect(sent()).toEqual([]);
    await act(async () => answerButton(restored).click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Pine needles by East Creek"] } }]);
    expect(sessionStorage.length).toBe(0);
  });

  it("keeps the latest answer across reload while the running list folds the question", async () => {
    const asked = question([field("how"), field("when", { choices: undefined })]);
    const item = { source: null, surface: deriveSurface([asked], null)! };
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const renderThread = (folded: boolean) =>
      act(() =>
        root.render(
          <MemoryRouter>
            <RequestStack
              composer
              disabled={false}
              folded={folded}
              items={[item]}
              onOpen={() => undefined}
              openId={asked.id}
              scope="thread"
            />
            <InputSurface
              disabled={false}
              placeholder="Reply…"
              question={item}
              running
              threadId="thread"
            />
          </MemoryRouter>,
        ),
      );
    renderThread(false);
    readCard();
    await act(async () => option(node, "Batches").click());
    type(answerField(node), "Monday");
    renderThread(true);
    expect(node.querySelector(".question")).toBeNull();
    type(answerField(node), "Tuesday");

    act(() => root.unmount());
    resetQuestionSessionsForTests();
    const restored = mount([asked]);
    expect(restored.textContent).toContain("Question 2 of 2");
    expect(answerField(restored).value).toBe("Tuesday");
    expect(sent()).toEqual([]);
    await act(async () => answerButton(restored).click());
    expect(sent()).toEqual([{ kind: "form", answers: { how: ["Batches"], when: ["Tuesday"] } }]);
  });

  it("forgets an answer the person erased", () => {
    const node = mount([question([field("q", { choices: undefined })])]);
    type(answerField(node), "Unfinished");
    expect(sessionStorage.length).toBe(1);
    type(answerField(node), "");
    expect(sessionStorage.length).toBe(0);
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

  it("sends all 16 answers including the first and last of 100 choices", async () => {
    const options = Array.from({ length: 100 }, (_, i) => {
      const label = `Option ${String(i + 1).padStart(3, "0")}`;
      return { label, value: label };
    });
    const fields = Array.from({ length: 16 }, (_, i) =>
      field(`question_${i + 1}`, { choices: options }),
    );
    const node = mount([question(fields, "person.question")]);
    const expected: Record<string, string[]> = {};
    for (const [i, item] of fields.entries()) {
      const choice = i % 2 === 0 ? "Option 001" : "Option 100";
      expected[item.id] = [choice];
      expect(node.textContent).toContain(`Question ${i + 1} of 16`);
      expect(node.querySelectorAll(".question__option")).toHaveLength(100);
      readCard();
      await act(async () => option(node, choice).click());
    }
    expect(sent()).toEqual([{ kind: "form", answers: expected }]);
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
    expect(sent()).toEqual([]);
    readCard();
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
    readCard();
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
    readCard();
    await act(async () => node.querySelector<HTMLButtonElement>(".composer__answer")!.click());
    expect(sent()).toEqual([{ kind: "form", answers: { q: ["Overnight, but start with 2023"] } }]);
  });

  it("shows the whole sign-in review even when the same words from an agent fold", () => {
    const decision = field("decision", { choices: choices("Allow", "Not now") });
    const asked = question([decision], "person.question");
    if (asked.presentation.kind !== "form") throw new Error("Expected a form.");
    const detail = Array.from({ length: 10 }, (_, i) => `Sign-ins on computer ${i + 1}`).join("\n");
    const presentation = { ...asked.presentation, detail };
    const node = mount([{ ...asked, presentation: { ...presentation, detailFormat: "plain" } }]);
    expect(node.querySelector(".request-detail__text")?.textContent).toBe(detail);
    expect(node.querySelector(".request-detail .message-fold")).toBeNull();
    draw([{ ...asked, presentation }]);
    expect(node.querySelector(".request-detail .message-fold")).not.toBeNull();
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
    const calls = "print(`\n# Heading\n**bold** _emphasis_ <tag>\n`)\n\t// note\u2028print(2)";
    const detail = formatRequestOperationDetail({
      summary: "Run a script in Work?",
      titleLine: "",
      calls,
      reason: "",
    });
    const review = {
      ...asked,
      callId: "script:browser_use:review",
      presentation: { ...asked.presentation, detail, detailFormat: "plain" as const },
    };
    const node = mount([review]);
    expect(node.querySelector(".request-detail__text")?.textContent).toBe(
      detail.replace("\u2028", "\\u2028\n"),
    );
    expect(review.presentation.detail).toBe(detail);
    draw([{ ...review, callId: "question" }]);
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

    readCard();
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
    readCard();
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
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.length).toBe(0);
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
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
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
        workerThread: { id: approval.originatingThreadId, title: "Background worker" },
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
    expect(node.textContent).toContain("Background worker");
    expect(node.textContent).toContain("Read memory source?");
    readCard();
    expect(node.querySelector(`a[href="/tasks/${approval.originatingThreadId}"]`)).not.toBeNull();
    await act(async () =>
      [...node.querySelectorAll("button")].find((b) => b.textContent?.includes("Allow"))!.click(),
    );
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "request.respond", requestId: approval.id }),
    );
  },
);

it("asks on an automation's page what the work it handed out asks, with no question of its own", async () => {
  const automation = createId("thread");
  const asked = request({
    kind: "choice",
    options: [{ id: "allow", hint: "allow-once", label: "Allow" }],
    risk: "medium",
    title: "Read memory source?",
  });
  const { reviewedRevision, ...pending } = asked;
  const waiting = WaitingRequestSchema.parse({
    assignments: [],
    subagent: null,
    presentation: {
      threadId: automation,
      workerThread: { id: asked.originatingThreadId, title: "Background worker" },
    },
    request: { ...pending, mode: "live" },
  });
  noPlaces.waitingRequests = [{ ...waiting, request: { ...waiting.request, reviewedRevision } }];
  const node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <AutomationAsks threadId={automation} />
      </MemoryRouter>,
    ),
  );
  expect(node.textContent).toContain("Background worker");
  expect(node.textContent).toContain("Read memory source?");
});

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
  type Proposal = Omit<typeof part, "command" | "gives"> &
    Pick<CommandRequestPart, "command" | "gives" | "words">;
  const proposal = (overrides: Partial<Proposal> = {}, revision = "7") =>
    ({
      ...request({
        kind: "form",
        title: part.summary,
        detail: "What changes",
        fields: [
          {
            id: "decision",
            prompt: "Allow does exactly what is shown, once. Not now tells the agent no.",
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
  const pausedTask = (harnessInstanceId: string) =>
    ({
      ...request({
        kind: "external",
        title: "Sign in to Muse Code to continue",
        subject: { kind: "home.auth", id: harnessInstanceId },
      }),
      kind: "person.question",
      mode: "durable",
      payload: { kind: "person.question" },
      settlement: {
        mode: "account-link",
        subjectKind: "home-auth",
        harnessInstanceId,
        authReason: "signed-out",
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

  it("shows a change the Home said in words without its data, ready once it was seen", async () => {
    vi.useFakeTimers();
    const said = {
      gives: "It could also use",
      words: {
        lines: [
          "• “Mail”",
          "– “Personal”: can only read",
          "It would lose your tasks.",
          "It keeps nothing else.",
        ],
        paths: commandReviewFields(proposal().command!.command).map(({ path }) => path),
      },
    };
    const node = await mount(proposal(said));
    const card = node.querySelector(".command-request")!;
    expect([...card.querySelectorAll(".command-request__gives")].map((p) => p.textContent)).toEqual(
      [said.gives, ...said.words.lines],
    );
    const looks = [...card.querySelectorAll<HTMLElement>(".command-request__gives")];
    expect(looks.map(({ dataset }) => dataset.look)).toEqual([
      "heading",
      "item",
      "under",
      "heading",
      "plain",
    ]);
    // What the agent says is where a long card starts, not at its end.
    const says = card.querySelector(".operation-request__says")!;
    expect(says.compareDocumentPosition(looks[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Nothing is drawn where the data would be, not even its box.
    expect(card.querySelector(".command-request__rows, .command-request__heading")).toBeNull();
    expect(card.textContent).not.toMatch(/mcn_1|bpr_1|Kind/u);
    await arm();
    expect(button(node, "Allow")?.disabled).toBe(false);
  });

  it("does nothing on Approve for a second after a card appears, and after another takes its place", async () => {
    vi.useFakeTimers();
    approvalAnswers({ status: "unknown" });
    const first = proposal();
    const node = await mount(first);
    // A click the moment it appears, a double click's second press: nothing is sent.
    expect(button(node, "Allow")?.disabled).toBe(false);
    await click(node, "Not now");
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
      const node = await mount(pausedTask(harnessInstanceId));
      expect(pausedButtons(node)).toEqual(["Close", "Try again", "Sign in"]);
      // The old workaround is gone: the buttons are the ways forward.
      expect(node.textContent).not.toContain("run a task with this account");
      await clickPaused(node, "Sign in");
      expect(shell.openHarnessAuthentication).toHaveBeenCalledWith(placement, {
        request: { useLocalSignIn: false },
      });
      await clickPaused(node, "Try again");
      expect(refresh).toHaveBeenCalledWith(placement);
      // A check that read nothing proves nothing.
      expect(node.querySelector(".unified-ask .action-note")).toBeNull();
      await clickPaused(node, "Try again");
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(node.querySelector(".unified-ask .action-note")?.textContent).toBe(
        "Still signed out.",
      );
      // Signed in where Opensteer can't tell the provider refused it: the next message retries.
      shell.placements = [{ ...placement, available: true, detail: "Ready" }];
      await rerender(pausedTask(harnessInstanceId));
      expect(node.querySelector(".unified-ask .action-note")?.textContent).toBe(
        "Muse Code is signed in here. Send a message to try again.",
      );
      // Signing in is not allowed here: says why, and keeps the check.
      shell.placements = [{ ...placement, harnessAuthenticationAllowed: false }];
      await rerender(pausedTask(harnessInstanceId));
      expect(pausedButtons(node)).toEqual(["Close", "Try again"]);
      expect(node.textContent).toContain("Signing in to Muse Code isn’t allowed on This Mac.");
      expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
    } finally {
      shell.placements = [];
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

  it("sends the requested switch as the owner and refreshes after a stale choice", async () => {
    const type = "ui.activate";
    const buildId = "uib_00000000-0000-4000-8000-000000000001";
    const command = { type, platform: "web", buildId, expectedActiveBuildId: null };
    const node = await mount(proposal({ type, command }));
    expect(button(node, "Allow")).toBeUndefined();
    shell.hostClient.dispatch.mockRejectedValueOnce(new Error("The interface changed."));
    shell.hostClient.rpc["ui.get"].mockResolvedValueOnce({
      ok: true,
      data: { platforms: { web: { active: null, builds: [] } } },
    });
    await click(node, "Use this interface");
    expect(shell.hostClient.dispatch).toHaveBeenCalledWith({
      ...command,
      idempotencyKey: expect.any(String),
    });
    expect(shell.hostClient.rpc["ui.get"]).toHaveBeenCalledWith({});
    expect(node.textContent).toContain("changed");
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
        ).toEqual(local ? ["Not now", "Add this Mac"] : ["Not now"]);
        if (local) await click(node, "Add this Mac");
        expect(shell.hostClient.dispatch).not.toHaveBeenCalled();
      } finally {
        Reflect.deleteProperty(shell.hostClient, "iphoneSetup");
        spy.mockRestore();
      }
    },
  );

  it("offers no Approve for a command that carries a secret: its own screen, I did it myself, or Decline", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    const asked = proposal({
      type: "plugin.oauthApp.save",
      secretPaths: ["input.clientSecret"],
      command: { type: "plugin.oauthApp.save", input: { clientId: "c" } },
      editor: { screen: "plugin" },
    });
    const node = await mount(asked);
    expect(
      [...node.querySelectorAll(".operation-request__answers button")].map((b) => b.textContent),
    ).toEqual(["Not now", "Open Plugins", "I did it myself"]);
    expect(node.querySelector("input[type=password]")).toBeNull();
    readCard();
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
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    const asked = proposal();
    node = await mount(asked);
    readCard();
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
