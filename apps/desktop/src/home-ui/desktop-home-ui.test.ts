import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId, type DeploymentId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import { DesktopHomeUi, type HomeUiWindow } from "./desktop-home-ui.js";
import { HomeUiBuildCache } from "./home-ui-cache.js";
import type { UiBuild, UiBuildId, UiBuildManifest, UiState } from "./home-ui-contract.js";
import { HomeUiPreferencesFile, type HomeUiPreferences } from "./home-ui-preferences.js";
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
  readonly select = vi.fn(async (expected: UiBuildId | null, next: UiBuildId | null) => {
    if (next) {
      if (this.active) throw new Error("changed");
      this.active = { n: Number(next.slice(-12)), compatible: true };
      return;
    }
    if (
      this.failGet ||
      !this.active ||
      (expected !== undefined && buildId(this.active.n) !== expected)
    )
      throw new Error("could not save");
    this.active = null;
  });
  tamper = false;
  readonly get = vi.fn(async (): Promise<UiState> => {
    if (this.failGet) throw new Error("unreachable");
    const build: UiBuild | null = this.active && {
      buildId: buildId(this.active.n),
      platform: "web",
      createdAt: "2026-12-01T00:00:00.000Z",
      hostApiVersion: 1,
      compatible: this.active.compatible,
      behind: false,
      fileCount: 1,
      sizeBytes: 10,
      author: { kind: "run" },
    };
    return {
      sourceRevision: null,
      hostApiVersion: 1,
      platforms: {
        web: {
          active: build,
          builds: build ? [build] : [],
        },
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
  readonly retryRenderer = vi.fn(async () => true);
  showing = false;
  visible() {
    return this.showing;
  }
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
  value: HomeUiPreferences = { recovery: {}, lastBuild: {} };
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
  it("shows an active compatible build at its own origin right away, keeping the window's place", async () => {
    const { ui, home, window } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
    expect(ui.state()).toEqual({
      deploymentId: deployment,
      activeBuildId: buildId(1),
      restoreBuildId: null,
    });
    expect(ui.files(deployment)?.file("index.html")).not.toBeNull();
    expect(ui.files(createId("deployment") as DeploymentId)).toBeNull();
    expect(ui.admits(origin)).toBe(true);
    expect(ui.admits(desktopHomeUiOrigin(createId("deployment") as DeploymentId))).toBe(false);
    expect(ui.servedOrigin()).toBe(origin);
    expect(await ui.entryUrl()).toBe(`${origin}/`);
    // A subsequent focus while nothing changed does not reload again.
    await ui.focus();
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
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

  it("waits for a visible window to hide but revokes a disconnected interface immediately", async () => {
    const { ui, home, window } = await setup();
    const { deployment } = newHome();
    home.active = { n: 1, compatible: true };
    window.showing = true;
    await ui.attach(deployment);
    home.active = { n: 2, compatible: true };
    await ui.homeChanged(deployment);
    await ui.focus();
    expect(window.loads).toHaveLength(1);
    window.showing = false;
    await ui.hidden();
    expect(window.loads).toHaveLength(2);
    window.showing = true;
    const state = await home.get();
    state.platforms.web.builds[0]!.revoked = true;
    state.platforms.web.active = null;
    home.get.mockResolvedValueOnce(state);
    await ui.homeChanged(deployment);
    expect(ui.files(deployment)).toBeNull();
    expect(window.current).toContain("app://opensteer/");
  });
  it("leaves a build needing a newer bridge on the Home", async () => {
    const { ui, home, window } = await setup();
    home.active = { n: 1, compatible: true };
    const state = await home.get();
    state.platforms.web.active!.desktopBridgeVersion = 9999;
    home.get.mockResolvedValueOnce(state);
    await ui.attach(newHome().deployment);
    expect(home.manifest).not.toHaveBeenCalled();
    expect(window.loads).toHaveLength(0);
  });

  it("switches to a new build as soon as a check finds it, while focus polls at most once a minute", async () => {
    const { ui, home, window, advance } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    expect(window.loads).toHaveLength(1);
    const served = ui.files(deployment);
    expect(served?.file("index.html")).not.toBeNull();
    home.active = { n: 2, compatible: true };
    // Within a minute of the last check, focus asks nothing.
    await ui.focus();
    expect(home.get).toHaveBeenCalledOnce();
    expect(window.loads).toHaveLength(1);
    advance(60_000);
    await ui.focus();
    expect(home.get).toHaveBeenCalledTimes(2);
    expect(home.file).toHaveBeenCalledTimes(2);
    expect(window.loads).toEqual([
      `${origin}/workspaces/one?tab=2`,
      `${origin}/workspaces/one?tab=2`,
    ]);
    expect(ui.files(deployment)).not.toBe(served);
  });

  it("refreshes immediately on homeChanged without waiting for the focus throttle, and ignores unrelated changes", async () => {
    const { ui, home, window } = await setup();
    const { deployment, origin } = newHome();
    await ui.attach(deployment);
    expect(window.loads).toEqual([]);

    // Agent publishes build 1 while the window is open: homeChanged switches immediately.
    home.active = { n: 1, compatible: true };
    await ui.homeChanged(deployment);
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
    const served1 = ui.files(deployment);
    expect(served1?.file("index.html")).not.toBeNull();

    // An unrelated settings change (same build active) does not reload or refetch files.
    await ui.homeChanged(deployment);
    expect(window.loads).toHaveLength(1);
    expect(home.file).toHaveBeenCalledTimes(1);

    // An event for another Home is ignored.
    home.active = { n: 2, compatible: true };
    await ui.homeChanged(createId("deployment") as DeploymentId);
    expect(window.loads).toHaveLength(1);

    // Publishing build 2 on the attached Home switches immediately.
    await ui.homeChanged(deployment);
    expect(window.loads).toEqual([
      `${origin}/workspaces/one?tab=2`,
      `${origin}/workspaces/one?tab=2`,
    ]);
    expect(ui.files(deployment)).not.toBe(served1);

    // Reverting to standard (or Disconnect) switches back immediately.
    home.active = null;
    await ui.homeChanged(deployment);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.admits(origin)).toBe(false);
    expect(ui.files(deployment)).toBeNull();
  });

  it("re-checks when homeChanged arrives while another check is already in flight", async () => {
    const home = new FakeHome();
    let releaseFirst!: () => void;
    let calls = 0;
    const source: HomeUiSource = {
      get: async () => {
        calls += 1;
        if (calls === 1) {
          // Capture the initial `active: null` result before holding the first check.
          const initial = await home.get();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return initial;
        }
        return home.get();
      },
      select: home.select,
      manifest: home.manifest,
      file: home.file,
    };
    const { ui, window } = await setup({ source });
    const { deployment, origin } = newHome();
    const attaching = ui.attach(deployment);
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));

    // Build 1 publishes while attach()'s check is still in flight (which captured active: null).
    home.active = { n: 1, compatible: true };
    const changed = ui.homeChanged(deployment);
    releaseFirst();
    await Promise.all([attaching, changed]);
    expect(calls).toBe(2);
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
    expect(window.current).toBe(`${origin}/workspaces/one?tab=2`);
    expect(ui.admits(origin)).toBe(true);
  });

  it("re-checks when reload() arrives during an in-flight applying check", async () => {
    const home = new FakeHome();
    let releaseFirst!: () => void;
    let calls = 0;
    const source: HomeUiSource = {
      get: async () => {
        calls += 1;
        if (calls === 1) {
          const initial = await home.get();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return initial;
        }
        return home.get();
      },
      select: home.select,
      manifest: home.manifest,
      file: home.file,
    };
    const { ui, window } = await setup({ source });
    const { deployment, origin } = newHome();
    const attaching = ui.attach(deployment);
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));

    home.active = { n: 1, compatible: true };
    const reloading = ui.reload();
    releaseFirst();
    await Promise.all([attaching, reloading]);
    expect(calls).toBe(2);
    // Only reload()'s forced load runs after the fresh check finishes.
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
    expect(ui.admits(origin)).toBe(true);
  });

  it("switches locally before the Home responds, persists Standard and follows later changes", async () => {
    const { ui, home, window, preferences, directory } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    const waiting = Promise.withResolvers<void>();
    const after = await home.get();
    after.platforms.web.active = null;
    after.platforms.web.restoreBuildId = buildId(1);
    home.select.mockImplementationOnce(async () => {
      expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
      await waiting.promise;
      home.active = null;
      home.get.mockResolvedValueOnce(after);
    });
    const switching = ui.useStandard({ deploymentId: deployment, buildId: buildId(1) });
    await ui.settled();
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.admits(origin)).toBe(false);
    expect(home.select).toHaveBeenCalledWith(buildId(1), null);
    waiting.resolve();
    expect(await switching).toBe("saved");
    expect(ui.state()).toEqual({
      deploymentId: deployment,
      activeBuildId: null,
      restoreBuildId: buildId(1),
    });
    expect(preferences.value).toEqual({ lastBuild: {}, recovery: {} });
    const next = await setup({ preferences, directory });
    next.home.failGet = true;
    await next.ui.attach(deployment);
    expect(await next.ui.entryUrl()).toBe("app://opensteer/");
    home.active = { n: 2, compatible: true };
    await ui.homeChanged(deployment);
    expect(window.current).toBe(origin + "/workspaces/one?tab=2");
    await ui.openStandard("/settings/passwords");
    home.active = { n: 3, compatible: true };
    await ui.homeChanged(deployment);
    expect(window.current).toBe("app://opensteer/settings/passwords");
    expect(home.select).toHaveBeenCalledOnce();
    expect(ui.standardUiReason({ deploymentId: deployment, buildId: buildId(3) })).toBe(
      "stock-page",
    );
  });

  it("does not overwrite a competing activation or replay a lost response", async () => {
    const { ui, home, preferences } = await setup();
    const { deployment } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    home.active = { n: 2, compatible: true };
    expect(await ui.useStandard({ deploymentId: deployment, buildId: buildId(1) })).toBe("changed");
    expect(ui.files(deployment)).toMatchObject({ buildId: buildId(2) });
    expect(preferences.value.recovery).toEqual({});
    home.select.mockImplementationOnce(async () => {
      home.active = null;
      throw new Error("lost reply");
    });
    expect(await ui.useStandard({ deploymentId: deployment, buildId: buildId(2) })).toBe("saved");
    expect(home.select).toHaveBeenCalledTimes(2);
    expect(ui.state()).toEqual({
      deploymentId: deployment,
      activeBuildId: null,
      restoreBuildId: null,
    });
    expect(preferences.value.recovery).toEqual({});
  });

  it("leaving built-in Interface Settings follows the Home without changing its selection", async () => {
    const { ui, home, window } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.interfaceSettings();
    window.current = "app://opensteer/settings/account";
    await ui.navigatedInPage(window.current);
    expect(ui.servedOrigin()).toBeNull();
    window.current = "app://opensteer/tasks/one?tab=2#work";
    await ui.navigatedInPage(window.current);
    expect(window.current).toBe(origin + "/tasks/one?tab=2#work");
    expect(home.select).not.toHaveBeenCalled();
  });

  it("holds a failed version until an explicit retry or a different Home selection", async () => {
    const { ui, home, window, preferences } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.rendererFailed(window.current, new Error("crash"));
    const target = { deploymentId: deployment, buildId: buildId(1) };
    expect(ui.standardUiReason(target)).toBe("failed");
    home.failGet = true;
    expect(await ui.openHomeUi(target)).toBe("unavailable");
    expect(preferences.value.recovery[deployment]?.buildId).toBe(target.buildId);
    home.failGet = false;
    await ui.homeChanged(deployment);
    expect(ui.admits(origin)).toBe(false);
    home.active = { n: 2, compatible: true };
    await ui.homeChanged(deployment);
    expect(ui.admits(origin)).toBe(true);
    expect(ui.files(deployment)).toMatchObject({ buildId: buildId(2) });
    expect(preferences.value.recovery).toEqual({});
    expect(home.select).not.toHaveBeenCalled();
  });

  it("never applies a late native reset response to another Home", async () => {
    const { ui, home, window } = await setup();
    const first = newHome();
    const second = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(first.deployment);
    const waiting = Promise.withResolvers<void>();
    home.select.mockReturnValueOnce(waiting.promise);
    const saving = ui.useStandard({ deploymentId: first.deployment, buildId: buildId(1) });
    await ui.settled();
    expect(home.select).toHaveBeenCalledOnce();
    home.active = { n: 2, compatible: true };
    await ui.attach(second.deployment);
    waiting.resolve();
    await saving;
    expect(ui.state().activeBuildId).toBe(buildId(2));
    expect(ui.admits(second.origin)).toBe(true);
    expect(window.current).toBe(second.origin + "/workspaces/one?tab=2");
  });

  it("migrates the legacy preference once without blindly running a previously suppressed cached build", async () => {
    const { deployment } = newHome();
    const other = newHome().deployment;
    const file = path.join(await cacheDirectory(), "preferences.json");
    await writeFile(
      file,
      JSON.stringify({
        standard: { [deployment]: true },
        lastBuild: { [deployment]: buildId(1), [other]: buildId(2) },
      }),
    );
    const prefs = new HomeUiPreferencesFile(file);
    const value = await prefs.read();
    expect(value).toEqual({ lastBuild: { [other]: buildId(2) }, recovery: {} });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(value);
    const preferences = new MemoryPreferences();
    preferences.value = value;
    const { ui, home } = await setup({ preferences });
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    expect(ui.files(deployment)).toMatchObject({ buildId: buildId(1) });
    expect(home.select).not.toHaveBeenCalled();
  });

  it("opens the approved version before the settings event arrives and navigates only once", async () => {
    const { deployment, origin } = newHome();
    const { ui, home, window } = await setup();
    await ui.attach(deployment);
    home.active = { n: 2, compatible: true };
    expect(await ui.openHomeUi({ deploymentId: deployment, buildId: buildId(2) })).toBe("opened");
    await ui.homeChanged(deployment);
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
  });

  it("does not navigate to a different build from a stale Apply", async () => {
    const { deployment } = newHome();
    const { ui, home, window } = await setup();
    await ui.attach(deployment);
    home.active = { n: 2, compatible: true };
    expect(await ui.openHomeUi({ deploymentId: deployment, buildId: buildId(1) })).toBe("changed");
    expect(window.loads).toEqual([]);
  });

  it("waits for a check newer than Apply before leaving Standard during a settings refresh", async () => {
    const { deployment, origin } = newHome();
    const { ui, home, window } = await setup();
    home.active = { n: 3, compatible: true };
    await ui.attach(deployment);
    await ui.openStandard("/workspaces/one?tab=2");
    window.loads.length = 0;
    home.active = { n: 1, compatible: true };
    const stale = await home.get();
    const waiting = Promise.withResolvers<UiState>();
    home.get.mockReturnValueOnce(waiting.promise);
    const refreshing = ui.homeChanged(deployment);
    home.active = { n: 2, compatible: true };
    const opening = ui.openHomeUi({ deploymentId: deployment, buildId: buildId(2) });
    waiting.resolve(stale);
    await refreshing;
    expect(await opening).toBe("opened");
    expect(window.loads).toEqual([`${origin}/workspaces/one?tab=2`]);
    expect(ui.files(deployment)).toMatchObject({ buildId: buildId(2) });
  });

  it("keeps Standard when setup, an offline cache, another Home or a stale choice prevents switching", async () => {
    const { deployment } = newHome();
    const { ui, home, window } = await setup();
    const target = { deploymentId: deployment, buildId: buildId(1) };
    home.active = { n: 3, compatible: true };
    await ui.attach(deployment);
    await ui.openStandard("/workspaces/one?tab=2");
    window.loads.length = 0;
    home.active = { n: 1, compatible: true };
    await ui.homeChanged(deployment);
    expect(ui.standardUiReason(target)).toBe("stock-page");
    await ui.setSystemRequired(true);
    expect(ui.standardUiReason(target)).toBe("blocked");
    expect(await ui.openHomeUi(target)).toBe("blocked");
    await ui.setSystemRequired(false);
    expect(await ui.openHomeUi({ ...target, deploymentId: newHome().deployment })).toBe("changed");
    home.failGet = true;
    expect(await ui.openHomeUi(target)).toBe("unavailable");
    home.failGet = false;
    home.active = { n: 1, compatible: false };
    expect(await ui.openHomeUi(target)).toBe("changed");
    home.active = { n: 2, compatible: true };
    expect(await ui.openHomeUi(target)).toBe("changed");
    expect(ui.servedOrigin()).toBeNull();
    expect(window.loads).toEqual([]);
  });

  it("respects a later local recovery choice while Custom is downloading", async () => {
    const { deployment } = newHome();
    const { ui, home, window } = await setup();
    home.active = { n: 3, compatible: true };
    await ui.attach(deployment);
    await ui.openStandard("/workspaces/one?tab=2");
    window.loads.length = 0;
    home.active = { n: 1, compatible: true };
    const waiting = Promise.withResolvers<UiState>();
    home.get.mockReturnValueOnce(waiting.promise);
    const opening = ui.openHomeUi({ deploymentId: deployment, buildId: buildId(1) });
    await ui.openStandard(undefined);
    window.loads.length = 0;
    waiting.resolve(await home.get());
    expect(await opening).toBe("changed");
    expect(window.loads).toEqual([]);
    expect(ui.servedOrigin()).toBeNull();
  });

  it("skips just a crashed build across restarts and permits an explicit retry", async () => {
    const { deployment, origin } = newHome();
    const { ui, home, window, preferences, directory } = await setup();
    const target = { deploymentId: deployment, buildId: buildId(1) };
    await ui.attach(deployment);
    home.active = { n: 1, compatible: true };
    window.failHomeUi = true;
    expect(await ui.openHomeUi(target)).toBe("failed");
    expect(ui.standardUiReason(target)).toBe("failed");
    await ui.homeChanged(deployment);
    expect(window.loads).toHaveLength(2);
    const next = await setup({ preferences, directory });
    next.home.active = home.active;
    await next.ui.attach(deployment);
    expect(next.window.loads).toHaveLength(0);
    expect(next.ui.standardUiReason(target)).toBe("failed");
    expect(next.ui.state().activeBuildId).toBe(buildId(1));
    expect(await next.ui.openHomeUi(target)).toBe("opened");
    expect(next.ui.admits(origin)).toBe(true);
    expect(preferences.value.recovery).toEqual({});
    expect(next.home.select).not.toHaveBeenCalled();
  });

  it("keeps an offline escape across restart, without overriding an update or re-sending a write", async () => {
    const { deployment, origin } = newHome();
    const target = { deploymentId: deployment, buildId: buildId(1) };
    const first = await setup();
    first.home.active = { n: 1, compatible: true };
    await first.ui.attach(deployment);
    first.home.failGet = true;
    expect(await first.ui.useStandard(target)).toBe("unsaved");
    expect(first.ui.standardUiReason(target)).toBe("unsaved");
    const next = await setup({ preferences: first.preferences, directory: first.directory });
    next.home.failGet = true;
    await next.ui.attach(deployment);
    expect(await next.ui.entryUrl()).toBe("app://opensteer/");
    next.home.failGet = false;
    next.home.active = { n: 1, compatible: true };
    await next.ui.homeChanged(deployment);
    expect(next.ui.standardUiReason(target)).toBe("unsaved");
    expect(next.ui.admits(origin)).toBe(false);
    next.home.active = { n: 2, compatible: true };
    await next.ui.homeChanged(deployment);
    expect(next.ui.admits(origin)).toBe(true);
    expect(next.preferences.value.recovery).toEqual({});
    expect(next.home.select).not.toHaveBeenCalled();
    expect(await next.ui.useStandard(target)).toBe("changed");
    expect(next.home.select).not.toHaveBeenCalled();
  });

  it("restores the exact previous build directly from the menu", async () => {
    const { ui, home, window } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    const state = await home.get();
    const selected = state.platforms.web.active!;
    home.active = null;
    state.platforms.web = {
      active: null,
      restoreBuildId: selected.buildId,
      builds: [{ ...selected, buildId: buildId(2) }, selected],
    };
    home.get.mockResolvedValueOnce(state);
    await ui.attach(deployment);
    expect(ui.state().restoreBuildId).toBe(selected.buildId);
    await ui.interfaceSettings(true);
    expect(home.select).toHaveBeenCalledWith(null, selected.buildId);
    expect(window.current).toContain(origin);
  });

  it("replaces the Home's UI when Standard Opensteer is chosen, even if Opensteer's own UI cannot load", async () => {
    const { ui, home, window, log } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.focus();
    window.failStandard = true;
    await ui.useStandard({ deploymentId: deployment, buildId: buildId(1) });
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
    expect(ui.servedOrigin()).toBeNull();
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

  it.each(["reading the entry", "waiting for startup"])(
    "reopens Custom after closing the window while %s",
    async (phase) => {
      const { ui, home, window, preferences } = await setup();
      const { deployment, origin } = newHome();
      home.active = { n: 1, compatible: true };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      window.current = "";
      await ui.attach(deployment);

      const entry = ui.entryUrl();
      if (phase === "waiting for startup") {
        window.current = await entry;
        expect(window.current).toBe(`${origin}/`);
        ui.committed(window.current);
      }
      ui.releaseWindow(window);
      await entry;
      await vi.advanceTimersByTimeAsync(60_000);

      ui.setWindow(new FakeWindow());
      expect.soft(preferences.value.recovery[deployment]).toBeUndefined();
      expect(await ui.entryUrl()).toBe(`${origin}/`);
    },
  );

  it("keeps Custom when closing the window interrupts its load", async () => {
    const { ui, home, window, preferences } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    const load = vi.spyOn(window, "load").mockImplementationOnce(async () => {
      ui.releaseWindow(window);
      throw new Error("WebContents destroyed before reload finished.");
    });
    await ui.attach(deployment);

    expect.soft(load).toHaveBeenCalledOnce();
    expect.soft(preferences.value.recovery[deployment]).toBeUndefined();
    ui.setWindow(new FakeWindow());
    expect(await ui.entryUrl()).toBe(`${origin}/`);
  });

  it("gives a replacement window its own startup timeout even if the old window releases late", async () => {
    const { ui, home, window, preferences } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await ui.attach(deployment);
    const replacement = new FakeWindow();
    replacement.current = "";
    ui.setWindow(replacement);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replacement.loads).toEqual([]);

    replacement.current = await ui.entryUrl();
    expect(replacement.current).toBe(`${origin}/`);
    ui.committed(replacement.current);
    ui.releaseWindow(window);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(replacement.loads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(replacement.loads).toEqual(["app://opensteer/"]);
    expect(preferences.value.recovery[deployment]).toEqual({
      buildId: buildId(1),
      reason: "failed",
    });
  });

  it("falls back to Opensteer's own UI when the Home's UI does not start in time", async () => {
    const { ui, home, window, log } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await ui.attach(deployment);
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
    expect(ui.state().activeBuildId).toBeNull();
  });

  it("takes another Home's UI out of the window before the new Home answers", async () => {
    let answer!: () => void;
    const held = new FakeHome();
    const holding: HomeUiSource = {
      get: async () => {
        await new Promise<void>((resolve) => (answer = resolve));
        return held.get();
      },
      select: held.select,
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

  it("takes the Home's UI out of the window, and its authority with it, as soon as a check finds the Home stopped offering it", async () => {
    const { ui, home, window, advance } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.focus();
    expect(ui.admits(origin)).toBe(true);
    home.active = null;
    advance(61_000);
    await ui.focus();
    // No second safe moment: the check that learns of it is the one that ends it.
    expect(ui.admits(origin)).toBe(false);
    expect(ui.files(deployment)).toBeNull();
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.state().activeBuildId).toBeNull();
  });

  it("ends a served UI's authority when the Home's next build is one it cannot use", async () => {
    const { ui, home, window, advance } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.focus();
    home.active = { n: 2, compatible: false };
    advance(61_000);
    await ui.focus();
    expect(ui.admits(origin)).toBe(false);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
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
    await cache.store(
      homeA.deployment,
      await sourceA.manifest(buildId(1)),
      () => sourceA.file(buildId(1)),
      { signal: new AbortController().signal },
    );
    await cache.store(
      homeB.deployment,
      await sourceB.manifest(buildId(2)),
      () => sourceB.file(buildId(2)),
      { signal: new AbortController().signal },
    );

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
    await cache.store(
      homeA.deployment,
      await sourceA.manifest(buildId(1)),
      () => sourceA.file(buildId(1)),
      { signal: new AbortController().signal },
    );
    await cache.store(
      homeB.deployment,
      await sourceB.manifest(buildId(2)),
      () => sourceB.file(buildId(2)),
      { signal: new AbortController().signal },
    );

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

  it("reloads an externally killed renderer without blaming the custom build", async () => {
    const { ui, home, window, advance } = await setup();
    const { deployment, origin } = newHome();
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    const place = `${origin}/workspaces/one?tab=2`;
    await ui.rendererFailed(place, new Error("SIGTERM"), "killed");
    expect(window.loads).toEqual([place, place]);
    await ui.reload();
    expect(ui.servedOrigin()).toBe(origin);
    advance(60_000);
    await ui.rendererFailed(place, new Error("SIGTERM"), "killed");
    expect(ui.servedOrigin()).toBe(origin);
    // One that keeps ending is the build's own doing, and must not load for ever.
    await ui.rendererFailed(place, new Error("SIGTERM"), "killed");
    expect(ui.servedOrigin()).toBeNull();
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
  });

  it("revives once, pauses on a repeat, then requires a native retry until the window is stable", async () => {
    vi.useFakeTimers();
    const { ui, window, advance } = await setup();
    const place = window.current;
    const crash = () => ui.rendererFailed(place, new Error("crashed"), "crashed");
    await ui.rendererFailed(place, new Error("load failed"));
    expect(window.loads).toEqual([]);
    await crash();
    expect(window.loads).toEqual([place]);
    const second = crash();
    await vi.advanceTimersByTimeAsync(999);
    expect(window.loads).toEqual([place]);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(window.loads).toEqual([place, place]);
    window.retryRenderer.mockResolvedValueOnce(false);
    await crash();
    expect(window.retryRenderer).toHaveBeenCalledOnce();
    expect(window.loads).toHaveLength(2);
    await crash();
    expect(window.retryRenderer).toHaveBeenCalledTimes(2);
    expect(window.loads).toHaveLength(3);
    advance(60_000);
    await ui.rendererFailed(place, new Error("SIGTERM"), "killed");
    expect(window.loads).toHaveLength(4);
  });

  it("a delayed revival cannot replace another document", async () => {
    vi.useFakeTimers();
    const { ui, window } = await setup();
    const crash = () => ui.rendererFailed(window.current, new Error("gone"), "oom");
    await crash();
    const second = crash();
    await ui.reload();
    await vi.advanceTimersByTimeAsync(1000);
    await second;
    expect(window.loads).toHaveLength(2);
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

  it("keeps the working ready build on a transient fetch failure and re-checks attachment before a menu reset", async () => {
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
    await cache.store(
      homeB.deployment,
      await sourceB.manifest(buildId(2)),
      () => sourceB.file(buildId(2)),
      { signal: new AbortController().signal },
    );

    // A stale reset on Home A that settles after attachment already moved to Home B does not flip Home B to standard.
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
    const setting = ui2.useStandard({ deploymentId: homeA.deployment, buildId: buildId(1) });
    const b = ui2.attach(homeB.deployment);
    finishRead({ recovery: {}, lastBuild: { [homeB.deployment]: buildId(2) } });
    await Promise.all([a, setting, b]);
    expect(ui2.state().activeBuildId).toBe(buildId(2));
    expect(ui2.servedOrigin()).toBe(homeB.origin);
  });

  it("never shares cached manifests or failed-build state between two Homes with the same buildId", async () => {
    const dir = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory: dir });
    const homeA = newHome();
    const homeB = newHome();

    const makeSource = (label: string, tamper = false): HomeUiSource => {
      const html = `<p>${label}</p>`;
      return {
        get: vi.fn(async () => ({
          sourceRevision: null,
          hostApiVersion: 1,
          platforms: {
            web: {
              active: {
                buildId: buildId(1),
                platform: "web" as const,
                createdAt: "2026-12-01T00:00:00.000Z",
                hostApiVersion: 1,
                compatible: true,
                behind: false,
                fileCount: 1,
                sizeBytes: Buffer.byteLength(html),
                author: { kind: "run" as const },
              },
              builds: [],
            },
            mobile: { active: null, builds: [] },
          },
        })),
        select: vi.fn(async () => undefined),
        manifest: vi.fn(async (id: UiBuildId) => ({
          buildId: id,
          platform: "web" as const,
          files: [
            {
              path: "index.html",
              sha256: createHash("sha256").update(html).digest("hex"),
              sizeBytes: Buffer.byteLength(html),
              contentType: "text/html",
            },
          ],
        })),
        file: vi.fn(async () => new TextEncoder().encode(tamper ? "tampered" : html)),
      };
    };

    const sourceA = makeSource("home-A-code");
    const sourceB = makeSource("home-B-code");
    const win = new FakeWindow();
    const ui = new DesktopHomeUi({
      cache,
      preferences: new MemoryPreferences(),
      source: (id) => (id === homeA.deployment ? sourceA : sourceB),
    });
    controllers.push(ui);
    ui.setWindow(win);

    // Home A caches and serves buildId(1) with Home A's manifest.
    await ui.attach(homeA.deployment);
    await ui.focus();
    const servedA = ui.files(homeA.deployment)?.file("index.html");
    expect(await readFile(servedA!.filePath, "utf8")).toBe("<p>home-A-code</p>");

    // Home B also reports buildId(1) with a DIFFERENT manifest: it must fetch and serve Home B's code, never Home A's.
    await ui.attach(homeB.deployment);
    await ui.focus();
    expect(sourceB.manifest).toHaveBeenCalledOnce();
    const servedB = ui.files(homeB.deployment)?.file("index.html");
    expect(await readFile(servedB!.filePath, "utf8")).toBe("<p>home-B-code</p>");

    // Failing buildId(1) on Home A must not poison buildId(1) on Home B.
    const ui2 = new DesktopHomeUi({
      cache: new HomeUiBuildCache({ directory: await cacheDirectory() }),
      preferences: new MemoryPreferences(),
      source: (id) =>
        id === homeA.deployment ? makeSource("bad-A", true) : makeSource("good-B", false),
    });
    controllers.push(ui2);
    const win2 = new FakeWindow();
    ui2.setWindow(win2);
    await ui2.attach(homeA.deployment);
    await ui2.focus();
    expect(ui2.servedOrigin()).toBeNull();
    await ui2.attach(homeB.deployment);
    await ui2.focus();
    expect(ui2.servedOrigin()).toBe(homeB.origin);
    expect(await readFile(ui2.files(homeB.deployment)!.file("index.html")!.filePath, "utf8")).toBe(
      "<p>good-B</p>",
    );
  });

  it("supersedes a pending custom load when Standard Opensteer is chosen while the committed URL is still stock", async () => {
    const dir = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory: dir });
    const homeA = newHome();
    const homeB = newHome();
    const sourceA = new FakeHome();
    const sourceB = new FakeHome();
    sourceA.active = { n: 1, compatible: true };
    sourceB.active = null;
    const preferences = new MemoryPreferences();

    let current = "app://opensteer/workspaces/1";
    const loads: string[] = [];
    let abortPending: ((err: Error) => void) | null = null;
    let holdCustom = true;
    const win: HomeUiWindow = {
      url: () => current,
      load: (url) => {
        loads.push(url);
        if (abortPending) {
          const abort = abortPending;
          abortPending = null;
          abort(new Error(`ERR_ABORTED (-3) loading '${url}'`));
        }
        if (holdCustom && url.startsWith(homeA.origin)) {
          holdCustom = false;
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

    // Start switching from stock to Home A's custom UI, holding load() before commit so window.url() is still stock.
    const attaching = ui.attach(homeA.deployment);
    await vi.waitFor(() => expect(loads).toEqual([`${homeA.origin}/workspaces/1`]));
    expect(win.url()).toBe("app://opensteer/workspaces/1");
    expect(ui.admits(homeA.origin)).toBe(true);

    // Choose Standard Opensteer while the custom load is still pending.
    await ui.openStandard(undefined);
    await attaching;
    await ui.settled();

    expect(ui.admits(homeA.origin)).toBe(false);
    expect(ui.servedOrigin()).toBeNull();
    expect(win.url()).toBe("app://opensteer/workspaces/1");
    // The pending custom navigation was cancelled with a stock reload, and build 1 was NOT blacklisted.
    expect(loads).toEqual([`${homeA.origin}/workspaces/1`, "app://opensteer/workspaces/1"]);

    // Switching back to custom UI still works because the superseded ERR_ABORTED did not fail build 1.
    holdCustom = true;
    const customAgain = ui.openHomeUi({ deploymentId: homeA.deployment, buildId: buildId(1) });
    await vi.waitFor(() => expect(loads).toHaveLength(3));
    // Now switch to Home B (no custom UI) while Home A's custom load is pending from stock: must also cancel it.
    await ui.attach(homeB.deployment);
    await customAgain;
    await ui.settled();
    expect(ui.admits(homeA.origin)).toBe(false);
    expect(ui.servedOrigin()).toBeNull();
    expect(win.url()).toBe("app://opensteer/workspaces/1");
    expect(loads).toEqual([
      `${homeA.origin}/workspaces/1`,
      "app://opensteer/workspaces/1",
      `${homeA.origin}/workspaces/1`,
      "app://opensteer/workspaces/1",
    ]);
  });

  it("ignores outgoing-document boot signals during a same-Home reload so a blank build still falls back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dir = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory: dir });
    const { deployment, origin } = newHome();
    const home = new FakeHome();
    home.active = { n: 1, compatible: true };

    let current = "app://opensteer/workspaces/1";
    let finishReload!: () => void;
    let holdReload = false;
    const win: HomeUiWindow = {
      url: () => current,
      load: (url) => {
        if (holdReload) {
          holdReload = false;
          return new Promise<void>((resolve) => {
            finishReload = () => {
              current = url;
              resolve();
            };
          });
        }
        current = url;
        return Promise.resolve();
      },
    };

    const ui = new DesktopHomeUi({
      cache,
      preferences: new MemoryPreferences(),
      source: () => home,
      bootTimeoutMs: 15_000,
    });
    controllers.push(ui);
    ui.setWindow(win);

    // Load build 1 and boot it with its committed document id and preload token.
    await ui.attach(deployment);
    await ui.focus();
    const doc1Id = ui.documentId();
    ui.booted(origin, { documentId: doc1Id, documentToken: "preload-doc-1" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ui.servedOrigin()).toBe(origin);

    // Publish blank build 2 and trigger a same-Home reload while holding commit.
    home.active = { n: 2, compatible: true };
    holdReload = true;
    const reloading = ui.reload();
    await vi.waitFor(() => expect(finishReload).toBeTypeOf("function"));

    // Before the incoming document commits: outgoing document's /host/ request and bridge call MUST NOT clear boot wait.
    ui.booted(origin, { documentId: doc1Id });
    ui.booted(origin, { documentId: doc1Id, documentToken: "preload-doc-1" });
    ui.booted(origin);

    // Commit the incoming blank document (did-navigate).
    const doc2Id = ui.committed(`${origin}/workspaces/1`);
    expect(doc2Id).toBeGreaterThan(doc1Id);
    finishReload();
    await reloading;

    // Even after commit, a late signal carrying the outgoing document id or outgoing preload token MUST NOT boot doc 2.
    ui.booted(origin, { documentId: doc1Id });
    ui.booted(origin, { documentId: doc2Id, documentToken: "preload-doc-1" });

    // Blank build 2 never boots, so the timeout fires, blacklists build 2, and falls back to stock UI.
    await vi.advanceTimersByTimeAsync(15_000);
    await ui.settled();
    expect(ui.servedOrigin()).toBeNull();
    expect(ui.admits(origin)).toBe(false);
    expect(win.url()).toBe("app://opensteer/workspaces/1");

    // A healthy build 3 whose newly committed document sends a fresh documentId and preload token DOES stay booted.
    home.active = { n: 3, compatible: true };
    await ui.reload();
    const doc3Id = ui.documentId();
    expect(doc3Id).toBeGreaterThan(doc2Id);
    ui.booted(origin, { documentId: doc3Id, documentToken: "preload-doc-3" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ui.servedOrigin()).toBe(origin);
    expect(win.url()).toBe(`${origin}/workspaces/1`);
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

it("immediately switches a served Home UI to Standard Opensteer when main requires a system screen, and returns at the next safe moment", async () => {
  const { ui, home, window } = await setup();
  const { deployment, origin } = newHome();
  home.active = { n: 1, compatible: true };
  await ui.attach(deployment);
  expect(window.current).toBe(`${origin}/workspaces/one?tab=2`);
  expect(ui.admits(origin)).toBe(true);

  await ui.setSystemRequired(true);
  expect(ui.admits(origin)).toBe(false);
  expect(ui.servedOrigin()).toBeNull();
  expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
  expect(await ui.entryUrl()).toBe("app://opensteer/");

  // Focus and homeChanged do not switch back while a blocking system state still holds.
  await ui.focus();
  await ui.homeChanged(deployment);
  expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");

  // Once cleared, post-enrollment screens stay on Standard until the next safe moment,
  // even if an unrelated settings push or connection-status re-attach triggers a check.
  await ui.setSystemRequired(false);
  expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
  await ui.homeChanged(deployment);
  await ui.attach(deployment);
  expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
  await ui.focus();
  expect(window.current).toBe(`${origin}/workspaces/one?tab=2`);
  expect(ui.admits(origin)).toBe(true);

  // While viewing a built-in page, clearing systemRequired + focusing stays on Standard.
  await ui.openStandard(undefined);
  await ui.setSystemRequired(true);
  await ui.setSystemRequired(false);
  await ui.focus();
  expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
  expect(ui.admits(origin)).toBe(false);
});
