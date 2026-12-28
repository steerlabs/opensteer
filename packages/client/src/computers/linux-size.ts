import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import type { RunningTask } from "../host/client.js";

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
