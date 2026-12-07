import { mockMainComputerStatus } from "@opensteer/client/mock";
import { describe, expect, it, vi } from "vitest";
import { backupSections, mainComputerRows } from "./main-computer-model.js";
import type { NativeSettingsRow } from "./native-settings-page.types.js";

const now = new Date("2026-12-07T12:00:00.000Z");
const status = (scene: Parameters<typeof mockMainComputerStatus>[0]) =>
  mockMainComputerStatus(scene, now.getTime());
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
    expect(words(rows("moving-backup"))).toEqual([
      "Moving Opensteer to Alex's MacBook Pro… · Backing up · 40%",
      "Stop",
    ]);
    expect(words(rows("stopping"))).toEqual([
      "Moving Opensteer to Alex's MacBook Pro… · Stopping…",
    ]);
  });

  it("says Opensteer is paused, with no button", () => {
    expect(words(rows("paused"))).toEqual([
      "Opensteer is paused · It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
    ]);
  });
});

describe("the phone's Backups", () => {
  it("says when, offers Back up now, and sends Export to a computer", () => {
    const onBackUp = vi.fn();
    const [section] = backupSections({ status: status("ok"), running: false, onBackUp, now });
    expect(section!.rows.map((row) => row.label)).toEqual([
      "Backed up 2 hours ago to Opensteer. Encrypted. Kept so you can restore on a new computer.",
      "Back up now",
    ]);
    expect(section!.footer).toEqual({ text: "Export from a computer" });
    const button = section!.rows[1]!;
    if (button.kind === "button") button.onPress();
    expect(onBackUp).toHaveBeenCalledOnce();
  });

  it("waits while a backup runs, and shows nothing where the Home says nothing", () => {
    const [section] = backupSections({
      status: status("ok"),
      running: true,
      onBackUp: vi.fn(),
      now,
    });
    expect(section!.rows[1]).toMatchObject({ label: "Backing up…", disabled: true });
    expect(backupSections({ status: undefined, running: false, onBackUp: vi.fn() })).toEqual([]);
  });
});
