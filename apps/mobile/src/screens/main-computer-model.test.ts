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
  });
const words = (list: readonly NativeSettingsRow[]) =>
  list.map((row) => ("detail" in row && row.detail ? `${row.label} · ${row.detail}` : row.label));

describe("the phone's main computer rows", () => {
  it("shows the computer with Change…, which only an account-managed main computer has", () => {
    expect(words(rows("ok"))).toEqual(["Studio Mac", "Change…"]);
    expect(words(rows())).toEqual(["Studio Mac"]);
  });

  it("says where Opensteer moves and the step, with Stop until it is stopping", () => {
    expect(words(rows("moving-packing"))).toEqual([
      "Moving to Alex's MacBook Pro… · Packing up · 40%",
      "Stop",
    ]);
    expect(words(rows("stopping"))).toEqual(["Moving to Alex's MacBook Pro… · Stopping…"]);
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
