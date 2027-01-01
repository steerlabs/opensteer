import { presentMessageActionFailure, presentMessageTakeBack } from "@opensteer/client/feedback";
import {
  hostMessageOutbox,
  messageDeliveryStatusShown,
  type HostClient,
  type MessageDeliveryAction,
  type MessageTakeBack,
  type TranscriptEntry,
} from "@opensteer/client/host";
import { useCallback, useMemo, useRef, useState } from "react";
import type { ActionLineValue } from "../ui/action-line.js";
import { issueLine } from "../ui/client-feedback.js";
import type { MessageDeliveryControls } from "./message-delivery.js";

/**
 * Messages still on this phone: which carry their status line, and what Edit, Delete and
 * Don't send do to them. Edit hands the words back to the composer above any draft there, once
 * the message can no longer go.
 */
export function useDeliveryControls(input: {
  readonly entries: readonly TranscriptEntry[];
  readonly hostClient: HostClient;
  /** What the last action came to where the message itself is gone. */
  readonly onNotice: (line: ActionLineValue) => void;
  /** New task coordinates Edit with its shared first-message field. */
  readonly onEdit?: (key: string) => Promise<MessageTakeBack>;
}): MessageDeliveryControls {
  const { entries, hostClient, onNotice, onEdit } = input;
  const outbox = hostMessageOutbox(hostClient);
  const pendingKeys = useMemo(() => {
    const held = entries.flatMap((entry) =>
      entry.kind === "message" && entry.localDelivery !== undefined
        ? [{ key: entry.clientSendKey ?? entry.id, entry }]
        : [],
    );
    const shown = messageDeliveryStatusShown(held.map(({ entry }) => entry.localDelivery!.phase));
    return new Map(held.map(({ key, entry }, index) => [key, { entry, shown: shown[index]! }]));
  }, [entries]);
  const heldMessages = useRef(pendingKeys);
  heldMessages.current = pendingKeys;
  // What an action on one of them came to, beside that message, until the next one.
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(new Map());
  const note = useCallback((key: string, words: string | null) => {
    setNotes((current) => {
      if ((current.get(key) ?? null) === words) return current;
      const next = new Map(current);
      if (words === null) next.delete(key);
      else next.set(key, words);
      return next;
    });
  }, []);
  return useMemo(
    () => ({
      act: (key: string, action: MessageDeliveryAction) => {
        if (outbox === null || !heldMessages.current.has(key)) return;
        note(key, null);
        const failed = (error: unknown) => note(key, presentMessageActionFailure(error));
        if (action === "retry")
          void outbox.retry(key).then((result) => {
            if (result === "settled") note(key, presentMessageTakeBack("sent"));
          }, failed);
        // Edit moves the whole message, its files and quote too, into the draft
        // above any words there; the queue lets go of it only once it is saved.
        else if (action === "edit")
          void (onEdit ? onEdit(key) : outbox.restoreDraft(key)).then((outcome) => {
            note(key, presentMessageTakeBack(outcome));
          }, failed);
        else if (action === "remove") {
          const uncertain =
            heldMessages.current.get(key)?.entry.localDelivery?.issue?.code === "unconfirmed";
          const name = hostClient.connection.getSnapshot().name;
          void outbox.removeLocalCopy(key).then(() => {
            if (uncertain)
              onNotice(
                issueLine(
                  { code: "message-removed-locally", ...(name ? { name } : {}) },
                  `removed:${key}`,
                ),
              );
          }, failed);
        } else void outbox.discard(key).catch(failed);
      },
      note: (key: string) => notes.get(key) ?? null,
      statusShown: (key: string) => heldMessages.current.get(key)?.shown ?? true,
    }),
    [hostClient, note, notes, onNotice, onEdit, outbox],
  );
}
