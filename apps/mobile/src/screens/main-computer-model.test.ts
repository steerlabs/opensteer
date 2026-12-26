import { mockMainComputerStatus } from "@opensteer/client/mock";
import { describe, expect, it, vi } from "vitest";
import { exportSection, mainComputerRows } from "./main-computer-model.js";
import type { NativeSettingsRow } from "./native-settings-page.types.js";

const status = (scene: Parameters<typeof mockMainComputerStatus>[0]) =>
  mockMainComputerStatus(scene);
const computer: NativeSettingsRow = { key: "main", kind: "text", label: "Studio Mac" };
const rows = (scene?: Parameters<typeof mockMainComputerStatus>[0]) =>
  mainComputerRows({
    status: scene ? status(scene) : undefined,
    computer,
    onChange: vi.fn(),
    onStop: vi.fn(),
    onCloud: vi.fn(),
  });
const words = (list: readonly NativeSettingsRow[]) =>
  list.map((row) => ("detail" in row && row.detail ? `${row.label} · ${row.detail}` : row.label));

describe("the phone's main computer rows", () => {
  it("shows the computer with Change…, which only an account-managed main computer has", () => {
    expect(words(rows("ok"))).toEqual(["Studio Mac", "Change…"]);
    expect(words(rows())).toEqual(["Studio Mac"]);
    // The Home would have to answer it, so it waits until it can be reached.
    expect(
      words(mainComputerRows({ status: status("ok"), computer, onChange: null, onStop: vi.fn() })),
    ).toEqual(["Studio Mac"]);
  });

  it("says what a Cloud Computer that is ready waits for, put off or not, above Change…", () => {
    for (const scene of ["cloud-ready", "cloud-put-off"] as const)
      expect(words(rows(scene))).toEqual([
        "Studio Mac",
        "Your Cloud Computer is ready · Recent changes copy first, then running tasks stop. Allow a minute or two for Opensteer to switch. Sign in to your AI accounts there once.",
        "Switch",
        "Stop",
        "Change…",
      ]);
    expect(words(rows("cloud-copying"))[1]).toBe(
      "Getting your Cloud Computer ready · Copying your files there while you work · 46%",
    );
  });

  it("offers preparation and a separate Stop on Devices", () => {
    const onCloud = vi.fn();
    for (const [scene, label, action] of [
      ["cloud-offered", "Get it ready", "prepare"],
      ["cloud-copying", "Stop", "stop"],
      ["cloud-ready", "Switch", "switch"],
      ["cloud-ready", "Stop", "stop"],
    ] as const) {
      const list = mainComputerRows({
        status: status(scene),
        computer,
        onChange: vi.fn(),
        onStop: vi.fn(),
        onCloud,
      });
      const button = list.find((row) => row.label === label);
      expect(button?.kind).toBe("button");
      if (button?.kind === "button") button.onPress();
      expect(onCloud).toHaveBeenLastCalledWith(action, "cc_mock_ready");
    }
  });

  it("says where Opensteer moves and the step, with Stop until it is stopping", () => {
    expect(words(rows("moving-packing"))).toEqual([
      "Moving to Alex's MacBook Pro… · Packing up · 40%",
      "Stop",
    ]);
    expect(words(rows("stopping"))).toEqual(["Moving to Alex's MacBook Pro… · Stopping…"]);
  });

  it("offers Resume for the restore the person sees", () => {
    const onResume = vi.fn();
    const restoreId = "2c602f91-4a2f-4f8f-b0f1-bf10bb0606cd";
    const list = mainComputerRows({
      status: { ...status("paused"), restoreId },
      computer,
      onChange: vi.fn(),
      onStop: vi.fn(),
      onCloud: vi.fn(),
      onResume,
    });
    expect(words(list)[0]).toContain("Restored from a backup");
    const button = list[1];
    expect(button?.label).toBe("Resume");
    if (button?.kind === "button") button.onPress();
    expect(onResume).toHaveBeenCalledWith(restoreId);
  });
  it("says Opensteer is paused, with no button", () => {
    expect(words(rows("paused"))).toEqual([
      "Opensteer is paused · It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
    ]);
  });
});

describe("the phone's Export", () => {
  it("says what Export is and sends it to a computer, with nothing about backups", () => {
    const section = exportSection();
    expect(section.title).toBe("Export");
    expect(section.rows.map((row) => row.label)).toEqual(["Download everything in your Opensteer"]);
    expect(section.footer).toEqual({ text: "Export from a computer" });
    expect(JSON.stringify(section)).not.toMatch(/back(ed)? ?up/iu);
  });
});
