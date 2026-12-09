// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { ThreadIdSchema } from "@opensteer/core";
import { uiSafeModeCookie, type UiBuild, type UiState } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * How the Interface line could fail the person after a Home update:
 * - it says nothing when the build was made for an earlier Opensteer, or offers no Update;
 * - Update does not reach the Home's command, or offers itself for a build that is up to date;
 * - it hides the task updating the build.
 */

const dispatch = vi.fn(async () => ({ type: "ui.update" }));
const hostClient = { dispatch };
const reload = vi.fn();
let state: UiState;
vi.mock("../../app-shell.js", () => ({ useShell: () => ({ hostClient }) }));
vi.mock("../use-settings-read.js", () => ({
  useSettingsRead: () => ({ data: state, error: null, reload }),
}));

const { InterfaceGroup, WebInterfaceRefresh } = await import("./interface.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  dispatch.mockClear();
  reload.mockClear();
});

const build: UiBuild = {
  buildId: "b".repeat(64),
  platform: "web",
  createdAt: "2026-12-01T10:00:00.000Z",
  hostApiVersion: 77,
  compatible: true,
  behind: false,
  fileCount: 3,
  sizeBytes: 1024,
  author: { kind: "person" },
};
const taskId = ThreadIdSchema.parse("thr_5b0d8a46-2f1e-4c3a-9d7b-0e6f4a2c1b39");

async function render(web: UiState["platforms"]["web"]) {
  state = {
    sourceRevision: null,
    hostApiVersion: 78,
    platforms: { web, mobile: { active: null, builds: [] } },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <InterfaceGroup />
      </MemoryRouter>,
    ),
  );
  return container;
}

const update = () =>
  document.querySelector<HTMLButtonElement>('[aria-label="Update the web interface"]');

describe("Settings → Interface on the web", () => {
  it("says a build was made for an earlier Opensteer and starts its update through the door", async () => {
    const behind = { ...build, behind: true };
    const container = await render({ active: behind, builds: [behind] });
    expect(container.textContent).toContain("built for an earlier Opensteer.");
    await act(async () => update()!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "ui.update", platform: "web" }),
    );
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers an update for a build the Home no longer serves, and none for one up to date", async () => {
    // Not served, though made from the Home's own source (a build from a later Opensteer, say).
    const unserved = { ...build, compatible: false, behind: false };
    const container = await render({ active: unserved, builds: [unserved] });
    expect(container.textContent).toContain("The selected build needs to be rebuilt");
    expect(update()).not.toBeNull();
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();

    const current = await render({ active: build, builds: [build] });
    expect(current.textContent).not.toContain("earlier Opensteer");
    expect(update()).toBeNull();
  });

  it("points to the task updating it", async () => {
    const behind = { ...build, behind: true };
    const container = await render({ active: behind, builds: [behind], updateTaskId: taskId });
    const link = [...container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent === "Update task",
    );
    expect(link?.getAttribute("href")).toBe(`/tasks/${taskId}`);
  });
});

describe("WebInterfaceRefresh automatic browser refresh", () => {
  const otherBuild: UiBuild = { ...build, buildId: "c".repeat(64) };

  async function mountRefresh(web: UiState["platforms"]["web"], onReload: () => void) {
    state = {
      sourceRevision: null,
      hostApiVersion: 78,
      platforms: { web, mobile: { active: null, builds: [] } },
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const update = async (nextWeb: UiState["platforms"]["web"]) => {
      state = {
        sourceRevision: null,
        hostApiVersion: 78,
        platforms: { web: nextWeb, mobile: { active: null, builds: [] } },
      };
      await act(async () =>
        root.render(
          <MemoryRouter>
            <WebInterfaceRefresh onReload={onReload} />
          </MemoryRouter>,
        ),
      );
    };
    await update(web);
    return { update };
  }

  it("reloads immediately when the Home's served web build changes, and stays put on unrelated reads", async () => {
    const onReload = vi.fn();
    const { update } = await mountRefresh({ active: null, builds: [] }, onReload);
    expect(onReload).not.toHaveBeenCalled();

    // Unrelated settings refresh with the same served build (standard) does not reload.
    await update({ active: null, builds: [] });
    expect(onReload).not.toHaveBeenCalled();

    // Publishing and activating a compatible build reloads immediately.
    await update({ active: build, builds: [build] });
    expect(onReload).toHaveBeenCalledOnce();
  });

  it("reloads when switching between two published builds or reverting to standard", async () => {
    const onReloadSwitch = vi.fn();
    const switchNotice = await mountRefresh({ active: build, builds: [build] }, onReloadSwitch);
    expect(onReloadSwitch).not.toHaveBeenCalled();
    await switchNotice.update({ active: otherBuild, builds: [otherBuild, build] });
    expect(onReloadSwitch).toHaveBeenCalledOnce();

    const onReloadRevert = vi.fn();
    const revertNotice = await mountRefresh({ active: build, builds: [build] }, onReloadRevert);
    expect(onReloadRevert).not.toHaveBeenCalled();
    await revertNotice.update({ active: null, builds: [build] });
    expect(onReloadRevert).toHaveBeenCalledOnce();
  });

  it("does not reload when desktopBridge is present or in safe mode", async () => {
    Object.assign(window, { opensteerDesktop: {} });
    try {
      const onReload = vi.fn();
      const { update } = await mountRefresh({ active: null, builds: [] }, onReload);
      await update({ active: build, builds: [build] });
      expect(onReload).not.toHaveBeenCalled();
    } finally {
      delete (window as { opensteerDesktop?: unknown }).opensteerDesktop;
    }

    document.cookie = `${uiSafeModeCookie}=1`;
    try {
      const onReload = vi.fn();
      const { update } = await mountRefresh({ active: null, builds: [] }, onReload);
      await update({ active: build, builds: [build] });
      expect(onReload).not.toHaveBeenCalled();
    } finally {
      document.cookie = `${uiSafeModeCookie}=; max-age=0`;
    }
  });
});
