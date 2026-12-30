import type { LinuxWorkspace, LinuxWorkspaceChangeRequest } from "./cloud-computers.js";

type Size = NonNullable<LinuxWorkspace["size"]>["now"];
type Change = LinuxWorkspaceChangeRequest["change"];

export const growthTitle = "May grow big";
export const restartDetail =
  "It takes one to two minutes. Tasks at work go on by themselves afterwards, and programs do not.";

export function updateRestartNotice({ state, restartNeeded, alwaysOn }: LinuxWorkspace) {
  if (state !== "running" || !restartNeeded) return null;
  const when = alwaysOn
    ? "It takes effect the next time you shut down and start this computer."
    : "It happens by itself when this computer is idle.";
  return `An update needs a restart. ${when} Programs left open will close.`;
}

const name = ({ memoryGiB, processors }: Size) => `${memoryGiB} GB, ${processors} processors`;

/**
 * The computer's size, what it changes to at its next stop, and the owner's leave for more. One
 * that was `given` costs its owner nothing, so it names no price.
 */
export function sizeView({ size, state }: LinuxWorkspace, given = false) {
  if (!size) return undefined;
  const costs = ({ usdPerHour }: Size, before: string) =>
    given ? "" : `${before}about $${usdPerHour.toFixed(2)} an hour while it runs`;
  const { now, next, larger, largest, mayGrowBig } = size;
  const grows = next !== undefined && next.memoryGiB > now.memoryGiB;
  // Above the ordinary sizes it stays only with its owner's leave.
  const mayStay = mayGrowBig || !larger || now.memoryGiB < larger.memoryGiB;
  const restart: Change = { kind: "resize" };
  const keep: Change = { kind: "keep-size" };
  const growth: Change = { kind: "growth", big: !mayGrowBig };
  return {
    title: name(now),
    detail: next
      ? `${grows ? "Bigger" : "Smaller"} from its next start: ${name(next)}${costs(next, ", ")}.`
      : given
        ? null
        : `${costs(now, "It costs ")}.`,
    ...(next && mayStay ? { keep, keepLabel: grows ? "Stay small" : "Stay big" } : {}),
    ...(next && state === "running" ? { restart } : {}),
    growth,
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
