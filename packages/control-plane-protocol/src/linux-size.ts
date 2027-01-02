import type { LinuxWorkspace, LinuxWorkspaceChangeRequest } from "./cloud-computers.js";
import { sharedFolderPowerWarning } from "./shared-folder.js";

type Size = NonNullable<LinuxWorkspace["size"]>["now"];
type Change = LinuxWorkspaceChangeRequest["change"];

export const growthTitle = "May grow big";
export const restartDetail =
  "It takes one to two minutes. Tasks at work go on by themselves afterwards, and programs do not.";

export function updateRestartNotice(workspace: LinuxWorkspace) {
  const { state, restartNeeded, alwaysOn } = workspace;
  if (state !== "running" || !restartNeeded) return null;
  if (sharedFolderPowerWarning(workspace))
    return "An update is waiting. Leave the computer as it is while saving is stopped.";
  const when = alwaysOn
    ? "It takes effect the next time you shut down and start this computer."
    : "It happens by itself when this computer is idle.";
  return `An update needs a restart. ${when} Programs left open will close.`;
}

const name = ({ memoryGiB, processors }: Pick<Size, "memoryGiB" | "processors">) =>
  `${memoryGiB} GB, ${processors} processors`;

/**
 * The computer's size, what it changes to at its next stop, and the owner's leave for more. One
 * that was `given` costs its owner nothing, so it names no price.
 */
export function sizeView(workspace: LinuxWorkspace, given = false) {
  const { size, state, plan } = workspace;
  const risk = sharedFolderPowerWarning(workspace);
  const restart: Change = { kind: "resize" };
  if (plan) {
    if (!plan.size) return undefined;
    const { now, next } = plan.size;
    const title = plan.diskGb ? `${name(now)}, ${plan.diskGb} GB disk` : name(now);
    const detail = next
      ? [
          `Changes to ${name(next)}${plan.nextDiskGb ? ` and a ${plan.nextDiskGb} GB disk` : ""} after you shut it down and start it again. Sleep and wake keeps the current size.`,
          risk,
        ]
          .filter(Boolean)
          .join(" ")
      : plan.nextDiskGb
        ? [
            `Your disk grows to ${plan.nextDiskGb} GB after you shut it down and start it again. Sleep and wake keeps the current disk.`,
            risk,
          ]
            .filter(Boolean)
            .join(" ")
        : "Included in your plan.";
    return {
      title,
      detail,
      ...(next && state === "running" ? { restart } : {}),
      growth: undefined,
      growthOn: false,
      growthDetail: null,
    };
  }
  if (!size) return undefined;
  const { now, next, larger, largest, mayGrowBig } = size;
  const costs = ({ usdPerHour }: Size, before: string) =>
    given ? "" : `${before}about $${usdPerHour.toFixed(2)} an hour while it runs`;
  const grows = next !== undefined && next.memoryGiB > now.memoryGiB;
  // Above the ordinary sizes it stays only with its owner's leave.
  const mayStay = mayGrowBig || !larger || now.memoryGiB < larger.memoryGiB;
  const keep: Change = { kind: "keep-size" };
  const growth: Change = { kind: "growth", big: !mayGrowBig };
  return {
    title: name(now),
    detail: next
      ? `${grows ? "Bigger" : "Smaller"} from its next start: ${name(next)}${costs(next, ", ")}.${risk ? ` ${risk}` : ""}`
      : given
        ? null
        : `${costs(now, "It costs ")}.`,
    ...(next && mayStay ? { keep, keepLabel: grows ? "Stay small" : "Stay big" } : {}),
    ...(next && state === "running" ? { restart } : {}),
    // Without a size that needs approval there is nothing to enable. Keep a prior choice revocable.
    growth: larger || largest || mayGrowBig ? growth : undefined,
    growthOn: mayGrowBig,
    growthDetail: larger
      ? [
          `It and its agents may then grow to ${name(larger)}${costs(larger, ", ")}`,
          largest && `, and from there to ${name(largest)}${costs(largest, ", ")}`,
          ".",
        ]
          .filter(Boolean)
          .join("")
      : null,
  };
}
