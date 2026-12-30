import type { MessageEntry, TranscriptEntry } from "./client.js";
import type { WaitingInput } from "./waiting-inputs.js";

/** Where a message a device holds is on its way to the computer, as its transcript draws it. */
export type MessageDeliveryPhase = "waiting" | "sending" | "rejected" | "restoring" | "delivered";

export type MessageDeliveryAction = "edit" | "delete" | "dont-send" | "retry" | "remove";

/**
 * What a person may do to a message still on their device. A refused message
 * can be edited or deleted. A waiting one can be taken back only if no attempt
 * was ever made. For an unconfirmed send the person can replay the same key
 * or remove their device's copy to move the queue on.
 */
export function messageDeliveryActions(
  phase: MessageDeliveryPhase,
  attempted: boolean,
  unconfirmed = false,
): readonly MessageDeliveryAction[] {
  if (phase === "restoring") return ["edit", "remove"];
  if (phase === "rejected") return unconfirmed ? ["retry", "remove"] : ["edit", "delete"];
  if (phase === "waiting" && !attempted) return ["edit", "dont-send"];
  return [];
}

/** An attempted send waiting for an answer may have arrived. It needs its
 * own status even when a later, unsent message follows it. */
export function messageDeliveryStatus(
  message: {
    readonly phase: MessageDeliveryPhase;
    readonly attempted: boolean;
    readonly showStatus: boolean;
    readonly waiting?: string | null | undefined;
    readonly rejection?: string | null | undefined;
  },
  quiet: boolean,
): string | null {
  if (message.phase === "rejected") return message.rejection ?? "";
  if (message.phase === "restoring") return "Returning to draft";
  if (message.phase === "waiting" && message.attempted)
    return "Not confirmed yet. It may have arrived.";
  if (!message.showStatus || message.phase === "delivered") return null;
  if (message.phase === "waiting") return message.waiting || "Waiting to send";
  return quiet ? null : "Sending…";
}

/**
 * Which messages of a transcript's run carry the status line: a run of waiting
 * messages says it once, under the last, as a grouped receipt does.
 */
export function messageDeliveryStatusShown(
  phases: readonly MessageDeliveryPhase[],
): readonly boolean[] {
  return phases.map(
    (phase, index) =>
      phase !== "delivered" && !(phase === "waiting" && phases[index + 1] === "waiting"),
  );
}

const noLocalMessages: readonly MessageEntry[] = [];

/**
 * A work task draws its local sends in the same list as the Host's queue.
 *
 * A message is drawn where the Host will put it, so delivery replaces it in
 * place. Once sent, that is where the outbox saw it going as it went; before,
 * where it would go now: the first into an idle task's run, the rest behind it.
 * `idle` is whether the task would start a run for a message now.
 */
export function splitLocalMessages(
  entries: readonly TranscriptEntry[],
  workTask: boolean,
  hostQueue = false,
  idle = false,
): {
  readonly transcript: readonly TranscriptEntry[];
  readonly afterQueue: readonly MessageEntry[];
} {
  if (!workTask) return { transcript: entries, afterQueue: noLocalMessages };
  const hasWaiting =
    hostQueue || entries.some((entry) => entry.kind === "message" && entry.queuePending);
  const queued = new Set<TranscriptEntry>();
  let first = true;
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    if (entry.queuePending) queued.add(entry);
    const local = entry.localDelivery;
    if (entry.queuePending || local === undefined) continue;
    const direct = local.attempted ? local.inTranscript === true : first && idle && !hasWaiting;
    first = false;
    if (!direct) queued.add(entry);
  }
  return queued.size === 0
    ? { transcript: entries, afterQueue: noLocalMessages }
    : {
        transcript: entries.filter((entry) => !queued.has(entry)),
        afterQueue: entries.filter((entry): entry is MessageEntry => queued.has(entry)),
      };
}

export function waitingMessageRows(
  inputs: readonly WaitingInput[],
  local: readonly MessageEntry[],
  transcript: readonly TranscriptEntry[] = [],
): readonly {
  readonly key: string;
  readonly input: WaitingInput | null;
  readonly entry: MessageEntry;
}[] {
  const aliases = new Map(
    transcript.flatMap((entry) =>
      entry.kind === "message" && entry.clientSendKey ? [[entry.id, entry.clientSendKey]] : [],
    ),
  );
  const rows = inputs.map((input) => {
    const alias = input.entry.clientSendKey ?? aliases.get(input.messageId);
    return {
      key: alias ?? input.messageId,
      input,
      entry:
        alias && !input.entry.clientSendKey
          ? { ...input.entry, clientSendKey: alias }
          : input.entry,
    };
  });
  const admitted = new Set(rows.map(({ key }) => key));
  const ids = new Set(inputs.map(({ messageId }) => messageId));
  const remaining = local.flatMap((entry) => {
    const key = entry.clientSendKey ?? entry.id;
    return admitted.has(key) || ids.has(entry.id) ? [] : [{ key, input: null, entry }];
  });
  const hostPending = (entry: MessageEntry) => entry.queuePending && !entry.localDelivery;
  return [
    ...rows,
    ...remaining.filter(({ entry }) => hostPending(entry)),
    ...remaining.filter(({ entry }) => !hostPending(entry)),
  ];
}
