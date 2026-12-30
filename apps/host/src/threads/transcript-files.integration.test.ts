import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createId,
  HarnessIdSchema,
  MessageContentSchema,
  OpensteerError,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { AttachmentStore } from "@opensteer/database";
import {
  createStoreFixture,
  enrollTestRunner,
  testModelSelection,
  testReadyHarnessCatalog,
} from "@opensteer/database/test-support/store";
import {
  admitTranscriptFiles,
  resolveThreadOutputImages,
  readThreadOutputImage,
} from "@opensteer/database";
import {
  machineAccessPolicyDefault,
  TranscriptFileOpenSchema,
  TranscriptFileContentSchema,
  type FilePutInput,
  type FileSearchInput,
} from "@opensteer/protocol";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import { sql } from "kysely";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import { pageCsp } from "../visuals/page.js";
import { AttachmentService } from "../attachments/attachment-service.js";
import { AgentHomeFiles } from "./agent-home-files.js";
import { HostOutputImageStore } from "./host-output-images.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "./home-files.test-support.js";
import {
  TranscriptFileAccess,
  taskFolderRoot,
  transcriptTaskRoot,
} from "./transcript-file-access.js";
import { createTranscriptFileServices } from "./transcript-files.js";

async function fixture(computer?: { asleep: boolean; readonly wake: () => Promise<boolean> }) {
  const f = await createStoreFixture();
  try {
    const task = await f.startRunFixture("transcript-files");
    const root = await realpath(task.agentHome.path);
    const homePath = join(root, "home"),
      imagesRoot = join(root, "runner/images");
    await mkdir(homePath, { recursive: true });
    await mkdir(imagesRoot, { recursive: true });
    const { transport } = createInProcessHomeFilesTransport({
      agentHomePath: homePath,
      dataDirectory: join(root, "runner"),
      helperBinary: testNativeFsHelperBinary,
      online: () => computer?.asleep !== true,
      runnerId: task.agentHome.computerId,
    });
    const home = new AgentHomeFiles({
      agentHome: async () => ({ ...task.agentHome, path: homePath }),
      transport,
    });
    const attachments = new AttachmentService({
      dataDirectory: root,
      store: new AttachmentStore(f.database),
      runTokens: {
        authenticate: async () => {
          throw new Error("Run tokens are unused in transcript-files tests");
        },
      },
    });
    const outputImageStore = new HostOutputImageStore(root);
    const admit = vi.fn((c: { userId: UserId; threadId: ThreadId | null }) =>
      admitTranscriptFiles(f.database, { ownerId: c.userId, threadId: c.threadId }),
    );
    const taskFolder = vi.fn((userId: UserId, place: FileSearchInput["place"]) =>
      taskFolderRoot(f.database, userId, place),
    );
    const access = new TranscriptFileAccess({
      home,
      attachments,
      outputImageStore,
      admit,
      taskRoot: (context, runId) => transcriptTaskRoot(f.database, context, runId),
      taskFolder,
      outputImages: (i) => resolveThreadOutputImages(f.database, i),
      outputImage: (i) => readThreadOutputImage(f.database, i),
    });
    const services = createTranscriptFileServices({
      ...(computer ? { wake: computer.wake } : {}),
      access,
      dataDirectory: root,
      authSecret: "test-secret",
      deploymentId: task.deploymentId,
      authorizeMedia: async () => true,
    });
    return {
      ...f,
      ...services,
      task,
      root,
      homePath,
      imagesRoot,
      home,
      access,
      admit,
      taskFolder,
      attachments,
      actor: { userId: task.userId, sessionId: "fixture-session" },
      close: async () => {
        services.close();
        await f.close();
      },
    };
  } catch (e) {
    await f.close();
    throw e;
  }
}
it("wakes before opening a reply and reads the task again before sending anything", async () => {
  const computer = {
    asleep: true,
    wake: vi.fn(async () => {
      const asleep = computer.asleep;
      computer.asleep = false;
      return asleep;
    }),
  };
  const f = await fixture(computer);
  try {
    const send = vi.spyOn(f.home.options.transport, "requestHomeFile");
    let reads = 0;
    await expect(
      f.files.withAwakeHome(async (home) => {
        if (++reads === 2) throw new Error("task moved while waking");
        return home.openReply(
          { runnerId: f.task.runnerId, runId: f.task.runId, bindingGeneration: 1 },
          "Forks/try-" + "a".repeat(32),
          AbortSignal.timeout(5000),
        );
      }),
    ).rejects.toThrow("task moved while waking");
    expect(computer.wake).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
it("starts a sleeping computer for a file the person opens, never for the transcript that shows it", async () => {
  const computer = {
    asleep: true,
    wake: vi.fn(async () => {
      const slept = computer.asleep;
      computer.asleep = false;
      return slept;
    }),
  };
  const f = await fixture(computer);
  try {
    const context = { userId: f.task.userId, threadId: f.task.threadId };
    const p = join(f.homePath, "note.txt");
    await writeFile(p, "ready");
    expect(await f.access.resolveMany([{ kind: "path", path: p }], context)).toEqual([null]);
    expect(computer.wake).not.toHaveBeenCalled();
    const search = { place: { threadId: f.task.threadId }, query: "note" } as FileSearchInput;
    expect(await f.files.search(search, f.actor, AbortSignal.timeout(5_000))).toEqual({
      status: "offline",
    });
    expect(computer.wake).not.toHaveBeenCalled();
    const input = { threadId: f.task.threadId, source: { kind: "path" as const, path: p } };
    const opened = await f.files.open(input, f.actor);
    if (opened.status !== "ok") throw new Error("The file did not open");
    expect(opened.preview).toMatchObject({ kind: "text", text: "ready" });
    // It fell asleep again before the download.
    computer.asleep = true;
    const content = await f.files.content(
      { threadId: f.task.threadId, resource: opened.resource },
      f.actor,
    );
    expect(Buffer.from(content.bytes).toString()).toBe("ready");
    // A file the person brings starts it as well, and arrives once.
    computer.asleep = true;
    const brought = Buffer.from("brought");
    const piece = {
      place: { threadId: f.task.threadId },
      uploadId: randomUUID(),
      name: "brought.txt",
      sizeBytes: brought.byteLength,
      offset: 0,
    } as FilePutInput;
    expect(await f.files.put(piece, brought, f.actor, AbortSignal.timeout(5_000))).toEqual({
      status: "ok",
      path: "Uploads/brought.txt",
      received: brought.byteLength,
    });
    // Access that ended while the computer was on its way up is refused, not remembered.
    f.admit.mockClear();
    f.admit.mockResolvedValueOnce(true).mockResolvedValue(false);
    computer.asleep = true;
    expect(await f.files.open(input, f.actor)).toEqual({ status: "unavailable" });
    expect(f.admit).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});
it("admits the personal owner and any supplied thread before touching file storage", async () => {
  const f = await fixture();
  try {
    const resolve = vi.spyOn(f.home, "resolvePath");
    const p = join(f.homePath, "note.txt");
    await writeFile(p, "private");
    expect(
      await f.files.open(
        { threadId: null, source: { kind: "path", path: p } },
        { ...f.actor, userId: createId("user") },
      ),
    ).toEqual({ status: "unavailable" });
    expect(
      await f.files.open(
        { threadId: createId("thread"), source: { kind: "path", path: p } },
        f.actor,
      ),
    ).toEqual({ status: "unavailable" });
    expect(resolve).not.toHaveBeenCalled();
    const opened = await f.files.open(
      { threadId: null, source: { kind: "path", path: p } },
      f.actor,
    );
    expect(TranscriptFileOpenSchema.parse(opened)).toMatchObject({
      status: "ok",
      sizeBytes: 7,
      mediaType: "text/plain",
      preview: { kind: "text", text: "private", truncated: false },
    });
    if (opened.status !== "ok") throw Error("Expected file");
    const input = { threadId: null, resource: opened.resource };
    expect(TranscriptFileContentSchema.parse(await f.files.content(input, f.actor))).toMatchObject({
      metadata: { sizeBytes: 7, truncated: false },
    });
    await expect(
      f.files.content(input, { ...f.actor, userId: createId("user") }),
    ).rejects.toMatchObject({ code: "not_found" });
    await writeFile(p, "changed");
    await expect(f.files.content(input, f.actor)).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await f.close();
  }
});
it("searches the folder a task works in, or a new one would, for its owner alone", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.homePath, "project/src"), { recursive: true });
    await writeFile(join(f.homePath, "note.txt"), "");
    await writeFile(join(f.homePath, "project/src/note.ts"), "");
    const threadId = f.task.thread.id;
    const signal = new AbortController().signal;
    const search = (place: FileSearchInput["place"], actor = f.actor) =>
      f.files.search({ place, query: "note" }, actor, signal);
    const paths = async (place: FileSearchInput["place"]) => {
      const answer = await search(place);
      return answer.status === "ok" ? answer.entries.map(({ path }) => path) : answer.status;
    };
    expect(await paths({ threadId })).toEqual(["note.txt", "project/src/note.ts"]);
    const { environmentId } = f.task;
    expect(await paths({ environmentId, folder: "project" })).toEqual(["src/note.ts"]);
    expect(await paths({ environmentId, folder: "not-made-yet" })).toBe("unavailable");
    await f.database
      .updateTable("threads")
      .set({ folder: "project" })
      .where("id", "=", threadId)
      .execute();
    expect(await paths({ threadId })).toEqual(["src/note.ts"]);
    const stranger = { ...f.actor, userId: createId("user") };
    await expect(search({ threadId }, stranger)).resolves.toEqual({ status: "unavailable" });
    await expect(search({ environmentId }, stranger)).resolves.toEqual({ status: "unavailable" });
    // Away, asleep or too old to search: each is said, never an empty folder.
    const asked = vi.spyOn(f.home, "search");
    for (const [error, status] of [
      [{ code: "runner_offline", message: "Offline" }, "offline"],
      [{ code: "runner_offline", reason: "device-asleep", message: "Asleep" }, "asleep"],
      [{ code: "conflict", reason: "unsupported-runner", message: "Update" }, "update-required"],
    ] as const) {
      asked.mockRejectedValueOnce(new OpensteerError(error));
      await expect(search({ threadId })).resolves.toEqual({ status });
    }
  } finally {
    await f.close();
  }
});
it("brings a file to a task's folder in pieces and gives it back in pieces, to its owner alone", async () => {
  const f = await fixture();
  try {
    const signal = new AbortController().signal;
    const place = { threadId: f.task.thread.id };
    const file = randomBytes(300_000);
    const uploadId = randomUUID();
    const put = (offset: number, end: number, actor = f.actor) =>
      f.files.put(
        { place, uploadId, name: "data.bin", sizeBytes: file.byteLength, offset },
        file.subarray(offset, end),
        actor,
        signal,
      );
    expect(await put(0, 200_000)).toEqual({ status: "ok", path: null, received: 200_000 });
    // A piece the computer has already is not fetched again, and nothing waits for it.
    expect(await put(0, 200_000)).toMatchObject({ received: 200_000 });
    expect(await put(0, 0)).toMatchObject({ received: 200_000 });
    expect(await put(200_000, 300_000)).toEqual({
      status: "ok",
      path: "Uploads/data.bin",
      received: 300_000,
    });
    expect(await readFile(join(f.homePath, "Uploads/data.bin"))).toEqual(file);
    const stranger = { ...f.actor, userId: createId("user") };
    expect(await put(0, 10, stranger)).toEqual({ status: "unavailable" });

    const opened = await f.files.open(
      { threadId: null, source: { kind: "path", path: join(f.homePath, "Uploads/data.bin") } },
      f.actor,
    );
    if (opened.status !== "ok") throw Error("Expected file");
    const part = await f.files.content(
      { threadId: null, resource: opened.resource, range: { offset: 250_000, length: 50_000 } },
      f.actor,
    );
    expect(Buffer.from(part.bytes)).toEqual(file.subarray(250_000));
    expect(part.metadata.sizeBytes).toBe(50_000);
    const asked = vi.spyOn(f.home, "put");
    for (const [error, status] of [
      [{ code: "runner_offline", reason: "device-asleep", message: "Asleep" }, "asleep"],
      [{ code: "conflict", reason: "disk-full", message: "Full" }, "disk-full"],
    ] as const) {
      asked.mockRejectedValueOnce(new OpensteerError(error));
      expect(await put(0, 10)).toEqual({ status });
    }
  } finally {
    await f.close();
  }
});
it("reads unbound uploads only through attachment authority and rejects discarded or expired uploads", async () => {
  const f = await fixture();
  try {
    const a = await f.attachments.reserve({
      uploaderId: f.actor.userId,
      idempotencyKey: "preview",
      name: "upload.txt",
      mediaType: "text/plain",
      sizeBytes: 8,
    });
    await f.attachments.upload({
      attachmentId: a.id,
      userId: f.actor.userId,
      body: (async function* () {
        yield Buffer.from("uploaded");
      })(),
    });
    const source = { kind: "attachment", attachmentId: a.id } as const;
    expect(
      await f.files.open({ threadId: null, source }, { ...f.actor, userId: createId("user") }),
    ).toEqual({ status: "unavailable" });
    const result = await f.files.open({ threadId: null, source }, f.actor);
    expect(result).toMatchObject({
      status: "ok",
      resource: { kind: "attachment" },
      preview: { kind: "text", text: "uploaded" },
    });
    if (result.status !== "ok") throw Error("Expected attachment");
    expect(
      Buffer.from(
        (await f.files.content({ threadId: null, resource: result.resource }, f.actor)).bytes,
      ).toString(),
    ).toBe("uploaded");
    const prefix = await f.attachments.previewForUser(a.id, f.actor.userId, 3);
    expect(prefix.bytes.toString()).toBe("upl");
    expect(prefix.metadata.truncated).toBe(true);
    // A bounded prefix must still reject damage later in the original.
    await writeFile(join(f.root, "attachments/originals", a.id), "uploadXX");
    await expect(f.attachments.previewForUser(a.id, f.actor.userId, 3)).rejects.toMatchObject({
      code: "conflict",
    });
    await writeFile(join(f.root, "attachments/originals", a.id), "uploaded");
    await f.database
      .updateTable("attachments")
      .set({ expiresAt: new Date(0) })
      .where("id", "=", a.id)
      .execute();
    expect(await f.files.open({ threadId: null, source }, f.actor)).toEqual({
      status: "unavailable",
    });
    await f.attachments.discard(a.id, f.actor.userId);
    await expect(
      f.files.content({ threadId: null, resource: result.resource }, f.actor),
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await f.close();
  }
});
it("requires exact persisted output provenance for both tool-card paths and final-reply paths", async () => {
  const f = await fixture();
  try {
    const bytes = await sharp({ create: { width: 20, height: 10, channels: 3, background: "red" } })
      .png()
      .toBuffer();
    const p = join(f.imagesRoot, createHash("sha256").update(bytes).digest("hex") + ".png");
    await writeFile(p, bytes);
    const source = { kind: "path", path: p } as const;
    expect(await f.files.open({ threadId: f.task.threadId, source }, f.actor)).toEqual({
      status: "unavailable",
    });
    const callId = "computer:generated";
    const toolCallId = "call:fixture-image";
    const imageId = `${toolCallId}:0`;
    await f.database.transaction().execute(async (tx) => {
      await tx
        .insertInto("toolCalls")
        .values({
          id: toolCallId,
          runId: f.task.run.id,
          threadId: f.task.threadId,
          callId,
          attemptId: null,
          nodeId: null,
          bindingGeneration: null,
          origin: "host-computer",
          tool: null,
          integration: null,
          step: { kind: "other", effect: "write" },
          arguments: null,
          argumentDigest: null,
          status: "completed",
          output: {
            text: "generated image",
            images: [{ path: p, mediaType: "image/png", generated: true }],
          },
          isError: false,
          startedAt: null,
          completedAt: new Date(),
          completionOrder: "1",
        })
        .execute();
      await tx
        .insertInto("toolOutputImages")
        .values({
          id: imageId,
          toolCallId,
          imageIndex: 0,
          threadId: f.task.threadId,
          nodeId: null,
          path: p,
          pathHash: createHash("sha256").update(p).digest(),
          mediaType: "image/png",
          generated: true,
          completionOrder: "1",
        })
        .execute();
    });
    const open = await f.files.open({ threadId: f.task.threadId, source }, f.actor);
    expect(open).toMatchObject({
      status: "ok",
      resource: {
        kind: "output-image",
        imageId,
        revision: expect.stringMatching(/^[\w-]{43}\.[\w-]{43}$/u),
      },
      preview: { kind: "image", image: { status: "ok" } },
    });
    if (open.status !== "ok") throw Error("Expected generated image");
    expect(
      await f.files.open(
        { threadId: f.task.threadId, source: { kind: "transcript-image", imageId } },
        f.actor,
      ),
    ).toMatchObject({ status: "ok", resource: open.resource });
    expect(
      Buffer.from(
        (await f.files.content({ threadId: f.task.threadId, resource: open.resource }, f.actor))
          .bytes,
      ),
    ).toEqual(bytes);
    const urls = await f.assets.urls(
      {
        threadId: f.task.threadId,
        assets: [
          { source, variant: "preview" },
          { source, variant: "original" },
        ],
      },
      f.actor,
    );
    expect(urls.assets.map((a) => a.status)).toEqual(["ok", "ok"]);
    const other = await f.createRunFixture("other-thread");
    expect(await f.files.open({ threadId: other.threadId, source }, f.actor)).toEqual({
      status: "unavailable",
    });
    expect(await f.files.open({ threadId: null, source }, f.actor)).toEqual({
      status: "unavailable",
    });
    await expect(
      f.files.content({ threadId: other.threadId, resource: open.resource }, f.actor),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      f.files.content(
        {
          threadId: f.task.threadId,
          resource: {
            kind: "output-image",
            imageId: `${toolCallId}:1`,
            revision: open.resource.revision,
          },
        },
        f.actor,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await f.database.deleteFrom("toolCalls").where("id", "=", toolCallId).execute();
    await expect(
      f.files.content({ threadId: f.task.threadId, resource: open.resource }, f.actor),
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await f.close();
  }
});
it("returns bounded text, safe image URLs, download-only binary and size-only cap failures", async () => {
  const f = await fixture();
  try {
    const text = join(f.homePath, "large.txt");
    await writeFile(text, Buffer.alloc(512 * 1024 + 10, 97));
    expect(
      await f.files.open({ threadId: null, source: { kind: "path", path: text } }, f.actor),
    ).toMatchObject({ status: "ok", preview: { kind: "text", truncated: true } });
    const binary = join(f.homePath, "binary.dat");
    await writeFile(binary, Buffer.from([0, 1, 2]));
    expect(
      await f.files.open({ threadId: null, source: { kind: "path", path: binary } }, f.actor),
    ).toMatchObject({ status: "ok", preview: { kind: "download" } });
    const { open: openFile } = await import("node:fs/promises");
    const huge = join(f.homePath, "huge.dat");
    const handle = await openFile(huge, "w");
    try {
      await handle.truncate(32 * 1024 * 1024 + 1);
    } finally {
      await handle.close();
    }
    const opened = await f.files.open(
      { threadId: null, source: { kind: "path", path: huge } },
      f.actor,
    );
    expect(opened).toMatchObject({
      status: "ok",
      sizeBytes: 32 * 1024 * 1024 + 1,
      preview: { kind: "download" },
    });
    if (opened.status !== "ok") throw Error("Expected huge metadata");
    await expect(
      f.files.content({ threadId: null, resource: opened.resource }, f.actor),
    ).rejects.toMatchObject({
      code: "resource_exhausted",
      reason: "file-too-large",
      details: { sizeBytes: 32 * 1024 * 1024 + 1 },
    });
  } finally {
    await f.close();
  }
});

it("prefers a Home task's folder and still opens links to Agent home after a folder is selected", async () => {
  const f = await fixture();
  try {
    const threadId = f.task.threadId;
    const folder = join(f.root, "project");
    await mkdir(folder);
    await f.database.updateTable("threads").set({ folder }).where("id", "=", threadId).execute();
    await writeFile(join(f.homePath, "note.txt"), "home");
    await writeFile(join(folder, "note.txt"), "project");
    await writeFile(join(f.homePath, "legacy.txt"), "legacy");
    for (const [path, expected] of [
      ["note.txt", "project"],
      [join(f.homePath, "note.txt"), "home"],
      ["legacy.txt", "legacy"],
    ] as const) {
      const opened = await f.files.open(
        { threadId, source: { kind: "path", runId: f.task.run.id, path } },
        f.actor,
      );
      expect(opened).toMatchObject({ status: "ok", preview: { kind: "text", text: expected } });
      if (opened.status !== "ok") throw Error("Expected file");
      expect(
        Buffer.from(
          (await f.files.content({ threadId, resource: opened.resource }, f.actor)).bytes,
        ).toString(),
      ).toBe(expected);
    }
  } finally {
    await f.close();
  }
});

it("translates a former Windows Agent home and its task folder without accepting a sibling", async () => {
  const f = await fixture();
  try {
    const { threadId, run } = f.task;
    const previous = "C:\\Users\\Owner\\Agent";
    await f.database
      .updateTable("runAttempts")
      .set({ agentHomePath: previous })
      .where("runId", "=", run.id)
      .execute();
    await f.database
      .updateTable("threads")
      .set({ folder: previous + "\\Reports" })
      .where("id", "=", threadId)
      .execute();
    await mkdir(join(f.homePath, "Reports"));
    await writeFile(join(f.homePath, "Reports", "note.txt"), "report");
    await writeFile(join(f.homePath, "note.txt"), "home");
    const open = (path: string) =>
      f.files.open({ threadId, source: { kind: "path", runId: run.id, path } }, f.actor);
    for (const [path, text] of [
      ["note.txt", "report"],
      [previous + "\\Reports\\note.txt", "report"],
      ["c:/users/owner/Agent/note.txt", "home"],
    ] as const) {
      expect(await open(path)).toMatchObject({ status: "ok", preview: { kind: "text", text } });
    }
    expect(await open(previous + "2\\note.txt")).toEqual({ status: "unavailable" });
    expect(await open(previous + "\\Reports\\..\\note.txt")).toEqual({ status: "unavailable" });
  } finally {
    await f.close();
  }
});

it("keeps an external project on the original computer while its Agent home links move", async () => {
  const f = await fixture();
  try {
    const { threadId, run } = f.task;
    const project = join(f.root, "project");
    const previous = join(f.root, "former-home");
    await mkdir(project);
    await writeFile(join(project, "note.txt"), "project");
    await writeFile(join(f.homePath, "note.txt"), "home");
    await f.database
      .updateTable("runAttempts")
      .set({ agentHomePath: previous })
      .where("runId", "=", run.id)
      .execute();
    await f.database
      .updateTable("threads")
      .set({ folder: project })
      .where("id", "=", threadId)
      .execute();
    const root = await transcriptTaskRoot(f.database, { threadId, userId: f.task.userId }, run.id);
    expect(root).toMatchObject({
      computerId: f.task.runnerId,
      root: { folder: project, workspace: "away" },
    });
    for (const [path, text] of [
      ["note.txt", "project"],
      [join(project, "note.txt"), "project"],
      [join(previous, "note.txt"), "home"],
    ] as const) {
      expect(
        await f.files.open({ threadId, source: { kind: "path", runId: run.id, path } }, f.actor),
      ).toMatchObject({ status: "ok", preview: { kind: "text", text } });
    }
  } finally {
    await f.close();
  }
});

it("resolves a relative or ~/ path against Agent home only for a task on the Agent home computer", async () => {
  const f = await fixture();
  try {
    const p = join(f.homePath, "note.txt");
    await writeFile(p, "home note");
    // The task on the Home works in Agent home: its relative path is Agent home's file.
    expect(
      await f.files.open(
        { threadId: f.task.threadId, source: { kind: "path", path: "note.txt" } },
        f.actor,
      ),
    ).toMatchObject({ status: "ok", sizeBytes: 9 });
    // A task on another computer works in that computer's own folder: links there open from
    // that computer, never from Agent home.
    await f.enablePersonalRemoteAccess();
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    await enrollTestRunner(f.store, {
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      createdBy: f.task.userId,
      environmentId,
      name: "Laptop",
      runnerId,
      runnerKind: "local",
      tokenSuffix: `transcript-${runnerId}`,
    });
    // A new device starts with "Let agents use" off; adding it is where the person turns it on.
    await f.store.database
      .updateTable("devices")
      .set({ accessPolicy: sql`${JSON.stringify(machineAccessPolicyDefault)}::jsonb` })
      .where("id", "=", await f.store.requireSelfDeviceId(runnerId))
      .execute();
    const harness = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Laptop engine",
      stateKind: "isolated",
    });
    await f.store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harness.id)],
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    const away = await f.store.createThread({
      createdBy: f.task.userId,
      environmentId,
      harnessInstanceId: harness.id,
      modelSelection: testModelSelection,
      idempotencyKey: `transcript-away-${runnerId}`,
      title: "Laptop task",
    });
    const { createPersonalRunFixturePort } =
      await import("@opensteer/database/test-support/personal-run");
    const remoteTask = await createPersonalRunFixturePort(f.store).startTask(
      away.thread.id,
      "Run remotely",
    );
    const dataDirectory = join(f.root, "remote");
    await mkdir(join(dataDirectory, "workspace"), { recursive: true });
    await writeFile(join(dataDirectory, "workspace", "note.txt"), "remote note");
    const transport = f.home.options.transport;
    const local = transport.requestHomeFile;
    const remote = createInProcessHomeFilesTransport({
      runnerId,
      dataDirectory,
      agentHomePath: f.homePath,
      helperBinary: testNativeFsHelperBinary,
      relay: transport.relay,
    }).transport;
    vi.spyOn(transport, "requestHomeFile").mockImplementation((id, request, signal, bind) =>
      id === runnerId
        ? remote.requestHomeFile(id, request, signal, bind)
        : local(id, request, signal, bind),
    );
    const remoteFile = { kind: "path", runId: remoteTask.run.id, path: "note.txt" } as const;
    const opened = await f.files.open({ threadId: away.thread.id, source: remoteFile }, f.actor);
    expect(opened).toMatchObject({ status: "ok", preview: { kind: "text", text: "remote note" } });
    if (opened.status !== "ok") throw Error("Missing remote file");
    const data = await f.files.content(
      { threadId: away.thread.id, resource: opened.resource },
      f.actor,
    );
    expect(Buffer.from(data.bytes).toString()).toBe("remote note");
    expect(await f.files.open({ threadId: f.task.threadId, source: remoteFile }, f.actor)).toEqual({
      status: "unavailable",
    });
    expect(
      await f.files.open({ threadId: away.thread.id, source: { ...remoteFile, path: p } }, f.actor),
    ).toEqual({ status: "unavailable" });
    // Without a Run, the Home still finds the task's folder on its own computer.
    const openedWithoutRun = await f.files.open(
      { threadId: away.thread.id, source: { kind: "path", path: "note.txt" } },
      f.actor,
    );
    expect(openedWithoutRun).toMatchObject({
      status: "ok",
      preview: { kind: "text", text: "remote note" },
    });
    if (openedWithoutRun.status !== "ok") throw Error("Missing remote file without run");
    expect(
      Buffer.from(
        (
          await f.files.content(
            { threadId: away.thread.id, resource: openedWithoutRun.resource },
            f.actor,
          )
        ).bytes,
      ).toString(),
    ).toBe("remote note");
    // `~` is that computer's home too: its `~/note.txt` is not the Home computer's.
    expect(
      await f.files.open(
        { threadId: away.thread.id, source: { kind: "path", path: "~/note.txt" } },
        f.actor,
      ),
    ).toEqual({ status: "unavailable" });
    expect(
      await f.files.open({ threadId: away.thread.id, source: { kind: "path", path: p } }, f.actor),
    ).toEqual({ status: "unavailable" });
    // Where the task runs is asked once for all links without a Run, and not at all when each names a Run.
    f.taskFolder.mockClear();
    const context = { threadId: away.thread.id, userId: f.task.userId };
    expect(
      await f.access.resolveMany(
        ["a.txt", "~/b.txt", "c/d.txt"].map((path) => ({ kind: "path" as const, path })),
        context,
      ),
    ).toEqual([null, null, null]);
    expect(f.taskFolder).toHaveBeenCalledTimes(1);
    f.taskFolder.mockClear();
    await f.access.resolveMany([remoteFile], context);
    expect(f.taskFolder).not.toHaveBeenCalled();
    // A change of main computer moves Agent home, but leaves the other workspace in place.
    await f.database
      .updateTable("personalSettings")
      .set({ agentHomeComputerId: runnerId, agentHomePath: f.homePath })
      .where("ownerId", "=", f.task.userId)
      .execute();
    vi.spyOn(f.home.options, "agentHome").mockResolvedValue({
      computerId: runnerId,
      path: f.homePath,
    });
    for (const path of ["note.txt", join(f.task.agentHome.path, "note.txt")])
      for (const run of [{ runId: f.task.run.id }, {}])
        expect(
          await f.files.open(
            { threadId: f.task.threadId, source: { kind: "path", ...run, path } },
            f.actor,
          ),
        ).toMatchObject({ status: "ok", preview: { kind: "text", text: "home note" } });
    expect(
      await f.files.open({ threadId: away.thread.id, source: remoteFile }, f.actor),
    ).toMatchObject({ status: "ok", preview: { kind: "text", text: "remote note" } });
  } finally {
    await f.close();
  }
});

it("lists web addresses from the HTML preview in page order", async () => {
  const f = await fixture();
  try {
    const open = async (html: string, name = "sources.html") => {
      const path = join(f.homePath, name);
      await writeFile(path, html);
      return f.files.open({ threadId: f.task.threadId, source: { kind: "path", path } }, f.actor);
    };
    const read = vi.spyOn(f.access, "read");
    const result = await open(
      [
        '<a href="../first?q=one&amp;x=two">https://label.example</a>',
        "<p>Links don't open in here. Show links https://words.example</p>",
        '<!-- <a href="https://comment.example"> -->',
        "<script>const word = '<a href=\"https://script.example\">'</script>",
        '<template><a href="https://template.example"></a></template>',
        '<a href="javascript:void(0)">script</a><a href="mailto:reader">mail</a>',
        '<a href="data:text/plain,hello">data</a><a href="file:///tmp/local">file</a>',
        '<a href="https://reader@other.example/">other</a>',
        '<A HREF="//bücher.example/é">Book</A>',
        "<area href=http://example.org:80/a/../b>",
        '<a href="../first?q=one&amp;x=two">again</a>',
        '<base href="https://news.example/issue/">',
        '<base href="https://other.example/">',
        '<svg><a xlink:href="story#news">story</a></svg>',
      ].join(""),
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      preview: {
        pageLinks: {
          addresses: [
            "https://news.example/first?q=one&x=two",
            "https://xn--bcher-kva.example/%C3%A9",
            "http://example.org/b",
            "https://news.example/issue/story#news",
          ],
          more: 0,
        },
      },
    });
    expect(await open('<a href="relative">One</a><a href="#here">Two</a>')).toMatchObject({
      preview: { pageLinks: { addresses: [], more: 0 } },
    });
    expect(await open('<a href="https://example.org">Text</a>', "notes.txt")).not.toHaveProperty(
      "preview.pageLinks",
    );
  } finally {
    await f.close();
  }
});

it("limits web addresses to the preview and shows only whole ones", async () => {
  const f = await fixture();
  try {
    const path = join(f.homePath, "sources.html");
    const links = Array.from(
      { length: 10_000 },
      (_, i) => `<a href="https://a.example/${i}">item</a>`,
    );
    await writeFile(
      path,
      [
        `<a href="https://long.example/${"a".repeat(5000)}">long</a>`,
        ...links,
        " ".repeat(1_600_000),
        '<a href="https://later.example">Later</a>',
      ].join(""),
    );
    const result = await f.files.open(
      { threadId: f.task.threadId, source: { kind: "path", path } },
      f.actor,
    );
    expect(result).toMatchObject({
      preview: {
        truncated: true,
        pageLinks: {
          addresses: Array.from({ length: 50 }, (_, i) => `https://a.example/${i}`),
          more: 9950,
          tooLong: true,
        },
      },
    });
  } finally {
    await f.close();
  }
});

it("opens an agent's web page from its path as a page that runs nothing", async () => {
  const f = await fixture();
  const app = (await import("fastify")).default({ routerOptions: { maxParamLength: 8192 } });
  try {
    installHostHttpBoundary(app);
    f.assets.register(app);
    const mint = async (name: string, variant: "media" | "original" = "media") => {
      const { assets } = await f.assets.urls(
        {
          threadId: f.task.threadId,
          assets: [{ source: { kind: "path", path: join(f.homePath, name) }, variant }],
        },
        f.actor,
      );
      return assets[0]!;
    };
    // Longer than one read of a file, and with bytes a careless read would cut in two.
    const words = "é".repeat(400_000);
    await writeFile(
      join(f.homePath, "packing.html"),
      `<title>Pack</title><script>run()</script><p id="end">${words}</p>`,
    );
    const asset = await mint("packing.html");
    if (asset.status !== "ok") throw Error("Missing page");
    expect(asset.mediaType).toBe(visualMediaType);
    const served = await app.inject(asset.url);
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(served.headers["content-security-policy"]).toBe(`${pageCsp}; frame-ancestors 'self'`);
    expect(served.headers["x-dns-prefetch-control"]).toBe("off");
    expect(served.headers["cache-control"]).toBe("private, no-store");
    expect(served.body).toContain('sandbox="" srcdoc="');
    expect(served.body).toContain(words);
    expect(served.body).not.toContain("run()");
    // Never a slice of it, never as a picture's or a download's address.
    const slice = await app.inject({ url: asset.url, headers: { range: "bytes=5-90" } });
    expect([slice.statusCode, slice.body === served.body]).toEqual([200, true]);
    expect((await mint("packing.html", "original")).status).toBe("unavailable");
    // Another version of it, one that is too large, and any other file of words.
    await writeFile(join(f.homePath, "packing.html"), "<p>Changed</p>");
    expect((await app.inject(asset.url)).statusCode).toBe(404);
    await writeFile(join(f.homePath, "large.html"), " ".repeat(2 * 1024 * 1024 + 1));
    await writeFile(join(f.homePath, "notes.txt"), "<p>Words</p>");
    for (const name of ["large.html", "notes.txt"])
      expect((await mint(name)).status, name).toBe("unavailable");
    // An app of before still gets its code.
    expect(
      await f.files.open(
        {
          threadId: f.task.threadId,
          source: { kind: "path", path: join(f.homePath, "packing.html") },
        },
        f.actor,
      ),
    ).toMatchObject({ status: "ok", mediaType: "text/html", preview: { kind: "text" } });
  } finally {
    await app.close();
    await f.close();
  }
});

it("renders from a live task path once, then serves the immutable sandboxed attachment after the source disappears", async () => {
  const f = await fixture();
  const app = (await import("fastify")).default({ routerOptions: { maxParamLength: 8192 } });
  try {
    const { visualTools } = await import("../visuals/tools.js");
    const {
      bindingGeneration,
      environmentId,
      runnerBootId,
      runnerId,
      userId: requestedBy,
    } = f.task;
    const binding = { bindingGeneration, environmentId, runnerBootId, runnerId, requestedBy };
    const tools = visualTools(f.access, f.store);
    const call = {
      caller: {
        kind: "run",
        key: "test",
        accessMode: "full-access",
        userId: f.task.userId,
        thread: f.task.thread,
        claims: { ...binding, threadId: f.task.threadId, runId: f.task.run.id },
      } as import("../mcp/agent-caller.js").RunCaller,
      input: { title: "Sales", path: "sales.html" },
      operationKey: "one-visual",
    };
    await writeFile(join(f.homePath, "sales.html"), "<h1>original</h1>");
    const result = (await tools.html_render(call)) as { messageId: string };
    expect(await tools.html_render(call)).toEqual(result);
    await writeFile(join(f.homePath, "sales.html"), "replacement");
    const messages = await f.database
      .selectFrom("messages")
      .select(["id", "content"])
      .where("threadId", "=", f.task.threadId)
      .where("kind", "=", "assistant")
      .execute();
    expect(messages).toHaveLength(1);
    const part = MessageContentSchema.parse(messages[0]?.content).find(
      (p) => p.type === "artifact",
    );
    if (!part) throw Error("Missing attachment");
    const row = await f.attachments.get(part.artifactId, f.actor.userId);
    expect(row.messageId).toEqual(result.messageId);
    const {
      assets: [asset],
    } = await f.assets.urls(
      {
        threadId: f.task.threadId,
        assets: [{ source: { kind: "attachment", attachmentId: row.id }, variant: "media" }],
      },
      f.actor,
    );
    if (asset?.status !== "ok") throw Error("Missing asset URL");
    installHostHttpBoundary(app);
    f.assets.register(app);
    const served = await app.inject(asset.url);
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-security-policy"]).toContain(
      "sandbox allow-scripts allow-forms;",
    );
    expect(served.headers["content-security-policy"]).toContain("connect-src 'none'");
    expect(served.headers["content-security-policy"]).toContain("frame-ancestors 'self'");
    expect(served.headers["x-frame-options"]).toBeUndefined();
    expect(served.body).toContain('sandbox="allow-scripts allow-forms"');
    // The stored page has only a marker; its theme and frame bridge come with each response.
    expect(served.body).toContain("opensteer-visual-theme");
    expect(served.body).toContain("visual-escape");
    expect(served.body).toContain("original");
    const partial = await app.inject({ url: asset.url, headers: { range: "bytes=0-12" } });
    expect(partial.statusCode).toBe(200);
    expect(partial.body).toBe(served.body);
    expect(served.body).not.toContain("replacement");
  } finally {
    await app.close();
    await f.close();
  }
});
