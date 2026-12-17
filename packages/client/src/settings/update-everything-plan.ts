import { deviceKind, type MachineKind, type MachineSummary } from "@opensteer/protocol";
import { hasAndroidScreen, phoneHasApp } from "../integrations/phone-screen.js";

export interface UpdateEverythingInput {
  readonly machines: readonly MachineSummary[];
  readonly mainComputerName: string;
  readonly targetVersion: string | null;
  readonly intent: "update" | "channel";
}

export interface UpdateEverythingRow {
  readonly id: string;
  readonly name: string;
  readonly kind: MachineKind;
  readonly outcome: string;
  readonly tone: "now" | "auto" | "later" | "manual" | "none";
}

/**
 * Two Opensteer versions by release number; Stable and Beta of one release (`0.1.9`,
 * `0.1.9-insider`) count as the same. Null when either is not a release version.
 */
function compareRelease(left: string, right: string): number | null {
  const parse = (version: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(version.trim());
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

const screenOverUsb = "Screen control updates over USB";

const order = { home: 0, computer: 1, phone: 2, "agent-phone": 2, server: 3, unknown: 3 };

function outcome(
  machine: MachineSummary,
  kind: MachineKind,
  { intent, targetVersion }: UpdateEverythingInput,
): Pick<UpdateEverythingRow, "outcome" | "tone"> {
  switch (kind) {
    case "home":
      return {
        tone: "now",
        outcome:
          intent === "channel"
            ? "Switches first and may restart to update."
            : targetVersion === null
              ? "Checks for updates and restarts if one is available. Agents pause during the restart."
              : "Updates now and restarts. Agents there pause and pick up after.",
      };
    case "computer": {
      const version = machine.runtimeVersion;
      const reported = !!version && version !== "0.0.0";
      const compared =
        intent === "update" && reported && targetVersion !== null
          ? compareRelease(version, targetVersion)
          : null;
      // Online or not, a computer already on the target has nothing to do.
      if (compared === 0) return { tone: "none", outcome: "Up to date" };
      // Opensteer never moves a computer back: a newer one waits for the main computer.
      if (compared !== null && compared > 0)
        return {
          tone: "none",
          outcome: "Already newer. Waits for the computer your agents run on to catch up",
        };
      // A disconnected computer can have no reported version even on a current build.
      if (machine.status === "offline" && version !== "0.0.0")
        return { tone: "later", outcome: "Updates when it's back online" };
      if (!reported) return { tone: "manual", outcome: "Open Opensteer there to update it once" };
      if (intent === "channel")
        return { tone: "auto", outcome: "Follows the switch and updates when no one's using it" };
      return { tone: "auto", outcome: "Updates to match when no one's using it" };
    }
    case "phone":
    case "agent-phone": {
      // An Android phone's screen control is its own app, updated over USB; an iPhone's screen
      // goes through a Mac, which updates with the computers.
      const screen = hasAndroidScreen(machine) || kind === "agent-phone";
      const store =
        machine.device?.platform === "ios"
          ? "Updates from the App Store"
          : machine.device?.platform === "android"
            ? "Updates from Google Play"
            : "Updates from its app store";
      return {
        tone: "manual",
        outcome: !screen
          ? store
          : phoneHasApp(machine)
            ? `${store}. ${screenOverUsb}`
            : screenOverUsb,
      };
    }
    case "server":
    case "unknown":
      return { tone: "none", outcome: "Updates separately" };
  }
}

/** The short note about the other devices for a confirmation without room for rows. */
function summary(rows: readonly UpdateEverythingRow[]): string {
  const computers = rows.filter((row) => row.kind === "computer");
  const count = computers.filter((row) => row.tone === "auto" || row.tone === "later").length;
  const notes: string[] = [];
  const manual = computers.some((row) => row.tone === "manual");
  if (count > 0) {
    const who = count === 1 ? "One other computer follows" : `${count} other computers follow`;
    notes.push(
      manual
        ? `${who} automatically. Older computers may need one update.`
        : `${who} when no one's using ${count === 1 ? "it" : "them"}.`,
    );
  } else if (manual) notes.push("Open Opensteer on older computers to update them once.");
  else if (computers.length > 0)
    notes.push(
      computers.length === 1
        ? "Your other computer is up to date."
        : "Your other computers are up to date.",
    );
  const phones = rows.filter((row) => row.kind === "phone" || row.kind === "agent-phone");
  if (phones.some((row) => row.outcome !== screenOverUsb))
    notes.push("Phones update from their app store.");
  if (phones.some((row) => row.outcome.endsWith(screenOverUsb)))
    notes.push("Screen control on Android phones updates over USB.");
  return notes.join(" ");
}

/** Preview only. The main computer is the sole recipient of the request. */
export function updateEverythingPlan(input: UpdateEverythingInput) {
  const machines = input.machines.filter((machine) => machine.status !== "pending");
  const main =
    machines.find((machine) => machine.kind === "home") ??
    machines.find(
      (machine) =>
        (machine.kind === undefined || machine.kind === "computer") &&
        machine.name === input.mainComputerName,
    );
  const rows = machines.map((machine): UpdateEverythingRow => {
    const kind =
      machine === main ? "home" : (machine.kind ?? deviceKind({ ...machine, main: false }));
    return { id: machine.id, name: machine.name, kind, ...outcome(machine, kind, input) };
  });
  rows.sort((left, right) => order[left.kind] - order[right.kind]);
  return { rows, summary: summary(rows) };
}
