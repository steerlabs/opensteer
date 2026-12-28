import { linuxIdleBlockerDetail, type LinuxWorkspace } from "@opensteer/control-plane-protocol";

export {
  cloudComputerCopy,
  cloudComputerLapseSentence,
  cloudComputerPriceLine,
  cloudComputerReasonNext,
  cloudComputerReasonSentence,
  cloudComputerStepLabel,
  cloudWords,
  growthTitle,
  personalLinuxStatus,
  personalComputerPower,
  restartDetail,
  sizeView,
  workersDayChange,
  workersDayDetail,
  workersDayTitle,
  workersTitle,
  workersView,
  type CloudComputerCopyId,
} from "@opensteer/control-plane-protocol";

export const linuxWorkspaceTitles = {
  available: "Set up Linux",
  starting: "Starting Linux…",
  running: "Linux is running",
  stopping: "Stopping Linux…",
  stopped: "Linux is stopped",
  failed: "Linux needs attention",
} as const;

export const linuxSleepingDetail =
  "Tasks and automations can wake Linux and incur charges. For a new task, choose Linux and select Wake Linux. Start it here for SSH or T3 Code.";

export function linuxWakeDetail(workspace: LinuxWorkspace): string {
  return workspace.sshWake?.grants.length
    ? "Tasks, automations and approved SSH shortcuts can wake Linux and incur charges. For a new task, choose Linux and select Wake Linux."
    : linuxSleepingDetail;
}

export const linuxKeepStoppedDetail =
  "Prevent automatic wakeups until you start Linux again. This turns Linux fully off. Any work held only in memory is lost.";

export function linuxAvailabilityDetail(workspace: LinuxWorkspace, personal = false): string {
  const { state, device, alwaysOn, autoWake, idleMinutes, idleCheckAt, activeWorkers } = workspace;
  const subject = personal ? "Your computer" : "Linux";
  const target = personal ? "your computer" : "Linux";
  const blocker = linuxIdleBlockerDetail(workspace, personal);
  if (blocker) return blocker;
  if (state === "failed")
    return personal
      ? "Confirm the power state before changing this setting."
      : "Start or stop Linux before changing this setting.";
  if (alwaysOn) {
    return state === "stopped"
      ? `After you start ${target}, it stays on until you stop it. Running time can incur charges.`
      : `${subject} stays on until you stop it. Running time can incur charges.`;
  }
  if (state === "stopped" && autoWake)
    return `Turning this on starts ${target} now and keeps your services running. Running time can incur charges.`;
  // An idle SSH-only workspace can start from this switch, even though only
  // a linked device advertises automatic wake for admitted tasks.
  if (state === "stopped")
    return personal
      ? "Start your computer when you’re ready. Running time can incur charges."
      : "If Linux stopped after being idle, turning this on starts it now. If you stopped it yourself, start it when you’re ready. Running time can incur charges.";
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
