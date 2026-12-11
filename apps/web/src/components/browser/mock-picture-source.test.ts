// @vitest-environment happy-dom
import { DeviceIdSchema } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import { afterEach, expect, it, vi } from "vitest";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import { mockPictureSource } from "./mock-picture-source.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Failure mode: a task's Watch of a Mac window (computer-watch's task-session target) shows no
// picture in mock mode, or shows one whose capture generation gates its input off.
it("draws a task's Mac window by its task-session target, at the control socket's generation", async () => {
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ close: vi.fn() })),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const { machines, tabs } = client.getSnapshot();
    const tab = [...tabs.rows.values()].find(
      (row) => row.kind === "window" && row.state === "open",
    )!;
    if (tab.kind !== "window") throw new Error("Expected a window tab");
    const machine = machines.find(({ id }) => id === tab.computer.computerId)!;
    const appKey = tab.bundleId!.toLowerCase();
    const session = machine.computerUse!.sessions.find(({ windows }) =>
      windows?.some((window) => window.appKey === appKey),
    )!;
    if (session.owner.kind !== "task" || session.runId === null)
      throw new Error("Expected a task's session");
    client.enterPlace(session.runId, session.owner.threadId, {
      place: { kind: "app", machineId: DeviceIdSchema.parse(machine.id), appKey },
      title: tab.title,
      site: null,
    });
    const states: ViewerSurfaceSnapshot[] = [];
    const attachment = mockPictureSource(client).attachCanvas(document.createElement("canvas"), {
      target: {
        kind: "display",
        source: { kind: "task-session", sessionId: session.sessionId, appKey },
      },
      mode: "watch",
      viewLongSide: 960,
      visible: true,
      onState: (state) => states.push(state),
    });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe("live"));
    expect(states.at(-1)).toMatchObject({
      stale: false,
      picture: "frame",
      displayedGeometryRevision: 1,
    });
    attachment.detach();
  } finally {
    client.dispose();
  }
});
