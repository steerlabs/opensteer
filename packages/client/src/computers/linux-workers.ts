import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";

export const workersTitle = "Extra computers for heavy work";

function dollars(usd: number) {
  return usd > 0 && usd < 0.01 ? "less than $0.01" : `$${usd.toFixed(2)}`;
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
export function workersView(workspace: LinuxWorkspace): WorkersView | undefined {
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
  return {
    on,
    detail: [
      on
        ? "Tests and builds run on temporary computers, so this one stays free."
        : "Tests and builds take turns on this computer.",
      ...(on && activeWorkers ? [`${activeWorkers} at work now.`] : []),
      ...(workersTodayUsd === undefined ? [] : [`Today: ${dollars(workersTodayUsd)}.`]),
    ].join(" "),
    ...(change ? { change } : {}),
    ...(on && activeWorkers
      ? {
          warning:
            "The commands running there now stop. Your files stay as they are, but the results of those commands are lost.",
        }
      : {}),
  };
}
