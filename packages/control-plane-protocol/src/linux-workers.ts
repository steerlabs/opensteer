import type { LinuxWorkspace, LinuxWorkspaceChangeRequest } from "./cloud-computers.js";
import { sharedFolderPowerWarning } from "./shared-folder.js";

export const workersTitle = "Extra computers for heavy work";

function dollars(usd: number) {
  return usd > 0 && usd < 0.01 ? "less than $0.01" : `$${usd.toFixed(2)}`;
}

// An unexpired lease can still be starting or have lost contact.
function activity({ activeWorkers, workers }: LinuxWorkspace, cost: string | null) {
  const today = cost ? `${cost} today` : "";
  if (workers?.length !== activeWorkers) return today;
  const running = workers.filter((worker) => worker.state === "running").length;
  if (running) return [`${running} at work now`, today].filter(Boolean).join(" · ");
  const starting = workers.filter((worker) => worker.state === "starting").length;
  return starting ? `${starting} starting` : today;
}

interface WorkersView {
  readonly on: boolean;
  readonly detail: string;
  /** What a flip of the switch asks for. Absent while it cannot be flipped. */
  readonly change?: LinuxWorkspaceChangeRequest["change"];
  /** What is lost by turning it off now. */
  readonly warning?: string;
  /** What they may cost a day, for its owner to change. */
  readonly day?: WorkersDay;
}

interface WorkersDay {
  readonly usd: number;
  readonly choices: readonly number[];
  readonly detail: string;
}

export const workersDayTitle = "At most a day";
export const workersDayDetail =
  "At the limit nothing stops. No new extra computer starts, and when none is left, commands take turns on this computer.";
const limitedDayDetail =
  "At the limit no new extra computer starts. Running ones still take commands, but end within an hour. When none is left, commands take turns on this computer.";

function workersDay(usd: number, maximum?: number): WorkersDay {
  const choices = new Set([5, 10, 20, 50, 100, usd]);
  if (maximum !== undefined) choices.add(maximum);
  return {
    usd,
    choices: [...choices]
      .filter((choice) => maximum === undefined || choice <= maximum)
      .sort((a, b) => a - b),
    detail: maximum === undefined ? workersDayDetail : limitedDayDetail,
  };
}

export const workersDayChange = (usd: number): LinuxWorkspaceChangeRequest["change"] => ({
  kind: "worker-day",
  usd,
});

/** One switch. On, each heavy command gets a temporary computer; off, they take turns on this one. */
export function workersView(
  workspace: LinuxWorkspace,
  summary: "given" | "personal" | "linux" = "linux",
): WorkersView | undefined {
  const { workerAccess: access, activeWorkers, workerLimit, state, workersTodayUsd } = workspace;
  const { workerDayMostUsd } = workspace;
  const workerDayUsd =
    workspace.workerDayUsd && Math.min(workspace.workerDayUsd, workerDayMostUsd ?? Infinity);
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
    summary === "given" || workersTodayUsd === undefined
      ? null
      : `${dollars(workersTodayUsd)}${on && workerDayUsd ? ` of $${workerDayUsd}` : ""}`;
  const off = "Tests and builds take turns on this computer.";
  const detail =
    summary === "linux"
      ? [
          on ? "Tests and builds run on temporary computers, so this one stays free." : off,
          on && activeWorkers ? `${activeWorkers} at work now.` : null,
          cost ? `Today: ${cost}.` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : on
        ? activity(workspace, cost)
        : off;
  return {
    on,
    detail:
      on && summary === "given" && workerDayMostUsd
        ? [detail, `There is a daily limit. ${limitedDayDetail}`].filter(Boolean).join(" ")
        : detail,
    ...(change ? { change } : {}),
    ...(on && workerDayUsd && summary !== "given"
      ? { day: workersDay(workerDayUsd, workerDayMostUsd) }
      : {}),
    ...(on && activeWorkers
      ? {
          warning: [
            "The commands running there now stop. You lose their results.",
            sharedFolderPowerWarning(workspace),
          ]
            .filter(Boolean)
            .join(" "),
        }
      : {}),
  };
}
