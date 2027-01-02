import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import type { KeptService, WorkspaceRunning } from "../host/client.js";

/** What Restart now ends, one line each. The last one stands where there can be more than we see. */
export function restartEnds(
  { tasks, services }: WorkspaceRunning,
  { idleBlocker, idleProgram, activeWorkers, plan }: LinuxWorkspace,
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
  // The computer names a service that keeps it awake by its bare name.
  const kept = services?.some(({ name }) => serviceName(name).split("@")[0] === idleProgram);
  return [
    ...listed,
    ...(others > 0 ? [`${others} more tasks`] : []),
    ...(services ?? []).map(serviceLine),
    ...(activeWorkers
      ? [
          plan
            ? "Open programs in running sandboxes (sleeping sandboxes stay asleep, and saved files stay)"
            : "What runs on extra computers now",
        ]
      : []),
    ...(idleBlocker === "ssh" ? ["An open terminal"] : []),
    ...(idleBlocker === "container" ? ["A container"] : []),
    // An engine of ours that waits for its task's next message is nothing a person left running.
    ...(idleBlocker === "program" && idleProgram && !kept && !idleProgram.startsWith("opensteer-")
      ? [idleProgram]
      : []),
    // Only a computer that reports no work at all, and whose tasks and services we know, holds
    // nothing else.
    ...(tasks && services && !idleBlocker ? [] : ["Possibly programs we can’t see"]),
  ];
}

const serviceName = (name: string) => name.replace(/\.(?:service|scope)$/u, "");

/** A service by its own name and what it is. A name made up by the computer says nothing. */
function serviceLine({ name, label }: Pick<KeptService, "name" | "label">): string {
  const own = serviceName(name);
  return label === name ? own : own.startsWith("run-") ? label : `${own}: ${label}`;
}

/** One service for the list of all: what it is, and the computer it runs on. */
export function serviceView(
  service: KeptService,
  machines: readonly { readonly name: string; readonly selfRunnerId?: string | null | undefined }[],
) {
  return {
    title: serviceLine(service),
    computer:
      machines.find(({ selfRunnerId }) => selfRunnerId && selfRunnerId === service.runnerId)
        ?.name ?? null,
  };
}
