import { useMemo } from "react";
import type { HostClient } from "../host/client.js";
import { compactConversation, conversationRoom } from "../host/conversation-room.js";
import { hostMessageOutbox } from "../host/message-outbox.js";
import { heldThread, taskCanBeDone } from "../host/task-list.js";
import { taskMenuRows, type ChatShown, type TaskMenuRow } from "../host/task-menu.js";
import { threadPlacementOptions } from "../host/thread-placement.js";
import { sameFields } from "../host/thread-scope.js";
import { isVoiceThread } from "../voice/controller.js";
import { useHostSelector } from "./use-host-snapshot.js";

/**
 * The menu behind a task's title, live. The engines summarize by themselves once they have to, so
 * how full the conversation is stands here, to be looked up, and never by the message box. A Voice
 * conversation is no task, and is only searched.
 */
export function useTaskMenu(
  client: HostClient,
  threadId: string,
  /** `find` is false where the screen has a Find of its own; `chat` is what a chat's screen shows. */
  screen: { readonly chat?: ChatShown | null | undefined; readonly find?: boolean } = {},
): readonly TaskMenuRow[] {
  const { find = true } = screen;
  const whole = screen.chat?.whole;
  const environments = useHostSelector(client, (snapshot) => snapshot.environments);
  const harnesses = useHostSelector(client, (snapshot) => snapshot.harnesses);
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const offers = useHostSelector(
    client,
    (snapshot) => {
      const voice = isVoiceThread(snapshot, threadId);
      const thread = voice ? null : heldThread(snapshot, threadId);
      const room = thread && conversationRoom(thread, placements);
      return {
        compacts: room?.compacts === true,
        done: thread && taskCanBeDone(snapshot, thread) ? thread.doneAt !== null : null,
        fullness: room?.fullness ?? null,
        rename: snapshot.threadRenameAvailable && !voice,
      };
    },
    sameFields,
  );
  const outbox = hostMessageOutbox(client);
  return useMemo(
    () =>
      taskMenuRows({
        ...offers,
        chat: whole === undefined ? null : { whole },
        compact: offers.compacts && outbox ? () => compactConversation(outbox, threadId) : null,
        find,
      }),
    [find, offers, outbox, threadId, whole],
  );
}
