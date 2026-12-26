import { useState } from "react";
import { Modal, Pressable, View } from "react-native";
import { WebView } from "react-native-webview";
import { useTaskPreview } from "@opensteer/client/react";
import { taskPreviewLink, type HostClient, type TaskPreviewLink } from "@opensteer/client/host";
import { AppText } from "../ui/primitives.js";
import { color } from "../theme.js";
import { useIsolationProps } from "./app-frame.js";

function Page({ url }: { url: string }) {
  const props = useIsolationProps(url, { uri: url }, () => {});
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
  const { url, retry } = useTaskPreview(client, target);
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
          <View style={{ padding: 16 }}>
            <AppText>
              {url === null
                ? "Can’t open this task’s dev server. Check the task and its computer, then reload."
                : "Opening dev server…"}
            </AppText>
          </View>
        )}
      </View>
    </Modal>
  );
}
export function usePreviewLink(client: HostClient, threadId?: string) {
  const [target, setTarget] = useState<TaskPreviewLink | null>(null);
  return {
    open: (url: string) => {
      const next = taskPreviewLink(threadId, url);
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
