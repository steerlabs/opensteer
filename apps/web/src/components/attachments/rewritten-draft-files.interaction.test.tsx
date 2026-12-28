// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { stageAttachment, type HostClient } from "@opensteer/client/host";
import { clientLoginId, createId } from "@opensteer/core";
import { restoreComposerDraft } from "../../host/message-outbox.js";
import { composerDraftKey, composerDrafts } from "../composer-drafts.js";
import {
  discardAllStagedFiles,
  useStagedAttachments,
  type StagedAttachments,
} from "./use-staged-attachments.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@opensteer/client/host", async (original) => ({
  ...(await original<typeof import("@opensteer/client/host")>()),
  stageAttachment: vi.fn(),
}));

const connection = {
  getSnapshot: () => ({ phase: "ready", readyRevision: 1 }),
  retry: () => undefined,
  subscribe: () => () => undefined,
};
const attachment = (id: string, name: string) =>
  ({ id, mediaType: "text/plain", name, sizeBytes: 3, state: "ready" }) as never;

let root: Root | null = null;
let files: StagedAttachments;
let close: (() => void) | null = null;

afterEach(() => {
  close?.();
  close = null;
  act(() => root?.unmount());
  root = null;
  discardAllStagedFiles();
  localStorage.clear();
});

function Tray({ client, scope }: { readonly client: HostClient; readonly scope: string }) {
  files = useStagedAttachments({ client, scope, deploymentId: "deployment" });
  return null;
}

it("saves a file added after a saved draft's words were cleared and written anew", async () => {
  const scope = "rewritten-draft-files";
  vi.mocked(stageAttachment).mockResolvedValue(attachment("file-1", "notes.txt"));
  await composerDrafts.update(scope, { text: "First words" });
  const client = {
    connection,
    discardAttachment: vi.fn().mockResolvedValue(undefined),
  } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} scope={scope} />));

  await composerDrafts.update(scope, { text: "" });
  await composerDrafts.update(scope, { text: "Second words" });
  await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));

  const saved = await composerDrafts.transaction((drafts) => drafts.read(scope));
  expect(saved?.text).toBe("Second words");
  expect(saved?.files.map(({ name }) => name)).toEqual(["notes.txt"]);

  // Removing that file, clearing the words, and attaching another file with no words also saves.
  vi.mocked(stageAttachment).mockResolvedValue(attachment("file-2", "second.txt"));
  act(() => files.remove(files.items[0]!.localId));
  await composerDrafts.update(scope, { text: "" });
  await act(async () => files.add([new File(["def"], "second.txt", { type: "text/plain" })]));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));

  const afterClear = await composerDrafts.transaction((drafts) => drafts.read(scope));
  expect(afterClear?.files.map(({ name }) => name)).toEqual(["second.txt"]);
});

it("does not save a file into another window's rewritten draft", async () => {
  const scope = "rewritten-draft-other-window";
  vi.mocked(stageAttachment).mockResolvedValue(attachment("file-1", "notes.txt"));
  await composerDrafts.update(scope, { text: "Shared words" });
  const client = { connection } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} scope={scope} />));
  close = composerDrafts.open(scope);

  // Another window rewrote the draft directly in storage without adding files.
  const other = {
    editId: "other-edit",
    files: [],
    quote: null,
    revision: "other-revision",
    text: "Another window's words",
    updatedAt: Date.now(),
  };
  localStorage.setItem(scope, JSON.stringify(other));

  await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));

  const saved = await composerDrafts.transaction((drafts) => drafts.read(scope));
  expect(saved?.text).toBe("Another window's words");
  expect(saved?.files).toEqual([]);
});

it("saves file removals and additions after an earlier message with a file comes back to the draft", async () => {
  const threadId = createId("thread");
  const scope = composerDraftKey(
    { deploymentId: "deployment", userId: "viewer" },
    { kind: "thread", threadId },
  );
  const waiting = {
    localId: "earlier",
    command: {
      content: [
        { text: "Earlier words", type: "text" as const },
        {
          artifactId: "file-earlier",
          mediaType: "text/plain",
          name: "earlier.txt",
          sizeBytes: 3,
          type: "artifact" as const,
        },
      ],
      delivery: "queue" as const,
      idempotencyKey: "earlier",
      threadId,
      type: "thread.sendMessage" as const,
    },
    createdAt: "2026-12-01T12:00:00.000Z",
    order: 1,
    attempted: false,
    phase: "waiting" as const,
  };
  vi.mocked(stageAttachment).mockResolvedValueOnce(attachment("file-newer", "newer.txt"));
  const client = {
    connection,
    discardAttachment: vi.fn().mockResolvedValue(undefined),
    getAttachment: vi.fn().mockResolvedValue(attachment("file-earlier", "earlier.txt")),
  } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} scope={scope} />));
  close = composerDrafts.open(scope, (returned) => files.restore(returned.files ?? []));
  const saved = () =>
    composerDrafts.transaction((drafts) => drafts.read(scope)?.files.map(({ name }) => name));

  await composerDrafts.update(scope, { text: "Newer words" });
  await act(async () => files.add([new File(["abc"], "newer.txt", { type: "text/plain" })]));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));
  expect(await saved()).toEqual(["newer.txt"]);

  await act(async () => {
    await composerDrafts.transaction((drafts) =>
      restoreComposerDraft(
        drafts,
        {
          authorityKey: "host",
          deploymentId: "deployment",
          viewerId: "viewer",
          loginId: clientLoginId("login"),
        },
        waiting,
        undefined,
      ),
    );
  });
  await vi.waitFor(() =>
    expect(files.items.map(({ name, status }) => [name, status])).toEqual([
      ["earlier.txt", "ready"],
      ["newer.txt", "ready"],
    ]),
  );
  expect(await saved()).toEqual(["earlier.txt", "newer.txt"]);

  act(() => files.remove(files.items[1]!.localId));
  expect(files.items.map(({ name }) => name)).toEqual(["earlier.txt"]);
  expect(await saved()).toEqual(["earlier.txt"]);

  vi.mocked(stageAttachment).mockResolvedValueOnce(attachment("file-third", "third.txt"));
  await act(async () => files.add([new File(["ghi"], "third.txt", { type: "text/plain" })]));
  await vi.waitFor(() => expect(files.items[1]?.status).toBe("ready"));
  expect(await saved()).toEqual(["earlier.txt", "third.txt"]);
});
