import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { hostMessageOutbox } from "../host/message-outbox.js";
import { heldChat } from "../host/personal-manager.js";
import { taskList, type TaskList } from "../host/task-list.js";
import { useHostSelectorWhen } from "./use-host-snapshot.js";
import { useTaskStarts } from "./use-message-outbox.js";

/**
 * Whether this device suggests a personal manager, false with no Home open;
 * `BrowserPreferences.suggestsManager` sets it. That is for someone who has had nobody to text: the
 * first of `chats` seen here ends it, so the offer doesn't come back with the end of that chat,
 * whoever ends it and wherever. `chats` is null until the person's tasks are known.
 */
export function useSuggestsManager(
  client: Pick<HostClient, "browserPreferences"> | null,
  chats: TaskList["chats"] | null,
): boolean {
  const preferences = client?.browserPreferences ?? null;
  const subscribe = useCallback(
    (listener: () => void) => preferences?.subscribe(listener) ?? (() => undefined),
    [preferences],
  );
  const read = useCallback(() => preferences?.suggestsManager === true, [preferences]);
  const texting = chats !== null && chats.length > 0;
  // Only as a chat comes. Another window can turn it on again before this one hears that its chat
  // is over, and that choice stands.
  useEffect(() => {
    if (texting && preferences?.suggestsManager) preferences.suggestsManager = false;
  }, [preferences, texting]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * What stands over the tasks of someone who texts nobody: a manager to say hi to, where this device
 * suggests one, or the chat this device has started and the list does not name yet. That one is
 * never offered again meanwhile, however long it takes to send. `offered` is `offersManager`.
 */
export function useManagerOffer(
  client: HostClient | null,
  offered: boolean,
  chats: TaskList["chats"] | null,
): "offer" | "sending" | "refused" | null {
  const suggested = useSuggestsManager(client, chats);
  const { rows, started } = useTaskStarts(client && hostMessageOutbox(client));
  const held = heldChat(rows);
  const texting = chats !== null && chats.length > 0;
  // The Home can have made it a moment before the list names it.
  const [sent, setSent] = useState<string | null>(null);
  useEffect(() => {
    if (texting) setSent(null);
    else if (held) setSent(held.localId);
  }, [held, texting]);
  if (chats === null || texting) return null;
  // One being taken back (`restoring`) is not on its way either.
  if (held) return held.phase === "waiting" || held.phase === "sending" ? "sending" : "refused";
  if (sent !== null && started.has(sent)) return "sending";
  return offered && suggested ? "offer" : null;
}

type Chats = TaskList["chats"] | null;
const chatsOf = (snapshot: HostSnapshot): Chats => snapshot.tasks && taskList(snapshot).chats;
const sameChat = (left: Chats, right: Chats) =>
  (left === null) === (right === null) && left?.[0]?.threadId === right?.[0]?.threadId;

/**
 * A manager is set up once. `chatId` is the chat the person has by now, wherever it began: the
 * screen that sets one up (`active`) leads there. `held` is what this device still holds of the first
 * message (`useManagerOffer`): while that is on its way, another would start a second.
 */
export function useManagerSetUp(client: HostClient, active: boolean) {
  const chats = useHostSelectorWhen(client, active, chatsOf, null, sameChat);
  const held = useManagerOffer(active ? client : null, false, chats);
  return { chatId: chats?.[0]?.threadId ?? null, held };
}
