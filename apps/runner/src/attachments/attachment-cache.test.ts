import * as crypto from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createId, impossibleOnWindows } from "@opensteer/core";
import type { RunAttachmentPlan } from "@opensteer/protocol";
import { createHostTransport, type HostTransport } from "@opensteer/runner-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentCache, attachmentFileName } from "./attachment-cache.js";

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

function response(body: Buffer | object, statusCode = 200): IncomingMessage {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  return Object.assign(Readable.from([bytes]), { statusCode }) as unknown as IncomingMessage;
}

async function fixture(request: HostTransport["request"]) {
  const root = await mkdtemp(join(tmpdir(), "opensteer-attachment-test-"));
  roots.push(root);
  return new AttachmentCache({
    root,
    hostTransport: { ...host, request },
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

  it("materializes all inline inventory files before returning and stages partials outside the Thread directory", async () => {
    const extra = { ...attachment, id: createId("attachment"), name: "earlier.bin" };
    const extraStarted = Promise.withResolvers<void>();
    const releaseExtra = Promise.withResolvers<void>();
    const request = vi.fn<HostTransport["request"]>(async (path, init) => {
      expect(init?.headers).toEqual({ authorization: "Bearer current-run-token" });
      if (path.includes(extra.id)) {
        extraStarted.resolve();
        await releaseExtra.promise;
        return response(bytes);
      }
      expect(path).toBe(`/v1/runner/attachments/${attachment.id}/content`);
      return response(bytes);
    });
    const cache = await fixture(request);
    const directory = await cache.directory(attachment.threadId);
    const preparation = cache.prepare(
      prepare({ complete: true, inventory: [attachment, extra] }, [attachment.id]),
    );
    await extraStarted.promise;
    // Partial files are staged outside the Thread directory so readers never see them.
    expect(await readdir(join(directory, extra.id))).toEqual([]);
    releaseExtra.resolve();
    const result = await preparation;
    expect([...result.keys()].sort()).toEqual([attachment.id, extra.id].sort());
    expect(await readFile(result.get(attachment.id)!.path)).toEqual(bytes);
    expect(await readFile(result.get(extra.id)!.path)).toEqual(bytes);
    expect(request).toHaveBeenCalledTimes(2);
    // Prunes files no longer in the complete inline inventory on the next prepare.
    await cache.prepare(prepare({ complete: true, inventory: [attachment] }));
    expect(await readdir(directory)).toEqual([attachment.id]);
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

  it("pages incomplete inventory, prunes removed files, and downloads all authorized files before returning", async () => {
    const extra = { ...attachment, id: createId("attachment"), name: "older.bin" };
    const page = Promise.withResolvers<IncomingMessage>();
    const request = vi.fn<HostTransport["request"]>(async (path) =>
      path === "/v1/runner/attachments" ? page.promise : response(bytes),
    );
    const cache = await fixture(request);
    const directory = await cache.directory(attachment.threadId);
    const removed = createId("attachment");
    await mkdir(join(directory, removed));
    const preparation = cache.prepare(prepare({ complete: false, inventory: [attachment] }));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(await readdir(directory)).toContain(removed);
    page.resolve(response({ attachments: [attachment, extra], nextCursor: null }));
    const result = await preparation;
    expect([...result.keys()].sort()).toEqual([attachment.id, extra.id].sort());
    expect(await readFile(join(directory, extra.id, extra.name))).toEqual(bytes);
    expect(await readdir(directory)).not.toContain(removed);
    const [inventoryRequest, ...downloads] = request.mock.calls.map(([path]) => path);
    expect(inventoryRequest).toBe("/v1/runner/attachments");
    expect(downloads.sort()).toEqual(
      [
        `/v1/runner/attachments/${attachment.id}/content`,
        `/v1/runner/attachments/${extra.id}/content`,
      ].sort(),
    );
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
      expect(resolved.size).toBe(101);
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

  it.each(["file", "link"])(
    "delivers the required attachment when an earlier one has a %s in place of its folder",
    async (kind) => {
      const earlier = { ...attachment, id: createId("attachment") };
      const request = vi.fn<HostTransport["request"]>(async () => response(bytes));
      const cache = await fixture(request);
      const folder = join(await cache.directory(attachment.threadId), earlier.id);
      let original = folder;
      if (kind === "link") {
        const target = await mkdtemp(join(tmpdir(), "opensteer-attachment-target-"));
        roots.push(target);
        original = join(target, earlier.name);
        await symlink(target, folder, "junction");
      }
      await writeFile(original, "keep me");

      const plan = { complete: true, inventory: [earlier, attachment] };
      const resolved = await cache.prepare(prepare(plan));
      expect([...resolved.keys()]).toEqual([attachment.id]);
      expect(await readFile(resolved.get(attachment.id)!.path)).toEqual(bytes);
      await expect(cache.prepare(prepare(plan, [earlier.id]))).rejects.toThrow();
      expect(request.mock.calls.map(([path]) => path)).toEqual([
        `/v1/runner/attachments/${attachment.id}/content`,
      ]);
      expect(await readFile(original, "utf8")).toBe("keep me");
    },
  );

  it.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
    "skips an unreadable attachment folder only when the file is optional",
    async () => {
      const cache = await fixture(async () => response(bytes));
      const folder = join(await cache.directory(attachment.threadId), attachment.id);
      await mkdir(folder, { mode: 0o000 });
      const plan = { complete: true, inventory: [attachment] };
      try {
        expect((await cache.prepare(prepare(plan, []))).size).toBe(0);
        await expect(cache.prepare(prepare(plan))).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        await chmod(folder, 0o700);
      }
    },
  );

  it("cleans up the staged file if an optional attachment folder disappears during download", async () => {
    const earlier = { ...attachment, id: createId("attachment") };
    const cache = await fixture(async (path) => {
      if (path.includes(earlier.id)) await rmdir(join(cache.root, earlier.threadId, earlier.id));
      return response(bytes);
    });
    const resolved = await cache.prepare(
      prepare({ complete: true, inventory: [earlier, attachment] }),
    );
    expect([...resolved.keys()]).toEqual([attachment.id]);
    expect(await readdir(join(cache.root, earlier.threadId))).toEqual([attachment.id]);
    expect(await readdir(join(cache.root, ".staging"))).toEqual([]);
  });

  it("skips a failed earlier file that is not required, but still refuses when required or cancelled", async () => {
    const earlier = { ...attachment, id: createId("attachment"), name: "earlier.txt" };
    const request = vi.fn<HostTransport["request"]>(async (path) =>
      path.includes(earlier.id) ? response({}, 404) : response(bytes),
    );
    const cache = await fixture(request);
    const resolved = await cache.prepare(
      prepare({ complete: true, inventory: [earlier, attachment] }, [attachment.id]),
    );
    expect([...resolved.keys()]).toEqual([attachment.id]);
    expect(await readFile(resolved.get(attachment.id)!.path)).toEqual(bytes);

    await expect(
      cache.prepare(prepare({ complete: true, inventory: [earlier, attachment] }, [earlier.id])),
    ).rejects.toMatchObject({ kind: "refused", status: 404 });

    const cancelled = new AbortController();
    const abortRequest = vi.fn<HostTransport["request"]>(async (_path, init) => {
      cancelled.abort(new Error("cancelled"));
      init?.signal?.throwIfAborted();
      return response(bytes);
    });
    const abortCache = await fixture(abortRequest);
    await expect(
      abortCache.prepare({
        ...prepare({ complete: true, inventory: [earlier] }, []),
        signal: cancelled.signal,
      }),
    ).rejects.toThrow("cancelled");
  });

  it("rewrites Windows-invalid attachment names on win32 and leaves POSIX names intact", () => {
    const withPlatform = (platform: NodeJS.Platform, run: () => void) => {
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { configurable: true, value: platform });
      try {
        run();
      } finally {
        if (descriptor) Object.defineProperty(process, "platform", descriptor);
      }
    };
    const cases: readonly (readonly [string, string, string])[] = [
      ["What now?.pdf", "What now_.pdf", ".pdf"],
      ["Plan: autumn.txt", "Plan_ autumn.txt", ".txt"],
      ['The "short" list.csv', "The _short_ list.csv", ".csv"],
      ["a<b>c|d*e.png", "a_b_c_d_e.png", ".png"],
      ["CON.txt", "_CON.txt", ".txt"],
      ["report.", "report", ""],
      ["notes. ", "notes", ""],
    ];

    withPlatform("win32", () => {
      for (const [input, expected, ending] of cases) {
        const result = attachmentFileName(input);
        expect(result).not.toMatch(/[<>:"|?*]/u);
        expect(result.endsWith(ending)).toBe(true);
        expect(impossibleOnWindows([result])).toBeUndefined();
        expect(result).toBe(expected);
      }
      expect(attachmentFileName("...")).toBe("attachment");
    });

    for (const platform of ["darwin", "linux"] as const) {
      withPlatform(platform, () => {
        for (const [input] of cases) {
          expect(attachmentFileName(input)).toBe(input.trim());
        }
      });
    }
  });
});
