import type { HostClient } from "@opensteer/client/host";
import { ThreadIdSchema } from "@opensteer/core";
import type { UiBuild, UiState } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { homeMobileInterfaceSource } from "./home-ui-interface.js";

type ThreadId = import("@opensteer/core").ThreadId;
const updateTask = ThreadIdSchema.parse("thr_5b0d8a46-2f1e-4c3a-9d7b-0e6f4a2c1b39");

const build: UiBuild = {
  buildId: "uib_5b0d8a46-2f1e-4c3a-9d7b-0e6f4a2c1b39",
  platform: "mobile",
  createdAt: "2026-12-01T10:00:00.000Z",
  hostApiVersion: 68,
  compatible: true,
  behind: true,
  fileCount: 4,
  sizeBytes: 1024,
  author: { kind: "run", label: "Make the phone mine" },
  runtimeVersions: { ios: "runtime-ios" },
};

function home(active: UiBuild | null, updateTaskId?: ThreadId) {
  const state: UiState = {
    sourceRevision: null,
    hostApiVersion: 69,
    platforms: {
      web: { active: null, builds: [] },
      mobile: { active, builds: active ? [active] : [], ...(updateTaskId ? { updateTaskId } : {}) },
    },
  };
  const dispatch = vi.fn(async () => ({ type: "ui.activate", active: null }));
  const client = {
    rpc: { "ui.get": async () => ({ ok: true, data: state }) },
    dispatch,
  } as unknown as HostClient;
  return { source: homeMobileInterfaceSource(client), dispatch };
}

it("reads the Home's active mobile build as Settings shows it", async () => {
  expect(await home(build).source.read()).toEqual({
    buildId: build.buildId,
    compatible: true,
    behind: true,
    updateTaskId: null,
    createdAt: build.createdAt,
    author: "Make the phone mine",
    runtimeVersions: { ios: "runtime-ios" },
  });
  // The task updating it, as Settings shows it.
  expect(await home(build, updateTask).source.read()).toMatchObject({ updateTaskId: updateTask });
  expect(await home(null).source.read()).toBeNull();
});

it("reads a build for an older Home as still active, and not served to the phone", async () => {
  // Settings shows the standard interface the phone runs, yet a return to it is confirmed only
  // once the Home holds no build at all.
  expect(await home({ ...build, compatible: false }).source.read()).toMatchObject({
    buildId: build.buildId,
    compatible: false,
  });
});

it("returns to the standard interface through the command door", async () => {
  const { source, dispatch } = home(build);
  await source.useStandard();
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "ui.activate", platform: "mobile", buildId: null }),
  );
});

it("starts the update through the command door", async () => {
  const { source, dispatch } = home(build);
  await source.update();
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "ui.update", platform: "mobile" }),
  );
});
