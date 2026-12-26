import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StagedCrxInstall } from "./extensions/web-store.js";

const appEvents = new EventEmitter();
class FakeWindow extends EventEmitter {
  readonly id = 1;
  #destroyed = false;

  isDestroyed() {
    return this.#destroyed;
  }
  destroy() {
    this.#destroyed = true;
    this.emit("closed");
  }
}

vi.mock("electron", () => ({
  app: appEvents,
  BaseWindow: FakeWindow,
  BrowserWindow: FakeWindow,
  dialog: {},
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  nativeImage: {},
  session: { fromPartition: () => fakeSession().session },
  webContents: {},
}));

vi.mock("./extensions/web-store.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./extensions/web-store.js")>();
  return {
    ...original,
    fetchStoreUpdates: vi.fn(),
    stageCrx3FromUrl: vi.fn(),
    applyStoreUpdateIfSafe: vi.fn(),
    writeStoreLedger: vi.fn(original.writeStoreLedger),
  };
});

const { ProfileExtensions, isExtensionId, siteAccess } = await import("./profile-extensions.js");
const { ExtensionRouter } = await import("./extensions/extension-router.js");
const store = await import("./extensions/web-store.js");

const id = "abcdefghijklmnopabcdefghijklmnop";
const changedId = "ponmlkjihgfedcbaponmlkjihgfedcba";
const preloads = { apiPreloadPath: "/api.cjs", webStorePreloadPath: "/store.cjs" };

function fakeSession() {
  const scripts = new Map<string, Electron.PreloadScript>();
  const installed = new Map<string, Electron.Extension>();
  const extensions = Object.assign(new EventEmitter(), {
    getAllExtensions: () => [...installed.values()],
    getExtension: (extId: string) => installed.get(extId) ?? null,
    loadExtension: vi.fn(async (folder: string) => {
      const manifest = JSON.parse(await readFile(path.join(folder, "manifest.json"), "utf8"));
      const extension = {
        id: manifest.key === "changed-key" ? changedId : id,
        name: "Fixture",
        version: manifest.version,
        path: folder,
        manifest,
      } as Electron.Extension;
      installed.set(extension.id, extension);
      extensions.emit("extension-loaded", {}, extension);
      return extension;
    }),
    removeExtension: (extId: string) => {
      const extension = installed.get(extId);
      if (!extension) return;
      installed.delete(extId);
      extensions.emit("extension-unloaded", {}, extension);
    },
  });
  const raw = {
    extensions,
    cookies: new EventEmitter(),
    serviceWorkers: new EventEmitter(),
    getPreloadScripts: () => [...scripts.values()],
    registerPreloadScript: vi.fn((script: Electron.PreloadScript) =>
      scripts.set(script.id, script),
    ),
    unregisterPreloadScript: vi.fn((scriptId: string) => scripts.delete(scriptId)),
  };
  return { raw, session: raw as unknown as Electron.Session };
}

describe("an extension's site access, as Chrome words it at install", () => {
  it("names every website for broad host access or content scripts", () => {
    expect(siteAccess({ host_permissions: ["<all_urls>"] })).toBe(
      "It can read and change your data on all websites.",
    );
    expect(siteAccess({ content_scripts: [{ matches: ["*://*/*"] }] })).toBe(
      "It can read and change your data on all websites.",
    );
  });

  it("names a few sites, then counts the rest", () => {
    expect(siteAccess({ host_permissions: ["https://*.example.com/*"] })).toBe(
      "It can read and change your data on example.com.",
    );
    expect(
      siteAccess({
        host_permissions: ["https://a.test/*"],
        content_scripts: [{ matches: ["https://b.test/*"] }],
      }),
    ).toBe("It can read and change your data on a.test and b.test.");
    expect(
      siteAccess({
        host_permissions: ["https://a.test/*", "https://b.test/*", "https://c.test/*"],
      }),
    ).toBe("It can read and change your data on a.test and 2 other sites.");
  });

  it("reads Manifest V2 host permissions and says nothing without site access", () => {
    expect(siteAccess({ manifest_version: 2, permissions: ["storage", "https://a.test/*"] })).toBe(
      "It can read and change your data on a.test.",
    );
    expect(siteAccess({ permissions: ["storage"] })).toBeNull();
    expect(siteAccess(null)).toBeNull();
  });
});

it("recognizes Chrome extension IDs", () => {
  expect(isExtensionId("abcdefghijklmnopabcdefghijklmnop")).toBe(true);
  expect(isExtensionId("abcdefghijklmnopabcdefghijklmnoq")).toBe(false);
  expect(isExtensionId("short")).toBe(false);
});

describe("profile extension lifecycle", () => {
  let directory: string;
  let profiles: ReturnType<typeof ProfileExtensions.for>[];

  beforeEach(async () => {
    directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "opensteer-profile-extensions-")),
    );
    profiles = [];
  });

  afterEach(async () => {
    await Promise.all(profiles.map((profile) => profile.close()));
    await rm(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function open(session: Electron.Session) {
    const profile = ProfileExtensions.for(session, directory, { preloads });
    profiles.push(profile);
    return profile;
  }

  async function writeManifest(folder: string, version: string, permissions: string[] = []) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(folder, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "Fixture",
        version,
        permissions,
        key: "fixture",
      }),
    );
  }

  function stage(version: string, permissions: string[] = []) {
    const dirName = `${version}_0`;
    const committed = path.join(directory, "Extensions", id, dirName);
    return {
      extensionId: id,
      version,
      manifest: { manifest_version: 3, version, permissions },
      stagingDir: "/staged",
      cleanup: vi.fn(async () => undefined),
      commit: vi.fn(async () => {
        await writeManifest(committed, version, permissions);
        return { path: committed, dirName };
      }),
    } satisfies StagedCrxInstall;
  }

  it("emits one install and one explicit update, with no reopen event", async () => {
    const { session } = fakeSession();
    const installed = vi.spyOn(ExtensionRouter.prototype, "sendToExtension");
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "1.0");
    const profile = open(session);
    await expect(profile.loadUnpacked(folder)).resolves.toBe(id);
    expect(installed).toHaveBeenCalledExactlyOnceWith(id, "runtime.onInstalled", {
      reason: "install",
    });
    await writeManifest(folder, "2.0");
    await expect(profile.loadUnpacked(folder)).resolves.toBe(id);
    expect(installed.mock.calls).toEqual([
      [id, "runtime.onInstalled", { reason: "install" }],
      [id, "runtime.onInstalled", { reason: "update", previousVersion: "1.0" }],
    ]);

    await profile.close();
    const reopened = open(session);
    await reopened.ready();
    expect(reopened.describe()).toMatchObject([{ id, version: "2.0" }]);
    expect(installed).toHaveBeenCalledTimes(2);
    await reopened.loadUnpacked(folder);
    expect(installed).toHaveBeenLastCalledWith(id, "runtime.onInstalled", {
      reason: "update",
      previousVersion: "2.0",
    });
  });

  it("does not emit an install event for a failed load", async () => {
    const { raw, session } = fakeSession();
    const installed = vi.spyOn(ExtensionRouter.prototype, "sendToExtension");
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "1.0");
    const profile = open(session);
    raw.extensions.loadExtension.mockRejectedValueOnce(new Error("Invalid fixture."));
    await expect(profile.loadUnpacked(folder)).rejects.toThrow("Invalid fixture.");
    expect(installed).not.toHaveBeenCalled();
    await expect(profile.loadUnpacked(folder)).resolves.toBe(id);
    expect(installed).toHaveBeenCalledExactlyOnceWith(id, "runtime.onInstalled", {
      reason: "install",
    });
  });

  it("recovers the previous unpacked version after a transient startup load failure", async () => {
    const { session, raw } = fakeSession();
    const installed = vi.spyOn(ExtensionRouter.prototype, "sendToExtension");
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "1.0");
    const profile = open(session);
    await profile.loadUnpacked(folder);
    await profile.close();

    raw.extensions.loadExtension.mockRejectedValueOnce(
      new Error("Folder temporarily unavailable."),
    );
    const reopened = open(session);
    await reopened.ready();
    expect(reopened.describe()).toEqual([]);
    await writeManifest(folder, "2.0");
    await reopened.loadUnpacked(folder);
    expect(installed).toHaveBeenCalledTimes(2);
    expect(installed).toHaveBeenLastCalledWith(id, "runtime.onInstalled", {
      reason: "update",
      previousVersion: "1.0",
    });
  });

  it("installs a new identity when the manifest key changes in an existing unpacked folder", async () => {
    const { session } = fakeSession();
    const installed = vi.spyOn(ExtensionRouter.prototype, "sendToExtension");
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "1.0");
    const profile = open(session);
    await expect(profile.loadUnpacked(folder)).resolves.toBe(id);

    const file = path.join(folder, "manifest.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...manifest, key: "changed-key" }));
    await expect(profile.loadUnpacked(folder)).resolves.toBe(changedId);
    expect(installed.mock.calls).toEqual([
      [id, "runtime.onInstalled", { reason: "install" }],
      [changedId, "runtime.onInstalled", { reason: "install" }],
    ]);
    expect(profile.describe()).toMatchObject([{ id: changedId, version: "1.0" }]);
    const list = path.join(directory, "Extensions", "unpacked.json");
    expect(JSON.parse(await readFile(list, "utf8"))).toEqual([
      { path: folder, id: changedId, version: "1.0" },
    ]);
  });

  it("reads legacy unpacked paths and records their identity without replaying install", async () => {
    const { session } = fakeSession();
    const installed = vi.spyOn(ExtensionRouter.prototype, "sendToExtension");
    const folder = path.join(directory, "unpacked");
    const extensions = path.join(directory, "Extensions");
    await writeManifest(folder, "1.0");
    await mkdir(extensions, { mode: 0o700 });
    const list = path.join(extensions, "unpacked.json");
    await writeFile(list, JSON.stringify([folder]), { mode: 0o600 });
    const profile = open(session);
    await profile.ready();
    expect(profile.describe()).toMatchObject([{ id, version: "1.0" }]);
    expect(JSON.parse(await readFile(list, "utf8"))).toEqual([
      { path: folder, id, version: "1.0" },
    ]);
    expect(installed).not.toHaveBeenCalled();
  });

  it.each(["store.json", "unpacked.json"])(
    "loads the other extensions when %s can't be read, and never writes over it",
    async (unreadable) => {
      const { session } = fakeSession();
      const extensions = path.join(directory, "Extensions");
      const folder = path.join(directory, "unpacked");
      await writeManifest(folder, "1.0");
      await writeManifest(path.join(extensions, id, "1.0_0"), "1.0");
      const lists = {
        "store.json": JSON.stringify({ [id]: { version: "1.0", dirName: "1.0_0" } }),
        "unpacked.json": JSON.stringify([folder]),
        [unreadable]: "{ cut off",
      };
      for (const [name, text] of Object.entries(lists))
        await writeFile(path.join(extensions, name), text, { mode: 0o600 });
      vi.mocked(store.stageCrx3FromUrl).mockResolvedValue({
        ...stage("1.0"),
        extensionId: changedId,
      });
      const profile = open(session);
      await profile.ready();
      expect(profile.describe()).toMatchObject([{ id }]);

      // The folder has the Store extension's ID, so loading it would take that one off its list.
      const added =
        unreadable === "store.json"
          ? profile.installFromStore(changedId)
          : profile.loadUnpacked(folder);
      await expect(added).rejects.toThrow();
      expect(profile.describe()).toMatchObject([{ id }]);
      for (const [name, text] of Object.entries(lists))
        if (name !== "unpacked.json" || unreadable === name)
          expect(await readFile(path.join(extensions, name), "utf8")).toBe(text);
    },
  );

  it("leaves both lists as they were when a folder can't take a Store extension's place", async () => {
    const { session } = fakeSession();
    const extensions = path.join(directory, "Extensions");
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "2.0");
    const profile = open(session);
    vi.mocked(store.stageCrx3FromUrl).mockResolvedValue(stage("1.0"));
    await profile.installFromStore(id);
    vi.mocked(store.writeStoreLedger).mockRejectedValueOnce(new Error("The disk is full."));
    await expect(profile.loadUnpacked(folder)).rejects.toThrow("The disk is full.");
    const list = async (name: string) =>
      JSON.parse(await readFile(path.join(extensions, name), "utf8"));
    expect(await list("unpacked.json")).toEqual([]);
    expect(await list("store.json")).toEqual({ [id]: { version: "1.0", dirName: "1.0_0" } });
  });

  it("keeps a Store extension it can't load now on the list, through the next install too", async () => {
    const { session } = fakeSession();
    const extensions = path.join(directory, "Extensions");
    const ledger = path.join(extensions, "store.json");
    const away = { [changedId]: { version: "3.0", dirName: "3.0_0" } };
    await mkdir(extensions, { mode: 0o700 });
    await writeFile(ledger, JSON.stringify(away), { mode: 0o600 });
    const profile = open(session);
    await profile.ready();
    vi.mocked(store.stageCrx3FromUrl).mockResolvedValue(stage("1.0"));
    await profile.installFromStore(id);
    expect(JSON.parse(await readFile(ledger, "utf8"))).toEqual({
      ...away,
      [id]: { version: "1.0", dirName: "1.0_0" },
    });
  });

  it("dispatches Store install and update only after the persisted ledger commits", async () => {
    vi.useFakeTimers();
    const { session } = fakeSession();
    const installed = vi.spyOn(ExtensionRouter.prototype, "sendToExtension");
    const profile = open(session);
    const initial = stage("1.0");
    const update = stage("2.0");
    const refused = stage("3.0", ["cookies"]);
    const pendingUpdates = [
      { id, version: "2.0", url: "https://example.test/update" },
      { id, version: "3.0", url: "https://example.test/permissions" },
    ];
    vi.mocked(store.stageCrx3FromUrl).mockResolvedValue(initial);
    vi.mocked(store.fetchStoreUpdates).mockResolvedValueOnce(pendingUpdates);
    vi.mocked(store.applyStoreUpdateIfSafe)
      .mockImplementationOnce(({ commitUnderLock }) => commitUnderLock(update))
      .mockImplementationOnce(({ commitUnderLock }) => commitUnderLock(refused));

    await expect(profile.installFromStore(id)).resolves.toMatchObject({ version: "1.0" });
    await expect(profile.installFromStore(id)).resolves.toMatchObject({ version: "1.0" });
    expect(initial.commit).toHaveBeenCalledOnce();
    expect(installed).toHaveBeenCalledExactlyOnceWith(id, "runtime.onInstalled", {
      reason: "install",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(refused.cleanup).toHaveBeenCalledOnce());
    expect(profile.describe()).toMatchObject([{ id, version: "2.0" }]);
    expect(installed.mock.calls).toEqual([
      [id, "runtime.onInstalled", { reason: "install" }],
      [id, "runtime.onInstalled", { reason: "update", previousVersion: "1.0" }],
    ]);
    await profile.close();
    const reopened = open(session);
    await reopened.ready();
    expect(reopened.describe()).toMatchObject([{ id, version: "2.0" }]);
    expect(installed).toHaveBeenCalledTimes(2);
  });

  it("restores the installed Store version after a failed update without emitting an event", async () => {
    vi.useFakeTimers();
    const { session, raw } = fakeSession();
    const installed = vi.spyOn(ExtensionRouter.prototype, "sendToExtension");
    const profile = open(session);
    vi.mocked(store.stageCrx3FromUrl).mockResolvedValue(stage("1.0"));
    await profile.installFromStore(id);
    vi.mocked(store.fetchStoreUpdates).mockResolvedValueOnce([
      { id, version: "2.0", url: "https://example.test/update" },
    ]);
    vi.mocked(store.applyStoreUpdateIfSafe).mockImplementationOnce(({ commitUnderLock }) =>
      commitUnderLock(stage("2.0")),
    );
    raw.extensions.loadExtension.mockRejectedValueOnce(new Error("Update failed."));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(raw.extensions.loadExtension).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(profile.describe()).toMatchObject([{ id, version: "1.0" }]));
    expect(installed).toHaveBeenCalledExactlyOnceWith(id, "runtime.onInstalled", {
      reason: "install",
    });
  });

  it("keeps empty profiles lazy without preloads, windows, observers, or store.json writes", async () => {
    const { session, raw } = fakeSession();
    const profile = open(session);
    await profile.ready();
    expect(raw.getPreloadScripts()).toEqual([]);
    expect(raw.registerPreloadScript).not.toHaveBeenCalled();
    expect(appEvents.listenerCount("web-contents-created")).toBe(0);
    await expect(readFile(path.join(directory, "Extensions", "store.json"))).rejects.toThrow();
    await profile.close();
  });

  it("unregisters only its two preloads and tears down all profile observers on close", async () => {
    const { session, raw } = fakeSession();
    raw.registerPreloadScript({ id: "unrelated", type: "frame", filePath: "/unrelated.cjs" });
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "1.0");
    const profile = open(session);
    await profile.loadUnpacked(folder);
    expect(raw.getPreloadScripts().map((script) => script.id)).toEqual([
      "unrelated",
      "opensteer-chrome-extension-api",
      "opensteer-chrome-extension-api-sw",
    ]);
    expect(appEvents.listenerCount("web-contents-created")).toBe(1);
    await Promise.all([profile.close(), profile.close()]);
    expect(raw.unregisterPreloadScript.mock.calls).toEqual([
      ["opensteer-chrome-extension-api"],
      ["opensteer-chrome-extension-api-sw"],
    ]);
    expect(raw.getPreloadScripts().map((script) => script.id)).toEqual(["unrelated"]);
    expect(raw.extensions.eventNames()).toEqual([]);
    expect(raw.serviceWorkers.eventNames()).toEqual([]);
    expect(raw.cookies.eventNames()).toEqual([]);
    expect(appEvents.listenerCount("web-contents-created")).toBe(0);
    expect(ProfileExtensions.of(session)).toBeNull();
  });

  it("can close before startup and reopen the same session without waiting on itself", async () => {
    const { session, raw } = fakeSession();
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "1.0");
    const extensions = path.join(directory, "Extensions");
    await mkdir(extensions, { mode: 0o700 });
    await writeFile(path.join(extensions, "unpacked.json"), JSON.stringify([folder]), {
      mode: 0o600,
    });
    const initial = open(session);
    const closing = initial.close();
    const next = open(session);
    await closing;
    await next.ready();
    expect(raw.registerPreloadScript).toHaveBeenCalledTimes(2);
    expect(ProfileExtensions.of(session)).toBe(next);
  });

  it("unwinds preloads and observers if runtime attachment fails partway through", async () => {
    const { session, raw } = fakeSession();
    const folder = path.join(directory, "unpacked");
    await writeManifest(folder, "1.0");
    const extensions = path.join(directory, "Extensions");
    await mkdir(extensions, { mode: 0o700 });
    await writeFile(path.join(extensions, "unpacked.json"), JSON.stringify([folder]), {
      mode: 0o600,
    });
    const isolated = fakeSession();
    isolated.raw.registerPreloadScript.mockImplementationOnce(() => {
      throw new Error("Store preload registration failed.");
    });
    const electron = await import("electron");
    vi.spyOn(electron.session, "fromPartition").mockReturnValueOnce(isolated.session);
    const profile = open(session);
    await profile.ready();

    expect(raw.getPreloadScripts()).toEqual([]);
    expect(raw.extensions.eventNames()).toEqual([]);
    expect(raw.serviceWorkers.eventNames()).toEqual([]);
    expect(raw.cookies.eventNames()).toEqual([]);
    expect(appEvents.listenerCount("web-contents-created")).toBe(0);
  });
});
