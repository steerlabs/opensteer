import { mockInputQueue } from "@opensteer/client/mock";
import { MockHostClient } from "@opensteer/client/mock";
import { controlledClientSession } from "@opensteer/client/test-support";
import { initializeMessageOutbox, createMessageOutboxStorage } from "@opensteer/client/host";
import { createId, messageTextPartMaxLength, ModelSelectionSchema } from "@opensteer/core";
// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  HostClientRequestError,
  HttpHostClient,
  waitingInputs,
  type HostClient,
  type MessageEntry,
  type ThreadPlacementOption,
  type WaitingInput,
  type WaitingMessageEditor,
} from "@opensteer/client/host";
import type { ContentPart, ThreadInputQueue } from "@opensteer/core";
import { TranscriptHostClientContext } from "./attachments/message-attachments.js";
import { TranscriptMessage } from "./agent-activity.js";
import { WaitingInputs } from "./waiting-inputs.js";
import { rewrite, textareaView } from "./composer-editor.test-support.js";
import { loadTheRest } from "./later.js";

beforeAll(loadTheRest);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

type Item = ThreadInputQueue["items"][number];

function item(
  id: string,
  text: string,
  flags: Partial<Pick<Item, "canCancel" | "canEdit" | "canMove" | "canSteer" | "lease">> = {},
  options: { userId?: string; content?: ContentPart[] } = {},
): Item {
  const userId = options.userId ?? "me";
  return {
    canCancel: false,
    canEdit: false,
    canMove: false,
    canSteer: false,
    lease: null,
    ...flags,
    input: { policy: "queue", state: "pending" },
    message: {
      author: { displayName: userId === "me" ? "Me" : "Sam", kind: "human", userId },
      content: options.content ?? [{ text, type: "text" }],
      createdAt: "2026-10-31T12:00:00.000Z",
      id,
      kind: "input",
      runId: null,
      sequence: "1",
    },
  } as unknown as Item;
}

function inputsOf(
  items: Item[],
  options: { paused?: boolean; threadId?: string } = {},
): WaitingInput[] {
  return waitingInputs(
    mockInputQueue(
      {
        items,
        paused: options.paused ?? false,
        steerRunId: null,
        threadId: options.threadId ?? "thread",
      } as unknown as ThreadInputQueue,
      "0",
      () => false,
    ),
  );
}

/** An editor whose lease read returned `body`, the full message the edit opens from. */
function fakeEditor(
  body: string | ContentPart[],
  overrides: Partial<WaitingMessageEditor> = {},
): WaitingMessageEditor {
  return {
    releaseLease: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    content: typeof body === "string" ? [{ text: body, type: "text" }] : body,
    leaseId: "lease",
    read: vi.fn(async (): Promise<readonly ContentPart[]> =>
      typeof body === "string" ? [{ text: body, type: "text" }] : body,
    ),
    revision: 0,
    save: vi.fn(async () => ({ editedAt: "2026-10-31T12:01:00.000Z", revision: 1 })),
    touch: vi.fn(),
    ...overrides,
  };
}

/** The item as the Host reports it once another device saved `text` as `revision`. */
function edited(at: Item, text: string, revision: number): Item {
  return {
    ...at,
    message: {
      ...at.message,
      content: [{ text, type: "text" }],
      edit: { editedAt: "2026-10-31T12:01:00.000Z", revision },
    },
  } as Item;
}

/** What the task has chosen, which a waiting message can switch from. */
const task = {
  accessMode: "full-access" as const,
  environmentId: "env",
  harnessInstanceId: createId("harnessInstance"),
  modelSelection: ModelSelectionSchema.parse({
    modelId: "gpt-6",
    options: {},
    providerId: "openai",
  }),
};

function render(
  client: HostClient,
  inputs: WaitingInput[],
  options: {
    component?: typeof WaitingInputs;
    disabled?: boolean;
    paused?: boolean;
    resumable?: boolean;
    onError?: (error: unknown) => void;
    local?: readonly MessageEntry[];
    placements?: readonly ThreadPlacementOption[];
  } = {},
) {
  const Inputs = options.component ?? WaitingInputs;
  const host = client.connection
    ? client
    : ({
        ...client,
        getSnapshot: () => ({ deploymentId: null }),
        connection: controlledClientSession().connection,
      } as unknown as HostClient);
  return (
    <MemoryRouter>
      <Inputs
        client={host}
        disabled={options.disabled ?? false}
        inputs={inputs}
        {...(options.local ? { local: options.local } : {})}
        onError={options.onError ?? vi.fn()}
        paused={options.paused ?? false}
        placements={options.placements ?? []}
        resumable={options.resumable ?? options.paused ?? false}
        thread={task}
        viewerUserId="me"
      />
    </MemoryRouter>
  );
}

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(element));
  return container;
}

function buttons(container: HTMLElement): string[] {
  return [...container.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent ?? "",
  );
}

function button(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name,
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
}

/** Clicks a message's words, the way into editing it. */
async function clickWords(container: HTMLElement, messageId: string) {
  const words = container.querySelector(`[data-message-id="${messageId}"] .message-fold`);
  if (!words) throw new Error(`No words for ${messageId}`);
  await act(async () => (words as HTMLElement).click());
}

const field = (container: HTMLElement) => {
  const element = container.querySelector<HTMLElement>(".composer-editor__field");
  return element ? textareaView(element) : null;
};

async function write(target: { readonly element: HTMLElement }, text: string) {
  await act(async () => rewrite(target.element, text));
}

async function press(target: Pick<Element, "dispatchEvent">, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }));
  });
}

it("keeps the queued row and its bubble mounted as the Host takes over a local send", async () => {
  const [older, confirmed, later] = inputsOf([
    item("older", "Older held"),
    item("confirmed", "First local"),
    item("later", "Second local"),
  ]);
  if (!older || !confirmed || !later) throw new Error("Expected three message rows.");
  const local = (entry: MessageEntry, key: string): MessageEntry => ({
    ...entry,
    id: key,
    clientSendKey: key,
    localDelivery: { phase: "waiting", attempted: false },
  });
  const first = local(confirmed.entry, "first-send");
  const second = local(later.entry, "second-send");
  const host = {} as HostClient;
  const container = mount(render(host, [older], { local: [first, second] }));
  const bubble = container.querySelector('[data-message-id="first-send"] .message-fold');
  expect(bubble).not.toBeNull();
  await act(async () =>
    root?.render(
      render(
        host,
        [older, { ...confirmed, entry: { ...confirmed.entry, clientSendKey: "first-send" } }],
        { local: [first, second] },
      ),
    ),
  );
  expect(container.querySelector('[data-message-id="confirmed"] .message-fold')).toBe(bubble);
  expect(
    [...container.querySelectorAll(".queued__item .message-fold")].map((node) => node.textContent),
  ).toEqual(["Older held", "First local", "Second local"]);
});

it("draws older Host-held inputs before refused and waiting offline sends", () => {
  const [older, refused, waiting] = inputsOf([
    item("older", "Older Host input"),
    item("refused", "First offline send"),
    item("waiting", "Second offline send"),
  ]);
  const locals: MessageEntry[] = [
    { ...refused!.entry, localDelivery: { phase: "rejected", attempted: true } },
    { ...waiting!.entry, localDelivery: { phase: "waiting", attempted: false } },
  ];
  const container = mount(render({} as HostClient, [older!], { local: locals }));
  expect(
    [...container.querySelectorAll(".queued__item .message-fold")].map((node) => node.textContent),
  ).toEqual(["Older Host input", "First offline send", "Second offline send"]);
});

describe("WaitingInputs", () => {
  it("says the AI a message switches to and what it waits for, and moves it in line", async () => {
    const picked = item("second", "Review it", { canMove: true });
    Object.assign(picked, {
      execution: {
        accessMode: "approval-required",
        harnessInstanceId: createId("harnessInstance"),
        modelSelection: { modelId: "muse", options: {}, providerId: "p" },
      },
      waitsFor: "background-work",
    });
    const inputs = inputsOf([
      item("first", "Run the tests", { canMove: true }),
      picked,
      item("third", "Ship it", { canMove: true }),
    ]);
    const moveThreadInput = vi.fn(async () => undefined);
    const container = mount(render({ moveThreadInput } as unknown as HostClient, inputs));
    const rows = [...container.querySelectorAll<HTMLElement>(".queued__item")];
    expect(rows[0]!.textContent).not.toContain("muse");
    expect(rows[1]!.textContent).toContain(
      "Queued · muse · Supervised · after background work ends",
    );
    const move = (row: HTMLElement, direction: string) =>
      row.querySelector<HTMLButtonElement>(`[aria-label="Send this message ${direction}"]`);
    expect(move(rows[0]!, "earlier")).toBeNull();
    expect(move(rows[2]!, "later")).toBeNull();
    await act(async () => move(rows[1]!, "earlier")!.click());
    await act(async () => move(rows[1]!, "later")!.click());
    expect(moveThreadInput.mock.calls).toEqual([
      ["thread", "second", "first"],
      ["thread", "second", null],
    ]);
  });

  it("says in the Home's words why a message doesn't start, and calls it next only when it is", () => {
    const [held, next] = [item("held", "Go on"), item("next", "Go on")];
    Object.assign(held, { waitingReason: "Not allowed by Acme." });
    const row = (waiting: typeof held) =>
      mount(render({} as HostClient, inputsOf([waiting]))).querySelector(".queued__status")!
        .textContent;
    expect(row(held)).toBe("Queued · Not allowed by Acme.");
    expect(row(next)).toBe("Up next");
  });

  it("loads a photo from one address when its queued message is taken before it is there", async () => {
    const client = new HttpHostClient({ baseUrl: "http://127.0.0.1" });
    const snapshot = {
      ...client.getSnapshot(),
      agentImagesAvailable: true,
      deploymentId: createId("deployment"),
      session: "authenticated" as const,
    };
    vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot);
    const minted = {
      ok: true as const,
      data: {
        assets: [
          {
            status: "ok" as const,
            url: "/media/token/photo.png",
            expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            revision: "r1",
            mediaType: "image/webp" as const,
            width: 1,
            height: 1,
          },
        ],
      },
    };
    let complete!: (value: typeof minted) => void;
    const rpc = vi.fn<(typeof client.rpc)["asset.urls"]>(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    Object.defineProperty(client.rpc, "asset.urls", { value: rpc });
    const read = vi.spyOn(client.assetUrls, "imageResult");
    vi.stubGlobal("IntersectionObserver", undefined);
    try {
      const inputs = inputsOf([
        item(
          "image-message",
          "Photo",
          {},
          {
            content: [
              {
                artifactId: createId("attachment"),
                mediaType: "image/png",
                name: "photo.png",
                sizeBytes: 1,
                type: "artifact",
              },
            ],
          },
        ),
      ]);
      const container = mount(
        <TranscriptHostClientContext value={client}>
          {render(client, inputs)}
        </TranscriptHostClientContext>,
      );
      await act(async () => undefined);
      expect(rpc).toHaveBeenCalledTimes(1);
      await act(async () =>
        root?.render(
          <TranscriptHostClientContext value={client}>
            <TranscriptMessage message={inputs[0]!.entry} reveal={null} viewerUserId="me" />
          </TranscriptHostClientContext>,
        ),
      );
      // The row that went dropped its question; the bubble asks the same one.
      expect(rpc.mock.calls.map(([, options]) => options?.signal?.aborted)).toEqual([true, false]);
      expect(rpc.mock.calls[1]![0]).toEqual(rpc.mock.calls[0]![0]);
      await act(async () => {
        complete(minted);
        await read.mock.results.at(-1)!.value;
      });
      expect(container.querySelector("img")?.getAttribute("src")).toMatch(/media\/token\/photo/u);
      expect(rpc).toHaveBeenCalledTimes(2);
    } finally {
      act(() => root?.unmount());
      root = null;
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("offers Steer, Edit and Remove only where the Host said it would honour them", async () => {
    const steerThreadInput = vi.fn(async () => undefined);
    const cancelThreadInput = vi.fn(async () => undefined);
    const client = { cancelThreadInput, steerThreadInput } as unknown as HostClient;
    const container = mount(
      render(
        client,
        inputsOf([
          item("mine", "Use the new direction", { canCancel: true, canEdit: true, canSteer: true }),
          item("theirs", "Someone else's message", {}, { userId: "sam" }),
        ]),
      ),
    );
    expect(
      [...container.querySelectorAll(".queued__status")].map((node) => node.textContent),
    ).toEqual(["Up next", "Queued"]);
    expect(buttons(container)).toEqual([
      "Steer the current run with this message",
      "Edit this message",
      "Remove this message from the queue",
    ]);
    await act(async () => button(container, "Steer the current run with this message").click());
    expect(steerThreadInput).toHaveBeenCalledWith("thread", "mine");
    await act(async () => button(container, "Remove this message from the queue").click());
    expect(cancelThreadInput).toHaveBeenCalledWith("thread", "mine");
  });

  it("reports a refused action and frees the row for another try", async () => {
    const onError = vi.fn();
    const steerThreadInput = vi
      .fn()
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValue(undefined);
    const client = { steerThreadInput } as unknown as HostClient;
    const container = mount(
      render(client, inputsOf([item("mine", "Course correct", { canSteer: true })]), { onError }),
    );
    const steer = () => container.querySelector("button")!;
    await act(async () => steer().click());
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    expect(steer().disabled).toBe(false);
    await act(async () => steer().click());
    expect(steerThreadInput).toHaveBeenCalledTimes(2);
  });

  it("marks what a Stop held without a Resume of its own, and disables every action when the reader cannot respond", async () => {
    const client = {} as HostClient;
    const inputs = inputsOf([item("mine", "Waiting", { canCancel: true, canSteer: true })], {
      paused: true,
    });
    const container = mount(render(client, inputs, { paused: true }));
    // The composer offers Resume; the line only says what goes on and when.
    expect(container.querySelector(".queued__paused")?.textContent).toBe(
      "Held. Press Resume to go on. What waits here goes first, before a new message.",
    );
    expect(buttons(container)).not.toContain("Resume");
    expect(container.querySelector(".queued__status")?.textContent).toBe("Held");

    act(() => root?.render(render(client, inputs, { disabled: true, paused: true })));
    expect([...container.querySelectorAll("button")].every((node) => node.disabled)).toBe(true);
  });

  it("tells no one to go on who has no composer to go on from, yet still marks the rows Held", () => {
    const inputs = inputsOf([item("mine", "Waiting")], { paused: true });
    const container = mount(render({} as HostClient, inputs, { paused: true, resumable: false }));
    expect(container.querySelector(".queued__paused")).toBeNull();
    expect(container.querySelector(".queued__status")?.textContent).toBe("Held");
  });

  it("says nothing of a Stop that held nothing", () => {
    const container = mount(render({} as HostClient, [], { paused: true }));
    expect(container.querySelector(".queued")).toBeNull();
  });

  it("folds a long queue behind the messages next in line", () => {
    const container = mount(
      render(
        {} as HostClient,
        inputsOf(["a", "b", "c", "d", "e"].map((id) => item(id, `Message ${id}`))),
      ),
    );
    const shown = () =>
      [...container.querySelectorAll(".queued__item")].map((node) =>
        node.querySelector("[data-message-id]")?.getAttribute("data-message-id"),
      );
    expect(shown()).toEqual(["a", "b"]);
    const more = container.querySelector<HTMLButtonElement>(".queued__more")!;
    expect(more.textContent).toBe("Show 3 more");
    act(() => more.click());
    expect(shown()).toEqual(["a", "b", "c", "d", "e"]);
    expect(more.textContent).toBe("Show fewer");
  });

  it("edits a message in place: Enter saves the new words with the files still kept", async () => {
    const photo = { artifactId: "a1", mediaType: "image/png", name: "photo.png", type: "artifact" };
    const notes = {
      artifactId: "a2",
      mediaType: "text/plain",
      name: "notes.txt",
      type: "artifact",
    };
    const content: ContentPart[] = [
      { text: "Check the shard", type: "text" },
      { ...photo, type: "artifact" },
      { ...notes, type: "artifact" },
    ];
    const editor = fakeEditor(content);
    const editWaitingMessage = vi.fn(async () => editor);
    const client = { editWaitingMessage } as unknown as HostClient;
    const container = mount(
      render(client, inputsOf([item("mine", "Check the shard", { canEdit: true }, { content })])),
    );
    await clickWords(container, "mine");
    expect(editWaitingMessage).toHaveBeenCalledWith("thread", "mine");
    expect(field(container)?.value).toBe("Check the shard");

    // A reference is words: it saves as its exact Markdown, never as another part.
    const words =
      "Check the [integration shard](opensteer:thr_12345678-1234-4234-8234-123456789abc)";
    await write(field(container)!, words);
    expect(editor.touch).toHaveBeenCalled();
    await act(async () => button(container, "Don’t include photo.png").click());
    await press(field(container)!, "Enter");

    expect(editor.save).toHaveBeenCalledWith([{ text: words, type: "text" }, notes], 0);
    expect(field(container)).toBeNull();
    expect(editor.cancel).not.toHaveBeenCalled();
  });

  async function attachNote(container: HTMLElement) {
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const files = [new File(["abc"], "notes.txt", { type: "text/plain" })];
      Object.defineProperty(input, "files", { configurable: true, value: files });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("retries a queued edit with exactly the same newly attached file", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    onTestFinished(() => client.dispose());
    const editor = fakeEditor("Read this");
    vi.mocked(editor.save).mockRejectedValueOnce(new TypeError("Connection lost"));
    client.editWaitingMessage = async () => editor;
    const container = mount(
      render(client, inputsOf([item("mine", "Read this", { canEdit: true })])),
    );
    await clickWords(container, "mine");
    await attachNote(container);
    await press(field(container)!, "Enter");
    expect(editor.save).toHaveBeenCalledWith(
      [{ type: "text", text: "Read this" }, expect.objectContaining({ name: "notes.txt" })],
      0,
    );
    await act(async () => button(container, "Try again").click());
    expect(editor.save).toHaveBeenCalledTimes(2);
    const [first, retry] = vi.mocked(editor.save).mock.calls;
    expect(retry).toEqual(first);
  });

  it("waits for an edit's upload before offering its words or its file alone as a new message", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    onTestFinished(() => client.dispose());
    const upload = Promise.withResolvers<void>();
    const send = client.uploadAttachment.bind(client);
    vi.spyOn(client, "uploadAttachment").mockImplementation(async (input) => {
      await upload.promise;
      return send(input);
    });
    client.editWaitingMessage = async () => fakeEditor("Old");
    const container = mount(render(client, inputsOf([item("mine", "Old", { canEdit: true })])));
    await clickWords(container, "mine");
    await write(field(container)!, "Read this");
    await attachNote(container);
    await act(async () => root?.render(render(client, [])));
    expect(button(container, "Send as new message").disabled).toBe(true);
    await act(async () => upload.resolve());
    await write(field(container)!, "");
    expect(button(container, "Send as new message").disabled).toBe(false);
  });

  it("opens an edit from the full body only: the preview stays locked until the lease read returns", async () => {
    const page = {
      type: "browser-page",
      sessionId: `bsn_${crypto.randomUUID()}`,
      tabId: "tab-1",
      title: "Docs",
      url: "https://example.com",
    } as ContentPart;
    const full: ContentPart[] = [
      { text: "Check the shard and then the whole integration suite", type: "text" },
      page,
    ];
    const editor = fakeEditor(full);
    let opened!: (editor: WaitingMessageEditor) => void;
    const editWaitingMessage = vi
      .fn<() => Promise<WaitingMessageEditor>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            opened = resolve;
          }),
      );
    const client = { editWaitingMessage } as unknown as HostClient;
    // The queue's preview is clipped and carries no page.
    const container = mount(
      render(client, inputsOf([item("mine", "Check the shard", { canEdit: true })])),
    );
    await clickWords(container, "mine");
    expect(field(container)?.value).toBe("Check the shard");
    expect(field(container)?.readOnly).toBe(true);
    expect(container.textContent).toContain("Couldn’t save your edit.");

    // Try again takes the lease again; the field stays locked until the full body arrives.
    await act(async () => button(container, "Try again").click());
    expect(editWaitingMessage).toHaveBeenCalledTimes(2);
    expect(field(container)?.readOnly).toBe(true);
    await act(async () => opened(editor));
    expect(field(container)?.readOnly).toBe(false);
    expect(field(container)?.value).toBe("Check the shard and then the whole integration suite");
    await write(field(container)!, "Check the shard and then the whole integration suite, twice");
    await press(field(container)!, "Enter");
    expect(editor.save).toHaveBeenCalledWith(
      [{ text: "Check the shard and then the whole integration suite, twice", type: "text" }, page],
      0,
    );
  });

  it("holds the attempted words for Try again after a lost save reply", async () => {
    const editor = fakeEditor("Old");
    vi.mocked(editor.save).mockRejectedValueOnce(new TypeError("Lost the reply"));
    const client = { editWaitingMessage: async () => editor } as unknown as HostClient;
    const container = mount(render(client, inputsOf([item("mine", "Old", { canEdit: true })])));
    await clickWords(container, "mine");
    await write(field(container)!, "Already taken");
    await press(field(container)!, "Enter");
    expect(field(container)?.readOnly).toBe(true);
    expect(field(container)?.value).toBe("Already taken");
    await act(async () => root?.render(render(client, [])));
    expect(buttons(container)).not.toContain("Send as new message");
    await act(async () => button(container, "Try again").click());
    expect(editor.save).toHaveBeenCalledTimes(2);
    expect(vi.mocked(editor.save).mock.calls[1]).toEqual(vi.mocked(editor.save).mock.calls[0]);
  });

  it.each(["characters", "bytes"])(
    "reports a queued edit with too many %s before dispatch",
    async (limit) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const client = new HttpHostClient({ baseUrl: "http://mock-host", fetch });
      onTestFinished(() => client.dispose());
      const messageId = createId("message");
      const threadId = createId("thread");
      const editor = fakeEditor("Old", {
        save: async (content, expectedRevision) => {
          await client.dispatch({
            content: [...content],
            expectedRevision,
            idempotencyKey: "input-edit:test",
            leaseId: "0123456789abcdef",
            messageId,
            threadId,
            type: "thread.input.edit",
          });
          throw new Error("Unexpected dispatch");
        },
      });
      client.editWaitingMessage = async () => editor;
      const container = mount(
        render(client, inputsOf([item(messageId, "Old", { canEdit: true })], { threadId })),
      );
      await clickWords(container, messageId);
      const body =
        limit === "characters" ? "x".repeat(messageTextPartMaxLength + 1) : "字".repeat(130_000);
      await write(field(container)!, body);
      await press(field(container)!, "Enter");
      expect(fetch).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/too long/i);
      expect(buttons(container)).not.toContain("Try again");
      expect(field(container)?.readOnly).toBe(false);
      expect(field(container)?.value.length).toBe(body.length);
      await write(field(container)!, "Shorter");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it("Escape ends the edit unsaved and lets the message go on", async () => {
    const editor = fakeEditor("Draft");
    const client = { editWaitingMessage: vi.fn(async () => editor) } as unknown as HostClient;
    const container = mount(render(client, inputsOf([item("mine", "Draft", { canEdit: true })])));
    await clickWords(container, "mine");
    await write(field(container)!, "Draft, reworded");
    await press(field(container)!, "Escape");

    expect(field(container)).toBeNull();
    expect(editor.cancel).toHaveBeenCalledTimes(1);
    expect(editor.save).not.toHaveBeenCalled();
  });

  it("keeps the words when the save is refused or the message is taken", async () => {
    const editor = fakeEditor("Open a PR", {
      save: vi.fn(async () => {
        throw new HostClientRequestError({ code: "conflict", message: "changed", status: 409 });
      }),
    });
    const dispatch = vi.fn(async () => ({}));
    const client = {
      dispatch,
      editWaitingMessage: vi.fn(async () => editor),
    } as unknown as HostClient;
    const container = mount(
      render(client, inputsOf([item("mine", "Open a PR", { canEdit: true })])),
    );
    await clickWords(container, "mine");
    await write(field(container)!, "Open a draft PR");
    await press(field(container)!, "Enter");

    expect(field(container)?.value).toBe("Open a draft PR");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    // A Run takes the message meanwhile: the open edit stays, with its words.
    act(() => root?.render(render(client, [])));
    expect(field(container)?.value).toBe("Open a draft PR");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("took this message");
  });

  it("another device's edit holds the message here: no editing, Release frees it", async () => {
    const lease = {
      deviceLabel: "Tim’s iPad",
      expiresAt: "2026-10-31T12:02:00.000Z",
      leaseId: "x",
    };
    const editWaitingMessage = vi.fn();
    const releaseWaitingMessage = vi.fn(async () => undefined);
    const client = { editWaitingMessage, releaseWaitingMessage } as unknown as HostClient;
    const container = mount(
      render(
        client,
        inputsOf([item("mine", "Held elsewhere", { canCancel: true, canEdit: true, lease })]),
      ),
    );
    await clickWords(container, "mine");
    expect(editWaitingMessage).not.toHaveBeenCalled();
    expect(buttons(container)).not.toContain("Edit this message");
    expect(container.textContent).toContain("Being edited on Tim’s iPad");

    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-message-id="mine"]')!
        .closest("li")!
        .querySelector<HTMLButtonElement>("button")!
        .click(),
    );
    expect(releaseWaitingMessage).toHaveBeenCalledWith("thread", "mine");
  });

  it("binds an open edit to the version it shows: untouched words follow a save made elsewhere", async () => {
    let opened!: (editor: WaitingMessageEditor) => void;
    const opening = new Promise<WaitingMessageEditor>((resolve) => {
      opened = resolve;
    });
    const client = { editWaitingMessage: vi.fn(() => opening) } as unknown as HostClient;
    const old = item("mine", "Old words", { canEdit: true });
    const container = mount(render(client, inputsOf([old])));
    await clickWords(container, "mine");
    // Another device saved before this one held the message.
    await act(async () => {
      root?.render(render(client, inputsOf([edited(old, "New words on iPad", 1)])));
      opened(fakeEditor("New words on iPad", { revision: 1 }));
    });
    expect(field(container)?.value).toBe("New words on iPad");
  });

  it("a newer version under untouched words locks the field until its full body is read under the lease", async () => {
    let body!: (content: readonly ContentPart[]) => void;
    const editor = fakeEditor("Old words", {
      read: vi.fn(
        () =>
          new Promise<readonly ContentPart[]>((resolve) => {
            body = resolve;
          }),
      ),
    });
    const client = { editWaitingMessage: vi.fn(async () => editor) } as unknown as HostClient;
    const old = item("mine", "Old words", { canEdit: true });
    const container = mount(render(client, inputsOf([old])));
    await clickWords(container, "mine");
    expect(field(container)?.value).toBe("Old words");
    // Another device saved; the queue reports only a clipped preview of it.
    await act(async () =>
      root?.render(render(client, inputsOf([edited(old, "New words on i", 1)]))),
    );
    expect(editor.read).toHaveBeenCalledWith(1);
    await press(field(container)!, "Enter");
    expect(editor.save).not.toHaveBeenCalled();
    await act(async () => body([{ text: "New words on iPad, in full", type: "text" }]));
    expect(field(container)?.value).toBe("New words on iPad, in full");
  });

  it("keeps words typed over a newer version: nothing saves them until reloaded", async () => {
    const editor = fakeEditor("Old words", {
      // The version reloaded is read whole under the lease before it can be edited.
      read: vi.fn(async () => [{ text: "New words on iPad", type: "text" as const }]),
      save: vi.fn(async () => ({ editedAt: "2026-10-31T12:02:00.000Z", revision: 2 })),
    });
    const client = { editWaitingMessage: vi.fn(async () => editor) } as unknown as HostClient;
    const old = item("mine", "Old words", { canEdit: true });
    const container = mount(render(client, inputsOf([old])));
    await clickWords(container, "mine");
    await write(field(container)!, "My words");
    act(() => root?.render(render(client, inputsOf([edited(old, "New words on iPad", 1)]))));

    expect(field(container)?.value).toBe("My words");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("changed elsewhere");
    await press(field(container)!, "Enter");
    expect(editor.save).not.toHaveBeenCalled();

    await act(async () => button(container, "Reload").click());
    expect(editor.read).toHaveBeenCalledWith(1);
    expect(field(container)?.value).toBe("New words on iPad");
    await write(field(container)!, "New words, then mine");
    await press(field(container)!, "Enter");
    expect(editor.save).toHaveBeenCalledWith([{ text: "New words, then mine", type: "text" }], 1);
  });

  it("marks a clipped waiting message without offering to expand a missing transcript", async () => {
    const editor = fakeEditor("Review the launch date");
    const client = { editWaitingMessage: vi.fn(async () => editor) } as unknown as HostClient;
    const inputs = inputsOf([item("mine", "R", { canEdit: true })]).map((input) => ({
      ...input,
      entry: { ...input.entry, previewTruncated: true },
    }));
    const container = mount(render(client, inputs));
    expect(buttons(container)).not.toContain("Show more");
    expect(container.textContent).toContain("R…");
    expect(client.editWaitingMessage).not.toHaveBeenCalled();
    await clickWords(container, "mine");
    expect(field(container)?.value).toBe("Review the launch date");
  });

  it("never sends the locked preview as a new message when the message is taken before its body is read", async () => {
    // The lease is taken but the full body never arrives: the field still shows the clipped preview.
    const client = new MockHostClient({ latencyMs: 0 });
    vi.spyOn(client, "dispatch").mockRejectedValue(new TypeError("The connection was lost."));
    client.editWaitingMessage = () => new Promise<WaitingMessageEditor>(() => undefined);
    const records = new Map<string, string>();
    const outbox = initializeMessageOutbox(client, {
      storage: createMessageOutboxStorage({
        read: async (key) => records.get(key) ?? null,
        write: async (key, value) => {
          records.set(key, value);
        },
        remove: async (key) => {
          records.delete(key);
        },
      }),
      drafts: { restore: async () => "restored" },
    });
    const [clipped] = inputsOf([item("mine", "The first words of a long", { canEdit: true })]).map(
      (input) => ({ ...input, entry: { ...input.entry, previewTruncated: true } }),
    );
    try {
      const container = mount(render(client, [clipped!]));
      await clickWords(container, "mine");
      expect(field(container)?.value).toBe("The first words of a long");
      // A Run took the message while its body was still being read.
      await act(async () => root?.render(render(client, [])));
      expect(container.textContent).toContain("Your agent took this message");
      expect(buttons(container)).not.toContain("Send as new message");
      expect(records.size).toBe(0);
      expect(outbox.getSnapshot().messages).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it("keeps an open editor's words through a same-viewer history reset that empties and refills the queue", async () => {
    const editor = fakeEditor("Old words");
    const client = { editWaitingMessage: vi.fn(async () => editor) } as unknown as HostClient;
    const inputs = inputsOf([item("mine", "Old words", { canEdit: true })]);
    const container = mount(render(client, inputs));
    await clickWords(container, "mine");
    await write(field(container)!, "Words I have not saved");
    // The view stays mounted; the queue is forgotten and read again a moment later.
    await act(async () => root?.render(render(client, [])));
    await act(async () => root?.render(render(client, inputs)));
    expect(field(container)?.value).toBe("Words I have not saved");
    expect(editor.cancel).not.toHaveBeenCalled();
  });

  it("hands an edit to the app outbox before closing its editor", async () => {
    const editor = fakeEditor("Old", {
      save: vi.fn(async () => {
        throw new HostClientRequestError({ code: "conflict", message: "taken", status: 409 });
      }),
    });
    const client = new MockHostClient({ latencyMs: 0 });
    const dispatch = vi
      .spyOn(client, "dispatch")
      .mockRejectedValue(new TypeError("The connection was lost."));
    client.editWaitingMessage = async () => editor;
    const records = new Map<string, string>();
    const outbox = initializeMessageOutbox(client, {
      storage: createMessageOutboxStorage({
        read: async (key) => records.get(key) ?? null,
        write: async (key, value) => {
          records.set(key, value);
        },
        remove: async (key) => {
          records.delete(key);
        },
      }),
      drafts: { restore: async () => "restored" },
    });
    try {
      const container = mount(
        render(
          client,
          inputsOf([item("mine", "Old", { canEdit: true })], { threadId: createId("thread") }),
        ),
      );
      await clickWords(container, "mine");
      await write(field(container)!, "Keep my edit");
      await press(field(container)!, "Enter");
      await act(async () => button(container, "Send as new message").click());
      expect(field(container)).toBeNull();
      expect(records.size).toBe(1);
      expect(outbox.getSnapshot().messages).toMatchObject([
        { command: { content: [{ type: "text", text: "Keep my edit" }] } },
      ]);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      client.dispose();
    }
  });

  it("does not offer to resend a queued edit taken while its save is being confirmed", async () => {
    const save = Promise.withResolvers<{ revision: number; editedAt: string }>();
    const editor = fakeEditor("Old", { save: vi.fn(() => save.promise) });
    const client = { editWaitingMessage: async () => editor } as unknown as HostClient;
    const container = mount(render(client, inputsOf([item("mine", "Old", { canEdit: true })])));
    await clickWords(container, "mine");
    await write(field(container)!, "Already saved");
    await press(field(container)!, "Enter");

    // The queue update can beat the reply to Save.
    await act(async () => root?.render(render(client, [])));
    expect(buttons(container)).not.toContain("Send as new message");
    expect(container.textContent).toContain("Saving…");
    await act(async () => save.resolve({ editedAt: "2026-10-31T12:01:00.000Z", revision: 1 }));
    expect(field(container)).toBeNull();
    expect(editor.save).toHaveBeenCalledOnce();
  });

  it.each(["edited", "taken"])(
    "retries a lost save reply as the same edit when the queue shows it %s",
    async (state) => {
      const editor = fakeEditor("Old");
      vi.mocked(editor.save).mockRejectedValueOnce(new TypeError("Connection lost"));
      const client = { editWaitingMessage: async () => editor } as unknown as HostClient;
      const old = item("mine", "Old", { canEdit: true });
      const container = mount(render(client, inputsOf([old])));
      await clickWords(container, "mine");
      await write(field(container)!, "My edit");
      await press(field(container)!, "Enter");
      const next = state === "taken" ? [] : inputsOf([edited(old, "My edit", 1)]);
      await act(async () => root?.render(render(client, next)));

      expect(buttons(container)).not.toContain("Send as new message");
      expect(container.textContent).toContain("Couldn’t confirm");
      await act(async () => button(container, "Try again").click());
      expect(editor.save).toHaveBeenCalledTimes(2);
      const [first, retry] = vi.mocked(editor.save).mock.calls;
      expect(retry).toEqual(first);
      expect(field(container)).toBeNull();
    },
  );

  it("a save under way holds its editor: Escape waits, and only that save closes it", async () => {
    let saved!: (edit: { revision: number; editedAt: string }) => void;
    const first = fakeEditor("Old", {
      save: vi.fn(
        () =>
          new Promise<{ revision: number; editedAt: string }>((resolve) => {
            saved = resolve;
          }),
      ),
    });
    const second = fakeEditor("Old", { leaseId: "second" });
    const editWaitingMessage = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const client = { editWaitingMessage } as unknown as HostClient;
    const container = mount(render(client, inputsOf([item("mine", "Old", { canEdit: true })])));
    await clickWords(container, "mine");
    await write(field(container)!, "First save");
    await press(field(container)!, "Enter");
    await press(field(container)!, "Escape");
    expect(field(container)?.value).toBe("First save");
    expect(first.cancel).not.toHaveBeenCalled();

    await act(async () => saved({ editedAt: "2026-10-31T12:01:00.000Z", revision: 1 }));
    expect(field(container)).toBeNull();
    await clickWords(container, "mine");
    await write(field(container)!, "Replacement draft");
    expect(field(container)?.value).toBe("Replacement draft");
    expect(first.cancel).not.toHaveBeenCalled();
  });

  it("opens a message's editor from its labelled Edit button and hands focus back on the way out", async () => {
    const editor = fakeEditor("Is CI green?");
    const client = { editWaitingMessage: vi.fn(async () => editor) } as unknown as HostClient;
    const container = mount(
      render(client, inputsOf([item("mine", "Is CI green?", { canEdit: true })])),
    );
    const trigger = () => button(container, "Edit this message");
    trigger().focus();
    await act(async () => trigger().click());
    expect(document.activeElement).toBe(field(container)?.element);

    await press(field(container)!, "Escape");
    expect(field(container)).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("sends updated words as a new message after outbox storage fails once", async () => {
    const editor = fakeEditor("Old", {
      save: vi.fn(async () => {
        throw new HostClientRequestError({ code: "conflict", message: "taken", status: 409 });
      }),
    });
    const client = new MockHostClient({ latencyMs: 0 });
    vi.spyOn(client, "dispatch").mockRejectedValue(new TypeError("The connection was lost."));
    client.editWaitingMessage = async () => editor;
    const records = new Map<string, string>();
    let failOnce = true;
    const outbox = initializeMessageOutbox(client, {
      storage: createMessageOutboxStorage({
        read: async (key) => records.get(key) ?? null,
        write: async (key, value) => {
          if (failOnce) {
            failOnce = false;
            throw new Error("QuotaExceededError");
          }
          records.set(key, value);
        },
        remove: async (key) => {
          records.delete(key);
        },
      }),
      drafts: { restore: async () => "restored" },
    });
    const onError = vi.fn();
    try {
      const container = mount(
        render(
          client,
          inputsOf([item("mine", "Old", { canEdit: true })], { threadId: createId("thread") }),
          { onError },
        ),
      );
      await clickWords(container, "mine");
      await write(field(container)!, "First try");
      await press(field(container)!, "Enter");
      await act(async () => button(container, "Send as new message").click());
      expect(onError).toHaveBeenCalledOnce();
      expect(field(container)).not.toBeNull();
      expect(outbox.getSnapshot().messages).toEqual([]);

      await write(field(container)!, "Second try");
      await act(async () => button(container, "Send as new message").click());
      expect(field(container)).toBeNull();
      expect(outbox.getSnapshot().messages).toMatchObject([
        { command: { content: [{ type: "text", text: "Second try" }] } },
      ]);
    } finally {
      client.dispose();
    }
  });
});

async function openBeforeEditorLoads() {
  vi.resetModules();
  const line = Promise.withResolvers<void>();
  vi.doMock("./composer-editor.js", async (original) => {
    await line.promise;
    return original<typeof import("./composer-editor.js")>();
  });
  const { WaitingInputs: component } = await import("./waiting-inputs.js");
  const { loadTheRest } = await import("./later.js");
  onTestFinished(async () => {
    line.resolve();
    await loadTheRest();
    vi.doUnmock("./composer-editor.js");
  });

  const body = "Run the tests";
  const editor = fakeEditor(body);
  const client = { editWaitingMessage: async () => editor } as unknown as HostClient;
  const container = mount(
    render(client, inputsOf([item("mine", body, { canEdit: true })]), { component }),
  );
  // Chromium and WebKit start at zero for a prefilled textarea. Happy DOM starts at the end.
  container.addEventListener(
    "focus",
    (event) => {
      if (event.target instanceof HTMLTextAreaElement) event.target.setSelectionRange(0, 0);
    },
    { capture: true, once: true },
  );
  await clickWords(container, "mine");
  return { editor, input: container.querySelector("textarea")! };
}

it("appends typing to a queued message before the editor loads", async () => {
  const { editor, input } = await openBeforeEditorLoads();
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([
    input.value.length,
    input.value.length,
  ]);
  act(() => {
    input.setRangeText(" and lint", input.selectionStart, input.selectionEnd, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(input, "Enter");
  expect(editor.save).toHaveBeenCalledWith([{ type: "text", text: "Run the tests and lint" }], 0);
});

it("prevents the browser from opening a file dropped on a queued edit before the editor loads", async () => {
  const { input } = await openBeforeEditorLoads();
  const dataTransfer = { types: ["Files"], files: [new File(["notes"], "notes.txt")] };
  for (const type of ["dragover", "drop"]) {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
      dataTransfer,
    });
    act(() => void input.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  }
  expect(input.value).toBe("Run the tests");
});
