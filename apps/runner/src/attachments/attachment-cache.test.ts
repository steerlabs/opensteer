import * as crypto from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createId } from "@opensteer/core";
import type { RunAttachmentPlan } from "@opensteer/protocol";
import { createHostTransport, type HostTransport } from "@opensteer/runner-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentCache } from "./attachment-cache.js";

vi.mock("node:crypto", { spy: true });

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const bytes = Buffer.from("verified attachment bytes");
const host = createHostTransport({
  hostOrigin: new URL("https://host.example"),
  mode: "development",
});
const digest = crypto.createHash("sha256").update(bytes).digest("hex");
const attachment = {
  createdAt: "2026-09-24T18:00:00.000Z",
  expiresAt: "2026-09-25T18:00:00.000Z",
  height: null,
  id: createId("attachment"),
  messageId: createId("message"),
  name: "report.txt",
  mediaType: "text/plain",
  kind: "file" as const,
  state: "ready" as const,
  sizeBytes: bytes.length,
  sha256: digest,
  threadId: createId("thread"),
  uploaderId: createId("user"),
  width: null,
};

function response(body: Buffer | object): IncomingMessage {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  return Object.assign(Readable.from([bytes]), { statusCode: 200 }) as unknown as IncomingMessage;
}

async function fixture(
  request: HostTransport["request"],
  logger?: ConstructorParameters<typeof AttachmentCache>[0]["logger"],
) {
  const root = await mkdtemp(join(tmpdir(), "opensteer-attachment-test-"));
  roots.push(root);
  return new AttachmentCache({
    root,
    hostTransport: { ...host, request },
    ...(logger ? { logger } : {}),
  });
}

const prepare = (inventory: RunAttachmentPlan | null, required = [attachment.id]) => ({
  inventory,
  required: new Set(required),
  threadId: attachment.threadId,
  token: () => "current-run-token",
  signal: new AbortController().signal,
});

describe("Runner attachment delivery", () => {
  it("prunes complete empty inventory before returning without calling the Host and keeps exports", async () => {
    const request = vi.fn<HostTransport["request"]>();
    const cache = await fixture(request);
    const directory = await cache.directory(attachment.threadId);
    const before = await stat(directory);
    await mkdir(join(directory, "exports"));
    await mkdir(join(directory, attachment.id));
    await writeFile(join(directory, "exports", "photo"), "bytes");
    const result = await cache.prepare(prepare({ complete: true, inventory: [] }, []));
    expect(result.size).toBe(0);
    expect(await readdir(directory)).toEqual(["exports"]);
    expect(await readFile(join(directory, "exports", "photo"), "utf8")).toBe("bytes");
    expect(request).not.toHaveBeenCalled();
    await cache.clear(attachment.threadId);
    expect((await stat(directory)).ino).toBe(before.ino);
    expect(await readdir(directory)).toEqual([]);
  });

  it("only waits for referenced files and cancels prior background reconcile on the next prepare", async () => {
    const extra = { ...attachment, id: createId("attachment") };
    const extraStarted = Promise.withResolvers<AbortSignal>();
    const extraAborted = Promise.withResolvers<void>();
    const request = vi.fn<HostTransport["request"]>(async (path, init) => {
      expect(init?.headers).toEqual({ authorization: "Bearer current-run-token" });
      if (path.includes(extra.id)) {
        const signal = init!.signal!;
        extraStarted.resolve(signal);
        return new Promise((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              extraAborted.resolve();
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      expect(path).toBe(`/v1/runner/attachments/${attachment.id}/content`);
      return response(bytes);
    });
    const cache = await fixture(request);
    const result = await cache.prepare(prepare({ complete: true, inventory: [attachment, extra] }));
    expect([...result.keys()]).toEqual([attachment.id]);
    expect(await readFile(result.get(attachment.id)!.path)).toEqual(bytes);
    const signal = await extraStarted.promise;
    expect(signal.aborted).toBe(false);
    await cache.prepare(prepare({ complete: true, inventory: [attachment] }));
    await extraAborted.promise;
    expect(await readdir(await cache.directory(attachment.threadId))).toEqual([attachment.id]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("downloads required files with at most four calls in flight", async () => {
    const files = Array.from({ length: 5 }, () => ({ ...attachment, id: createId("attachment") }));
    const requests: Array<PromiseWithResolvers<IncomingMessage>> = [];
    const request = vi.fn<HostTransport["request"]>(async () => {
      const pending = Promise.withResolvers<IncomingMessage>();
      requests.push(pending);
      return pending.promise;
    });
    const cache = await fixture(request);
    const result = cache.prepare(
      prepare(
        { complete: true, inventory: files },
        files.map(({ id }) => id),
      ),
    );
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(4));
      requests[0]!.resolve(response(bytes));
      await vi.waitFor(() => expect(requests).toHaveLength(5));
    } finally {
      for (const pending of requests) pending.resolve(response(bytes));
    }
    expect((await result).size).toBe(5);
  });

  it("reconciles partial inventory in the background and prunes removed files", async () => {
    const extra = { ...attachment, id: createId("attachment") };
    const page = Promise.withResolvers<IncomingMessage>();
    const request = vi.fn<HostTransport["request"]>(async (path) =>
      path === "/v1/runner/attachments" ? page.promise : response(bytes),
    );
    const cache = await fixture(request);
    const directory = await cache.directory(attachment.threadId);
    const removed = createId("attachment");
    await mkdir(join(directory, removed));
    const result = await cache.prepare(prepare({ complete: false, inventory: [attachment] }));
    expect([...result.keys()]).toEqual([attachment.id]);
    expect(await readdir(directory)).toContain(removed);
    page.resolve(response({ attachments: [attachment, extra], nextCursor: null }));
    await vi.waitFor(async () => {
      expect(await readFile(join(directory, extra.id, extra.name))).toEqual(bytes);
      expect(await readdir(directory)).not.toContain(removed);
    });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/v1/runner/attachments/${attachment.id}/content`,
      "/v1/runner/attachments",
      `/v1/runner/attachments/${extra.id}/content`,
    ]);
    await cache.clear(attachment.threadId);
  });

  it("hashes a first cache hit, skips an unchanged file, and replaces same-size tampering", async () => {
    const request = vi.fn<HostTransport["request"]>(async () => response(bytes));
    const cache = await fixture(request);
    const plan = prepare({ complete: true, inventory: [attachment] });
    const directory = join(await cache.directory(attachment.threadId), attachment.id);
    await mkdir(directory);
    const path = join(directory, attachment.name);
    await writeFile(path, bytes, { mode: 0o444 });
    const hash = vi.mocked(crypto.createHash).mockClear();
    await cache.prepare(plan);
    expect(hash).toHaveBeenCalledExactlyOnceWith("sha256");
    expect(request).not.toHaveBeenCalled();
    hash.mockClear();
    await cache.prepare(plan);
    expect(hash).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();

    const changed = Buffer.alloc(bytes.length, 0x61);
    await chmod(path, 0o600);
    await writeFile(path, changed);
    await chmod(path, 0o444);
    await cache.prepare(plan);
    expect(await readFile(path)).toEqual(bytes);
    expect(request).toHaveBeenCalledTimes(1);
    hash.mockClear();
    await cache.prepare(plan);
    expect(hash).not.toHaveBeenCalled();
    await chmod(path, 0o600);
    await cache.prepare(plan);
    expect(await readFile(path)).toEqual(bytes);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("pages the authorized inventory before returning a referenced file omitted from the envelope", async () => {
    const firstPage = Array.from({ length: 100 }, () => ({
      ...attachment,
      id: createId("attachment"),
    }));
    const cursor = firstPage.at(-1)!.id;
    const nextPage = Promise.withResolvers<IncomingMessage>();
    const request = vi.fn<HostTransport["request"]>(async (path) => {
      if (path === "/v1/runner/attachments")
        return response({ attachments: firstPage, nextCursor: cursor });
      if (path.endsWith(`?after=${cursor}`)) return nextPage.promise;
      return response(bytes);
    });
    const cache = await fixture(request);
    const directory = await cache.directory(attachment.threadId);
    const removed = createId("attachment");
    await mkdir(join(directory, removed));
    const preparation = cache.prepare(prepare({ complete: false, inventory: firstPage }));
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(await readdir(directory)).toContain(removed);
      nextPage.resolve(response({ attachments: [attachment], nextCursor: null }));
      const resolved = await preparation;
      expect([...resolved.keys()]).toEqual([attachment.id]);
      expect(await readFile(resolved.get(attachment.id)!.path)).toEqual(bytes);
      expect(await readdir(directory)).not.toContain(removed);
    } finally {
      nextPage.resolve(response({ attachments: [attachment], nextCursor: null }));
      await cache.clear(attachment.threadId);
    }
  });

  it("pages without an inline plan and rejects corrupt downloads", async () => {
    const cursor = createId("attachment");
    const request = vi.fn<HostTransport["request"]>(async (path) => {
      if (path.endsWith("/content")) return response(Buffer.alloc(bytes.length, 0x61));
      if (path.endsWith(`?after=${cursor}`))
        return response({ attachments: [attachment], nextCursor: null });
      return response({ attachments: [], nextCursor: cursor });
    });
    const cache = await fixture(request);
    const directory = await cache.directory(attachment.threadId);
    await expect(cache.prepare(prepare(null))).rejects.toThrow("Attachment checksum mismatch");
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      "/v1/runner/attachments",
      `/v1/runner/attachments?after=${cursor}`,
      `/v1/runner/attachments/${attachment.id}/content`,
    ]);
    expect(await readdir(join(directory, attachment.id))).toEqual([]);
  });

  it("logs unsuccessful background downloads without failing preparation", async () => {
    const log = vi.fn();
    const request = vi.fn<HostTransport["request"]>(async () => {
      throw new Error("transport-private-detail");
    });
    const cache = await fixture(request, { error: log, info: vi.fn() });
    await expect(
      cache.prepare(prepare({ complete: true, inventory: [attachment] }, [])),
    ).resolves.toEqual(new Map());
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledExactlyOnceWith("Attachment cache reconcile failed", {
        threadId: attachment.threadId,
      }),
    );
    await cache.clear(attachment.threadId);
  });
});
