import type { AssignmentSummary, WaitingRequest } from "@opensteer/core";
import type { ThreadSummary, TranscriptEntry } from "./client.js";
import {
  conversationRows,
  groupTranscriptEntries,
  readsAsConversation,
} from "./agent-activity-model.js";
import { withoutOwnAssignment } from "./assignment-presentation.js";
import { visibleTranscript } from "./transcript.js";

/** The stable keys of the rows both transcript surfaces draw. */
export function drawnTranscriptRowKeys(
  entries: readonly TranscriptEntry[],
  {
    thread,
    inputQueue = null,
    assignments = {},
    waitingRequests = [],
  }: {
    readonly thread: Pick<ThreadSummary, "id" | "purpose" | "chat" | "inputQueuePaused">;
    readonly inputQueue?: {
      readonly items: readonly { readonly message: { readonly id: string } }[];
    } | null;
    readonly assignments?: Readonly<Record<string, AssignmentSummary>>;
    readonly waitingRequests?: readonly WaitingRequest[];
  },
): readonly string[] {
  const conversation = readsAsConversation(thread);
  const chat = thread.chat === true;
  const groups = groupTranscriptEntries(
    withoutOwnAssignment(visibleTranscript(entries, inputQueue, { conversation }), thread.id),
    { task: !conversation, chat, assignments, inputQueuePaused: thread.inputQueuePaused },
  );
  // Earlier history is settled; composing, at-computer and picture-only rows
  // cannot reveal older content, so both surfaces' live-only options are off.
  return conversation
    ? conversationRows(groups, {
        atComputer: () => false,
        live: false,
        waitingRequests,
        chat,
      }).map((row) => row.key)
    : groups.map((group) => group.key);
}
