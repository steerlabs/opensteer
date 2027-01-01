// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentMaxBytes } from "@opensteer/core";
import { HostTransportError } from "@opensteer/client/connections";
import {
  HostClientRequestError,
  stageAttachment,
  type FileSearchPlace,
  type HostClient,
} from "@opensteer/client/host";
import { composerDrafts } from "../composer-drafts.js";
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

/** A connection a test moves between ready and recovering. */
function fakeConnection(phase: "ready" | "recovering" = "ready") {
  let state = { phase, readyRevision: phase === "ready" ? 1 : 0 };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    retry: () => undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: Partial<typeof state>) {
      state = { ...state, ...next };
      listeners.forEach((listener) => listener());
    },
  };
}

const scope = "staged-files-test";
let root: Root | null = null;
let files: StagedAttachments;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  discardAllStagedFiles();
  localStorage.clear();
});

function Tray({
  client,
  place,
}: {
  readonly client: HostClient;
  readonly place?: FileSearchPlace;
}) {
  files = useStagedAttachments({
    client,
    scope,
    deploymentId: "deployment",
    ...(place ? { place } : {}),
  });
  return null;
}

/** Opens a draft holding one file the Host already has, as a reload does. */
async function reopen(getAttachment: HostClient["getAttachment"], connection = fakeConnection()) {
  const part = {
    artifactId: "file-1",
    mediaType: "text/plain",
    name: "notes.txt",
    type: "artifact",
  };
  await composerDrafts.update(scope, {
    files: [{ mediaType: "text/plain", name: "notes.txt", part: part as never, sizeBytes: 3 }],
  });
  const client = { connection, getAttachment } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} />));
}

describe("a saved file checked against the Host", () => {
  it("offers another try when the Host could not be reached, then is ready", async () => {
    const getAttachment = vi
      .fn<HostClient["getAttachment"]>()
      .mockRejectedValueOnce(
        new HostClientRequestError({
          code: "internal",
          message: "The Host could not be reached.",
          reason: "transport-unreachable",
          retryable: true,
          status: 500,
        }),
      )
      .mockResolvedValue({
        id: "file-1",
        mediaType: "text/plain",
        name: "notes.txt",
        sizeBytes: 3,
        state: "ready",
      } as never);
    await reopen(getAttachment);
    expect(files.items[0]).toMatchObject({ retryable: true, status: "failed" });

    await act(async () => files.retry(files.items[0]!.localId));

    expect(files.items[0]).toMatchObject({ error: null, status: "ready" });
  });

  it("asks for the file again when the Host no longer has it", async () => {
    await reopen(
      vi
        .fn<HostClient["getAttachment"]>()
        .mockRejectedValue(
          new HostClientRequestError({ code: "not_found", message: "Gone.", status: 404 }),
        ),
    );
    expect(files.items[0]).toMatchObject({ retryable: false, status: "failed" });
  });
});

const notes = {
  id: "file-1",
  mediaType: "text/plain",
  name: "notes.txt",
  sizeBytes: 3,
  state: "ready",
} as never;

it.each(["", "Shared brief"])(
  "keeps another window’s files with its words when both trays opened on %j",
  async (initial) => {
    if (initial) await composerDrafts.update(scope, { text: initial });
    vi.mocked(stageAttachment).mockResolvedValue(notes);
    const client = {
      connection: fakeConnection(),
      discardAttachment: vi.fn().mockResolvedValue(undefined),
    } as unknown as HostClient;
    root = createRoot(document.createElement("div"));
    await act(async () => root?.render(<Tray client={client} />));

    const other = {
      text: "Count the rows in this CSV",
      files: [{ mediaType: "text/csv", name: "records.csv", part: null, sizeBytes: 5 }],
    };
    await composerDrafts.update(scope, other);
    await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
    await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));
    const saved = () => composerDrafts.transaction((drafts) => drafts.read(scope));
    expect(await saved()).toMatchObject(other);

    act(() => files.remove(files.items[0]!.localId));
    expect(await saved()).toMatchObject(other);
  },
);

it("saves files for a second reply after the first draft was sent", async () => {
  vi.mocked(stageAttachment).mockResolvedValue(notes);
  const client = { connection: fakeConnection() } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} />));
  const attach = async () => {
    await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
    await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));
    return composerDrafts.transaction((drafts) => drafts.read(scope));
  };
  const first = await attach();
  expect(first?.files[0]?.name).toBe("notes.txt");
  expect(await composerDrafts.consume(scope, first!.revision!, () => {}, undefined)).toBe(true);
  act(() => files.release([files.items[0]!.localId]));
  await composerDrafts.update(scope, { text: "Second reply" });
  const second = await attach();
  expect(second?.text).toBe("Second reply");
  expect(second?.files[0]?.part).toMatchObject({ name: "notes.txt" });
});

describe("files during an outage", () => {
  it("a saved file waits for the connection instead of failing its check", async () => {
    const connection = fakeConnection("recovering");
    const getAttachment = vi.fn<HostClient["getAttachment"]>().mockResolvedValue(notes);
    await reopen(getAttachment, connection);
    expect(files.items[0]).toMatchObject({ error: null, status: "waiting" });
    expect(getAttachment).not.toHaveBeenCalled();

    await act(async () => connection.set({ phase: "ready", readyRevision: 1 }));

    expect(files.items[0]).toMatchObject({ error: null, status: "ready" });
  });

  it("a file still uploading when its composer goes away is there, uploading, when it comes back", async () => {
    const uploads: { resolve(value: unknown): void }[] = [];
    vi.mocked(stageAttachment).mockImplementation(
      () =>
        new Promise((resolve) => {
          uploads.push({ resolve: resolve as (value: unknown) => void });
        }) as ReturnType<typeof stageAttachment>,
    );
    const client = { connection: fakeConnection() } as unknown as HostClient;
    root = createRoot(document.createElement("div"));
    await act(async () => root?.render(<Tray client={client} />));
    await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
    await vi.waitFor(() => expect(uploads).toHaveLength(1), { timeout: 1_000 });
    // Away (another task, or a same-viewer history reset) and back, the upload still going.
    act(() => root?.unmount());
    root = createRoot(document.createElement("div"));
    await act(async () => root?.render(<Tray client={client} />));
    expect(files.items).toMatchObject([{ name: "notes.txt", status: "uploading" }]);
    await act(async () => uploads[0]!.resolve(notes));
    expect(files.items).toMatchObject([{ name: "notes.txt", status: "ready" }]);
    expect(uploads, "the file was uploaded twice").toHaveLength(1);
  });

  it("a file the outage interrupted uploads by itself once the connection is back", async () => {
    const uploads: { reject(error: unknown): void; resolve(value: unknown): void }[] = [];
    vi.mocked(stageAttachment).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          uploads.push({ reject, resolve: resolve as (value: unknown) => void });
        }) as ReturnType<typeof stageAttachment>,
    );
    const connection = fakeConnection();
    const client = { connection } as unknown as HostClient;
    root = createRoot(document.createElement("div"));
    await act(async () => root?.render(<Tray client={client} />));
    await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
    await vi.waitFor(() => expect(uploads).toHaveLength(1), { timeout: 1_000 });

    await act(async () => {
      connection.set({ phase: "recovering" });
      uploads[0]!.reject(new HostTransportError("unreachable"));
    });
    expect(files.items[0]).toMatchObject({ error: null, status: "waiting" });

    // Picked while still out of reach: it waits rather than starting an upload.
    await act(async () => files.add([new File(["def"], "more.txt", { type: "text/plain" })]));
    expect(files.items[1]).toMatchObject({ status: "waiting" });
    expect(uploads).toHaveLength(1);

    await act(async () => connection.set({ phase: "ready", readyRevision: 2 }));
    await vi.waitFor(() => expect(uploads).toHaveLength(3), { timeout: 1_000 });
    await act(async () => {
      uploads[1]!.resolve(notes);
      uploads[2]!.resolve({ ...(notes as object), id: "file-2", name: "more.txt" });
    });
    expect(files.items.map((item) => item.status)).toEqual(["ready", "ready"]);
  });

  it("a failure just before the outage is published goes again on recovery", async () => {
    const connection = fakeConnection();
    const getAttachment = vi
      .fn<HostClient["getAttachment"]>()
      .mockRejectedValueOnce(new HostTransportError("unreachable"))
      .mockResolvedValue(notes);
    await reopen(getAttachment, connection);
    expect(files.items[0]).toMatchObject({ retryable: true, status: "failed" });

    await act(async () => connection.set({ phase: "recovering" }));
    await act(async () => connection.set({ phase: "ready", readyRevision: 2 }));

    expect(files.items[0]).toMatchObject({ error: null, status: "ready" });
  });
});

it.each(["upload", "saved check"] as const)(
  "restarts a %s that fails after its replacement connection is ready",
  async (operation) => {
    const connection = fakeConnection();
    const held = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    const read = vi
      .fn()
      .mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      })
      .mockResolvedValue(notes);
    if (operation === "saved check") await reopen(read, connection);
    else {
      vi.mocked(stageAttachment).mockImplementation(() => read());
      const client = { connection } as unknown as HostClient;
      root = createRoot(document.createElement("div"));
      await act(async () => root?.render(<Tray client={client} />));
      await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
    }
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 1_000 });
    await started.promise;
    await act(async () => connection.set({ phase: "recovering" }));
    await act(async () => connection.set({ phase: "ready", readyRevision: 2 }));
    expect(read).toHaveBeenCalledOnce();
    await act(async () => held.reject(new HostTransportError("unreachable")));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2), { timeout: 1_000 });
    expect(files.items[0]).toMatchObject({ status: "ready" });
  },
);

describe("a file too large to attach", () => {
  const large = () => {
    const file = new File(["x"], "film.mov", { lastModified: 1, type: "video/quicktime" });
    Object.defineProperty(file, "size", { value: attachmentMaxBytes + 1 });
    return file;
  };
  const show = async (client: HostClient, place?: FileSearchPlace) => {
    root ??= createRoot(document.createElement("div"));
    await act(async () => root!.render(<Tray client={client} {...(place ? { place } : {})} />));
  };

  it.each(["project", "other"])(
    "waits for the new-task computer before checking a saved link against %s",
    async (folder) => {
      const putFile = vi.fn<HostClient["putFile"]>(async ({ sizeBytes }) => ({
        status: "ok",
        path: "Uploads/film.mov",
        received: sizeBytes,
      }));
      const client = { connection: fakeConnection(), putFile } as unknown as HostClient;
      await show(client, { environmentId: "env_1", folder: "project" });
      await act(async () => files.add([large()]));
      await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));
      const saved = await composerDrafts.transaction((store) => store.read(scope));
      const mention = "[film.mov](./Uploads/film.mov)";
      expect(saved?.files[0]?.mention).toBe(mention);
      act(() => root?.unmount());
      root = null;
      discardAllStagedFiles();
      // The session already provides the draft key and deployment. Computers arrive next.
      await show(client);
      expect(files.items[0]).toMatchObject({ status: "checking", error: null });
      expect(files.renew()).toBe(true);
      expect(await composerDrafts.transaction((store) => store.read(scope))).toEqual(saved);
      await show(client, { environmentId: "env_1", folder });
      if (folder === "project") {
        expect(files.items[0]).toMatchObject({ status: "ready", mention });
        expect(await composerDrafts.transaction((store) => store.read(scope))).toEqual(saved);
      } else {
        expect(files.items[0]).toMatchObject({ status: "failed", mention: null });
      }
      expect(putFile).toHaveBeenCalledOnce();
    },
  );

  it("restores a relative link only in the folder that received the file", async () => {
    const putFile = vi.fn<HostClient["putFile"]>(async ({ sizeBytes }) => ({
      status: "ok",
      path: "Uploads/film.mov",
      received: sizeBytes,
    }));
    const client = { connection: fakeConnection(), putFile } as unknown as HostClient;
    const reload = async (place?: FileSearchPlace) => {
      act(() => root?.unmount());
      root = null;
      discardAllStagedFiles();
      await show(client, place);
    };
    await show(client, { environmentId: "env_1", folder: "project" });
    await act(async () => files.add([large()]));
    await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));
    const saved = await composerDrafts.transaction((store) => store.read(scope));
    const mention = "[film.mov](./Uploads/film.mov)";
    expect(saved?.files[0]?.mention).toBe(mention);

    await reload({ folder: "project", environmentId: "env_1" });
    expect(files.items[0]).toMatchObject({ mention, status: "ready" });
    for (const place of [
      { environmentId: "env_1", folder: "other" },
      { environmentId: "env_2", folder: "project" },
      { threadId: "thread-1" },
    ]) {
      await reload(place);
      expect(files.items[0]).toMatchObject({
        error: "This file didn't finish. Remove it and add it again.",
        mention: null,
        retryable: false,
        status: "failed",
      });
    }
    expect(putFile).toHaveBeenCalledOnce();
  });

  it("keeps the words and asks for a file whose saved link has no folder", async () => {
    await composerDrafts.update(scope, {
      text: "Review the video",
      files: [
        {
          mediaType: "video/quicktime",
          name: "film.mov",
          mention: "[film.mov](./Uploads/film.mov)",
          part: null,
          sizeBytes: attachmentMaxBytes + 1,
        },
      ],
    });
    const client = { connection: fakeConnection() } as unknown as HostClient;
    await show(client, { environmentId: "env_1" });
    expect(files.items[0]).toMatchObject({ name: "film.mov", mention: null, status: "failed" });
    expect(composerDrafts.read(scope)?.text).toBe("Review the video");
  });

  it("keeps another window's file when the same relative link names a different task", async () => {
    const putFile = vi.fn<HostClient["putFile"]>(async ({ sizeBytes }) => ({
      status: "ok",
      path: "Uploads/film.mov",
      received: sizeBytes,
    }));
    const client = { connection: fakeConnection(), putFile } as unknown as HostClient;
    const save = async (threadId: string) => {
      await show(client, { threadId });
      await act(async () => files.add([large()]));
      await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));
      return composerDrafts.transaction((store) => store.read(scope));
    };
    const other = await save("thread-1");
    act(() => root?.unmount());
    root = null;
    discardAllStagedFiles();
    await composerDrafts.clear(scope);
    await save("thread-2");
    await composerDrafts.update(scope, { files: other!.files });
    act(() => files.remove(files.items[0]!.localId));
    const saved = await composerDrafts.transaction((store) => store.read(scope));
    expect(saved?.files).toEqual(other!.files);
  });

  it("goes to the task's folder in pieces, goes on after a break and is named in the message", async () => {
    const connection = fakeConnection();
    const there = new Map<string, number>();
    const pieces: [string, number][] = [];
    let asleep = 1;
    let lost = 1;
    const putFile = vi.fn<HostClient["putFile"]>(async ({ offset, sizeBytes, uploadId }) => {
      pieces.push([uploadId, offset]);
      // The first question's answer is lost while the computer wakes: it is asked again.
      if (asleep-- > 0) throw new HostTransportError("timed-out");
      if (offset > 0 && lost-- > 0) throw new HostTransportError("unreachable");
      // The test's file has no bytes of its own: a piece is as long as it may be.
      const end = offset === 0 && !there.has(uploadId) ? 0 : offset + 8 * 1_024 * 1_024;
      there.set(uploadId, Math.max(there.get(uploadId) ?? 0, Math.min(sizeBytes, end)));
      const received = there.get(uploadId)!;
      return { status: "ok", path: received === sizeBytes ? "Uploads/film.mov" : null, received };
    });
    const client = { connection, putFile } as unknown as HostClient;
    await show(client, { environmentId: "env_1" });
    await act(async () => files.add([large()]));
    await act(async () => {
      await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"), { timeout: 5_000 });
    });
    expect(files.items[0]).toMatchObject({
      mention: "[film.mov](./Uploads/film.mov)",
      part: null,
      status: "ready",
    });
    // The second piece was lost and went again; nothing went twice that had arrived.
    const piece = 8 * 1_024 * 1_024;
    expect(pieces.map(([, offset]) => offset)).toEqual([
      0,
      0,
      0,
      piece,
      piece,
      2 * piece,
      3 * piece,
    ]);
    const [first] = pieces;
    // Another folder, before the task is started: the file goes there too, as another upload.
    await show(client, { environmentId: "env_1", folder: "project" });
    await act(async () => {
      await vi.waitFor(() => expect(pieces.at(-1)![0]).not.toBe(first![0]));
    });
  });

  it("is refused where there is no folder for it, and says why the computer did not take it", async () => {
    const connection = fakeConnection();
    const putFile = vi.fn<HostClient["putFile"]>(async () => ({ status: "disk-full" }));
    const client = { connection, putFile } as unknown as HostClient;
    await show(client);
    await act(async () => files.add([large()]));
    expect(files.items).toHaveLength(0);
    expect(files.notice).toContain("is larger than");
    await show(client, { environmentId: "env_1" });
    await act(async () => files.add([large()]));
    await act(async () => {
      await vi.waitFor(() => expect(files.items[0]?.status).toBe("failed"));
    });
    expect(files.items[0]).toMatchObject({
      error: expect.stringContaining("no room"),
      retryable: true,
    });
  });
});

const unsupportedImage = "This image type (image/gif) is not supported. Use PNG, JPEG, or WebP.";

it.each([
  {
    failure: new HostClientRequestError({
      code: "conflict",
      message: unsupportedImage,
      status: 409,
    }),
    expected: unsupportedImage,
  },
  {
    failure: new HostClientRequestError({
      code: "bad_request",
      reason: "invalid-request",
      message: "Request is invalid: mediaType",
      status: 400,
    }),
    expected: "Couldn’t upload this file.",
  },
  { failure: new Error("Failed to read blob"), expected: "Couldn’t upload this file." },
])("shows only the upload guidance for $failure.message", async ({ failure, expected }) => {
  vi.mocked(stageAttachment).mockRejectedValueOnce(failure);
  const client = { connection: fakeConnection() } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} />));
  await act(async () => files.add([new File(["gif"], "photo.gif", { type: "image/gif" })]));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("failed"));
  expect(files.items[0]?.error).toBe(expected);
});

it("identifies the full main computer and lets the same attachment try again", async () => {
  vi.mocked(stageAttachment)
    .mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        reason: "disk-full",
        message: "Storage full",
        status: 409,
      }),
    )
    .mockResolvedValueOnce(notes);
  const client = { connection: fakeConnection() } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} />));
  await act(async () => files.add([new File(["abc"], "notes.txt", { type: "text/plain" })]));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("failed"));
  expect(files.items[0]).toMatchObject({
    error: "Free up space on your main computer, then try again.",
    retryable: true,
  });
  await act(async () => files.retry(files.items[0]!.localId));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("ready"));
});

it("tells the person how to attach a photo that cannot be converted from HEIC", async () => {
  const client = { connection: fakeConnection() } as unknown as HostClient;
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Tray client={client} />));
  await act(async () => files.add([new File(["broken"], "IMG_02.HEIC", { type: "image/heic" })]));
  await vi.waitFor(() => expect(files.items[0]?.status).toBe("failed"));
  expect(files.items[0]).toMatchObject({
    error: expect.stringContaining("Export it as JPEG"),
    retryable: false,
  });
});
