import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createId, OpensteerError } from "@opensteer/core";
import {
  filePieceMaxBytes,
  transcriptFileContentMaxBytes,
  type TranscriptFileContentInput,
} from "@opensteer/protocol";
import type {
  FileSource,
  TranscriptFileOpen,
  TranscriptFileOpenInput,
  TranscriptFileContent,
} from "@opensteer/protocol";
import { AssetUrlStore } from "./asset-urls.js";
import { HostClientRequestError } from "./client.js";
import { sleepingFileComputer, TranscriptFileController } from "./transcript-files.js";

const controllers: TranscriptFileController[] = [];
afterEach(() => {
  for (const controller of controllers) controller.dispose();
  controllers.length = 0;
});
it("brings a large file in pieces, and asks again for one the line lost", async () => {
  vi.useFakeTimers();
  try {
    const size = transcriptFileContentMaxBytes + 5;
    const { controller, readFile } = setup();
    let lost = 1;
    readFile.mockImplementation(async ({ range }: TranscriptFileContentInput) => {
      if (range!.offset === filePieceMaxBytes && lost-- > 0) throw unreachable();
      const bytes = new Uint8Array(range!.length).fill(range!.offset / filePieceMaxBytes);
      return { bytes, metadata: { ...pieceMetadata, sizeBytes: range!.length } };
    });
    const shares: number[] = [];
    const file = { resource: { kind: "home", key: "k", revision: "1" }, sizeBytes: size } as const;
    const whole = controller.whole(null, file, (share) => shares.push(share));
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await whole;
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.bytes.size).toBe(size);
    const last = new Uint8Array(await result.bytes.slice(-5).arrayBuffer());
    expect([...last]).toEqual([4, 4, 4, 4, 4]);
    expect(readFile).toHaveBeenCalledTimes(6);
    expect(shares.at(-1)).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
const pieceMetadata = {
  contentType: "application/octet-stream",
  etag: "revision",
  modifiedAt: null,
  truncated: false,
} as const;
const source: FileSource = { kind: "path", path: "/home/report.txt" };
function text(text = "Report", revision = "1"): TranscriptFileOpen {
  return {
    status: "ok",
    name: "report.txt",
    sizeBytes: text.length,
    mediaType: "text/plain",
    resource: { kind: "home", key: "opaque", revision },
    preview: { kind: "text", text, truncated: false },
  };
}
/** What the client throws when no answer arrived. */
function unreachable() {
  return new HostClientRequestError({
    code: "internal",
    message: "The Host could not be reached.",
    reason: "transport-unreachable",
    retryable: true,
    status: 500,
  });
}
function setup() {
  const openFile = vi.fn(
    async (_input: TranscriptFileOpenInput, _signal?: AbortSignal): Promise<TranscriptFileOpen> =>
      text(),
  );
  const readFile = vi.fn(
    async (_input: TranscriptFileContentInput): Promise<TranscriptFileContent> => ({
      bytes: new Uint8Array([1, 2, 3]),
      metadata: {
        contentType: "application/octet-stream",
        etag: "revision",
        modifiedAt: null,
        sizeBytes: 3,
        truncated: false,
      },
    }),
  );
  const owner = new AbortController();
  const controller = new TranscriptFileController({
    rpc: { openFile, readFile },
    ownerSignal: owner.signal,
  });
  controllers.push(controller);
  return { controller, openFile, readFile, owner };
}
it("coalesces identical opens, retains nullable context, and separates source kind/thread identity", async () => {
  const { controller, openFile } = setup();
  const deferred = Promise.withResolvers<TranscriptFileOpen>();
  openFile.mockReturnValueOnce(deferred.promise);
  const first = controller.open(null, source),
    second = controller.open(null, source);
  await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(1), { timeout: 1000 });
  deferred.resolve(text());
  expect(await first).toEqual(await second);
  expect(openFile.mock.calls[0]![0]).toEqual({ threadId: null, source });
  await controller.open(createId("thread"), source);
  await controller.open(null, { kind: "attachment", attachmentId: createId("attachment") });
  expect(openFile).toHaveBeenCalledTimes(3);
});
it("distinguishes unreachable cached content, infrastructure failure, authoritative absence and sign-in", async () => {
  const { controller, openFile } = setup();
  await controller.open(null, source);
  openFile.mockRejectedValueOnce(unreachable());
  expect(await controller.open(null, source)).toMatchObject({
    status: "unreachable",
    cached: { preview: { text: "Report" } },
  });
  openFile.mockRejectedValueOnce(new OpensteerError({ code: "internal", message: "Failed" }));
  expect(await controller.open(null, source)).toEqual({ status: "failed" });
  openFile.mockRejectedValueOnce(
    new HostClientRequestError({ code: "forbidden", status: 403, message: "Unavailable" }),
  );
  expect(await controller.open(null, source)).toEqual({ status: "unavailable" });
  openFile.mockRejectedValueOnce(new OpensteerError({ code: "unauthorized", message: "Sign in" }));
  await expect(controller.open(null, source)).rejects.toMatchObject({ code: "unauthorized" });
});
/** What the client throws when it stops waiting for one request. */
function timedOut() {
  return new HostClientRequestError({
    code: "timeout",
    message: "The Host did not answer in time.",
    reason: "transport-timed-out",
    retryable: true,
    status: 504,
  });
}
it("asks again while the file's computer wakes, and only then", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  let sleeping: string | null = "Ubuntu";
  let wokenAt = 60_000;
  const began = Date.now();
  /** The Home holds the request while the computer wakes; the app gives up on it after 45 s. */
  const held = async <T>(answer: T) => {
    const left = began + wokenAt - Date.now();
    await vi.advanceTimersByTimeAsync(Math.max(0, Math.min(45_000, left)));
    if (left > 45_000) throw timedOut();
    sleeping = null;
    return answer;
  };
  const openFile = vi.fn(() => held(text()));
  const bytes = new Uint8Array([1]);
  const metadata = {
    contentType: "text/plain",
    etag: "1",
    modifiedAt: null,
    sizeBytes: 1,
    truncated: false as const,
  };
  const readFile = vi.fn(() => held({ bytes, metadata }));
  const controller = new TranscriptFileController({
    rpc: { openFile, readFile },
    sleepingComputer: () => sleeping,
  });
  controllers.push(controller);
  expect(await controller.open(null, source)).toMatchObject({ status: "ok" });
  expect(openFile).toHaveBeenCalledTimes(2);

  // Its bytes as well, once it sleeps again.
  sleeping = "Ubuntu";
  wokenAt = Date.now() - began + 60_000;
  const resource = { kind: "home" as const, key: "opaque", revision: "1" };
  expect(await controller.download(null, resource)).toMatchObject({ status: "ok" });
  expect(readFile).toHaveBeenCalledTimes(2);

  // One that never comes ends with the Home's own wait for it.
  sleeping = "Ubuntu";
  wokenAt = Number.POSITIVE_INFINITY;
  openFile.mockClear();
  expect(await controller.open(createId("thread"), source)).toMatchObject({
    status: "unreachable",
  });
  expect(openFile).toHaveBeenCalledTimes(4);

  // With the computer awake a request without an answer is a dead path, said at once.
  sleeping = null;
  openFile.mockClear();
  expect(await controller.open(createId("thread"), source)).toMatchObject({
    status: "unreachable",
  });
  expect(openFile).toHaveBeenCalledTimes(1);

  // Asleep, a Home that cannot be reached at all is said at once too.
  sleeping = "Ubuntu";
  openFile.mockClear();
  openFile.mockRejectedValueOnce(unreachable());
  expect(await controller.open(createId("thread"), source)).toMatchObject({
    status: "unreachable",
  });
  expect(openFile).toHaveBeenCalledTimes(1);
});
it("says that the computer of a task wakes only while it sleeps", () => {
  const environment = (overrides: object) =>
    ({ id: "linux", name: "Ubuntu", connected: false, ...overrides }) as never;
  const named = (overrides: object, threadId: string | null = "one") =>
    sleepingFileComputer(
      {
        environments: [environment(overrides)],
        threads: [{ id: "one", environmentId: "linux" } as never],
      },
      threadId,
    );
  const can = { executeTasks: true, wakeWorkspace: true };
  expect(named({ can })).toBe("Waking Ubuntu.");
  expect(named({ can, startsAnew: true })).toBe(
    "Ubuntu starts anew this time. Programs that were open have closed.",
  );
  expect(named({ can, connected: true })).toBeNull();
  expect(named({ can: { executeTasks: true } })).toBeNull();
  expect(named({ can }, "another")).toBeNull();
  expect(named({ can }, null)).toBeNull();
});
it("cancels one view without cancelling a shared read, and the last view discards late bytes", async () => {
  const { controller, openFile } = setup();
  const deferred = Promise.withResolvers<TranscriptFileOpen>();
  openFile.mockReturnValueOnce(deferred.promise);
  const one = new AbortController(),
    two = new AbortController();
  const first = controller.open(null, source, one.signal),
    second = controller.open(null, source, two.signal);
  const rejectedFirst = expect(first).rejects.toMatchObject({ name: "AbortError" });
  const rejectedSecond = expect(second).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(1), { timeout: 1000 });
  one.abort();
  await rejectedFirst;
  expect(openFile.mock.calls[0]![1]?.aborted).toBe(false);
  two.abort();
  await rejectedSecond;
  expect(openFile.mock.calls[0]![1]?.aborted).toBe(true);
  deferred.resolve(text("Should never be cached"));
  await Promise.resolve();
  openFile.mockRejectedValueOnce(unreachable());
  expect(await controller.open(null, source)).toEqual({ status: "unreachable", cached: null });
});
it("clears text and cancels pending operations on owner invalidation and disposal", async () => {
  const { controller, openFile, owner } = setup();
  await controller.open(null, source);
  const deferred = Promise.withResolvers<TranscriptFileOpen>();
  openFile.mockReturnValueOnce(deferred.promise);
  const pending = controller.open(null, source);
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(2), { timeout: 1000 });
  owner.abort();
  await rejected;
  deferred.resolve(text("Old owner"));
  await expect(controller.open(null, source)).rejects.toMatchObject({ name: "AbortError" });
});
it("bounds UTF-8 cached text to 4 MiB and evicts the least recently used preview", async () => {
  const { controller, openFile } = setup();
  const halfMiB = "é".repeat(256 * 1024);
  openFile.mockImplementation(async () => text(halfMiB));
  for (let i = 0; i < 8; i++) await controller.open(null, { kind: "path", path: `/${i}` });
  openFile.mockRejectedValueOnce(unreachable());
  expect((await controller.open(null, { kind: "path", path: "/0" })).status).toBe("unreachable");
  await controller.open(null, { kind: "path", path: "/8" });
  openFile.mockRejectedValueOnce(unreachable());
  expect(await controller.open(null, { kind: "path", path: "/1" })).toEqual({
    status: "unreachable",
    cached: null,
  });
  openFile.mockRejectedValueOnce(unreachable());
  expect(await controller.open(null, { kind: "path", path: "/0" })).toMatchObject({
    status: "unreachable",
    cached: { status: "ok" },
  });
  controller.reset();
  openFile.mockRejectedValueOnce(unreachable());
  expect(await controller.open(null, { kind: "path", path: "/0" })).toEqual({
    status: "unreachable",
    cached: null,
  });
});
it("downloads schema-checked bytes on demand and coalesces identical resource revisions", async () => {
  const { controller, openFile, readFile } = setup();
  const resource = {
    kind: "output-image" as const,
    imageId: "transcript-image-1",
    revision: "revision",
  };
  const threadId = createId("thread");
  const [first, second] = await Promise.all([
    controller.download(threadId, resource),
    controller.download(threadId, resource),
  ]);
  expect(first).toMatchObject({ status: "ok", bytes: new Uint8Array([1, 2, 3]) });
  expect(first).toBe(second);
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(openFile).not.toHaveBeenCalled();
  readFile.mockRejectedValueOnce(new OpensteerError({ code: "not_found", message: "Missing" }));
  expect(await controller.download(threadId, resource)).toEqual({ status: "unavailable" });
  // A copy or save knows only the source: it reads the revision the open names.
  expect(await controller.original(threadId, source)).toEqual({
    status: "ok",
    name: "report.txt",
    mediaType: "text/plain",
    bytes: new Uint8Array([1, 2, 3]),
  });
  expect(readFile).toHaveBeenLastCalledWith(
    { threadId, resource: { kind: "home", key: "opaque", revision: "1" } },
    expect.any(AbortSignal),
  );
  openFile.mockResolvedValueOnce({ status: "unavailable" });
  expect(await controller.original(threadId, { kind: "path", path: "/gone" })).toEqual({
    status: "unavailable",
  });
});
it("shows an opened image from the preview its open minted, without minting it again", async () => {
  const assetUrls = vi.fn(async () => ({ assets: [] }));
  const store = new AssetUrlStore(assetUrls, { origin: async () => "https://host.example" }, true);
  const deploymentId = "dep_1";
  const threadId = createId("thread");
  const image = { kind: "path" as const, path: "/home/plot.png" };
  const minted = {
    status: "ok" as const,
    url: "/media/token/plot.png",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    revision: "r1",
    mediaType: "image/webp" as const,
    width: 640,
    height: 480,
  };
  const controller = new TranscriptFileController({
    images: { store, deploymentId: () => deploymentId },
    rpc: {
      openFile: async () => ({
        status: "ok",
        name: "plot.png",
        sizeBytes: 10,
        mediaType: "image/png",
        resource: { kind: "home", key: "opaque", revision: "r1" },
        preview: { kind: "image", image: minted },
      }),
      readFile: vi.fn(),
    },
  });
  controllers.push(controller);
  try {
    await controller.open(threadId, image);
    expect(await store.image(deploymentId, threadId, image, "preview")).toMatchObject({
      revision: "r1",
      source: "app://opensteer/media/dep_1/token/plot.png",
    });
    store.confirm(deploymentId, threadId, image, "preview");
    await Promise.resolve();
    expect(assetUrls).not.toHaveBeenCalled();
  } finally {
    store.dispose();
  }
});

it("distinguishes an older hosting Device when opening, saving, or downloading a file", async () => {
  const { controller, openFile, readFile } = setup();
  const refusal = new HostClientRequestError({
    code: "conflict",
    message: "Update the hosting computer to access Agent home files",
    reason: "unsupported-runner",
    retryable: false,
    status: 409,
  });
  openFile.mockRejectedValueOnce(refusal);
  await expect(controller.open(null, source)).resolves.toEqual({ status: "update-required" });
  openFile.mockRejectedValueOnce(refusal);
  await expect(controller.original(null, source)).resolves.toEqual({ status: "update-required" });
  const opened = await controller.open(null, source);
  if (opened.status !== "ok") throw new Error("File was not opened");
  readFile.mockRejectedValueOnce(refusal);
  await expect(controller.download(null, opened.resource)).resolves.toEqual({
    status: "update-required",
  });
});

it("shows only this task's earlier text while reopening, and forgets a missing file", async () => {
  const { controller, openFile } = setup();
  const task = createId("thread");
  await controller.open(task, source);
  const reply = Promise.withResolvers<TranscriptFileOpen>();
  openFile.mockReturnValueOnce(reply.promise);
  const reopened = controller.open(task, source);
  expect(controller.cachedText(task, source)).toBe("Report");
  expect(controller.cachedText(null, source)).toBeUndefined();
  expect(controller.cachedText(createId("thread"), source)).toBeUndefined();
  reply.resolve({ status: "unavailable" });
  await reopened;
  expect(controller.cachedText(task, source)).toBeUndefined();
  await controller.open(task, source);
  controller.reset();
  expect(controller.cachedText(task, source)).toBeUndefined();
});

it.each([2, 6])("does not save a three-byte answer as a %i-byte file", async (sizeBytes) => {
  const { controller, readFile } = setup();
  const resource = { kind: "home", key: "report", revision: "1" } as const;
  const result = await controller.whole(null, { resource, sizeBytes }, vi.fn());
  expect(result.status).toBe("failed");
  // An un-ranged request always starts at byte zero. Repeating it would duplicate the prefix.
  expect(readFile).toHaveBeenCalledOnce();
});

it("downloads an empty file exactly once", async () => {
  const { controller, readFile } = setup();
  readFile.mockResolvedValue({
    bytes: new Uint8Array(),
    metadata: { ...pieceMetadata, sizeBytes: 0 },
  });
  const resource = { kind: "home", key: "empty", revision: "1" } as const;
  const result = await controller.whole(null, { resource, sizeBytes: 0 }, vi.fn());
  expect(result).toMatchObject({ status: "ok", bytes: { size: 0 } });
  expect(readFile).toHaveBeenCalledOnce();
});
