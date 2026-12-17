// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { ThreadIdSchema } from "@opensteer/core";
import type { DesktopOpenHomeUiResult } from "@opensteer/protocol/desktop";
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
const deploymentId = "dep_40000000-0000-4000-8000-000000000001";
vi.mock("../../app-shell.js", () => ({
  useShell: () => ({ hostClient, desktopDeployment: { id: deploymentId } }),
}));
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
  vi.unstubAllGlobals();
  document.cookie = `${uiSafeModeCookie}=; max-age=0`;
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

async function render(
  web: UiState["platforms"]["web"],
  noticeAt?: string,
  options: { mobile?: UiState["platforms"]["mobile"]; settingsUrl?: string; legacy?: boolean } = {},
) {
  const {
    mobile = { active: null, builds: [] },
    settingsUrl = "/settings/general",
    legacy,
  } = options;
  state = {
    sourceRevision: null,
    hostApiVersion: 78,
    platforms: { web: legacy ? web : { ...web, supportsReview: true }, mobile },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[noticeAt ?? settingsUrl]}>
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

function standardDesktop() {
  const openHomeUi = vi.fn(async (): Promise<DesktopOpenHomeUiResult> => "opened");
  vi.stubGlobal("opensteerDesktop", { openHomeUi });
  vi.stubGlobal("location", new URL("app://opensteer/settings/general"));
  return openHomeUi;
}

describe("The interface in this window and the Home selection", () => {
  const draft = {
    ...build,
    draft: true,
    review: { replaces: null, taskId, hasPreview: true as const },
  };
  const selected = { active: build, builds: [build] };

  it("reveals the mismatch even after dismissal and switches locally without changing the Home", async () => {
    const open = standardDesktop();
    const standardUiReason = vi.fn(async () => "unsaved");
    vi.stubGlobal("opensteerDesktop", { openHomeUi: open, standardUiReason });
    await render(selected, "/");
    expect(button("Back to Custom")).not.toBeNull();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click(),
    );
    expect(button("Back to Custom")).toBeNull();
    const settings = await render(selected);
    expect(settings.querySelector(".settings-disclosure__status")?.textContent).toBe(
      "Standard here",
    );
    expect(
      settings.querySelector(".settings-disclosure__toggle")?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(settings.textContent).toContain("This window is using Standard");
    expect(settings.textContent).toContain(
      "Opensteer hasn’t confirmed the change for desktop and web",
    );
    expect(standardUiReason).toHaveBeenCalledWith({ deploymentId, buildId: build.buildId });
    expect(settings.textContent).toContain("Desktop & web");
    expect(button("Use Standard on desktop and web")).not.toBeNull();
    await act(async () => button("Back to Custom")!.click());
    expect(open).toHaveBeenCalledWith({ deploymentId, buildId: build.buildId });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("allows an explicit local retry after a crash without changing the Home", async () => {
    const openHomeUi = standardDesktop();
    vi.stubGlobal("opensteerDesktop", { openHomeUi, standardUiReason: async () => "failed" });
    const page = await render(selected);
    expect(page.textContent).toContain("Custom couldn’t start.");
    expect(button("Back to Custom")).toBeNull();
    expect(openHomeUi).not.toHaveBeenCalled();
    await act(async () => button("Try again here")!.click());
    expect(openHomeUi).toHaveBeenCalledWith({ deploymentId, buildId: build.buildId });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps the local recovery action out of a window already running Custom", async () => {
    const open = standardDesktop();
    vi.stubGlobal("location", new URL("app://home-ui-40000000-0000-4000-8000-000000000001/"));
    const page = await render(selected);
    expect(page.querySelector(".settings-disclosure__status")?.textContent).toBe("Custom");
    expect(button("Back to Custom")).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("opens the build from the task only after the Home accepts the preview", async () => {
    const open = standardDesktop();
    await render({ active: null, builds: [draft] }, "/tasks/" + taskId);
    await act(async () => button("Preview interface")!.click());
    expect(document.body.textContent).toContain("This window will switch from Standard to Custom.");
    await act(async () => document.querySelector("img")!.dispatchEvent(new Event("load")));
    expect(open).not.toHaveBeenCalled();
    dispatch.mockRejectedValueOnce(new Error("Selection changed"));
    await act(async () => button("Enable & use interface")!.click());
    expect(open).not.toHaveBeenCalled();
    await act(async () => button("Enable & use interface")!.click());
    expect(open).toHaveBeenCalledWith({ deploymentId, buildId: build.buildId });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("retries only the window switch if the Home saved the change", async () => {
    const open = standardDesktop();
    open.mockRejectedValueOnce(new Error("offline"));
    await render({ active: null, builds: [build] });
    await act(async () => button("Review")!.click());
    await act(async () => button("Restore interface")!.click());
    expect(document.body.textContent).toContain("Opensteer saved your choice for desktop and web.");
    expect(button("Restore interface")).toBeNull();
    await act(async () => button("Try again here")!.click());
    expect(open).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(button("Try again here")).toBeNull();
  });

  it("offers recovery in the workspace and explains when a build failed to start", async () => {
    const open = standardDesktop();
    open.mockResolvedValueOnce("failed");
    await render(selected, "/");
    await act(async () => button("Back to Custom")!.click());
    expect(document.body.textContent).toContain("Custom couldn’t start.");
    expect(button("Try again here")).not.toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("opens the same review from Settings and View, never silently activating a preview", async () => {
    const open = standardDesktop();
    const last = {
      ...build,
      buildId: "previous",
      review: { replaces: null, hasPreview: true as const },
    };
    const web = { active: null, restoreBuildId: last.buildId, builds: [draft, last] };
    const waiting = Promise.withResolvers<Awaited<ReturnType<typeof readPreview>>>();
    readPreview.mockReturnValueOnce(waiting.promise);
    await render(web, undefined, {
      settingsUrl: "/settings/general?restoreInterface=previous#settings-general-interface",
    });
    expect(document.querySelector(".settings-disclosure__status")?.textContent).toBe(
      "Standard · Preview ready",
    );
    expect(readPreview).toHaveBeenCalledWith({ previewBuildId: last.buildId }, expect.anything());
    expect(button("Restore interface")?.disabled).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => button("Cancel")!.click());
    await act(async () =>
      waiting.resolve({
        ok: true,
        data: { ...state, preview: { buildId: last.buildId, png: "c2FtcGxl" } },
      }),
    );
    expect(button("Restore interface")).toBeNull();
    await act(async () => button("Restore Custom Interface…")!.click());
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => document.querySelector("img")!.dispatchEvent(new Event("load")));
    await act(async () => button("Restore interface")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.activate",
        platform: "web",
        buildId: last.buildId,
        expectedActiveBuildId: null,
      }),
    );
    expect(open).toHaveBeenCalledWith({ deploymentId, buildId: last.buildId });
  });

  it("never redirects an outdated restore request to a different version", async () => {
    standardDesktop();
    await render({ active: null, restoreBuildId: build.buildId, builds: [build] }, undefined, {
      settingsUrl: "/settings/general?restoreInterface=old",
    });
    expect(button("Restore interface")).toBeNull();
    expect(button("Restore Custom Interface…")).not.toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps phone changes separate and never reports a phone-only build as Custom here", async () => {
    const open = standardDesktop();
    const phone = { ...build, platform: "mobile" as const };
    const page = await render({ active: null, builds: [] }, undefined, {
      mobile: { active: phone, builds: [phone] },
    });
    expect(page.querySelector(".settings-disclosure__status")?.textContent).toBe("Custom on phone");
    expect(button("Back to Custom")).toBeNull();
    await act(async () => button("Use Standard on phones")!.click());
    await act(async () => button("Use Standard")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "mobile", buildId: null }),
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("explains how to get back on older desktop releases", async () => {
    standardDesktop();
    vi.stubGlobal("opensteerDesktop", {});
    const page = await render(selected);
    expect(page.textContent).toContain("View → Standard for this session");
    expect(button("Back to Custom")).toBeNull();
  });

  it("clearly leaves browser safe mode on explicit Apply and keeps the current page", async () => {
    document.cookie = `${uiSafeModeCookie}=1`;
    const replace = vi.fn();
    vi.stubGlobal("location", {
      href: "https://home.test/tasks/one?panel=browser&safe-mode=1#top",
      replace,
    });
    const page = await render({ active: null, builds: [draft] });
    expect(page.textContent).toContain("This browser is using Standard");
    await act(async () => button("Review")!.click());
    await act(async () => document.querySelector("img")!.dispatchEvent(new Event("load")));
    expect(replace).not.toHaveBeenCalled();
    await act(async () => button("Apply and leave safe mode")!.click());
    expect(replace).toHaveBeenCalledWith(
      "https://home.test/tasks/one?panel=browser&safe-mode=0#top",
    );
  });
});

describe("Settings → Interface on the web", () => {
  it("keeps recovery available without offering a preview on an older Home", async () => {
    const old = { ...build, compatible: false };
    await render({ active: old, builds: [old] }, undefined, { legacy: true });
    expect(update()).toBeNull();
    expect(document.body.textContent).toContain(
      "Update Opensteer on the computer your agents run on",
    );
    await act(async () => button("Use Standard on desktop and web")!.click());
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
