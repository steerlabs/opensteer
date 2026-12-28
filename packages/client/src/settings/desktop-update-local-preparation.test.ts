import { expect, it } from "vitest";
import type { DesktopUpdateState } from "@opensteer/protocol/maintenance";
import { desktopUpdateView } from "./desktop-update-view.js";

it("withdraws remote update actions while the Mac prepares a local restart", () => {
  const state: DesktopUpdateState = {
    status: "downloaded",
    channel: "stable",
    currentVersion: "0.1.400",
    availableVersion: "0.1.401",
    latestVersion: "0.1.401",
    downloadPercent: null,
    failed: null,
  };
  const view = (preparing: boolean) =>
    desktopUpdateView({
      computerName: "Mac",
      status: {
        supported: true,
        revision: preparing ? "host:2" : "host:1",
        operation: null,
        state: { ...state, preparing },
      },
      failure: null,
      requesting: false,
      stalled: false,
      now: Date.parse("2026-11-04T12:00:00.000Z"),
    });

  expect(view(false).action?.label).toBe("Update to 0.1.401");
  const busy = view(true);
  expect(busy.action).toBeNull();
  expect(busy.channelAction).toBeNull();
  expect(busy.headline).toBe("Getting ready to restart…");
});
