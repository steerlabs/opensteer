import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import type { RunningTask } from "../host/client.js";

type Size = NonNullable<LinuxWorkspace["size"]>["now"];
type Change = LinuxWorkspaceChangeRequest["change"];

export const growthTitle = "May grow big";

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

/** What Restart now ends, one line each. The last one stands where there can be more than we see. */
export function restartEnds(
  tasks: readonly RunningTask[] | undefined,
  { idleBlocker, idleProgram, activeWorkers }: LinuxWorkspace,
): readonly string[] {
  const listed = (tasks ?? []).slice(0, 12).map(({ title, working, programs }) => {
    const left = programs.slice(0, 4).join("; ");
    const more = programs.length > 4 ? ` and ${programs.length - 4} more` : "";
    return [
      title.trim() || "Untitled task",
      left && `: ${left}${more}`,
      working && " (goes on by itself afterwards)",
    ]
      .filter(Boolean)
      .join("");
  });
  const others = (tasks?.length ?? 0) - listed.length;
  return [
    ...listed,
    ...(others > 0 ? [`${others} more tasks`] : []),
    ...(activeWorkers ? ["What runs on extra computers now"] : []),
    ...(idleBlocker === "ssh" ? ["An open terminal"] : []),
    ...(idleBlocker === "container" ? ["A container"] : []),
    // An engine of ours that waits for its task's next message is nothing a person left running.
    ...(idleBlocker === "program" && idleProgram && !idleProgram.startsWith("opensteer-")
      ? [idleProgram]
      : []),
    // Only a computer that reports no work at all, and whose tasks we know, holds nothing else.
    ...(tasks && !idleBlocker ? [] : ["Possibly programs we can’t see"]),
  ];
}
