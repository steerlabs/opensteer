import { useAssetImage, TranscriptImageContext } from "@opensteer/client/react";
import { fileDeviceUpdateMessage } from "@opensteer/client/host";
import type { FileSource } from "@opensteer/protocol";
import {
  VISUAL_DEFAULT_HEIGHT,
  VISUAL_MAX_FIT_HEIGHT,
  visualEvent,
  visualMediaType,
} from "@opensteer/shared/transcriptMedia";
import { lazy, Suspense, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { color, material, radius, space, touchTarget } from "../theme.js";
import { AddressSentence } from "../ui/address-text.js";
import { AppText, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { SheetChromeContext } from "../ui/sheet-chrome-context.js";
import { Symbol } from "../ui/symbol.js";
import { ReferenceVisibility } from "./reference-context.js";
import { Modal } from "../ui/modal.js";

const WebView = lazy(async () => ({ default: (await import("react-native-webview")).WebView }));

/** How long a loaded page may take to say its height before it counts as one that failed. */
const reportGraceMs = 2_000;
/** A page whose process dies this soon is the cause; later, it is the system taking memory back. */
const quickCrashMs = 10_000;
const maxMessageLength = 8192;

/**
 * The height each visual last had, so a row the list brings back opens at its size and nothing
 * under it moves. The least recently measured goes first.
 */
const heights = new Map<string, number>();
const maxHeights = 200;

function rememberHeight(key: string, height: number): void {
  heights.delete(key);
  heights.set(key, height);
  if (heights.size > maxHeights) heights.delete(heights.keys().next().value!);
}

interface TranscriptVisualProps {
  readonly source: FileSource;
  /** What a screen reader calls it, and what its own screen is titled. */
  readonly title: string;
  /** Fills the surface it is on, scrolling inside, rather than standing at its page's height. */
  readonly fill?: boolean;
  /** A file's code and links describe only this revision, even if the frame loads later. */
  readonly revision?: string;
}

/**
 * An interactive page an agent drew, standing on the conversation's own ground with no card
 * around it. Expanding it opens a second copy, so the one in the conversation keeps its state.
 */
export function TranscriptVisual(props: TranscriptVisualProps): ReactNode {
  const threadId = useContext(TranscriptImageContext)?.threadId ?? null;
  const identity = JSON.stringify([threadId, props.source]);
  return <Visual key={identity} {...props} identity={identity} />;
}

function Visual(props: TranscriptVisualProps & { readonly identity: string }): ReactNode {
  const { fill = false, identity, source, title } = props;
  const [height, setHeight] = useState(() => heights.get(identity) ?? VISUAL_DEFAULT_HEIGHT);
  const [link, setLink] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const visual = useVisualPage(source, props.revision);
  if (visual.broken) return <Unavailable title={title} visual={visual} />;
  const closeLink = () => setLink(null);
  return (
    <View style={fill ? styles.fill : styles.inline}>
      <View style={fill ? styles.fill : { height, width: "100%" }}>
        <VisualPage
          onHeight={(next) => {
            if (fill) return;
            rememberHeight(identity, next);
            setHeight(next);
          }}
          onLink={setLink}
          // Only a page past the tallest frame has anything left to scroll to.
          scrolls={fill || height >= VISUAL_MAX_FIT_HEIGHT}
          title={title}
          visual={visual}
        />
      </View>
      {fill || visual.page === null ? null : (
        <Pressable
          accessibilityLabel={`Expand ${title}`}
          accessibilityRole="button"
          hitSlop={(touchTarget - expandSize) / 2}
          onPress={() => setExpanded(true)}
          style={({ pressed }) => [styles.expand, pressed && styles.expandPressed]}
        >
          <Symbol name="arrow.up.left.and.arrow.down.right" size={12} tint={color.muted} />
        </Pressable>
      )}
      {link === null ? null : (
        // Over the whole screen: a tall visual's own edges may both be out of sight.
        <Modal
          animationType="fade"
          onRequestClose={closeLink}
          supportedOrientations={orientations}
          transparent
          visible
        >
          <SafeAreaProvider>
            <Pressable accessible={false} onPress={closeLink} style={styles.linkScrim} />
            <LinkConfirmation onDone={closeLink} url={link} />
          </SafeAreaProvider>
        </Modal>
      )}
      {expanded ? (
        <ExpandedVisual onClose={() => setExpanded(false)} source={source} title={title} />
      ) : null}
    </View>
  );
}

function ExpandedVisual(props: {
  readonly onClose: () => void;
  readonly source: FileSource;
  readonly title: string;
}): ReactNode {
  const { onClose, source, title } = props;
  const visual = useVisualPage(source);
  const [link, setLink] = useState<string | null>(null);
  return (
    <Modal
      animationType="fade"
      onRequestClose={link === null ? onClose : () => setLink(null)}
      supportedOrientations={orientations}
      visible
    >
      {/* Its own window: the bar of a sheet beneath is not this one's. */}
      <SheetChromeContext value={null}>
        <SafeAreaProvider style={styles.expandedGround}>
          <SafeAreaView edges={["top"]} style={styles.expandedBar}>
            <SheetBar onClose={onClose} title={title} />
          </SafeAreaView>
          <SafeAreaView edges={["bottom", "left", "right"]} style={styles.fill}>
            {visual.broken ? (
              <View style={styles.expandedUnavailable}>
                <Unavailable title={title} visual={visual} />
              </View>
            ) : (
              <VisualPage
                onEscape={onClose}
                onLink={setLink}
                scrolls
                title={title}
                visual={visual}
              />
            )}
          </SafeAreaView>
          {link === null ? null : <LinkConfirmation onDone={() => setLink(null)} url={link} />}
        </SafeAreaProvider>
      </SheetChromeContext>
    </Modal>
  );
}

/** A page the agent wrote never opens an address: the person reads all of it, then decides. */
function LinkConfirmation(props: { readonly onDone: () => void; readonly url: string }): ReactNode {
  const { onDone, url } = props;
  return (
    <SafeAreaView
      edges={["bottom", "left", "right"]}
      pointerEvents="box-none"
      style={styles.linkDock}
    >
      <View accessibilityLiveRegion="polite" style={styles.link}>
        <ScrollView style={styles.linkAddress}>
          <AddressSentence parts={["Open ", { address: url }]} role="secondary" />
        </ScrollView>
        <View style={styles.linkActions}>
          <SecondaryButton compact label="Close" onPress={onDone} />
          <PrimaryButton
            compact
            label="Open"
            onPress={() => {
              onDone();
              void Linking.openURL(url).catch(() => undefined);
            }}
          />
        </View>
      </View>
    </SafeAreaView>
  );
}

function Unavailable(props: {
  readonly title: string;
  readonly visual: ReturnType<typeof useVisualPage>;
}): ReactNode {
  const { offline, reload, updateRequired } = props.visual;
  if (updateRequired)
    return (
      <AppText role="secondary" style={styles.notice} tone="muted">
        {fileDeviceUpdateMessage}
      </AppText>
    );
  return (
    <Pressable accessibilityRole="button" onPress={reload} style={styles.reload}>
      <AppText role="secondary" tone="muted">
        {`${offline ? "Computer offline. " : ""}Reload ${props.title}`}
      </AppText>
    </Pressable>
  );
}

/** One load of the page. Its address is held through every renewal of the signed one. */
interface Page {
  readonly url: string;
  /** Which load this is: the web view is made anew for each. */
  readonly load: number;
  readonly retry: number;
  /** It did not load, so the next address the Host gives replaces it. */
  readonly failed: boolean;
}

/**
 * The page's address, pinned. The Host signs a new one every few minutes, and following it would
 * reload the page and lose whatever the person did in it, so only a page that failed, or whose
 * process died, takes the latest.
 */
function useVisualPage(source: FileSource, revision?: string) {
  const visible = useContext(ReferenceVisibility);
  const asset = useAssetImage(source, "media", { enabled: visible });
  const mistyped = asset.image !== null && asset.image.mediaType !== visualMediaType;
  const stale = revision !== undefined && asset.image?.revision !== revision;
  const latest = mistyped || stale ? null : (asset.image?.source ?? null);
  const [pinned, setPinned] = useState<Page | null>(null);
  // One load can fail in several ways at once; only the first asks the Host again.
  const failedLoad = useRef<number | null>(null);
  let page = pinned;
  if (
    latest !== null &&
    (pinned === null || (pinned.failed && (latest !== pinned.url || asset.retry !== pinned.retry)))
  ) {
    page = {
      url: latest,
      load: (pinned?.load ?? 0) + 1,
      retry: asset.retry,
      failed: pinned !== null && latest === pinned.url,
    };
    setPinned(page);
  }
  const mark = (load: number, failed: boolean) =>
    setPinned((held) =>
      held === null || held.load !== load || held.failed === failed ? held : { ...held, failed },
    );
  const fail = (load: number) => {
    if (failedLoad.current === load) return;
    failedLoad.current = load;
    mark(load, true);
    // The first failure renews the address quietly; the next one says so.
    asset.onError();
  };
  return {
    page,
    broken: (asset.failed || mistyped) && (page === null || page.failed),
    offline: asset.offline,
    updateRequired: asset.updateRequired,
    reload: asset.reload,
    fail,
    settle: (load: number) => mark(load, false),
    restart: (load: number) =>
      setPinned((held) =>
        held === null || held.load !== load
          ? held
          : { url: latest ?? held.url, load: load + 1, retry: asset.retry, failed: false },
      ),
  };
}

function VisualPage(props: {
  readonly onEscape?: () => void;
  readonly onHeight?: (height: number) => void;
  readonly onLink: (url: string) => void;
  readonly scrolls: boolean;
  readonly title: string;
  readonly visual: ReturnType<typeof useVisualPage>;
}): ReactNode {
  const { visual, ...page } = props;
  if (visual.page === null) return null;
  const { load, url } = visual.page;
  return (
    <VisualWebView
      key={load}
      {...page}
      onCrash={() => visual.restart(load)}
      onFail={() => visual.fail(load)}
      onReady={() => visual.settle(load)}
      url={url}
    />
  );
}

function VisualWebView(props: {
  readonly onCrash: () => void;
  readonly onEscape?: () => void;
  readonly onFail: () => void;
  readonly onHeight?: (height: number) => void;
  readonly onLink: (url: string) => void;
  readonly onReady: () => void;
  readonly scrolls: boolean;
  readonly title: string;
  readonly url: string;
}): ReactNode {
  const { onCrash, onFail, scrolls, url } = props;
  const [ready, setReady] = useState(false);
  const [startedAt] = useState(() => Date.now());
  const reported = useRef(false);
  const grace = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(grace.current), []);
  const crash = () => {
    clearTimeout(grace.current);
    if (Date.now() - startedAt < quickCrashMs) onFail();
    else onCrash();
  };
  return (
    <View style={styles.fill}>
      <Suspense fallback={null}>
        <WebView
          accessibilityLabel={props.title}
          source={{ uri: url }}
          style={styles.clear}
          containerStyle={styles.clear}
          // The web view's own error page is a white one.
          renderError={() => <View />}
          scrollEnabled={scrolls}
          nestedScrollEnabled={scrolls}
          bounces={false}
          overScrollMode="never"
          originWhitelist={["*"]}
          incognito
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          javaScriptEnabled
          javaScriptCanOpenWindowsAutomatically={false}
          domStorageEnabled={false}
          mediaCapturePermissionGrantType="deny"
          // A held link would load its page in a preview, before the person is asked.
          allowsLinkPreview={false}
          mediaPlaybackRequiresUserAction
          allowsInlineMediaPlayback
          allowsFullscreenVideo
          onShouldStartLoadWithRequest={(req) =>
            req.url === url ||
            req.url === "about:blank" ||
            (!req.isTopFrame && req.url === "about:srcdoc")
          }
          onOpenWindow={() => {}}
          onContentProcessDidTerminate={crash}
          onRenderProcessGone={crash}
          onError={onFail}
          onHttpError={onFail}
          onLoadEnd={() => {
            clearTimeout(grace.current);
            if (!reported.current) grace.current = setTimeout(onFail, reportGraceMs);
          }}
          onMessage={(event) => {
            if (event.nativeEvent.data.length > maxMessageLength) return;
            let action: ReturnType<typeof visualEvent>;
            try {
              action = visualEvent(JSON.parse(event.nativeEvent.data));
            } catch {
              return; // Not one of the page's own.
            }
            if (action?.type === "height") {
              clearTimeout(grace.current);
              if (!reported.current) {
                reported.current = true;
                setReady(true);
                props.onReady();
              }
              props.onHeight?.(action.height);
            } else if (action?.type === "link") props.onLink(action.url);
            else if (action?.type === "escape") props.onEscape?.();
          }}
        />
      </Suspense>
      {ready ? null : (
        <View pointerEvents="none" style={styles.loading}>
          <ActivityIndicator color={color.muted} size="small" />
        </View>
      )}
    </View>
  );
}

const orientations: ("portrait" | "portrait-upside-down" | "landscape")[] = [
  "portrait",
  "portrait-upside-down",
  "landscape",
];
const expandSize = 28;

const styles = StyleSheet.create({
  clear: { backgroundColor: "transparent" },
  expand: {
    alignItems: "center",
    alignSelf: "flex-start",
    borderRadius: radius.xs,
    height: expandSize,
    justifyContent: "center",
    marginLeft: space[8] - 6,
    marginTop: -space[4],
    width: expandSize,
  },
  expandPressed: { backgroundColor: color.surfacePressed },
  expandedBar: { backgroundColor: color.surfaceElevated },
  expandedGround: { backgroundColor: color.background, flex: 1 },
  expandedUnavailable: { alignItems: "center", flex: 1, justifyContent: "center" },
  fill: { flex: 1 },
  // Bleed by the iframe's internal 8px focus gutter so cards sit flush with prose.
  inline: { marginHorizontal: -space[8] },
  link: {
    ...material.float,
    borderRadius: radius.lg,
    gap: space[12],
    margin: space[12],
    maxWidth: 480,
    padding: space[14],
  },
  linkActions: { flexDirection: "row", gap: space[8], justifyContent: "flex-end" },
  // The whole address, however long, with both answers always in reach.
  linkAddress: { flexGrow: 0, maxHeight: 160 },
  linkDock: { alignItems: "center", bottom: 0, left: 0, position: "absolute", right: 0 },
  linkScrim: { flex: 1 },
  loading: {
    alignItems: "center",
    bottom: 0,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  notice: { alignSelf: "flex-start" },
  reload: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
});
