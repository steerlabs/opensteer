import { CloudComputerIdSchema, type CloudComputerView } from "@opensteer/control-plane-protocol";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { describe, expect, it } from "vitest";
import { mockMainComputerStatus } from "../mock/mock-host-client.js";
import {
  backupTimeAgo,
  mainComputerBackupDetail,
  mainComputerBackupLine,
  mainComputerChangeConsequences,
  mainComputerChoices,
  mainComputerCopy,
  mainComputerHold,
  mainComputerMovedLine,
  mainComputerRestoreConsequence,
  moveHereProblemLine,
} from "./main-computer.js";

const now = new Date("2026-12-07T12:00:00.000Z");
const deploymentId = "dep_00000000-0000-4000-8000-000000000001";

function machine(id: string, patch: Partial<MachineSummary> = {}): MachineSummary {
  return MachineSummarySchema.parse({
    id,
    kind: "computer",
    name: id,
    ownership: "mine",
    allowedModules: ["browser", "shell"],
    modules: {},
    access: null,
    detail: null,
    device: { form: "laptop", platform: "macos" },
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: "2026-12-07T11:00:00.000Z",
    revocable: true,
    status: "online",
    ...patch,
  });
}

const status = (scene: Parameters<typeof mockMainComputerStatus>[0]): MainComputerStatus =>
  mockMainComputerStatus(scene, now.getTime());

describe("the main computer's backup line", () => {
  it("says when it was backed up, that it is backing up, or that it never was", () => {
    expect(mainComputerBackupLine(status("ok"), now)).toBe("Backed up 2 hours ago");
    expect(mainComputerBackupLine(status("backing-up"), now)).toBe("Backing up…");
    expect(mainComputerBackupLine(status("never"), now)).toBe("Not backed up yet");
  });

  it("counts in words, never in letters", () => {
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
    expect(backupTimeAgo(ago(0), now)).toBe("just now");
    expect(backupTimeAgo(ago(1), now)).toBe("1 minute ago");
    expect(backupTimeAgo(ago(90), now)).toBe("1 hour ago");
    expect(backupTimeAgo(ago(3 * 24 * 60), now)).toBe("3 days ago");
  });

  it("says where backups go in Settings", () => {
    expect(mainComputerBackupDetail(status("ok"), now)).toBe(
      "Backed up 2 hours ago to Opensteer. Encrypted. Kept so you can restore on a new computer.",
    );
  });
});

describe("Opensteer moving or paused", () => {
  it("runs as usual with nothing to say", () => {
    expect(mainComputerHold(status("ok"))).toBeNull();
    expect(mainComputerHold(undefined)).toBeNull();
  });

  it("says where it moves and the honest step, with Stop while it can stop", () => {
    expect(mainComputerHold(status("moving"))).toEqual({
      kind: "moving",
      title: "Moving to Alex's MacBook Pro…",
      step: "Getting ready",
      canStop: true,
      held: "Sends when the move finishes",
    });
    expect(mainComputerHold(status("moving-backup"))).toMatchObject({
      step: "Backing up · 40%",
      canStop: true,
    });
    expect(mainComputerHold(status("moving-waiting"))).toMatchObject({
      step: "Waiting for Alex's MacBook Pro",
    });
    expect(mainComputerHold(status("stopping"))).toMatchObject({
      step: "Stopping…",
      canStop: false,
    });
  });

  it("asks to check the date and time when the account refused this computer's clock", () => {
    expect(mainComputerHold({ ...status("paused"), clockWrong: true })).toMatchObject({
      kind: "paused",
      detail:
        "Check this computer’s date and time. Opensteer isn’t starting tasks or automations until they’re right, then it continues by itself.",
    });
  });

  it("says a copy of this computer runs Opensteer now, and how to use this one again", () => {
    expect(mainComputerHold({ ...status("paused"), startedElsewhere: true })).toMatchObject({
      kind: "paused",
      title: "Opensteer is paused",
      detail:
        "Opensteer was started on a copy of this computer and runs there now, so it isn’t starting tasks or automations here. Restart Opensteer on this computer to use it here instead.",
    });
  });

  it("says it is paused, and offers no button", () => {
    expect(mainComputerHold(status("paused"))).toEqual({
      kind: "paused",
      title: "Opensteer is paused",
      detail:
        "It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
      held: "Sends when Opensteer continues",
    });
  });

  it("says once, on the old main computer, where Opensteer now runs", () => {
    expect(mainComputerHold(status("moved"))).toBeNull();
    expect(mainComputerMovedLine(status("moved"))).toBe(
      "Opensteer now runs on Alex's MacBook Pro. This Mac is one of your devices.",
    );
    expect(mainComputerMovedLine(status("ok"))).toBeNull();
  });
});

describe("Change main computer", () => {
  const studio = machine("dev_studio", { kind: "home", name: "Studio Mac" });
  const air = machine("dev_air", { name: "MacBook Air" });
  const asleep = machine("dev_mini", {
    name: "Mac mini",
    status: "offline",
    asleepSince: "2026-12-07T10:00:00.000Z",
  });
  const phone = machine("dev_phone", {
    kind: "agent-phone",
    name: "Pixel",
    device: { form: "phone", platform: "android" },
  });
  const linux = machine("dev_linux", {
    name: "Build box",
    device: { form: "desktop", platform: "linux" },
  });
  const choices = (cloudComputers: readonly CloudComputerView[] | null = null) =>
    mainComputerChoices({
      machines: [studio, air, asleep, phone, linux],
      mainMachineId: studio.id,
      onCloudComputer: false,
      cloudComputers,
      deploymentId,
    });

  it("lists the other Macs, an asleep one shown but not choosable, and never a phone", () => {
    const list = choices();
    expect(list.map(({ title, available }) => [title, available])).toEqual([
      ["MacBook Air", true],
      ["Mac mini", false],
      ["Get a Cloud Computer", true],
    ]);
    expect(list[1]!.detail).toBe("Asleep. Wake it to choose it.");
    expect(list[0]!.target).toEqual({ kind: "device", deviceId: "dev_air" });
  });

  it("always ends with a Cloud Computer: the one waiting for Opensteer, else Get one", () => {
    expect(choices().at(-1)).toMatchObject({
      kind: "get-cloud-computer",
      detail: "Always on, even when your Mac sleeps",
      target: null,
    });
    const waiting = {
      id: CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000002"),
      status: "waiting-for-opensteer",
      adoptsDeploymentId: deploymentId,
    } as unknown as CloudComputerView;
    expect(choices([waiting]).at(-1)).toMatchObject({
      kind: "cloud-computer",
      title: "Cloud Computer",
      available: true,
      target: { kind: "cloud-computer", computerId: waiting.id },
    });
  });

  it("says what happens in four lines", () => {
    expect(
      mainComputerChangeConsequences({
        from: "Studio Mac",
        fromCloudComputer: false,
        to: "MacBook Air",
      }),
    ).toEqual([
      "Agents pause and running tasks stop while Opensteer moves.",
      "Studio Mac becomes one of your devices and keeps its own saved passwords and cards.",
      "AI sign-ins stay on each computer, so you may be asked to sign in to Claude, ChatGPT or Gemini again on MacBook Air.",
      "Tasks from before the move stay as history.",
    ]);
  });
});

describe("the words people see", () => {
  it("never say link, remote access, Home, server, Terminal, transfer or archive, and never shout", () => {
    const banned =
      /\b(link|remote access|private network|place|pair|home|server|terminal|recovery key|epoch|lease|transfer|archive|deployment|seal)\b/iu;
    for (const [id, words] of Object.entries(mainComputerCopy)) {
      expect(words, id).not.toMatch(banned);
      expect(words, id).not.toContain("!");
    }
  });
});

describe("Opensteer held while moving onto this Mac", () => {
  it("says each reason apart, with what to do next", () => {
    expect(moveHereProblemLine("download")).toBe(
      "Opensteer didn’t arrive intact, even after downloading it again. Try again, or cancel and it stays where it is.",
    );
    expect(moveHereProblemLine("space", 2_400_000_000)).toBe(
      "This Mac needs at least 2.4 GB free to finish. Free up space and this continues by itself.",
    );
    expect(moveHereProblemLine("space", 350_200_000)).toContain("at least 351 MB free");
    expect(moveHereProblemLine("space", null)).toBe(
      "This Mac is out of space. Free up space and this continues by itself.",
    );
    expect(moveHereProblemLine("start")).toBe(
      "Opensteer couldn’t start on this Mac. It keeps trying. If this doesn’t clear up, restart this Mac.",
    );
    expect(moveHereProblemLine("account")).toBe(
      "Can’t reach your account right now. Opensteer keeps trying.",
    );
  });
});

describe("what happens to the computer Opensteer leaves", () => {
  it("says a Cloud Computer is deleted and its subscription ends, on Change and on Restore", () => {
    expect(
      mainComputerChangeConsequences({
        from: "Cloud Computer",
        fromCloudComputer: true,
        to: "Studio Mac",
      })[1],
    ).toBe("Your Cloud Computer is deleted and its subscription ends.");
    expect(
      mainComputerRestoreConsequence({ from: "Cloud Computer", fromCloudComputer: true }),
    ).toBe(
      "Saved passwords and cards aren’t restored. Your Cloud Computer is deleted with them, and its subscription ends.",
    );
    expect(mainComputerRestoreConsequence({ from: "Studio Mac", fromCloudComputer: false })).toBe(
      "Saved passwords and cards stay on Studio Mac.",
    );
  });
});
