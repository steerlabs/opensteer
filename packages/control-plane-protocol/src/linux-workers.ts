import type {
  LinuxPlan,
  LinuxSandbox,
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "./cloud-computers.js";
import { sharedFolderPowerWarning } from "./shared-folder.js";

export const workersTitle = "Extra computers for heavy work";
export const sandboxesTitle = "Sandboxes";

function dollars(usd: number) {
  return usd > 0 && usd < 0.01 ? "less than $0.01" : `$${usd.toFixed(2)}`;
}

/** Whole hours when exact, one decimal place otherwise (e.g. "0", "12", "1.5"). */
export function formatPlanHours(hours: number): string {
  const rounded = Math.round(hours * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

const isUtcZone = (timeZone?: string | null) =>
  !timeZone || /^(?:UTC|Etc\/UTC|GMT|Etc\/GMT)$/iu.test(timeZone);

function resolveTimeZone(timeZone?: string | null): {
  readonly zone: string;
  readonly utc: boolean;
} {
  if (timeZone === null) return { zone: "UTC", utc: true };
  if (timeZone !== undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
      return { zone: timeZone, utc: isUtcZone(timeZone) };
    } catch {
      return { zone: "UTC", utc: true };
    }
  }
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return local ? { zone: local, utc: isUtcZone(local) } : { zone: "UTC", utc: true };
}

/**
 * Formats an ISO timestamp in the person's own time (or UTC, named explicitly, when none is known).
 * Pass `timeZone: undefined` in browser/phone apps to use the device's own time zone, or
 * `string | null` on the server to use `home.timeZone` (null falls back to UTC).
 */
export function formatPlanMoment(
  iso: string,
  options: {
    readonly timeZone?: string | null | undefined;
    readonly weekday?: boolean;
    readonly timeOnly?: boolean;
  } = {},
): string {
  const at = new Date(iso);
  const { zone, utc } = resolveTimeZone(options.timeZone);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      ...(options.weekday ? { weekday: "long" } : {}),
      ...(options.timeOnly ? {} : { month: "long", day: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  );
  const time =
    parts.minute === "00"
      ? `${parts.hour} ${parts.dayPeriod}`
      : `${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
  const text = options.timeOnly
    ? time
    : options.weekday
      ? `${parts.weekday}, ${parts.month} ${parts.day}, ${time}`
      : `${parts.month} ${parts.day}, ${time}`;
  return utc ? `${text} UTC` : text;
}

export interface SandboxRow {
  readonly name: string;
  readonly status: string;
  readonly detail: string;
  readonly state: LinuxSandbox["state"];
}

function sandboxRow(sandbox: LinuxSandbox, timeZone?: string | null): SandboxRow {
  const status =
    sandbox.state === "running"
      ? "Running"
      : sandbox.state === "starting"
        ? "Starting"
        : sandbox.state === "paused"
          ? sandbox.resumesAt
            ? `Paused until ${formatPlanMoment(sandbox.resumesAt, { timeZone, weekday: true })}`
            : "Paused"
          : sandbox.state === "resting"
            ? "Sleeping"
            : sandbox.state === "ended"
              ? sandbox.filesUntil
                ? `Ended, files kept until ${formatPlanMoment(sandbox.filesUntil, { timeZone, timeOnly: true })}`
                : "Ended"
              : "Unavailable";
  const parts = [`${sandbox.cpus} processors, ${sandbox.memoryGiB} GB`];
  if (sandbox.purpose) parts.push(sandbox.purpose);
  return {
    name: sandbox.name,
    status,
    detail: parts.join(" · "),
    state: sandbox.state,
  };
}

function planSandboxesDetail(plan: LinuxPlan, on: boolean, timeZone?: string | null): string {
  if (!on) return "Sandboxes are off. Heavy tasks take turns on your main computer.";
  const { usedCpuSeconds, included, dailyIncluded, resetsAt, pausedUntil } = plan.sandbox;
  const used = formatPlanHours(usedCpuSeconds / 14_400);
  const total = formatPlanHours(included / 14_400);
  if (pausedUntil) {
    return `Sandboxes are paused with open programs kept. They resume automatically on ${formatPlanMoment(pausedUntil, { timeZone, weekday: true })}. You can keep working on your main computer meanwhile.`;
  }
  if (usedCpuSeconds >= included) {
    const daily = dailyIncluded
      ? ` You still get ${formatPlanHours(dailyIncluded / 14_400)} hours a day of a 4-processor sandbox at no extra charge.`
      : "";
    return `This week’s ${total} full speed hours of a 4-processor sandbox are used up.${daily} Full speed hours reset ${formatPlanMoment(resetsAt, { timeZone, weekday: true })}.`;
  }
  const running = plan.sandboxes?.filter((box) => box.state === "running").length ?? 0;
  const lead = running ? `${running} running now. ` : "";
  return `${lead}${used} of ${total} hours of a 4-processor sandbox used this week. Resets ${formatPlanMoment(resetsAt, { timeZone, weekday: true })}.`;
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

export interface WorkersView {
  readonly on: boolean;
  readonly detail: string;
  /** Row title when it differs from `workersTitle` (e.g. "Sandboxes" on a monthly plan). */
  readonly title?: string;
  /** Confirmation button/dialog title when turning off differs from "Turn off extra computers". */
  readonly offTitle?: string;
  /** Sandboxes for a computer on a monthly plan. */
  readonly sandboxes?: readonly SandboxRow[];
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
  timeZone?: string | null,
): WorkersView | undefined {
  const {
    workerAccess: access,
    activeWorkers,
    workerLimit,
    state,
    workersTodayUsd,
    plan,
  } = workspace;
  if (plan) {
    const sandboxes = plan.sandboxes?.map((box) => sandboxRow(box, timeZone));
    if (plan.sandbox.included === 0 && !activeWorkers && !sandboxes?.length) return undefined;
    if (!access || (!workerLimit && !access.limit && !activeWorkers && !sandboxes?.length))
      return undefined;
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
    const runningSandboxes =
      activeWorkers || (plan.sandboxes?.some((box) => box.state === "running") ?? false);
    return {
      title: sandboxesTitle,
      offTitle: "Turn off sandboxes",
      on,
      detail: planSandboxesDetail(plan, on, timeZone),
      ...(sandboxes?.length ? { sandboxes } : {}),
      ...(change ? { change } : {}),
      ...(on && runningSandboxes
        ? {
            warning: [
              "Running sandboxes stop and their open programs close. Sleeping sandboxes stay asleep, and saved files stay. You can turn sandboxes back on any time.",
              sharedFolderPowerWarning(workspace),
            ]
              .filter(Boolean)
              .join(" "),
          }
        : {}),
    };
  }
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
