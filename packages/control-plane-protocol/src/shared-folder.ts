import type { LinuxWorkspace } from "./cloud-computers.js";

const recentWork = "An extra computer may hold the only copy of recent work.";

/** Only a confirmed stop overrides ordinary power advice, even after the worker disappears. */
export function sharedFolderPowerWarning(workspace?: LinuxWorkspace): string | undefined {
  return workspace?.sharedFolder?.state === "stopped"
    ? `${recentWork} Leave everything as it is to avoid losing it.`
    : undefined;
}

/** A folder can stop while the computer itself is still running. */
export function sharedFolderWarning(folder: LinuxWorkspace["sharedFolder"]): string | null {
  switch (folder?.state) {
    case "stopped":
      return `Saving in ~/projects has stopped and won't resume on its own. This stop doesn't undo saves confirmed by your main computer. ${recentWork} It could shut down soon. Leave everything as it is. Don't shut down, restart or resize your computer. We'll look at your files first.`;
    case "down":
      return "Your shared folder isn’t running. Please contact Opensteer support.";
    case "silent":
      return "Your shared folder isn’t answering. If this continues, please contact Opensteer support.";
    default:
      return null;
  }
}
