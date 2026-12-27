import { useState } from "react";
import { Pressable, View } from "react-native";
import { WebView } from "react-native-webview";
import { useHostSelector, useTaskPreview } from "@opensteer/client/react";
import { offeredPreviewLink, type HostClient, type TaskPreviewLink } from "@opensteer/client/host";
import { Modal } from "../ui/modal.js";
import { AppText, DisplayTitle } from "../ui/primitives.js";
import { color } from "../theme.js";
import { useIsolationProps } from "./app-frame.js";

function Page({ url }: { url: string }) {
  const props = useIsolationProps(url, { uri: url }, null);
  return <WebView {...props} style={{ flex: 1 }} />;
}

export function TaskPreview({
  target,
  client,
  onClose,
}: {
  target: TaskPreviewLink;
  client: HostClient;
  onClose: () => void;
}) {
  const { url, retry, heading, status } = useTaskPreview(client, target);
  return (
    <Modal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: color.background }}>
        <View
          style={{
            paddingHorizontal: 16,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Pressable accessibilityRole="button" onPress={onClose} style={{ paddingVertical: 16 }}>
            <AppText>Close</AppText>
          </Pressable>
          <AppText>localhost:{target.port}</AppText>
          <Pressable accessibilityRole="button" onPress={retry} style={{ paddingVertical: 16 }}>
            <AppText>Reload</AppText>
          </Pressable>
        </View>
        {url ? (
          <Page key={url} url={url} />
        ) : (
          <View
            style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: 24, gap: 8 }}
          >
            {heading ? (
              <DisplayTitle size="small" style={{ textAlign: "center" }}>
                {heading}
              </DisplayTitle>
            ) : null}
            <AppText balanced tone="soft" style={{ textAlign: "center", maxWidth: 320 }}>
              {status}
            </AppText>
          </View>
        )}
      </View>
    </Modal>
  );
}
export function usePreviewLink(client: HostClient, threadId?: string) {
  const [target, setTarget] = useState<TaskPreviewLink | null>(null);
  const offered = useHostSelector(client, (snapshot) => snapshot.taskPreviewAvailable === true);
  return {
    /** Whether this Home shows such pages at all. */
    offered,
    open: (url: string) => {
      const next = offeredPreviewLink(client.getSnapshot(), threadId, url);
      if (!next) return false;
      setTarget(next);
      return true;
    },
    view:
      target && target.threadId === threadId ? (
        <TaskPreview client={client} target={target} onClose={() => setTarget(null)} />
      ) : null,
  };
}
