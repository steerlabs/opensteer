// @vitest-environment happy-dom
import { HostClientRequestError, stageAttachment, type HostClient } from "@opensteer/client/host";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { createThreadDraftStore } from "../client/thread-drafts.js";
import type { PickedAttachmentSource } from "../platform/attachment-draft-files.js";
import * as platform from "../../test-support/answer-file-platform.js";
import { useDraftAttachments, type DraftAttachments } from "./draft-attachments.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (error: unknown, fallback: string) =>
    error instanceof Error && error.message ? error.message : fallback,
}));
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  stageAttachment: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
beforeEach(() => {
  vi.clearAllMocks();
});

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const userId = "usr_0192f4a1-aaaa-4000-8000-00000000000a";
const threadId = "thr_0192f4a1-2222-4000-8000-000000000002";

function fakeConnection() {
  let state = { phase: "ready", readyRevision: 1 };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    retry: () => undefined,
    set(next: Partial<typeof state>) {
      state = { ...state, ...next };
      listeners.forEach((listener) => listener());
    },
  };
}

async function mountStrip(connection: ReturnType<typeof fakeConnection>, attached = true) {
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-11-14T12:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await drafts.load();
  const client = { connection } as unknown as HostClient;
  const strip: { current: DraftAttachments | null } = { current: null };
  function Harness({ connected }: { connected: boolean }) {
    strip.current = useDraftAttachments({
      client: connected ? client : null,
      draftKey: threadId,
      drafts,
      files: { deploymentId, threadId, userId },
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = (connected: boolean) =>
    act(async () => root.render(<Harness connected={connected} />));
  await render(attached);
  return { drafts, root, strip, render };
}

function controlledUploads() {
  const uploads: { reject(error: unknown): void; resolve(value: unknown): void }[] = [];
  vi.mocked(stageAttachment).mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        uploads.push({ reject, resolve: resolve as (value: unknown) => void });
      }) as ReturnType<typeof stageAttachment>,
  );
  return uploads;
}

const copied = (name: string): PickedAttachmentSource => ({
  file: {} as never,
  localUri: `file:///private/${name}`,
  mediaType: "image/jpeg",
  name,
  sizeBytes: 1_024,
});

it("keeps a rejected photo's error and non-retryable state when another photo joins the draft", async () => {
  const uploads = controlledUploads();
  const { drafts, root, strip } = await mountStrip(fakeConnection());
  try {
    const secondCopy = Promise.withResolvers<PickedAttachmentSource>();
    platform.choosePhotos.mockResolvedValueOnce([
      platform.chosenFile("a.gif", "image/gif"),
      platform.chosenFile("b.jpg", "image/jpeg"),
    ]);
    platform.importAttachment
      .mockResolvedValueOnce({ ...copied("a.gif"), mediaType: "image/gif" })
      .mockReturnValueOnce(secondCopy.promise);

    let picked: Promise<void> | undefined;
    await act(async () => {
      picked = strip.current!.pick("photos");
    });
    expect(uploads).toHaveLength(1);

    await act(async () => {
      uploads[0]!.reject(
        new HostClientRequestError({
          code: "conflict",
          message: "This image type (image/gif) is not supported. Use PNG, JPEG, or WebP.",
          status: 409,
        }),
      );
    });
    await act(async () => {
      await drafts.flush();
    });
    expect(strip.current!.items[0]).toMatchObject({
      error: "This file could not be uploaded.",
      name: "a.gif",
      retryable: false,
      status: "error",
    });

    await act(async () => {
      secondCopy.resolve(copied("b.jpg"));
      await picked;
    });
    expect(strip.current!.items[0]).toMatchObject({
      error: "This file could not be uploaded.",
      name: "a.gif",
      retryable: false,
      status: "error",
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps a photo retryable and says where to free space when the Home disk fills", async () => {
  const uploads = controlledUploads();
  const { root, strip } = await mountStrip(fakeConnection());
  try {
    platform.choosePhotos.mockResolvedValueOnce([platform.chosenFile("a.jpg", "image/jpeg")]);
    platform.importAttachment.mockResolvedValueOnce(copied("a.jpg"));
    await act(async () => {
      await strip.current!.pick("photos");
    });
    await act(async () => {
      uploads[0]!.reject(
        new HostClientRequestError({
          code: "conflict",
          reason: "disk-full",
          message: "Storage full",
          status: 409,
        }),
      );
    });
    expect(strip.current!.items[0]).toMatchObject({
      error: expect.stringContaining("space"),
      retryable: true,
      status: "error",
    });
  } finally {
    await act(async () => root.unmount());
  }
});
