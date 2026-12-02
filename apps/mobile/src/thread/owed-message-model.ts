import type { MessageEntry } from "@opensteer/client/host";
import type {
  BrowserPageContentPart,
  ComputerAppContentPart,
  PhoneContentPart,
  PlaceContentPart,
  UserId,
} from "@opensteer/core";
import type { TaskStartRecord } from "../client/thread-drafts.js";

/**
 * A message this phone owes the Host, drawn where the Host's copy will stand
 * the moment it is written down, so sending never waits on the network to be
 * seen. The Host's copy takes its place without moving or rising again.
 */

type OwedCommand = Pick<TaskStartRecord, "attachments" | "idempotencyKey" | "places" | "text">;

const owedPrefix = "owed:";

export function owedMessageEntry(command: OwedCommand, userId: UserId): MessageEntry {
  return {
    attachments: command.attachments ?? [],
    author: {
      displayName: "You",
      kind: "human",
      principalId: userId,
      userId,
    },
    body: command.text,
    createdAt: new Date(owedSince(command.idempotencyKey)).toISOString(),
    id: `${owedPrefix}${command.idempotencyKey}`,
    kind: "message",
    messageKind: "input",
    pages: (command.places ?? []).filter(isPage),
    places: (command.places ?? []).filter(
      (place): place is ComputerAppContentPart | PhoneContentPart => !isPage(place),
    ),
    runId: null,
  };
}

function isPage(place: PlaceContentPart): place is BrowserPageContentPart {
  return place.type === "browser-page";
}

export function isOwedMessage(messageId: string): boolean {
  return messageId.startsWith(owedPrefix);
}

// Per process, by idempotency key, which survives the hand-over from Home to
// the task it starts: a phone's clock against the Host's says nothing here.
const firstShown = new Map<string, number>();
const risen = new Set<string>();

/** When this message was first drawn as owed, so every view of it agrees on how long it has waited. */
export function owedSince(idempotencyKey: string): number {
  let since = firstShown.get(idempotencyKey);
  if (since === undefined) {
    since = Date.now();
    firstShown.set(idempotencyKey, since);
  }
  return since;
}

/**
 * True the first time a message this phone holds is drawn (owed, or still in
 * the outbox), and never for the Host's copy that takes its place.
 */
export function risesOnce(messageId: string, held = false): boolean {
  if (!(held || isOwedMessage(messageId)) || risen.has(messageId)) return false;
  risen.add(messageId);
  return true;
}
