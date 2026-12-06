import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId } from "@opensteer/core";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import type { DownloadItem, Session, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { DesktopDownloads, desktopWindowDownloadOwner } from "./desktop-downloads.js";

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

it("tags main-window downloads with a Home only when initiated by that Home's admitted UI origin", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opensteer-download-window-owner-"));
  const downloads = new DesktopDownloads({
    directory: () => root,
    staging: path.join(root, "staging"),
  });
  const homeA = createId("deployment");
  const homeB = createId("deployment");
  const originA = desktopHomeUiOrigin(homeA);
  const originB = desktopHomeUiOrigin(homeB);
  let admitted: string | null = originB;
  const admits = (origin: string) => origin === admitted;

  const windowSession = Object.assign(new EventEmitter(), { setDownloadPath: vi.fn() });
  const browserSession = Object.assign(new EventEmitter(), { setDownloadPath: vi.fn() });
  downloads.accept(windowSession as unknown as Session, (item) =>
    desktopWindowDownloadOwner(item, admits),
  );
  // Browser-runtime sessions keep their explicit deploymentId.
  downloads.accept(browserSession as unknown as Session, homeA);

  const makeItem = (name: string, initiatorOrigin: string) =>
    Object.assign(new EventEmitter(), {
      getFilename: () => name,
      getURL: () => `https://${name}.test/file`,
      getInitiatorOrigin: () => initiatorOrigin,
      getTotalBytes: () => 5,
      getReceivedBytes: () => 5,
      setSavePath: vi.fn(),
      cancel: vi.fn(),
    });

  const emit = (session: EventEmitter, item: ReturnType<typeof makeItem>, windowUrl: string) =>
    session.emit(
      "will-download",
      { preventDefault: vi.fn() },
      item as unknown as DownloadItem,
      { id: 1, getURL: () => windowUrl } as unknown as WebContents,
    );

  // Stock download started while A was selected that arrives after switching to B's custom UI:
  // window URL is now originB, but initiatorOrigin is app://opensteer -> stock-only (null).
  const stockDelayed = makeItem("stock-from-a.txt", "app://opensteer");
  // Unknown provenance (empty or opaque "null") and embedded plugin downloads -> stock-only.
  const unknown = makeItem("unknown.txt", "");
  const opaque = makeItem("opaque.txt", "null");
  const plugin = makeItem("plugin.txt", "https://abc.apps.example.test");
  // Revoked Home A download arriving after switching to Home B -> stock-only.
  const revokedA = makeItem("revoked-a.txt", originA);
  // Admitted Home B download -> tagged homeB.
  const admittedB = makeItem("admitted-b.txt", originB);
  // Browser-runtime download for Home A -> explicitly tagged homeA regardless of initiator.
  const browserA = makeItem("browser-a.txt", "https://external.example");

  try {
    emit(windowSession, stockDelayed, `${originB}/`);
    emit(windowSession, unknown, `${originB}/`);
    emit(windowSession, opaque, `${originB}/`);
    emit(windowSession, plugin, `${originB}/`);
    emit(windowSession, revokedA, `${originB}/`);
    emit(windowSession, admittedB, `${originB}/`);
    emit(browserSession, browserA, "https://external.example");

    // Home B sees ONLY its own admitted Home UI download, never stock/unknown/plugin/revoked-A/browser-A.
    expect(downloads.snapshot(homeB).downloads.map((d) => d.filename)).toEqual(["admitted-b.txt"]);
    // Home A sees ONLY its explicit browser-runtime download.
    expect(downloads.snapshot(homeA).downloads.map((d) => d.filename)).toEqual(["browser-a.txt"]);
    // Stock sees every download, including stock-only and unknown-provenance ones.
    expect(
      downloads
        .snapshot()
        .downloads.map((d) => d.filename)
        .sort(),
    ).toEqual([
      "admitted-b.txt",
      "browser-a.txt",
      "opaque.txt",
      "plugin.txt",
      "revoked-a.txt",
      "stock-from-a.txt",
      "unknown.txt",
    ]);

    const stockDelayedId = downloads
      .snapshot()
      .downloads.find((d) => d.filename === "stock-from-a.txt")!.id;
    expect(downloads.cancel(stockDelayedId, homeB)).toEqual({ status: "missing" });
    expect(stockDelayed.cancel).not.toHaveBeenCalled();

    // Revoking Home B prevents subsequent Home B downloads from being tagged Home B.
    admitted = null;
    const afterRevoke = makeItem("after-revoke.txt", originB);
    emit(windowSession, afterRevoke, `${originB}/`);
    expect(downloads.snapshot(homeB).downloads.map((d) => d.filename)).toEqual(["admitted-b.txt"]);

    for (const item of [
      stockDelayed,
      unknown,
      opaque,
      plugin,
      revokedA,
      admittedB,
      browserA,
      afterRevoke,
    ])
      item.emit("done", {}, "cancelled");
  } finally {
    await downloads.close();
    await rm(root, { recursive: true, force: true });
  }
});
