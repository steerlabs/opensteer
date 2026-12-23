import { localRow, type HostClient, type StoredMessage } from "@opensteer/client/host";
import type { UserId } from "@opensteer/core";
import { useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { ActionLineValue } from "../ui/action-line.js";
import { space } from "../theme.js";
import { TranscriptHostClientContext } from "./attachment-views.js";
import { MessageDeliveryContext } from "./message-delivery.js";
import { Message } from "./transcript.js";
import { useDeliveryControls } from "./use-delivery-controls.js";

/**
 * New tasks still on this phone, each drawn as the message that starts it is drawn in its task:
 * the one just sent, which becomes that task without moving anything, or those that wait for the
 * connection or were refused, with the same ways out as any other message.
 */
export function FirstMessages(props: {
  readonly hostClient: HostClient;
  readonly onNotice: (line: ActionLineValue) => void;
  readonly onRestored: (row: StoredMessage) => void;
  readonly rows: readonly StoredMessage[];
  readonly userId: UserId;
}): ReactNode {
  const { onRestored, rows, userId } = props;
  const entries = useMemo(() => rows.map((row) => localRow(row, userId)), [rows, userId]);
  const controls = useDeliveryControls({
    entries,
    hostClient: props.hostClient,
    onNotice: props.onNotice,
    onRestored: (key) => {
      const row = rows.find(({ localId }) => localId === key);
      if (row) onRestored(row);
    },
  });
  return (
    <TranscriptHostClientContext value={props.hostClient}>
      <MessageDeliveryContext value={controls}>
        <View style={styles.messages}>
          {entries.map((message) => (
            <Message
              conversation={false}
              key={message.id}
              message={message}
              onOpenThread={noop}
              onReply={undefined}
              onToggle={noop}
              open={false}
              viewerUserId={userId}
            />
          ))}
        </View>
      </MessageDeliveryContext>
    </TranscriptHostClientContext>
  );
}

function noop(): void {}

const styles = StyleSheet.create({ messages: { gap: space[16] } });
