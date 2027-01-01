// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createId } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { controlledClientSession } from "@opensteer/client/test-support";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { discardAllStagedFiles } from "./attachments/use-staged-attachments.js";
import { Composer, type ComposerSubmission } from "./composer.js";
import { composerField, rewrite, textareaView } from "./composer-editor.test-support.js";
import { loadTheRest } from "./later.js";
import type { ComposerContext, ContextChip } from "./workspace/composer-context.js";

beforeAll(loadTheRest);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const waits = "Sends as soon as it can.";
const session = controlledClientSession();
const home = new MockHostClient({ latencyMs: 0 });
const send = vi.fn(async (_body: string, _submission: ComposerSubmission) => undefined);
let node: HTMLElement;
let root: Root;
beforeEach(() => {
  send.mockClear();
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  discardAllStagedFiles();
  localStorage.clear();
  document.body.replaceChildren();
});

const render = (props: Partial<ComponentProps<typeof Composer>> = {}) =>
  act(async () =>
    root.render(
      <Composer connection={session.connection} onSend={send} placeholder="Ask…" {...props} />,
    ),
  );
const reading = { disabled: true, gettingReady: true };
const write = (text: string) => act(async () => rewrite(composerField(node), text));
const words = () => textareaView(composerField(node)).value;
const enter = () =>
  act(async () => {
    composerField(node).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
    );
  });

const part = (name: string) =>
  ({
    type: "browser-page",
    documentId: `document-${name}`,
    sessionId: "session",
    tabId: `tab-${name}`,
    title: name,
    url: `https://${name}.example.test/`,
  }) as unknown as ContextChip["part"];
/** The places a message carries: each one read, or still being read (null). */
function placed(places: Record<string, ContextChip["part"]>, error: string | null = null) {
  const chips = Object.entries(places).map(([key, held]): ContextChip => ({
    auto: false,
    computer: null,
    destination: null,
    gone: false,
    icon: { kind: "site", ref: null, tabId: `tab-${key}`, url: null },
    key,
    part: held,
    pending: held === null,
    site: null,
    thumbnail: null,
    title: key,
  }));
  const context: ComposerContext = {
    add: vi.fn(),
    chips,
    error,
    following: false,
    freeze: vi.fn(),
    parts: () => chips.flatMap((chip) => (chip.part ? [chip.part] : [])),
    pending: chips.some((chip) => chip.pending),
    places: [],
    prepend: vi.fn(),
    remove: vi.fn(),
    reset: vi.fn(),
    restore: vi.fn(),
  };
  return { placeContext: { context, hostClient: home } };
}

/** A file whose upload ends when the test says so. */
function uploading(connection = session.connection) {
  const id = createId("attachment");
  const details = {
    id,
    mediaType: "text/plain",
    messageId: null,
    name: "notes.txt",
    sizeBytes: 3,
  };
  const upload = Promise.withResolvers<object>();
  const client = {
    connection,
    createAttachment: vi.fn(async () => ({ ...details, state: "uploading" })),
    uploadAttachment: vi.fn(() => upload.promise),
  } as unknown as HostClient;
  return {
    id,
    attachments: { client, deploymentId: "deployment", scope: `press-${id}` },
    choose: () =>
      act(async () => {
        const input = node.querySelector<HTMLInputElement>('input[type="file"]')!;
        const files = [new File(["abc"], "notes.txt", { type: "text/plain" })];
        Object.defineProperty(input, "files", { configurable: true, value: files });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }),
    end: () => act(async () => upload.resolve({ ...details, state: "ready" })),
    fail: () => act(async () => upload.reject(new Error("refused"))),
  };
}

it("sends a place that was still being read with the words, once it is read", async () => {
  const [mail, notes] = [part("mail"), part("notes")];
  await render(placed({ mail, notes: null }));
  await write("Compare these");
  await enter();
  expect(node.textContent).toContain(waits);
  expect(send).not.toHaveBeenCalled();
  await render(placed({ mail, notes }));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "Compare these",
    expect.objectContaining({ places: [mail, notes] }),
  );
});

it("sends nothing when one of its places cannot be read, and says so", async () => {
  await render(placed({ mail: null, notes: null }));
  await write("Compare these");
  await enter();
  await render(placed({ notes: null }, "Couldn’t add this. Try again."));
  await render(placed({ notes: part("notes") }, "Couldn’t add this. Try again."));
  expect(send).not.toHaveBeenCalled();
  expect(words()).toBe("Compare these");
  expect(node.textContent).toContain("Not sent: something attached couldn’t be added.");
  expect(node.textContent).not.toContain(waits);
  // What is left goes when the person sends that.
  await enter();
  expect(send).toHaveBeenCalledOnce();
  expect(node.textContent).not.toContain("Not sent");
});

it("describes an offline upload without promising to send an unsubmitted draft", async () => {
  const offline = controlledClientSession();
  const file = uploading(offline.connection);
  await render({ connection: offline.connection, attachments: file.attachments });
  await write("Read this");
  await act(async () => offline.change({ phase: "recovering", network: "offline", epoch: 2 }));
  await file.choose();
  const button = node.querySelector<HTMLButtonElement>(".composer__send")!;
  expect(button.disabled).toBe(true);
  const description = document.getElementById(button.getAttribute("aria-describedby")!);
  expect(description?.textContent).toBe("Waiting for a connection to upload your files.");
  expect(button.title).toBe(description?.textContent);
  await act(async () => button.click());
  await act(async () =>
    offline.change({ phase: "ready", network: "online", epoch: 3, readyRevision: 2 }),
  );
  await file.end();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(send).not.toHaveBeenCalled();
  await act(async () => button.click());
  expect(send).toHaveBeenCalledOnce();
});

it("waits for the AI and the file, whichever comes last", async () => {
  const file = uploading();
  await render({ attachments: file.attachments });
  await file.choose();
  await render({ ...reading, attachments: file.attachments });
  await write("Read this");
  await enter();
  await render({ attachments: file.attachments });
  expect(send).not.toHaveBeenCalled();
  expect(node.textContent).toContain(waits);
  await file.end();
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]).toMatchObject([
    "Read this",
    { attachments: [{ artifactId: file.id }] },
  ]);
});

it("sends nothing when its file does not upload, and says so", async () => {
  const file = uploading();
  await render({ attachments: file.attachments });
  await file.choose();
  await write("Read this");
  await enter();
  expect(node.textContent).toContain(waits);
  await file.fail();
  await vi.waitFor(() => expect(node.textContent).toContain("Not sent: a file didn’t upload."));
  expect(send).not.toHaveBeenCalled();
  expect(words()).toBe("Read this");
});

it("keeps a press on a place or a file without words", async () => {
  const mail = part("mail");
  await render({ ...reading, ...placed({ mail: null }) });
  await enter();
  expect(node.textContent).toContain(waits);
  await render({ ...reading, ...placed({ mail }) });
  expect(send).not.toHaveBeenCalled();
  await render(placed({ mail }));
  expect(send).toHaveBeenCalledExactlyOnceWith("", expect.objectContaining({ places: [mail] }));

  send.mockClear();
  const file = uploading();
  await render({ attachments: file.attachments });
  await file.choose();
  await enter();
  expect(node.textContent).toContain(waits);
  await file.end();
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![1].attachments).toMatchObject([{ artifactId: file.id }]);
});

it("sends nothing when something else was put in the box after the press", async () => {
  const mail = part("mail");
  await render({ ...reading, ...placed({ mail }) });
  await write("About this");
  await enter();
  await render({ ...reading, ...placed({ mail, notes: part("notes") }) });
  await render(placed({ mail, notes: part("notes") }));
  expect(send).not.toHaveBeenCalled();
  expect(node.textContent).toContain("Not sent: the message changed.");
});
