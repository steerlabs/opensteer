import {
  MockCloudComputerAccount,
  mockCloudComputerDeploymentId,
  mockMainComputerStatus,
} from "@opensteer/client/mock";
import { describe, expect, it, vi } from "vitest";
import { exportSection, mainComputerRows, runAgentsHereSection } from "./main-computer-model.js";
import type { NativeSettingsRow } from "./native-settings-page.types.js";

const status = (scene: Parameters<typeof mockMainComputerStatus>[0]) =>
  mockMainComputerStatus(scene);
const computer: NativeSettingsRow = { key: "main", kind: "text", label: "Studio Mac" };
const rows = (scene?: Parameters<typeof mockMainComputerStatus>[0]) =>
  mainComputerRows({
    status: scene ? status(scene) : undefined,
    computer,
    live: true,
    onSwitch: vi.fn(),
    onStop: vi.fn(),
  });
const words = (list: readonly NativeSettingsRow[]) =>
  list.map((row) => ("detail" in row && row.detail ? `${row.label} · ${row.detail}` : row.label));

describe("the phone's main computer rows", () => {
  it("shows the computer, and offers nothing while the Home can’t be reached", () => {
    expect(words(rows("ok"))).toEqual(["Studio Mac"]);
    expect(words(rows())).toEqual(["Studio Mac"]);
    // The Home would have to answer it, so it waits until it can be reached.
    expect(
      words(
        mainComputerRows({
          status: status("cloud-copying"),
          computer,
          live: false,
          onSwitch: vi.fn(),
          onStop: vi.fn(),
        }),
      ),
    ).toEqual(["Studio Mac", "Cloud Computer · Copying your files"]);
  });

  it("shows why a move is unavailable without offering to start it", async () => {
    const result = await new MockCloudComputerAccount("waiting").read();
    if (!result.ok) throw new Error("Missing test computer");
    const reason =
      "Bringing an Opensteer into the cloud isn't open yet. Taking yours home to your Mac is.";
    const list = mainComputerRows({
      status: status("ok"),
      computer,
      live: true,
      onSwitch: vi.fn(),
      onStop: vi.fn(),
      account: {
        deploymentId: mockCloudComputerDeploymentId,
        computers: result.data.computers.map((one) => ({
          ...one,
          status: "needs_attention" as const,
          reason,
        })),
      },
    });
    expect(list.slice(1)).toMatchObject([{ acts: "Switch", disabled: true, detail: reason }]);
  });

  it("has one row for the other computer, with Switch from the first moment", () => {
    expect(words(rows("cloud-copying"))).toEqual([
      "Studio Mac",
      "Cloud Computer · Copying your files",
      "Switch",
      "Stop copying",
    ]);
    expect(words(rows("cloud-ready"))).toEqual(["Studio Mac", "Cloud Computer", "Switch"]);
    expect(words(rows("cloud-stayed"))[1]).toBe(
      "Cloud Computer · Couldn’t switch. Free up space on Studio Mac.",
    );
  });

  it("says before the press what has to be signed in to there, and nothing of it after", () => {
    const signIns =
      "Codex isn’t signed in on your Cloud Computer. Tasks that use it wait until you sign in there.";
    const first = (scene: Parameters<typeof mockMainComputerStatus>[0]) =>
      words(
        mainComputerRows({
          status: status(scene),
          computer,
          live: true,
          onStop: vi.fn(),
          onSwitch: vi.fn(),
          signIns,
        }),
      )[1];
    expect(first("cloud-ready")).toBe(`Cloud Computer · ${signIns}`);
    // While files go ahead and after a switch that failed, Switch can be pressed as well.
    expect(first("cloud-copying")).toBe(`Cloud Computer · Copying your files · ${signIns}`);
    expect(first("cloud-stayed")).toBe(
      `Cloud Computer · Couldn’t switch. Free up space on Studio Mac. ${signIns}`,
    );
    expect(first("moving-copying")).toContain("Switches in about 20 minutes");
  });

  it("keeps the computer's own row while it switches, with Stop until it is stopping", () => {
    const to = "Alex's MacBook Pro";
    expect(words(rows("moving-copying"))).toEqual([
      "Studio Mac",
      `${to} · Switches in about 20 minutes`,
      "Stop switch",
    ]);
    expect(words(rows("moving-packing"))).toEqual([
      "Studio Mac",
      `${to} · Switching · Agents paused`,
      "Stop switch",
    ]);
    expect(words(rows("stopping"))).toEqual(["Studio Mac", `${to} · Stopping…`]);
  });

  it("hands on what Switch and Stop are for", () => {
    const [onSwitch, onStop] = [vi.fn(), vi.fn()];
    for (const row of mainComputerRows({
      status: status("cloud-copying"),
      computer,
      live: true,
      onSwitch,
      onStop,
    }))
      if (row.kind === "button") row.onPress();
    expect(onSwitch).toHaveBeenCalledExactlyOnceWith({
      kind: "cloud-computer",
      computerId: "cc_mock_ready",
    });
    expect(onStop).toHaveBeenCalledExactlyOnceWith({
      copying: true,
      startedAt: status("cloud-copying").startedAt,
    });
  });

  it("says why it stayed also where no Cloud Computer waits", () => {
    const stayed = { reason: "write-failed" as const, at: "2026-12-26T01:00:00.000Z" };
    expect(
      words(
        mainComputerRows({
          status: { ...status("ok"), stayed },
          computer,
          live: true,
          onSwitch: vi.fn(),
          onStop: vi.fn(),
        }),
      ),
    ).toEqual(["Studio Mac", "Couldn’t switch. Everything is still on Studio Mac."]);
  });

  it("offers Resume for the restore the person sees", () => {
    const onResume = vi.fn();
    const restoreId = "2c602f91-4a2f-4f8f-b0f1-bf10bb0606cd";
    const list = mainComputerRows({
      status: { ...status("paused"), restoreId },
      computer,
      live: true,
      onSwitch: vi.fn(),
      onStop: vi.fn(),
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

describe("Run your agents here, on a computer's own page", () => {
  it("is one row to press, or the reason why not yet", () => {
    const target = { kind: "device", deviceId: "dev_air" } as const;
    const onSwitch = vi.fn();
    const rows = (line: string | null) =>
      runAgentsHereSection(
        { line, question: null, target },
        "Codex isn’t signed in on Alex’s Air.",
        onSwitch,
      )!.rows;
    const [ready] = rows(null);
    expect(ready).toMatchObject({ detail: "Codex isn’t signed in on Alex’s Air." });
    expect(ready?.label).toBe("Run your agents here");
    if (ready?.kind === "button") ready.onPress();
    expect(onSwitch).toHaveBeenCalledExactlyOnceWith(target);
    expect(rows("Wake it to switch")).toEqual([
      expect.objectContaining({ kind: "text", detail: "Wake it to switch" }),
    ]);
    expect(runAgentsHereSection(null, null, onSwitch)).toBeNull();
  });
});

describe("the phone's Export", () => {
  it("says what Export is and sends it to a computer, with nothing about backups", () => {
    const section = exportSection();
    expect(section.title).toBe("Export");
    expect(section.rows.map((row) => row.label)).toEqual([
      "Download your tasks and your Agent home folder. Files you keep outside that folder and unsent drafts aren’t included. Save those files separately and copy drafts from each device. Keep the download private. Don’t share it.",
    ]);
    expect(section.footer).toEqual({ text: "Export from a computer" });
    expect(JSON.stringify(section)).not.toMatch(/back(ed)? ?up/iu);
  });
});
