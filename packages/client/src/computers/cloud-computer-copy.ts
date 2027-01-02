import {
  cloudWords,
  formatPlanHours,
  formatPlanMoment,
  linuxIdleBlockerDetail,
  sharedFolderPowerWarning,
  type LinuxPlan,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";

export {
  cloudComputerCopy,
  cloudComputerDeleteWarning,
  cloudComputerLapseSentence,
  cloudComputerPriceLine,
  cloudComputerReasonNext,
  cloudComputerReasonSentence,
  cloudComputerStepLabel,
  cloudComputerStopWorkersWarning,
  cloudComputerSuspendWarning,
  cloudWords,
  formatPlanHours,
  formatPlanMoment,
  growthTitle,
  personalLinuxStatus,
  personalComputerPower,
  restartDetail,
  sandboxesTitle,
  sizeView,
  workersDayChange,
  workersDayDetail,
  workersDayTitle,
  workersTitle,
  workersView,
  type CloudComputerCopyId,
} from "@opensteer/control-plane-protocol";

export function planAloneSummary(plan: LinuxPlan, timeZone?: string | null): string {
  const used = formatPlanHours(plan.alone.usedSeconds / 3600);
  const included = formatPlanHours(plan.alone.included / 3600);
  const until = formatPlanMoment(plan.alone.resetsAt, { timeZone });
  return `For your own programs, like a website or a bot, that should go on when nobody’s there. Your plan has ${included} hours a month for that. ${used} used, new ones from ${until}.`;
}

/** Only a confirmed reset time can replace a wake offer. No traffic amount or notice implies one. */
export function trafficRestLabel(until: string | undefined, now = new Date()): string | undefined {
  if (!until || !(Date.parse(until) > now.getTime())) return;
  const reset = new Date(until);
  const local = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(reset);
  const utc = reset.toISOString().slice(0, 16).replace("T", " ");
  return `Daily traffic limit reached. This computer rests until ${local} your time (${utc} UTC).`;
}

export function workspaceTrafficNotice(
  environment: {
    connected: boolean;
    managedWorkspace?: true | undefined;
    trafficRestUntil?: string | null | undefined;
  },
  now = new Date(),
): string | undefined {
  if (environment.connected || !environment.managedWorkspace) return;
  return environment.trafficRestUntil === null
    ? "Checking computer…"
    : trafficRestLabel(environment.trafficRestUntil, now);
}

/** Wake replies and suspension reasons carry only the Account's sentence. */
export function localTrafficReset(notice: string, locale?: string, until?: string): string {
  return notice.replace(
    /\buntil (\d{4}-\d{2}-\d{2}) 00:00 UTC(?=[.,](?:\s|$)|$)/u,
    (original, day: string) => {
      const midnight = `${day}T00:00:00.000Z`;
      const reset = new Date(until ?? midnight);
      // Keep the original if the date is invalid or the two Account fields disagree.
      if (!Number.isFinite(reset.getTime()) || reset.toISOString() !== midnight) return original;
      const local = new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(reset);
      return `until ${local} your time (${day} 00:00 UTC)`;
    },
  );
}

export function cloudComputerSuspendDetail(
  workspace: LinuxWorkspace | undefined,
  personal: boolean,
) {
  return (
    sharedFolderPowerWarning(workspace) ??
    cloudWords(
      personal && !(workspace?.state === "failed" && workspace.noMachine)
        ? "cloud.personal.suspend"
        : "cloud.suspend.detail",
    )
  );
}

export const linuxWorkspaceTitles = {
  available: "Set up Linux",
  starting: "Starting Linux…",
  running: "Linux is running",
  stopping: "Stopping Linux…",
  stopped: "Linux is stopped",
  failed: "Linux needs attention",
} as const;

export const linuxSleepingDetail =
  "Tasks and automations can wake Linux, which can cost money. For a new task, choose Linux and select Wake Linux. Start it here for SSH or T3 Code.";

export function linuxWakeDetail(workspace: LinuxWorkspace): string {
  return workspace.sshWake?.grants.length
    ? "Tasks, automations and approved SSH shortcuts can wake Linux, which can cost money. For a new task, choose Linux and select Wake Linux."
    : linuxSleepingDetail;
}

export const linuxKeepStoppedDetail =
  "Prevent automatic wakeups until you start Linux again. This turns Linux fully off. Any work held only in memory is lost.";

export function linuxAvailabilityDetail(
  workspace: LinuxWorkspace,
  personal = false,
  timeZone?: string | null,
): string {
  const { state, device, alwaysOn, autoWake, idleMinutes, idleCheckAt, activeWorkers } = workspace;
  const subject = personal ? "Your computer" : "Linux";
  const target = personal ? "your computer" : "Linux";
  // The plan of a personal computer has its running time in it.
  const cost = personal ? "" : " Running time can cost money.";
  const blocker = linuxIdleBlockerDetail(workspace, personal);
  if (blocker) return blocker;
  if (workspace.trafficToday?.rest || sharedFolderPowerWarning(workspace))
    return "Keeps it awake even when nobody uses it.";
  if (state === "failed")
    return personal
      ? "Confirm the power state before changing this setting."
      : "Start or stop Linux before changing this setting.";
  if (alwaysOn && workspace.aloneUsedUpUntil) {
    const until = formatPlanMoment(workspace.aloneUsedUpUntil, { timeZone });
    const quiet = idleMinutes ? `${idleMinutes} quiet minutes` : "a quiet time";
    return `This month’s hours of running with nobody there are used up. Until ${until}, ${target} sleeps after ${quiet} with everything left open, and wakes when you need it.`;
  }
  if (workspace.plan) {
    if (workspace.plan.alone.included === 0) {
      return "Sleeps when idle and wakes by itself whenever you or an agent need it.";
    }
    const alone = planAloneSummary(workspace.plan, timeZone);
    if (alwaysOn) {
      return state === "stopped"
        ? `After you start your main computer, it stays awake when nobody’s there. ${alone}`
        : `Stays awake when nobody’s there. ${alone}`;
    }
    if (state === "stopped" && autoWake)
      return `Wakes by itself for you or an agent; turning this on wakes it now. ${alone}`;
    if (state === "stopped") return `Start your main computer when you’re ready. ${alone}`;
    if (state === "running" && device === "offline")
      return "Automatic sleep waits until your main computer reconnects. You can still shut it down manually.";
    const idlePeriod = idleMinutes
      ? `${idleMinutes} ${idleMinutes === 1 ? "minute" : "minutes"} of inactivity`
      : "an idle period";
    if (state === "running" && activeWorkers)
      return `Stays awake while sandboxes run, then sleeps after ${idlePeriod} and wakes by itself when needed. ${alone}`;
    return alone;
  }
  if (alwaysOn) {
    return state === "stopped"
      ? `After you start ${target}, it stays on until you stop it.${cost}`
      : `${subject} stays on until you stop it.${cost}`;
  }
  if (state === "stopped" && autoWake)
    return `Turning this on starts ${target} now and keeps your services running.${cost}`;
  // An idle SSH-only workspace can start from this switch, even though only
  // a linked device advertises automatic wake for admitted tasks.
  if (state === "stopped")
    return personal
      ? "Start your computer when you’re ready."
      : "If Linux stopped after being idle, turning this on starts it now. If you stopped it yourself, start it when you’re ready. Running time can cost money.";
  if (state === "running" && device === "offline")
    return personal
      ? "Automatic sleep waits until your computer reconnects. You can still shut it down manually."
      : "Stop Linux manually while it’s disconnected. Turn this on to keep services running after it reconnects.";
  const idlePeriod = idleMinutes
    ? `${idleMinutes} ${idleMinutes === 1 ? "minute" : "minutes"} of inactivity`
    : "an idle period";
  if (state === "running" && activeWorkers)
    return `${subject} stays awake while workers run. After they finish, it can stop after ${idlePeriod}.`;
  if (state === "running" && idleCheckAt && device !== "connecting" && device !== "expired") {
    const check = Date.parse(idleCheckAt);
    const until = check - Date.now();
    // A stale cached view or clock mismatch cannot give a useful local time.
    if (idleMinutes && until > 0 && until <= (idleMinutes + 1) * 60_000) {
      const time = new Date(check).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      });
      return `If ${personal ? "your computer" : "Linux"} stays idle, it can ${personal ? "sleep" : "stop"} around ${time}. Turn this on to keep it running.`;
    }
  }
  return `${subject} can ${personal ? "sleep" : "stop"} after ${idlePeriod}. Open terminals and running apps can keep it awake.`;
}
