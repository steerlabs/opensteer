import { lazy, Suspense, useContext, useState } from "react";
import { Alert, Image, Linking, Modal, Pressable, SafeAreaView, Text, View } from "react-native";

import { useAssetImage } from "@opensteer/client/react";
import type { FileSource } from "@opensteer/protocol";
import { visualEvent, visualMediaType } from "@opensteer/shared/transcriptMedia";
import { color } from "../theme.js";
import { ReferenceVisibility } from "./reference-context.js";
const WebView = lazy(async () => ({ default: (await import("react-native-webview")).WebView }));

export function TranscriptMedia({
  source,
  title,
  revision,
  onStale,
}: {
  source: FileSource | string;
  title: string;
  revision?: string;
  onStale?: () => void;
}) {
  const visible = useContext(ReferenceVisibility);
  const {
    image: media,
    onError,
    failed,
    offline,
    updateRequired,
    retry,
    reload,
  } = useAssetImage(source, "media", { enabled: visible });
  const [height, setHeight] = useState(320);
  const [expanded, expand] = useState(false);
  const [restart, setRestart] = useState(0);
  if (failed || (revision && media && revision !== media.revision))
    return (
      <Text
        accessibilityRole="button"
        onPress={onStale && media ? onStale : reload}
        style={{ color: color.text }}
      >
        {offline ? "Computer offline. " : ""}
        {updateRequired ? "Update Opensteer on the computer holding this file." : "Reload " + title}
      </Text>
    );
  if (!media) return <View style={{ height: 80 }} />;
  const visual = media.mediaType === visualMediaType;
  const pdf = media.mediaType === "application/pdf";
  const audio = media.mediaType.startsWith("audio/");
  const url = media.source;
  const tag = audio ? "audio" : "video";
  const document =
    visual || pdf
      ? { uri: url }
      : {
          html: `<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}audio,video{width:100%;height:100%}</style><${tag} playsinline controls preload="metadata" src="${url.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></${tag}>`,
        };
  const content = (
    <View
      style={
        expanded
          ? { flex: 1 }
          : { width: "100%", height: visual ? height + 36 : audio ? 70 : pdf ? 480 : 260 }
      }
    >
      <Suspense fallback={null}>
        <WebView
          key={retry + ":" + restart}
          accessibilityLabel={title}
          source={document}
          originWhitelist={["*"]}
          incognito
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          javaScriptEnabled={visual}
          javaScriptCanOpenWindowsAutomatically={false}
          domStorageEnabled={false}
          allowsInlineMediaPlayback
          allowsFullscreenVideo
          onShouldStartLoadWithRequest={(req) => req.url === url || req.url === "about:blank"}
          onOpenWindow={() => {}}
          onContentProcessDidTerminate={() => setRestart((n) => n + 1)}
          onRenderProcessGone={() => setRestart((n) => n + 1)}
          onError={onError}
          onHttpError={onError}
          onMessage={(event) => {
            if (!visual || event.nativeEvent.data.length > 8192) return;
            try {
              const action = visualEvent(JSON.parse(event.nativeEvent.data));
              if (action?.type === "height") setHeight(action.height);
              if (action?.type === "link")
                Alert.alert("Open link?", action.url, [
                  { text: "Cancel", style: "cancel" },
                  { text: "Open", onPress: () => void Linking.openURL(action.url) },
                ]);
            } catch {
              /* Ignore other frame messages. */
            }
          }}
        />
      </Suspense>
      {(visual || pdf) && (
        <Pressable accessibilityRole="button" onPress={() => expand(!expanded)}>
          <Text style={{ padding: 8, color: color.text, textAlign: "right" }}>
            {expanded ? "Close" : "Full screen"}
          </Text>
        </Pressable>
      )}
    </View>
  );
  return expanded ? (
    <Modal onRequestClose={() => expand(false)}>
      <SafeAreaView style={{ flex: 1, backgroundColor: color.surfaceElevated }}>
        {content}
      </SafeAreaView>
    </Modal>
  ) : (
    content
  );
}

export function ExternalImage({ url, alt }: { url: string; alt: string }) {
  const [approved, approve] = useState("");
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return <Text>{alt}</Text>;
  }
  if (target.protocol !== "https:" || target.username || target.password)
    return <Text>{alt || url}</Text>;
  return approved === url ? (
    <Image
      accessibilityLabel={alt}
      source={{ uri: url }}
      resizeMode="contain"
      style={{ width: "100%", height: 260 }}
    />
  ) : (
    <Text accessibilityRole="button" onPress={() => approve(url)} style={{ color: color.text }}>
      Load {alt || "image"} from {target.hostname}
    </Text>
  );
}
