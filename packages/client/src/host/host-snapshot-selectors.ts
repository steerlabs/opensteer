import type { HostSnapshot, ThreadSummary } from "./client.js";

export function sameAppGateSnapshot(previous: HostSnapshot, next: HostSnapshot): boolean {
  return (
    previous.session === next.session &&
    previous.identityConfig === next.identityConfig &&
    (previous.personalSettings === null) === (next.personalSettings === null)
  );
}

export function sameStableHostSnapshot(previous: HostSnapshot, next: HostSnapshot): boolean {
  return (
    previous === next ||
    (previous.browserProfileDeletions === next.browserProfileDeletions &&
      previous.browserProfiles === next.browserProfiles &&
      previous.engineSignInProfiles === next.engineSignInProfiles &&
      previous.browserProfileHomes === next.browserProfileHomes &&
      previous.connection === next.connection &&
      // Drafts, positions and sign-ins are keyed by it under every route.
      previous.deploymentId === next.deploymentId &&
      previous.network === next.network &&
      previous.deploymentShape === next.deploymentShape &&
      previous.environments === next.environments &&
      // What the person chose last drives every composer's opening choice,
      // Recent, and the options a model comes back with.
      previous.executionPreferences === next.executionPreferences &&
      previous.harnesses === next.harnesses &&
      previous.loadedResources === next.loadedResources &&
      sameOptionalStringList(previous.unreadableResources, next.unreadableResources) &&
      previous.identityConfig === next.identityConfig &&
      previous.machines === next.machines &&
      previous.deviceConnectedNotices === next.deviceConnectedNotices &&
      previous.removedDevices === next.removedDevices &&
      previous.machineRevision === next.machineRevision &&
      previous.ownerProfile === next.ownerProfile &&
      previous.runQueue === next.runQueue &&
      previous.session === next.session &&
      previous.sessionSurface === next.sessionSurface &&
      previous.personalSettings === next.personalSettings &&
      previous.can === next.can &&
      previous.triggerRevision === next.triggerRevision &&
      previous.user === next.user &&
      previous.threadRenameAvailable === next.threadRenameAvailable &&
      previous.workFollowsMainComputerAvailable === next.workFollowsMainComputerAvailable &&
      previous.taskMarksAvailable === next.taskMarksAvailable &&
      previous.messageExecutionAvailable === next.messageExecutionAvailable &&
      previous.harnessUpdateAvailable === next.harnessUpdateAvailable &&
      previous.iphoneAppsAvailable === next.iphoneAppsAvailable &&
      previous.devicesAvailable === next.devicesAvailable &&
      previous.multiMacScreenDriversAvailable === next.multiMacScreenDriversAvailable &&
      previous.unifiedPhonesAvailable === next.unifiedPhonesAvailable &&
      sameThreadsIgnoringActivityTime(previous.threads, next.threads))
  );
}

function sameOptionalStringList(
  previous: readonly string[] | undefined,
  next: readonly string[] | undefined,
): boolean {
  if (previous === next) return true;
  if (!previous || !next || previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

function sameThreadsIgnoringActivityTime(
  previous: readonly ThreadSummary[],
  next: readonly ThreadSummary[],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    const left = previous[index];
    const right = next[index];
    if (!left || !right) return false;
    if (left === right) continue;
    if (
      left.continuationIdentity !== right.continuationIdentity ||
      left.environmentId !== right.environmentId ||
      left.harnessInstanceId !== right.harnessInstanceId ||
      left.harnessLabel !== right.harnessLabel ||
      left.id !== right.id ||
      left.modelLabel !== right.modelLabel ||
      left.modelSelection !== right.modelSelection ||
      left.parentThreadId !== right.parentThreadId ||
      left.purpose !== right.purpose ||
      left.listed !== right.listed ||
      left.doneAt !== right.doneAt ||
      left.runnerLabel !== right.runnerLabel ||
      left.status !== right.status ||
      left.title !== right.title ||
      left.icon !== right.icon ||
      left.color !== right.color ||
      left.unread !== right.unread
    ) {
      return false;
    }
  }
  return true;
}

/** The held Thread takes precedence over copies in the reader's task directory. */
export function threadInDirectory(
  threadId: string,
  snapshot: Pick<HostSnapshot, "threads" | "tasks" | "activeTasks"> &
    Partial<Pick<HostSnapshot, "doneTasks">>,
): ThreadSummary | null {
  const fromHeld =
    snapshot.threads.find(({ id }) => id === threadId) ??
    snapshot.tasks?.entries.find(({ thread }) => thread.id === threadId)?.thread ??
    snapshot.activeTasks.find(({ thread }) => thread.id === threadId)?.thread;
  if (fromHeld) return fromHeld;
  if (snapshot.doneTasks) {
    for (const list of Object.values(snapshot.doneTasks)) {
      const match = list.entries.find(({ thread }) => thread.id === threadId)?.thread;
      if (match) return match;
    }
  }
  return null;
}
