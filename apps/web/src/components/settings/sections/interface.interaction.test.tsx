// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { ThreadIdSchema } from "@opensteer/core";
import { uiSafeModeCookie, type UiBuild, type UiState } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * How the Interface line could fail the person after a Home update:
 * - it says nothing when the build was made for an earlier Opensteer, or offers no Update;
 * - Update does not reach the Home's command, or offers itself for a build that is up to date;
 * - it hides the task updating the build.
 */

const dispatch = vi.fn(async ({ type }: { type: string }) => ({ type, taskId }));
const readPreview = vi.fn(async ({ previewBuildId }: { previewBuildId: string }) => ({
  ok: true,
  data: { ...state, preview: { buildId: previewBuildId, png: "c2FtcGxl" } },
}));
const snapshot = { threads: [], activeTasks: [], doneTasks: {} };
const hostClient = {
  getSnapshot: () => snapshot,
  subscribe: () => () => undefined,
  dispatch,
  rpc: { "ui.get": readPreview },
};
const reload = vi.fn();
let state: UiState;
vi.mock("../../app-shell.js", () => ({ useShell: () => ({ hostClient }) }));
vi.mock("../use-settings-read.js", () => ({
  useSettingsRead: () => ({ data: state, error: null, reload }),
}));

const { InterfaceGroup, WebInterfaceRefresh, StandardInterfaceNotice } =
  await import("./interface.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  dispatch.mockClear();
  reload.mockClear();
  readPreview.mockClear();
  sessionStorage.clear();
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

function Location() {
  const location = useLocation();
  return <output>{location.pathname}</output>;
}

async function render(web: UiState["platforms"]["web"], noticeAt?: string, legacy = false) {
  state = {
    sourceRevision: null,
    hostApiVersion: 78,
    platforms: {
      web: legacy ? web : { ...web, supportsReview: true },
      mobile: { active: null, builds: [] },
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[noticeAt ?? "/settings/general"]}>
        {noticeAt ? <StandardInterfaceNotice /> : <InterfaceGroup />}
        <Location />
      </MemoryRouter>,
    ),
  );
  return container;
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label) ??
  null;
const update = () => button("Start update task");

describe("Settings → Interface on the web", () => {
  it("keeps recovery available without offering a preview on an older Home", async () => {
    const old = { ...build, compatible: false };
    await render({ active: old, builds: [old] }, undefined, true);
    expect(update()).toBeNull();
    expect(document.body.textContent).toContain("Update Opensteer on your main computer");
    await act(async () => button("Use Standard")!.click());
    expect(document.body.textContent).toContain("Use Standard on desktop and web?");
    expect(document.body.textContent).toContain("Your phone sidebar stays the same.");
    const confirm = [...document.querySelectorAll("button")].find(
      (item) => item.closest('[role="dialog"]') && item.textContent === "Use Standard",
    );
    await act(async () => confirm!.click());
    expect(dispatch).toHaveBeenCalledWith({
      type: "ui.activate",
      platform: "web",
      buildId: null,
      idempotencyKey: expect.any(String),
    });
  });

  it("offers a compatible update and opens the new task on confirmation", async () => {
    const behind = { ...build, behind: true };
    const container = await render({ active: behind, builds: [behind] });
    expect(container.textContent).toContain("You can update this interface");
    await act(async () => update()!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "ui.update", platform: "web" }),
    );
    expect(reload).toHaveBeenCalledOnce();
    expect(document.querySelector("output")?.textContent).toBe("/tasks/" + taskId);
  });

  it("offers an update for a build the Home no longer serves, and none for one up to date", async () => {
    // Not served, though made from the Home's own source (a build from a later Opensteer, say).
    const unserved = { ...build, compatible: false, behind: false };
    const container = await render({ active: unserved, builds: [unserved] });
    expect(container.textContent).toContain("Your custom interface needs an update");
    expect(update()).not.toBeNull();
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.replaceChildren();

    const current = await render({ active: build, builds: [build] });
    expect(current.textContent).not.toContain("You can update this interface");
    expect(update()).toBeNull();
  });

  it("opens a separate editable request without dispatching until Start", async () => {
    const behind = { ...build, behind: true };
    await render({ active: behind, builds: [behind] });
    await act(async () => button("Edit request")!.click());
    const input = document.querySelector("textarea")!;
    expect(input.value).toContain("Keep my layout");
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        "Keep my keyboard shortcuts",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => update()!.click());
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.update",
        expectedActiveBuildId: build.buildId,
        request: "Keep my keyboard shortcuts",
      }),
    );
  });

  it("waits for the screenshot to display and explicit approval before switching", async () => {
    const draft = { ...build, draft: true, review: { replaces: null, hasPreview: true as const } };
    await render({ active: null, builds: [draft] });
    const waiting = Promise.withResolvers<Awaited<ReturnType<typeof readPreview>>>();
    readPreview.mockReturnValueOnce(waiting.promise);
    expect(readPreview).not.toHaveBeenCalled();
    await act(async () => button("Review")!.click());
    expect(document.querySelector("iframe")).toBeNull();
    expect(button("Enable & use interface")?.disabled).toBe(true);
    await act(async () =>
      waiting.resolve({
        ok: true,
        data: { ...state, preview: { buildId: build.buildId, png: "c2FtcGxl" } },
      }),
    );
    await act(async () => {
      document.querySelector("img")!.dispatchEvent(new Event("load"));
    });
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => button("Enable & use interface")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.activate",
        platform: "web",
        expectedActiveBuildId: null,
        buildId: build.buildId,
      }),
    );
    expect(reload).toHaveBeenCalledOnce();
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

describe("Interface notices and recovery", () => {
  it("keeps a working customization quiet after an upgrade", async () => {
    const compatible = { ...build, behind: true };
    await render({ active: compatible, builds: [compatible] }, "/");
    expect(document.querySelector(".interface-notice")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("offers an explicit start in Standard, with no automatic dispatch", async () => {
    const old = { ...build, compatible: false };
    await render({ active: old, builds: [old] }, "/");
    expect(document.body.textContent).toContain("You’re using Standard");
    expect(update()).not.toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click(),
    );
    expect(update()).toBeNull();
  });
  it("offers the completed replacement from Standard without starting another task", async () => {
    const old = { ...build, compatible: false };
    const draft = {
      ...build,
      buildId: "new",
      draft: true,
      review: { replaces: old.buildId, taskId, hasPreview: true as const },
    };
    await render({ active: old, builds: [draft, old], updateTaskId: taskId }, "/");
    expect(button("Preview interface")).not.toBeNull();
    expect(update()).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("does not repeat the fallback or task request over the open update conversation", async () => {
    const old = { ...build, compatible: false };
    await render(
      { active: old, builds: [old], updateTaskId: taskId, updateRunning: true },
      "/tasks/" + taskId,
    );
    expect(document.querySelector(".interface-notice")).toBeNull();
  });

  it("offers a first preview in its own task", async () => {
    const draft = {
      ...build,
      draft: true,
      review: { replaces: null, taskId, hasPreview: true as const },
    };
    await render({ active: null, builds: [draft] }, "/tasks/" + taskId);
    expect(button("Preview interface")).not.toBeNull();
    expect(readPreview).not.toHaveBeenCalled();
  });
  it("links to the existing task while work is pending", async () => {
    const old = { ...build, compatible: false };
    await render({ active: old, builds: [old], updateRunning: true, updateTaskId: taskId }, "/");
    expect(document.body.textContent).toContain("Update task");
    expect(update()).toBeNull();
  });
  it("restores the previous compatible version only after confirmation", async () => {
    const active = { ...build, buildId: "new", review: { replaces: build.buildId } };
    await render({ active, builds: [active, build] });
    await act(async () => button("Undo update")!.click());
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => button("Restore interface")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.activate",
        platform: "web",
        expectedActiveBuildId: active.buildId,
        buildId: build.buildId,
      }),
    );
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
