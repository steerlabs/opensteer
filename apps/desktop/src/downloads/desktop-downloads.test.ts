import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId } from "@opensteer/core";
import type { DownloadItem, Session, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { DesktopDownloads } from "./desktop-downloads.js";

const shellMocks = vi.hoisted(() => ({
  openPath: vi.fn(async () => ""),
  showItemInFolder: vi.fn(),
}));
vi.mock("electron", () => ({ app: {}, shell: shellMocks }));

it("holds the originating page until all of its downloads settle, including cancellation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opensteer-download-policy-"));
  const downloads = new DesktopDownloads({
    directory: () => root,
    staging: path.join(root, "staging"),
  });
  const session = Object.assign(new EventEmitter(), { setDownloadPath: vi.fn() });
  downloads.accept(session as unknown as Session);
  const item = () =>
    Object.assign(new EventEmitter(), {
      getFilename: () => "file.bin",
      getURL: () => "https://site.test/file",
      getTotalBytes: () => 100,
      getReceivedBytes: () => 0,
      setSavePath: vi.fn(),
      cancel: vi.fn(),
    });
  const first = item(),
    second = item(),
    other = item();
  const start = (transfer: ReturnType<typeof item>, id: number) =>
    session.emit(
      "will-download",
      { preventDefault: vi.fn() },
      transfer as unknown as DownloadItem,
      { id } as WebContents,
    );
  try {
    start(first, 7);
    start(second, 7);
    start(other, 8);
    expect(downloads.active(7)).toBe(true);
    first.emit("done", {}, "cancelled");
    expect(downloads.active(7)).toBe(true);
    second.emit("updated", {}, "interrupted");
    expect(downloads.active(7)).toBe(true);
    second.emit("done", {}, "cancelled");
    expect(downloads.active(7)).toBe(false);
    expect(downloads.active(8)).toBe(true);
    other.emit("done", {}, "cancelled");
    expect(downloads.active(8)).toBe(false);
  } finally {
    await downloads.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("scopes downloads per Home so a Home's own UI sees and acts only on its own downloads", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opensteer-download-scope-"));
  const downloads = new DesktopDownloads({
    directory: () => root,
    staging: path.join(root, "staging"),
  });
  const homeA = createId("deployment");
  const homeB = createId("deployment");
  const sessionA = Object.assign(new EventEmitter(), { setDownloadPath: vi.fn() });
  const sessionB = Object.assign(new EventEmitter(), { setDownloadPath: vi.fn() });
  downloads.accept(sessionA as unknown as Session, homeA);
  downloads.accept(sessionB as unknown as Session, () => homeB);

  const makeItem = (name: string) => {
    let saved = "";
    const item = Object.assign(new EventEmitter(), {
      getFilename: () => name,
      getURL: () => `https://${name}.test/file`,
      getTotalBytes: () => 5,
      getReceivedBytes: () => 5,
      setSavePath: vi.fn((target: string) => {
        saved = target;
      }),
      cancel: vi.fn(),
      savedPath: () => saved,
    });
    return item;
  };
  const itemA = makeItem("home-a.txt");
  const itemB = makeItem("home-b.txt");
  try {
    sessionA.emit(
      "will-download",
      { preventDefault: vi.fn() },
      itemA as unknown as DownloadItem,
      { id: 1 } as WebContents,
    );
    sessionB.emit(
      "will-download",
      { preventDefault: vi.fn() },
      itemB as unknown as DownloadItem,
      { id: 2 } as WebContents,
    );
    // Home A sees only Home A; Home B sees only Home B; stock sees both.
    expect(downloads.snapshot(homeA).downloads.map((d) => d.filename)).toEqual(["home-a.txt"]);
    expect(downloads.snapshot(homeB).downloads.map((d) => d.filename)).toEqual(["home-b.txt"]);
    expect(
      downloads
        .snapshot()
        .downloads.map((d) => d.filename)
        .sort(),
    ).toEqual(["home-a.txt", "home-b.txt"]);

    const idA = downloads.snapshot(homeA).downloads[0]!.id;
    const idB = downloads.snapshot(homeB).downloads[0]!.id;

    // Home A cannot cancel Home B's active download.
    expect(downloads.cancel(idB, homeA)).toEqual({ status: "missing" });
    expect(itemB.cancel).not.toHaveBeenCalled();

    // Complete Home B's download; Home A cannot open or reveal it, while Home B and stock can.
    await writeFile(itemB.savedPath(), "hello");
    itemB.emit("done", {}, "completed");
    await vi.waitFor(() => expect(downloads.snapshot(homeB).downloads[0]!.state).toBe("completed"));
    shellMocks.openPath.mockClear();
    shellMocks.showItemInFolder.mockClear();
    expect(await downloads.open(idB, homeA)).toEqual({ status: "missing" });
    expect(downloads.show(idB, homeA)).toEqual({ status: "missing" });
    expect(shellMocks.openPath).not.toHaveBeenCalled();
    expect(shellMocks.showItemInFolder).not.toHaveBeenCalled();
    expect(await downloads.open(idB, homeB)).toEqual({ status: "done" });
    expect(downloads.show(idB)).toEqual({ status: "done" });

    // Home A can cancel its own download.
    expect(downloads.cancel(idA, homeA)).toEqual({ status: "done" });
    expect(itemA.cancel).toHaveBeenCalledOnce();
    itemA.emit("done", {}, "cancelled");
  } finally {
    await downloads.close();
    await rm(root, { recursive: true, force: true });
  }
});
