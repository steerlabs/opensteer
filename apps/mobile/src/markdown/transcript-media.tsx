import { lazy, Suspense, useContext, useRef, useState } from "react";
import { Image, Linking, Modal, Pressable, SafeAreaView, Text, View } from "react-native";

import type { WebView as NativeWebView } from "react-native-webview";
import { useAssetImage } from "@opensteer/client/react";
import type { FileSource } from "@opensteer/protocol";
import { visualEvent, visualMediaType } from "@opensteer/shared/transcriptMedia";
import { AddressText, AddressSentence } from "../ui/address-text.js";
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
  const player = useRef<NativeWebView<object>>(null);
  const playback = useRef<{ revision: string; time: number; playing: boolean } | null>(null);
  const [height, setHeight] = useState(320);
  const [link, setLink] = useState<string | null>(null);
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
  const playable = audio || media.mediaType.startsWith("video/");
  const url = media.source;
  const tag = audio ? "audio" : "video";
  const document =
    visual || pdf
      ? { uri: url }
      : {
          html: `<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}audio,video{width:100%;height:100%}</style><${tag} playsinline controls preload="metadata" src="${url.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></${tag}>`,
        };
  const content = (
    <View style={expanded ? { flex: 1 } : undefined}>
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
            ref={player}
            javaScriptEnabled={visual || playable}
            onLoad={() => {
              if (!playable) return;
              // Only this app-owned player document gets playback controls. The signed
              // resource is a media source and can never replace the document.
              const last = playback.current;
              const resume = last?.revision === media.revision ? last : null;
              player.current?.injectJavaScript(`(() => {
                const el = document.querySelector("audio,video");
                if (!el || el.ontimeupdate) return;
                const send = value => window.ReactNativeWebView.postMessage(JSON.stringify(value));
                el.onerror = () => send({type:"error"});
                if (el.error) return el.onerror();
                let previous = -1;
                el.onpause = el.onplay = el.ontimeupdate = el.onseeked = event => {
                  if (el.error || !el.readyState) return;
                  const time = el.currentTime;
                  if (event.type === "timeupdate" && Math.abs(time - previous) < 1) return;
                  previous = time;
                  send({time, playing:!el.paused});
                };
                const resume = ${JSON.stringify(resume)};
                if (resume && resume.time) {
                  el.currentTime = resume.time;
                  if (resume.playing) el.play().catch(() => {});
                }
              })();true;`);
            }}
            javaScriptCanOpenWindowsAutomatically={false}
            domStorageEnabled={false}
            mediaPlaybackRequiresUserAction={!playable}
            allowsInlineMediaPlayback
            allowsFullscreenVideo
            onShouldStartLoadWithRequest={(req) =>
              (!playable && req.url === url) ||
              req.url === "about:blank" ||
              (visual && !req.isTopFrame && req.url === "about:srcdoc")
            }
            onOpenWindow={() => {}}
            onContentProcessDidTerminate={() => setRestart((n) => n + 1)}
            onRenderProcessGone={() => setRestart((n) => n + 1)}
            onError={onError}
            {...(playable ? {} : { onHttpError: onError })}
            onMessage={(event) => {
              if (event.nativeEvent.data.length > 8192) return;
              try {
                const message = JSON.parse(event.nativeEvent.data);
                if (playable) {
                  if (message?.type === "error") onError();
                  else if (
                    Number.isFinite(message?.time) &&
                    message.time >= 0 &&
                    typeof message.playing === "boolean"
                  )
                    playback.current = {
                      revision: media.revision,
                      time: message.time,
                      playing: message.playing,
                    };
                  return;
                }
                if (!visual) return;
                const action = visualEvent(message);
                if (action?.type === "height") setHeight(action.height);
                if (action?.type === "link") setLink(action.url);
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
      {link && (
        <View>
          <Pressable
            accessibilityRole="link"
            onPress={() => {
              setLink(null);
              void Linking.openURL(link).catch(() => undefined);
            }}
          >
            <AddressSentence parts={["Open ", { address: link }]} />
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => setLink(null)}>
            <Text style={{ color: color.text, paddingVertical: 8 }}>Dismiss</Text>
          </Pressable>
        </View>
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
    return alt ? <Text>{alt}</Text> : <AddressText value={url} />;
  return approved === url ? (
    <Image
      accessibilityLabel={alt}
      source={{ uri: url }}
      resizeMode="contain"
      style={{ width: "100%", height: 260 }}
    />
  ) : (
    <Text accessibilityRole="button" onPress={() => approve(url)} style={{ color: color.text }}>
      <AddressSentence parts={["Load ", alt || "image", " from ", { address: target.hostname }]} />
    </Text>
  );
}
