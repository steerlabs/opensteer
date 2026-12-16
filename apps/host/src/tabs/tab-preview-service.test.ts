import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TabId, UserId } from "@opensteer/core";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiskTabPreviewBlobStore } from "./tab-preview-store.js";
import {
  parseWebpDimensions,
  TAB_PREVIEW_MAX_HEIGHT,
  TAB_PREVIEW_MAX_WIDTH,
  TabPreviewService,
  type TabPreviewRepository,
} from "./tab-preview-service.js";

const ownerA = "usr_00000000-0000-4000-8000-000000000001" as UserId;
const ownerB = "usr_00000000-0000-4000-8000-000000000002" as UserId;
const tab1 = "tab_00000000-0000-4000-8000-000000000001" as TabId;
const tab2 = "tab_00000000-0000-4000-8000-000000000002" as TabId;

class MemoryTabPreviewRepo implements TabPreviewRepository {
  readonly rows = new Map<
    string,
    {
      ownerId: UserId;
      tabId: TabId;
      generation: number;
      guest: boolean;
      ref: string | null;
      width: number | null;
      height: number | null;
    }
  >();

  seed(ownerId: UserId, tabId: TabId, options: { generation?: number; guest?: boolean } = {}) {
    this.rows.set(`${ownerId}:${tabId}`, {
      ownerId,
      tabId,
      generation: options.generation ?? 1,
      guest: options.guest ?? false,
      ref: null,
      width: null,
      height: null,
    });
  }

  async allowsPreview(ownerId: UserId, tabId: TabId) {
    const row = this.rows.get(`${ownerId}:${tabId}`);
    return Boolean(row && !row.guest);
  }

  async setPreview(
    ownerId: UserId,
    tabId: TabId,
    input: {
      readonly generation?: number | undefined;
      readonly ref: string;
      readonly width: number;
      readonly height: number;
    },
  ) {
    const row = this.rows.get(`${ownerId}:${tabId}`);
    if (!row || row.guest) return { updated: false, previousRef: null };
    if (input.generation !== undefined && row.generation !== input.generation)
      return { updated: false, previousRef: null };
    if (row.ref === input.ref && row.width === input.width && row.height === input.height)
      return { updated: false, previousRef: null };
    const previousRef = row.ref;
    row.ref = input.ref;
    row.width = input.width;
    row.height = input.height;
    return { updated: true, previousRef };
  }

  async clearPreview(ownerId: UserId, tabId: TabId) {
    const row = this.rows.get(`${ownerId}:${tabId}`);
    if (!row || row.ref === null) return null;
    const prev = row.ref;
    row.ref = null;
    row.width = null;
    row.height = null;
    return prev;
  }

  async hasPreview(ownerId: UserId, tabId: TabId, ref: string) {
    return this.rows.get(`${ownerId}:${tabId}`)?.ref === ref;
  }

  activePreviewRefs() {
    return [...this.rows.values()].flatMap((row) =>
      row.ref ? [{ ownerId: row.ownerId, tabId: row.tabId, ref: row.ref }] : [],
    );
  }
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "opensteer-tab-preview-"));
  dirs.push(dir);
  return dir;
}

describe("TabPreviewService", () => {
  it.each([
    [1000, 2000, 320, 640],
    [390, 752, 332, 640],
    [382, 575, 382, 575],
    [1280, 720, 512, 288],
    [1000, 9000, 256, 640],
  ])(
    "fits %i × %i within the preview budget and serves owner-scoped bytes",
    async (width, height, w, h) => {
      const dir = await tempDir();
      const repo = new MemoryTabPreviewRepo();
      repo.seed(ownerA, tab1);
      const service = new TabPreviewService({ repository: repo, dataDirectory: dir });

      const jpeg = await sharp({
        create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } },
      })
        .jpeg({ quality: 85 })
        .toBuffer();

      const preview = await service.put(ownerA, tab1, { bytes: jpeg, force: true });
      expect(preview).not.toBeNull();
      expect(preview!.width).toBeLessThanOrEqual(TAB_PREVIEW_MAX_WIDTH);
      expect(preview!.height).toBeLessThanOrEqual(TAB_PREVIEW_MAX_HEIGHT);
      expect(preview).toMatchObject({ width: w, height: h });

      const fetched = await service.get(ownerA, tab1, preview!.ref);
      expect(fetched).not.toBeNull();
      expect(parseWebpDimensions(fetched!)).toEqual({
        width: w,
        height: h,
      });

      // Different owner cannot read the preview even with the exact ref.
      expect(await service.get(ownerB, tab1, preview!.ref)).toBeNull();
    },
  );

  it("uses validate-fast path for canonical WebP without re-encoding", async () => {
    const dir = await tempDir();
    const repo = new MemoryTabPreviewRepo();
    repo.seed(ownerA, tab1);
    const service = new TabPreviewService({ repository: repo, dataDirectory: dir });

    const webp = await sharp({
      create: { width: 320, height: 640, channels: 3, background: { r: 240, g: 80, b: 40 } },
    })
      .webp({ quality: 60 })
      .toBuffer();

    const preview = await service.put(ownerA, tab1, { bytes: webp, force: true });
    expect(preview).toMatchObject({ width: 320, height: 640 });
    const fetched = await service.get(ownerA, tab1, preview!.ref);
    expect(fetched?.equals(webp)).toBe(true);
  });

  it("refuses Guest tabs and stale generations, and deletes previews on suppression", async () => {
    const dir = await tempDir();
    const repo = new MemoryTabPreviewRepo();
    repo.seed(ownerA, tab1, { generation: 2 });
    repo.seed(ownerA, tab2, { guest: true });
    const service = new TabPreviewService({ repository: repo, dataDirectory: dir });

    const webp = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .webp({ quality: 60 })
      .toBuffer();

    // Guest tab is never stored and leaves zero files on disk.
    expect(await service.put(ownerA, tab2, { bytes: webp, force: true })).toBeNull();
    const previewDir = path.join(dir, "tab-previews");
    expect(await readdir(previewDir).catch(() => [])).toEqual([]);
    // Stale generation is rejected.
    expect(await service.put(ownerA, tab1, { bytes: webp, generation: 1, force: true })).toBeNull();
    // Current generation succeeds.
    const saved = await service.put(ownerA, tab1, { bytes: webp, generation: 2, force: true });
    expect(saved).not.toBeNull();

    // Suppression deletes existing preview and blocks subsequent captures until unsuppressed.
    await service.suppress(ownerA, tab1);
    expect(await service.get(ownerA, tab1, saved!.ref)).toBeNull();
    expect(await service.put(ownerA, tab1, { bytes: webp, generation: 2, force: true })).toBeNull();

    service.unsuppress(ownerA, tab1);
    expect(
      await service.put(ownerA, tab1, { bytes: webp, generation: 2, force: true }),
    ).not.toBeNull();
  });

  it("sweeps orphaned files on startup while keeping active previews", async () => {
    const dir = await tempDir();
    const repo = new MemoryTabPreviewRepo();
    repo.seed(ownerA, tab1);
    repo.seed(ownerA, tab2);
    const service = new TabPreviewService({ repository: repo, dataDirectory: dir });

    const webp = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 60, g: 90, b: 120 } },
    })
      .webp({ quality: 60 })
      .toBuffer();

    const p1 = await service.put(ownerA, tab1, { bytes: webp, force: true });
    const p2 = await service.put(ownerA, tab2, { bytes: webp, force: true });
    expect(p1).not.toBeNull();
    expect(p2).not.toBeNull();

    // Simulate tab2 deleted directly in DB (e.g. purge / profile delete) without deleting its file.
    repo.rows.delete(`${ownerA}:${tab2}`);
    expect(await service.sweep(repo.activePreviewRefs())).toBe(1);
    expect(await service.get(ownerA, tab1, p1!.ref)).not.toBeNull();
  });

  it("fences a replaced picture during a blob write and a protected picture during a read", async () => {
    const repo = new MemoryTabPreviewRepo();
    repo.seed(ownerA, tab1);
    const blobs = new DiskTabPreviewBlobStore(await tempDir());
    const service = new TabPreviewService({ repository: repo, blobs });
    const bytes = await sharp({
      create: { width: 320, height: 240, channels: 3, background: "#369" },
    })
      .webp()
      .toBuffer();
    let current = true;
    const put = blobs.put.bind(blobs);
    vi.spyOn(blobs, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      current = false;
    });
    expect(await service.put(ownerA, tab1, { bytes, isCurrent: () => current })).toBeNull();
    expect(repo.activePreviewRefs()).toEqual([]);
    expect(await service.sweep(repo.activePreviewRefs())).toBe(0);

    const saved = await service.put(ownerA, tab1, { bytes });
    const get = blobs.get.bind(blobs);
    vi.spyOn(blobs, "get").mockImplementationOnce(async (...args) => {
      const data = await get(...args);
      await service.suppress(ownerA, tab1);
      service.unsuppress(ownerA, tab1);
      return data;
    });
    expect(await service.get(ownerA, tab1, saved!.ref)).toBeNull();
    expect(await service.put(ownerA, tab1, { bytes })).not.toBeNull();
  });
});
