import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";

type Allow = Extract<LinuxWorkspaceChangeRequest["change"], { kind: "allow-workers" }>;
export type WorkerSelection = Pick<Allow, "limit" | "durationHours">;

export const workerDurations = [
  { label: "1 hour", value: "1", hours: 1 },
  { label: "8 hours", value: "8", hours: 8 },
  { label: "24 hours", value: "24", hours: 24 },
  { label: "Until I turn it off", value: "always", hours: null },
] as const;

export function workerSelectionSummary({ limit, durationHours }: WorkerSelection) {
  const duration = workerDurations.find(({ hours }) => hours === durationHours)!;
  return `Up to ${limit} at a time · ${duration.label}`;
}

export function workerConsent({ limit, durationHours }: WorkerSelection) {
  const count = limit === 1 ? "one worker at a time" : `up to ${limit} workers at a time`;
  const duration =
    durationHours === null
      ? "until you turn workers off"
      : `for ${durationHours} ${durationHours === 1 ? "hour" : "hours"} from now`;
  return `You approve spending on ${count} ${duration}. All apps and agents share this limit. Workers can incur charges after you disconnect. A worker is a temporary machine that uses this computer’s files and sign-ins directly, just like a program running here. It is not isolated. Changes to your files take effect immediately. The worker is erased when released.`;
}

export function workerAccessView(workspace: LinuxWorkspace) {
  const { workerAccess: access, activeWorkers, workerLimit, state } = workspace;
  if (!activeWorkers && !access?.limit && (!access || state !== "running")) return;
  const maximum = Math.min(workerLimit, 64);
  const minimum = Math.max(activeWorkers, 1);
  const limits = Array.from({ length: Math.max(0, maximum - minimum + 1) }, (_, i) => ({
    value: String(i + minimum),
    label: String(i + minimum),
  }));
  const allowed = !!access?.limit;
  const canAllow = Boolean(access && state === "running" && limits.length);
  const canStop = Boolean(access && (allowed || activeWorkers));
  let detail = allowed
    ? `Up to ${access.limit} at a time${access.expiresAt ? ` until ${new Date(access.expiresAt).toLocaleString()}` : " until you turn workers off"}.`
    : access
      ? "Off."
      : "";
  if (activeWorkers) detail += ` ${activeWorkers} in use.`;
  if (!workerLimit) detail += " New workers are unavailable.";
  else if (allowed && workerLimit < access.limit) detail += ` Currently limited to ${workerLimit}.`;
  else if (!allowed && !activeWorkers)
    detail +=
      " Workers are temporary machines that use this computer’s files and sign-ins directly.";
  const initial: WorkerSelection = {
    limit: Math.min(maximum, Math.max(minimum, access?.limit ?? 0)),
    durationHours: 8,
  };
  const workers =
    workspace.workers?.length === activeWorkers
      ? workspace.workers.map((worker, _, all) => {
          const prefix = worker.id.slice(0, 8);
          const ambiguous = all.some(
            (other) => other.id !== worker.id && other.id.startsWith(prefix),
          );
          const status = { starting: "Starting", running: "Running", unavailable: "Unavailable" };
          return {
            id: worker.id,
            title: `Worker ${ambiguous ? worker.id : prefix}`,
            detail: `${status[worker.state]} · Started ${new Date(worker.startedAt).toLocaleString()}`,
            notice: `Stop and erase worker ${worker.id}? This interrupts every task on this worker. Unsaved work will be lost. Other workers keep running.`,
          };
        })
      : [];
  const stopNotice =
    "This blocks new workers and stops and erases all running workers. Unsaved work will be lost. Changes already saved to your files remain.";
  return {
    detail: detail.trim(),
    limits,
    initial,
    canAllow,
    canStop,
    allowed,
    workers,
    stopNotice,
  };
}
