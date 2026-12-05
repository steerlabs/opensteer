import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId, type DeploymentId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopHomeUi, type HomeUiWindow } from "./desktop-home-ui.js";
import { HomeUiBuildCache } from "./home-ui-cache.js";
import type { UiBuild, UiBuildId, UiBuildManifest, UiGetResult } from "./home-ui-contract.js";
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
  readonly get = vi.fn(async (): Promise<UiGetResult> => {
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
  readonly loads: string[] = [];
  url(): string {
    return this.current;
  }
  async load(url: string): Promise<void> {
    this.loads.push(url);
    if (this.failHomeUi && url.startsWith("app://home-ui")) throw new Error("ERR_FAILED");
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

async function setup(options: { preferences?: MemoryPreferences; directory?: string } = {}) {
  const directory =
    options.directory ?? (await mkdtemp(path.join(tmpdir(), "opensteer-desktop-home-ui-")));
  directories.push(directory);
  const home = new FakeHome();
  const window = new FakeWindow();
  const preferences = options.preferences ?? new MemoryPreferences();
  const log = vi.fn();
  let now = 1_000_000;
  const ui = new DesktopHomeUi({
    cache: new HomeUiBuildCache({ directory }),
    preferences,
    source: () => home,
    log,
    now: () => now,
  });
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

describe("the main window's UI for its Home", () => {
  it("shows an active compatible build once it is cached, keeping the window's place", async () => {
    const { ui, home, window } = await setup();
    const deployment = createId("deployment") as DeploymentId;
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    expect(window.loads).toEqual(["app://home-ui/workspaces/one?tab=2"]);
    expect(ui.files()?.file("index.html")).not.toBeNull();
    expect(ui.state()).toEqual({ available: true, standard: false });
    expect(await ui.entryUrl()).toBe("app://home-ui/");
  });

  it("stays on Opensteer's own UI without an active build, or with one the Home no longer accepts", async () => {
    const { ui, home, window, log } = await setup();
    await ui.attach(createId("deployment") as DeploymentId);
    home.active = { n: 1, compatible: false };
    await ui.reload();
    expect(window.loads).toEqual([]);
    expect(ui.files()).toBeNull();
    expect(home.manifest).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("desktop.home-ui.build-incompatible", {
      buildId: buildId(1),
    });
    expect(await ui.entryUrl()).toBe("app://opensteer/");
  });

  it("uses Opensteer's own UI for a build that fails its hashes, and does not fetch it again", async () => {
    const { ui, home, window, log, advance } = await setup();
    home.active = { n: 1, compatible: true };
    home.tamper = true;
    await ui.attach(createId("deployment") as DeploymentId);
    expect(window.loads).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      "desktop.home-ui.build-failed",
      expect.objectContaining({ buildId: buildId(1) }),
    );
    advance(61_000);
    await ui.focus();
    expect(home.get).toHaveBeenCalledTimes(2);
    expect(home.manifest).toHaveBeenCalledOnce();
    expect(ui.files()).toBeNull();
  });

  it("switches to a new build only at the next safe moment, and asks at most once a minute", async () => {
    const { ui, home, window, advance } = await setup();
    home.active = { n: 1, compatible: true };
    await ui.attach(createId("deployment") as DeploymentId);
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
    const served = ui.files();
    expect(served?.file("index.html")).not.toBeNull();
    await ui.focus();
    expect(window.loads).toEqual([
      "app://home-ui/workspaces/one?tab=2",
      "app://home-ui/workspaces/one?tab=2",
    ]);
    expect(ui.files()).not.toBe(served);
  });

  it("remembers Standard Opensteer per Home and switches at once", async () => {
    const preferences = new MemoryPreferences();
    const first = await setup({ preferences });
    const deployment = createId("deployment") as DeploymentId;
    first.home.active = { n: 1, compatible: true };
    await first.ui.attach(deployment);
    await first.ui.setStandard(true);
    expect(first.window.current).toBe("app://opensteer/workspaces/one?tab=2");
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
    expect(second.window.current).toBe("app://home-ui/workspaces/one?tab=2");
    expect(preferences.value.standard[deployment]).toBeUndefined();
  });

  it("opens the build this computer already has before the Home answers", async () => {
    const preferences = new MemoryPreferences();
    const first = await setup({ preferences });
    const deployment = createId("deployment") as DeploymentId;
    first.home.active = { n: 1, compatible: true };
    await first.ui.attach(deployment);
    const second = await setup({ preferences, directory: first.directory });
    second.home.failGet = true;
    const attached = second.ui.attach(deployment);
    expect(await second.ui.entryUrl()).toBe("app://home-ui/");
    await attached;
    expect(second.home.manifest).not.toHaveBeenCalled();
  });

  it("opens Opensteer's own UI at a path for system screens until the next attachment", async () => {
    const { ui, home, window, advance } = await setup();
    const deployment = createId("deployment") as DeploymentId;
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    await ui.openStandard("/settings/passwords");
    expect(window.current).toBe("app://opensteer/settings/passwords");
    expect(ui.state().standard).toBe(true);
    advance(61_000);
    await ui.focus();
    expect(window.current).toBe("app://opensteer/settings/passwords");
    // Not remembered: the Home's UI comes back at the next attachment.
    await ui.attach(null);
    await ui.attach(deployment);
    expect(window.current).toBe("app://home-ui/settings/passwords");
  });

  it("falls back to Opensteer's own UI when the Home's UI cannot load, and does not try it again", async () => {
    const { ui, home, window, log } = await setup();
    home.active = { n: 1, compatible: true };
    window.failHomeUi = true;
    await ui.attach(createId("deployment") as DeploymentId);
    expect(window.loads).toEqual([
      "app://home-ui/workspaces/one?tab=2",
      "app://opensteer/workspaces/one?tab=2",
    ]);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(log).toHaveBeenCalledWith(
      "desktop.home-ui.load-failed",
      expect.objectContaining({ buildId: buildId(1) }),
    );
    await ui.reload();
    expect(window.loads).toHaveLength(2);
    expect(ui.files()).toBeNull();
    expect(ui.entryFailed("app://home-ui/", new Error("x"))).toBe("app://opensteer/");
  });

  it("keeps what it knew when the Home cannot be asked, and drops a Home it left", async () => {
    const { ui, home, window } = await setup();
    const deployment = createId("deployment") as DeploymentId;
    home.active = { n: 1, compatible: true };
    await ui.attach(deployment);
    home.failGet = true;
    await ui.reload();
    expect(window.current.startsWith("app://home-ui/")).toBe(true);
    home.failGet = false;
    home.active = null;
    await ui.attach(createId("deployment") as DeploymentId);
    expect(window.current).toBe("app://opensteer/workspaces/one?tab=2");
    expect(ui.state()).toEqual({ available: false, standard: false });
  });
});

it("lets a closed window go without forgetting the window that replaced it", async () => {
  const { ui, home, window } = await setup();
  const replacement = new FakeWindow();
  ui.setWindow(replacement);
  ui.releaseWindow(window);
  home.active = { n: 1, compatible: true };
  await ui.attach(createId("deployment") as DeploymentId);
  expect(window.loads).toEqual([]);
  expect(replacement.loads).toEqual(["app://home-ui/workspaces/one?tab=2"]);
  ui.releaseWindow(replacement);
  await ui.reload();
  expect(replacement.loads).toHaveLength(1);
});
