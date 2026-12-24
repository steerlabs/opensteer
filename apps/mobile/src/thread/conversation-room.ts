import {
  compactConversation,
  conversationFullness,
  conversationMeter,
  heldThread,
  hostMessageOutbox,
  nextTaskExecution,
  placementForSelection,
  threadPlacementOptions,
  type HostClient,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useMemo } from "react";
import { Alert } from "react-native";
import type { NativeMenuOption } from "./composer-menu.js";

/**
 * How full the conversation is, on the choice that makes room in it. The engines summarize by
 * themselves once they have to, so it is looked up here and never stands by the message box.
 */
export function useConversationRoom(
  hostClient: HostClient,
  threadId: string,
): readonly NativeMenuOption[] {
  const environments = useHostSelector(hostClient, (snapshot) => snapshot.environments);
  const harnesses = useHostSelector(hostClient, (snapshot) => snapshot.harnesses);
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const room = useHostSelector(
    hostClient,
    (snapshot) => {
      const thread = heldThread(snapshot, threadId);
      if (thread === null || thread.status === "archived") return null;
      const { selection } = nextTaskExecution(thread);
      const meter = conversationMeter({
        context: thread.context,
        model: selection.modelSelection,
        moving: selection.harnessInstanceId !== thread.harnessInstanceId,
        placement: placementForSelection(placements, selection),
      });
      return meter?.context
        ? { compacts: meter.compacts, fullness: conversationFullness(meter.context) }
        : null;
    },
    (left, right) => left?.compacts === right?.compacts && left?.fullness === right?.fullness,
  );
  if (room === null) return [];
  const { compacts, fullness } = room;
  const outbox = hostMessageOutbox(hostClient);
  if (!compacts || outbox === null)
    return [{ disabled: true, icon, id: "room", label: fullness, onPress: () => undefined }];
  return [
    {
      detail: fullness,
      icon,
      id: "compact",
      label: "Compact",
      onPress: () =>
        void compactConversation(outbox, threadId).catch(() =>
          Alert.alert("Conversation not compacted", "This phone could not save that. Try again."),
        ),
    },
  ];
}

const icon = "arrow.down.right.and.arrow.up.left";
