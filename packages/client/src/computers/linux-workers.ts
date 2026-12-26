import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";

export const workersTitle = "Extra computers for heavy work";

function dollars(usd: number) {
  return usd > 0 && usd < 0.01 ? "less than $0.01" : `$${usd.toFixed(2)}`;
}

// An unexpired lease can still be starting or have lost contact.
function activity({ activeWorkers, workers }: LinuxWorkspace) {
  if (workers?.length !== activeWorkers) return `${activeWorkers} assigned`;
  const counts = { running: 0, starting: 0, unavailable: 0 };
  for (const worker of workers) counts[worker.state]++;
  return [
    counts.running && `${counts.running} at work now`,
    counts.starting && `${counts.starting} starting`,
    counts.unavailable && `${counts.unavailable} unavailable`,
  ]
    .filter(Boolean)
    .join(" · ");
}

interface WorkersView {
  readonly on: boolean;
  readonly detail: string;
  /** What a flip of the switch asks for. Absent while it cannot be flipped. */
  readonly change?: LinuxWorkspaceChangeRequest["change"];
  /** What is lost by turning it off now. */
  readonly warning?: string;
}

/** One switch. On, each heavy command gets a temporary computer; off, they take turns on this one. */
export function workersView(
  workspace: LinuxWorkspace,
  summary: "given" | "personal" | "linux" = "linux",
): WorkersView | undefined {
  const { workerAccess: access, activeWorkers, workerLimit, state, workersTodayUsd } = workspace;
  if (!access || (!workerLimit && !access.limit && !activeWorkers)) return undefined;
  const on = access.limit > 0;
  const at = { accessRevision: access.revision };
  const change = on
    ? ({ kind: "stop-workers", ...at } as const)
    : state === "running" && workerLimit
      ? ({
          kind: "allow-workers",
          ...at,
          limit: Math.min(workerLimit, 64),
          durationHours: null,
        } as const)
      : undefined;
  const cost =
    summary === "given" || workersTodayUsd === undefined ? null : dollars(workersTodayUsd);
  const off = "Tests and builds take turns on this computer.";
  const active = activeWorkers ? activity(workspace) : null;
  const detail =
    summary === "linux"
      ? [
          on ? "Tests and builds run on temporary computers, so this one stays free." : off,
          on && activeWorkers ? `${activeWorkers} at work now.` : null,
          cost ? `Today: ${cost}.` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : !on
        ? off
        : !active
          ? "None at work now"
          : cost
            ? `${active} · ${cost} today`
            : active;
  return {
    on,
    detail,
    ...(change ? { change } : {}),
    ...(on && activeWorkers
      ? {
          warning:
            "The commands running there now stop. Your files stay as they are, but the results of those commands are lost.",
        }
      : {}),
  };
}
