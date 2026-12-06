import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId, type DeploymentId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import { DesktopHomeUi, type HomeUiWindow } from "./desktop-home-ui.js";
import { HomeUiBuildCache } from "./home-ui-cache.js";
import type { UiBuild, UiBuildId, UiBuildManifest, UiState } from "./home-ui-contract.js";
import type { HomeUiPreferences } from "./home-ui-preferences.js";
import type { HomeUiSource } from "./home-ui-source.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { force: true, recursive: true })));
});

const buildId = (n: number) =>
  `uib_00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as UiBuildId;

/** A Home whose active web build the test sets, serving each build's files. */
class FakeHome implements HomeUiSource {
  active: { readonly n: number; readonly compatible: boolean } | null = null;
  failGet = false;
  tamper = false;
  readonly get = vi.fn(async (): Promise<UiState> => {
    if (this.failGet) throw new Error("unreachable");
    const build: UiBuild | null = this.active && {
      buildId: buildId(this.active.n),
      platform: "web",
      createdAt: "2026-12-01T00:00:00.000Z",
      hostApiVersion: 1,
      compatible: this.active.compatible,
      fileCount: 1,
      sizeBytes: 10,
      author: { kind: "run" },
    };
    return {
      sourceRevision: null,
      hostApiVersion: 1,
      platforms: {
        web: { active: build, builds: build ? [build] : [] },
        mobile: { active: null, builds: [] },
      },
    };
  });
  readonly manifest = vi.fn(async (id: UiBuildId): Promise<UiBuildManifest> => {
    const text = this.#index(id);
    return {
      buildId: id,
      platform: "web",
      files: [
        {
          path: "index.html",
          sha256: createHash("sha256").update(text).digest("hex"),
          sizeBytes: Buffer.byteLength(text),
          contentType: "text/html",
        },
      ],
    };
  });
  readonly file = vi.fn(async (id: UiBuildId) =>
    new TextEncoder().encode(this.tamper ? "tampered" : this.#index(id)),
  );
  #index(id: UiBuildId): string {
    return `<p>${id}</p>`;
  }
}

class FakeWindow implements HomeUiWindow {
  current = "app://opensteer/workspaces/one?tab=2";
  failHomeUi = false;
  failStandard = false;
  readonly loads: string[] = [];
  url(): string {
    return this.current;
  }
  async load(url: string): Promise<void> {
    this.loads.push(url);
    if (this.failHomeUi && url.startsWith("app://home-ui")) throw new Error("ERR_FAILED");
    if (this.failStandard && url.startsWith("app://opensteer")) throw new Error("ERR_FAILED");
    this.current = url;
  }
}

class MemoryPreferences {
  value: HomeUiPreferences = { standard: {}, lastBuild: {} };
  readonly write = vi.fn(async (next: HomeUiPreferences) => {
    this.value = structuredClone(next);
  });
  async read(): Promise<HomeUiPreferences> {
    return structuredClone(this.value);
  }
}

const controllers: DesktopHomeUi[] = [];
afterEach(() => {
  for (const ui of controllers.splice(0)) ui.dispose();
  vi.useRealTimers();
});

async function cacheDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-desktop-home-ui-"));
  directories.push(directory);
  return directory;
}

async function setup(
  options: { preferences?: MemoryPreferences; directory?: string; source?: HomeUiSource } = {},
) {
  const directory = options.directory ?? (await cacheDirectory());
  const home = new FakeHome();
  const window = new FakeWindow();
  const preferences = options.preferences ?? new MemoryPreferences();
  const log = vi.fn();
  let now = 1_000_000;
  const ui = new DesktopHomeUi({
    cache: new HomeUiBuildCache({ directory }),
    preferences,
    source: () => options.source ?? home,
    log,
    now: () => now,
    bootTimeoutMs: 15_000,
  });
  controllers.push(ui);
  ui.setWindow(window);
  return {
    ui,
    home,
    window,
    preferences,
    log,
    directory,
    advance: (ms: number) => (now += ms),
  };
}

/** The Home's own UI origin of a new Home. */
function newHome() {
  const deployment = createId("deployment") as DeploymentId;
  return { deployment, origin: desktopHomeUiOrigin(deployment) };
}

describe("the main window's UI for its Home", () => {
  it("shows an active compatible build at its own origin from the next safe moment, keeping the window's place", async () => {
    const { ui, home, window } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    // Found while the person may be typing: the window waits for a safe moment.
    expect(window.loads).toEqual([]);
    expect(ui.state()).toEqual({ available: true, standard: false });
    await ui.focus();
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
    expect(ui.files(deployment)?.file("index.html")).not.toBeNull();
    expect(ui.files(createId("deployment") as DeploymentId)).toBeNull();
    expect(ui.admits(origin)).toBe(true);
    expect(ui.admits(desktopHomeUiOrigin(createId("deployment") as DeploymentId))).toBe(false);
    expect(ui.servedOrigin()).toBe(origin);
    expect(await ui.entryUrl()).toBe(`${origin}/`);
  });

  it("stays on Opensteer's own UI without an active build, or with one the Home no longer accepts", async () => {
    const { ui, home, window, log } = await setup();
    const { deployment } = newHome();
    await ui.attach(deployment);
    home.active = { n: 1, compatible: false };
    await ui.reload();
    // Reload Opensteer reloads Opensteer's own UI when there is nothing else to show.
    expect(window.loads).toEqual(["app://opensteer/workspaces/one?tab=2"]);
    expect(ui.files(deployment)).toBeNull();
    expect(ui.servedOrigin()).toBeNull();
    expect(home.manifest).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("desktop.home-ui.build-incompatible", {
      buildId: buildId(1),
    });
    expect(await ui.entryUrl()).toBe("app://opensteer/");
  });

  it("uses Opensteer's own UI for a build that fails its hashes, and does not fetch it again", async () => {
    const { ui, home, window, log, advance } = await setup();
    const { deployment } = newHome();
    home.active = { n: 1, compatible: true };
    home.tamper = true;
    await ui.attach(deployment);
    await ui.focus();
    expect(window.loads).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      "desktop.home-ui.build-failed",
      expect.objectContaining({ buildId: buildId(1) }),
    );
    advance(61_000);
    await ui.focus();
    expect(home.get).toHaveBeenCalledTimes(2);
    expect(home.manifest).toHaveBeenCalledOnce();
    expect(ui.files(deployment)).toBeNull();
  });

  it("switches to a new build only at the next safe moment, and asks at most once a minute", async () => {
    const { ui, home, window, advance } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.focus();
    expect(window.loads).toHaveLength(1);
    home.active = { n: 2, compatible: true };
    // Within a minute of the last check, focus asks nothing.
    await ui.focus();
    expect(home.get).toHaveBeenCalledOnce();
    advance(60_000);
    await ui.focus();
    expect(home.get).toHaveBeenCalledTimes(2);
    expect(home.file).toHaveBeenCalledTimes(2);
    // Found while the person may be typing: nothing reloads yet.
    expect(window.loads).toHaveLength(1);
    // The Home reconnecting is no safe moment either.
    await ui.attach(deployment);
    expect(window.loads).toHaveLength(1);
    const served = ui.files(deployment);
    expect(served?.file("index.html")).not.toBeNull();
    await ui.focus();
    expect(window.loads).toEqual([
      `${origin}/workspaces/one?tab=2`,
      `${origin}/workspaces/one?tab=2`,
    ]);
    expect(ui.files(deployment)).not.toBe(served);
  });

  it("never switches Opensteer's own UI when an attachment's check answers", async () => {
    const { ui, home, window } = await setup();
    const { deployment } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.attach(deployment);
    expect(window.loads).toEqual([]);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
  });

  it("remembers Standard Opensteer per Home and switches at once", async () => {
    const preferences = new MemoryPreferences();
    const first = await setup({ preferences });
    const { deployment, origin } = newHome();
    first.home.active = { n: 1, compatible: true };
    await first.ui.attach(deployment);
    await first.ui.focus();
    await first.ui.setStandard(true);
    expect(first.window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(first.ui.admits(origin)).toBe(false);
    expect(first.ui.state()).toEqual({ available: true, standard: true });
    expect(preferences.value.standard[deployment]).toBe(true);
    // Focus does not undo the person's choice.
    first.advance(61_000);
    await first.ui.focus();
    expect(first.window.current.startsWith("app://opensteer/")).toBe(true);

    // The next launch opens Opensteer's own UI for that Home, from what is on disk.
    const second = await setup({ preferences, directory: first.directory });
    second.home.failGet = true;
    void second.ui.attach(deployment);
    expect(await second.ui.entryUrl()).toBe("app://opensteer/");
    await second.ui.setStandard(false);
    expect(second.window.current).toBe(`${origin}/workspaces/one?tab=2`);
    expect(preferences.value.standard[deployment]).toBeUndefined();
  });

  it("replaces the Home's UI when Standard Opensteer is chosen, even if Opensteer's own UI cannot load", async () => {
    const { ui, home, window, log } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.focus();
    window.failStandard = true;
    await ui.setStandard(true);
    // Nothing of the Home's code stays in the window, and it holds no authority.
    expect(window.current).toBe("about:blank");
    expect(ui.admits(origin)).toBe(false);
    expect(ui.files(deployment)).toBeNull();
    expect(log).toHaveBeenCalledWith(
      "desktop.home-ui.standard-load-failed",
      expect.objectContaining({ error: "Error" }),
    );
    // The next safe moment tries again.
    window.failStandard = false;
    await ui.focus();
    expect(window.current).toBe("app://opensteer/");
  });

  it("opens the build this computer already has before the Home answers", async () => {
    const preferences = new MemoryPreferences();
    const first = await setup({ preferences });
    const { deployment, origin } = newHome();
    first.home.active = { n: 1, compatible: true };
    await first.ui.attach(deployment);
    const second = await setup({ preferences, directory: first.directory });
    second.home.failGet = true;
    const attached = second.ui.attach(deployment);
    expect(await second.ui.entryUrl()).toBe(`${origin}/`);
    await attached;
    expect(second.home.manifest).not.toHaveBeenCalled();
  });

  it("opens Opensteer's own UI at a path for system screens until the next attachment", async () => {
    const preferences = new MemoryPreferences();
    const first = await setup({ preferences });
    const { deployment, origin } = newHome();
    first.home.active = { n: 1, compatible: true };
    await first.ui.attach(deployment);
    // A window whose Home's build is on this computer shows it when attached.
    const { ui, home, window, advance } = await setup({ preferences, directory: first.directory });
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    expect(window.current).toBe(`${origin}/workspaces/one?tab=2`);
    await ui.openStandard("/settings/passwords");
    expect(window.current).toBe("app://opensteer/settings/passwords");
    expect(ui.admits(origin)).toBe(false);
    expect(ui.state().standard).toBe(true);
    advance(61_000);
    await ui.focus();
    expect(window.current).toBe("app://opensteer/settings/passwords");
    // Not remembered: the Home's UI comes back at the next attachment.
    await ui.attach(null);
    await ui.attach(deployment);
    expect(window.current).toBe(`${origin}/settings/passwords`);
  });

  it("falls back to Opensteer's own UI when the Home's UI cannot load, and does not try it again", async () => {
    const { ui, home, window, log } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    window.failHomeUi = true;
    await ui.attach(deployment);
    await ui.focus();
    expect(window.loads).toEqual([
      `${origin}/workspaces/one?tab=2`,
      "app://opensteer/workspaces/one?tab=2",
    ]);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(log).toHaveBeenCalledWith(
      "desktop.home-ui.load-failed",
      expect.objectContaining({ buildId: buildId(1) }),
    );
    expect(ui.admits(origin)).toBe(false);
    await ui.focus();
    expect(window.loads).toHaveLength(2);
    expect(ui.files(deployment)).toBeNull();
    expect(ui.entryFailed(`${origin}/`, new Error("x"))).toBe("app://opensteer/");
  });

  it("falls back to Opensteer's own UI when the Home's UI does not start in time", async () => {
    const { ui, home, window, log } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await ui.focus();
    expect(window.current).toBe(`${origin}/workspaces/one?tab=2`);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.admits(origin)).toBe(false);
    expect(log).toHaveBeenCalledWith(
      "desktop.home-ui.load-failed",
      expect.objectContaining({ buildId: buildId(1) }),
    );
    // Not tried again this session.
    await ui.focus();
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
  });

  it("keeps the Home's UI that started", async () => {
    const { ui, home, window } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await ui.focus();
    // Another origin's start does not count.
    ui.booted(desktopHomeUiOrigin(createId("deployment") as DeploymentId));
    ui.booted(origin);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(window.current).toBe(`${origin}/workspaces/one?tab=2`);
    expect(ui.admits(origin)).toBe(true);
  });

  it("keeps what it knew when the Home cannot be asked, and drops a Home it left at once", async () => {
    const { ui, home, window } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.focus();
    home.failGet = true;
    await ui.reload();
    expect(window.current.startsWith(`${origin}/`)).toBe(true);
    home.failGet = false;
    home.active = null;
    await ui.attach(createId("deployment") as DeploymentId);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.admits(origin)).toBe(false);
    expect(ui.files(deployment)).toBeNull();
    expect(ui.state()).toEqual({ available: false, standard: false });
  });

  it("takes another Home's UI out of the window before the new Home answers", async () => {
    let answer!: () => void;
    const held = new FakeHome();
    const holding: HomeUiSource = {
      get: async () => {
        await new Promise<void>((resolve) => (answer = resolve));
        return held.get();
      },
      manifest: held.manifest,
      file: held.file,
    };
    const first = await setup();
    const { deployment, origin } = newHome();
    first.home.active = { n: 1, compatible: true };
    const sources = new Map<DeploymentId, HomeUiSource>([[deployment, first.home]]);
    const ui = new DesktopHomeUi({
      cache: new HomeUiBuildCache({ directory: first.directory }),
      preferences: new MemoryPreferences(),
      source: (id) => sources.get(id) ?? holding,
    });
    controllers.push(ui);
    const window = new FakeWindow();
    ui.setWindow(window);
    await ui.attach(deployment);
    await ui.focus();
    expect(window.current).toBe(`${origin}/workspaces/one?tab=2`);
    const other = createId("deployment") as DeploymentId;
    const attached = ui.attach(other);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    // The new Home has not answered, and the old Home's UI is already gone.
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.admits(origin)).toBe(false);
    answer();
    await attached;
  });

  it("keeps Standard Opensteer in reach while the Home's UI shows, after the Home stops offering it", async () => {
    const { ui, home, window, advance } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.focus();
    home.active = null;
    advance(61_000);
    await ui.focus();
    // Still showing until the next safe moment: the menu still offers the way out.
    expect(window.current.startsWith(`${origin}/`)).toBe(true);
    expect(ui.state().available).toBe(true);
    await ui.focus();
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.state()).toEqual({ available: false, standard: false });
  });
  it("ignores superseded ERR_ABORTED load failures without blacklisting or clobbering the new Home", async () => {
    const dir = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory: dir });
    const homeA = newHome();
    const homeB = newHome();
    const sourceA = new FakeHome();
    const sourceB = new FakeHome();
    sourceA.active = { n: 1, compatible: true };
    sourceB.active = { n: 2, compatible: true };
    const preferences = new MemoryPreferences();
    preferences.value.lastBuild[homeA.deployment] = buildId(1);
    preferences.value.lastBuild[homeB.deployment] = buildId(2);
    // Pre-populate both builds in cache.
    await cache.store(await sourceA.manifest(buildId(1)), () => sourceA.file(buildId(1)), {
      signal: new AbortController().signal,
    });
    await cache.store(await sourceB.manifest(buildId(2)), () => sourceB.file(buildId(2)), {
      signal: new AbortController().signal,
    });

    let current = "app://opensteer/";
    const loads: string[] = [];
    let abortPending: ((err: Error) => void) | null = null;
    let holdFirst = true;
    const win: HomeUiWindow = {
      url: () => current,
      load: (url) => {
        loads.push(url);
        if (abortPending) {
          const abort = abortPending;
          abortPending = null;
          abort(new Error(`ERR_ABORTED (-3) loading '${url}'`));
        }
        if (holdFirst) {
          holdFirst = false;
          return new Promise<void>((_resolve, reject) => {
            abortPending = reject;
          });
        }
        current = url;
        return Promise.resolve();
      },
    };

    const ui = new DesktopHomeUi({
      cache,
      preferences,
      source: (id) => (id === homeA.deployment ? sourceA : sourceB),
    });
    controllers.push(ui);
    ui.setWindow(win);

    const attachA = ui.attach(homeA.deployment);
    await vi.waitFor(() => expect(loads).toEqual([`${homeA.origin}/`]));
    // Switch to Home B while Home A's loadURL is still in flight (aborts Home A with ERR_ABORTED).
    await ui.attach(homeB.deployment);
    await attachA;
    await ui.settled();

    expect(ui.servedOrigin()).toBe(homeB.origin);
    expect(win.url()).toBe(`${homeB.origin}/`);
    expect(loads).not.toContain("app://opensteer/");
    // Home A's healthy build was NOT blacklisted and loads again when switching back.
    await ui.attach(homeA.deployment);
    expect(ui.servedOrigin()).toBe(homeA.origin);
    expect(win.url()).toBe(`${homeA.origin}/`);
  });

  it("ignores superseded entryFailed and bails out of a superseded restore", async () => {
    const dir = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory: dir });
    const homeA = newHome();
    const homeB = newHome();
    const sourceA = new FakeHome();
    const sourceB = new FakeHome();
    sourceA.active = { n: 1, compatible: true };
    sourceB.active = { n: 2, compatible: true };
    await cache.store(await sourceA.manifest(buildId(1)), () => sourceA.file(buildId(1)), {
      signal: new AbortController().signal,
    });
    await cache.store(await sourceB.manifest(buildId(2)), () => sourceB.file(buildId(2)), {
      signal: new AbortController().signal,
    });

    const preferences = new MemoryPreferences();
    preferences.value.lastBuild[homeA.deployment] = buildId(1);
    preferences.value.lastBuild[homeB.deployment] = buildId(2);
    const win = new FakeWindow();
    const ui = new DesktopHomeUi({
      cache,
      preferences,
      source: (id) => (id === homeA.deployment ? sourceA : sourceB),
    });
    controllers.push(ui);
    ui.setWindow(win);

    // entryUrl() starts Home A; before its load settles, attach(homeB) takes over.
    await ui.attach(homeA.deployment);
    const entry = await ui.entryUrl();
    expect(entry).toBe(`${homeA.origin}/`);
    await ui.attach(homeB.deployment);
    // Superseded entryFailed returns null and leaves Home B intact without blacklisting Home A.
    expect(ui.entryFailed(entry, new Error("ERR_ABORTED"))).toBeNull();
    expect(ui.servedOrigin()).toBe(homeB.origin);
    await ui.attach(homeA.deployment);
    expect(ui.servedOrigin()).toBe(homeA.origin);
  });

  it("falls back to stock UI on empty-URL boot timeout and on renderer/load/preload failures", async () => {
    vi.useFakeTimers();
    try {
      const { ui, home, window } = await setup();
      const { deployment, origin } = newHome();
      home.active = { n: 1, compatible: true };
      window.current = "";
      await ui.attach(deployment);
      expect(await ui.entryUrl()).toBe(`${origin}/`);
      // Window still has empty URL when 15s timeout fires: falls back to stock UI.
      await vi.advanceTimersByTimeAsync(15_000);
      await ui.settled();
      expect(ui.servedOrigin()).toBeNull();
      expect(window.current).toBe("app://opensteer/");

      // Next build loads, then crashes via rendererFailed (render-process-gone / did-fail-load / preload-error).
      home.active = { n: 2, compatible: true };
      await ui.reload();
      expect(ui.servedOrigin()).toBe(origin);
      expect(window.current).toBe(`${origin}/`);
      // Failure on another origin is ignored.
      await ui.rendererFailed("app://opensteer/", new Error("stock"));
      expect(ui.servedOrigin()).toBe(origin);
      // Failure on served origin falls back to stock and blacklists build 2.
      await ui.rendererFailed(`${origin}/workspaces/1`, new Error("render-process-gone: crashed"));
      expect(ui.servedOrigin()).toBeNull();
      expect(window.current).toBe("app://opensteer/workspaces/1");
      await ui.reload();
      expect(ui.servedOrigin()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the working ready build on a transient fetch failure and re-checks attachment in setStandard", async () => {
    const dir = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory: dir });
    const homeA = newHome();
    const homeB = newHome();
    const sourceA = new FakeHome();
    const sourceB = new FakeHome();
    sourceA.active = { n: 1, compatible: true };
    sourceB.active = { n: 2, compatible: true };
    const preferences = new MemoryPreferences();
    let now = 0;
    const win = new FakeWindow();
    const ui = new DesktopHomeUi({
      cache,
      preferences,
      source: (id) => (id === homeA.deployment ? sourceA : sourceB),
      now: () => now,
    });
    controllers.push(ui);
    ui.setWindow(win);

    await ui.attach(homeA.deployment);
    await ui.focus();
    expect(ui.servedOrigin()).toBe(homeA.origin);

    // Home A publishes build 3, but fetching its files hits a transient network error.
    sourceA.active = { n: 3, compatible: true };
    sourceA.file.mockRejectedValueOnce(new Error("network reset"));
    now += 61_000;
    await ui.focus();
    // Working build 1 stays ready and remembered; next focus stays on Home A instead of reverting to stock.
    expect(preferences.value.lastBuild[homeA.deployment]).toBe(buildId(1));
    await ui.focus();
    expect(ui.servedOrigin()).toBe(homeA.origin);

    // Pre-populate Home B's build in cache so restore can serve it immediately.
    await cache.store(await sourceB.manifest(buildId(2)), () => sourceB.file(buildId(2)), {
      signal: new AbortController().signal,
    });

    // setStandard(true) on Home A that settles after attachment already moved to Home B does not flip Home B to standard.
    let finishRead!: (prefs: HomeUiPreferences) => void;
    const delayedPrefs = {
      read: () =>
        new Promise<HomeUiPreferences>((resolve) => {
          finishRead = resolve;
        }),
      write: vi.fn(async () => undefined),
    };
    const ui2 = new DesktopHomeUi({
      cache,
      preferences: delayedPrefs,
      source: (id) => (id === homeA.deployment ? sourceA : sourceB),
    });
    controllers.push(ui2);
    ui2.setWindow(win);
    const a = ui2.attach(homeA.deployment);
    const setting = ui2.setStandard(true);
    const b = ui2.attach(homeB.deployment);
    finishRead({ standard: {}, lastBuild: { [homeB.deployment]: buildId(2) } });
    await Promise.all([a, setting, b]);
    expect(ui2.state().standard).toBe(false);
    expect(ui2.servedOrigin()).toBe(homeB.origin);
  });
});

it("lets a closed window go without forgetting the window that replaced it", async () => {
  const { ui, home, window } = await setup();
  const { deployment, origin } = newHome();
  const replacement = new FakeWindow();
  ui.setWindow(replacement);
  ui.releaseWindow(window);
  home.active = { n: 1, compatible: true };
  await ui.attach(deployment);
  await ui.focus();
  expect(window.loads).toEqual([]);
  expect(replacement.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
  ui.releaseWindow(replacement);
  await ui.reload();
  expect(replacement.loads).toHaveLength(1);
});
