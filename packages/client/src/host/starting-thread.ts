import { DEFAULT_THREAD_ACCESS_MODE, idleTaskWork, provisionalThreadTitle } from "@opensteer/core";
import type { HostSnapshot, ThreadSummary } from "./client.js";
import type { StoredMessage } from "./message-outbox.js";
import { catalogModelDisplayName } from "./model-catalog.js";
import { messageDraftParts } from "./pending-send.js";

/**
 * The task a start will make, as far as this device can say: what an open view draws until the
 * Home's own row is there. Null where the Home still has a choice to make that the view shows.
 */
export function startingThread(
  { command, createdAt }: StoredMessage,
  { environments, harnesses }: Pick<HostSnapshot, "environments" | "harnesses">,
): ThreadSummary | null {
  if (
    command.type !== "thread.start" ||
    !command.threadId ||
    !command.environmentId ||
    !command.execution
  )
    return null;
  const { environmentId, execution, folder, groupId } = command;
  const { accessMode, harnessInstanceId, modelSelection } = execution;
  const { modelId, providerId } = modelSelection;
  return {
    id: command.threadId,
    title: command.title ?? provisionalThreadTitle(messageDraftParts(command.content).body),
    environmentId,
    harnessInstanceId,
    modelSelection,
    accessMode: accessMode ?? DEFAULT_THREAD_ACCESS_MODE,
    ...(folder ? { folder } : {}),
    ...(groupId ? { groupId } : {}),
    ...(command.chat ? { chat: true } : {}),
    runnerLabel:
      environments.find(({ id }) => id === environmentId)?.name ?? "Unavailable work location",
    harnessLabel:
      harnesses.find(({ id }) => id === harnessInstanceId)?.name ?? "Unavailable harness",
    modelLabel: catalogModelDisplayName(modelId, environments, providerId) ?? modelId,
    askedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    purpose: "task",
    status: "idle",
    work: idleTaskWork,
    listed: true,
    unread: false,
    inputQueuePaused: false,
    pendingRequests: 0,
    parentThreadId: command.parentThreadId ?? null,
    icon: null,
    color: null,
    doneAt: null,
    doneReason: null,
    lastVisitedAt: null,
    latestRunCompletedAt: null,
    providerSessionId: null,
    continuationIdentity: null,
  };
}
