// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { uiSafeModeCookie, type UiBuild, type UiState } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

const dispatch = vi.fn(async ({ type, buildId }: { type: string; buildId: string | null }) => ({
  type,
  active: buildId ? build : null,
}));
const hostClient = { dispatch };
const reload = vi.fn();
const navigate = vi.fn();
vi.mock("../../workspace/area-link.js", () => ({ useAreaNavigate: () => navigate }));
let state: UiState;
const deploymentId = "dep_40000000-0000-4000-8000-000000000001";
vi.mock("../../app-shell.js", () => ({
  useShell: () => ({ hostClient, desktopDeployment: { id: deploymentId } }),
}));
vi.mock("../use-settings-read.js", () => ({
  useSettingsRead: () => ({ data: state, error: null, reload }),
}));

const { InterfaceGroup, WebInterfaceRefresh } = await import("./interface.js");
const { PopUpProvider } = await import("../../pop-up.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  dispatch.mockClear();
  reload.mockClear();

  sessionStorage.clear();
  localStorage.clear();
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
const otherBuild = { ...build, buildId: "c".repeat(64) };
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
async function render(web: UiState["platforms"]["web"]) {
  state = {
    sourceRevision: null,
    hostApiVersion: 78,
    platforms: { web, mobile: { active: null, builds: [] } },
  };
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <InterfaceGroup />
      </MemoryRouter>,
    ),
  );
}
describe("Interface settings", () => {
  it("offers only the previous build, bound to Standard", async () => {
    const openHomeUi = vi.fn(async () => "opened");
    vi.stubGlobal("opensteerDesktop", { openHomeUi });
    await render({ active: null, restoreBuildId: build.buildId, builds: [otherBuild, build] });
    await act(async () => button("Use Custom")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.activate",
        buildId: build.buildId,
        expectedActiveBuildId: null,
      }),
    );
    expect(openHomeUi).toHaveBeenCalledWith({ deploymentId, buildId: build.buildId });
  });
  it("does not offer an unselected publication in Settings", async () => {
    await render({ active: null, builds: [build] });
    expect(button("Use Custom")).toBeUndefined();
  });
  it("uses Standard right away on the device that chose it", async () => {
    const openStandardUi = vi.fn();
    vi.stubGlobal("opensteerDesktop", { openStandardUi });
    await render({ active: build, builds: [build] });
    await act(async () => button("Use Standard")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.activate",
        buildId: null,
        expectedActiveBuildId: build.buildId,
      }),
    );
    expect(openStandardUi).toHaveBeenCalledOnce();
  });
});
describe("Selection changes", () => {
  async function mountRefresh(
    web: UiState["platforms"]["web"],
    onReload: () => void,
    notice?: UiState["update"],
  ) {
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
        update: notice,
        platforms: { web: nextWeb, mobile: { active: null, builds: [] } },
      };
      await act(async () =>
        root.render(
          <MemoryRouter>
            <PopUpProvider>
              <WebInterfaceRefresh onReload={onReload} />
            </PopUpProvider>
          </MemoryRouter>,
        ),
      );
    };
    await update(web);
    return { update };
  }

  it("opens a prefilled task without sending when the source is missing", async () => {
    await mountRefresh({ active: build, builds: [build] }, vi.fn(), {
      source: build.buildId,
      release: "d".repeat(40),
      merged: null,
      reason: "No saved commit.",
      result: null,
    });
    await act(async () => button("Open task")!.click());
    expect(navigate).toHaveBeenCalledWith(expect.stringMatching(/^\/\?draft=/u), {
      state: { interfaceTask: expect.stringContaining("No saved commit.") },
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("binds Undo to the exact automatic result", async () => {
    vi.stubGlobal("opensteerDesktop", { openHomeUi: vi.fn(async () => "opened") });
    await mountRefresh({ active: otherBuild, builds: [build, otherBuild] }, vi.fn(), {
      source: build.buildId,
      release: "d".repeat(40),
      merged: "e".repeat(40),
      reason: null,
      result: otherBuild.buildId,
    });
    await act(async () => button("Undo")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ui.activate",
        buildId: build.buildId,
        expectedActiveBuildId: otherBuild.buildId,
      }),
    );
  });
  it("waits until hidden for a different selection", async () => {
    const reload = vi.fn();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { update } = await mountRefresh({ active: null, builds: [] }, reload);
    await update({ active: build, builds: [build] });
    expect(reload).not.toHaveBeenCalled();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reload).toHaveBeenCalledOnce();
    hidden.mockRestore();
  });
  it("leaves a disconnected build immediately", async () => {
    const reload = vi.fn();
    document.documentElement.dataset.customInterface = build.buildId + ".1";
    await mountRefresh({ active: null, builds: [{ ...build, revoked: true }] }, reload);
    delete document.documentElement.dataset.customInterface;
    expect(reload).toHaveBeenCalledOnce();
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
