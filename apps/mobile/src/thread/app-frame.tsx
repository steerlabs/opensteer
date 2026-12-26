import type { HostClient } from "@opensteer/client/host";
import { useAppView } from "@opensteer/client/react";
import {
  appAddressUnavailableReason,
  appContentHeight,
  appFrameReadinessScript,
  appFrameReady,
  isAppNavigation,
  isAppOriginUrl,
  pluginNoPageReason,
  pluginOffReason,
} from "@opensteer/shared/appFrame";
import {
  appFrameErrorReport,
  appUiActionRequest,
  type AppUiAction,
} from "@opensteer/shared/appSdk";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { WebView, type WebViewMessageEvent, type WebViewProps } from "react-native-webview";
import type { EdgeInsets } from "../layout.js";
import { color, space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { useConversationLinks } from "./link-context.js";

/** An app filling a tab, under chrome that is the tab's rather than the app's. */
export interface AppTabFrame {
  /**
   * What the tab's chrome covers at each edge. The app scrolls under it on
   * iOS, as a page under Safari's bars does, and keeps clear of it elsewhere.
   */
  readonly chrome: EdgeInsets;
  /** Set while the app is showing, to load it again. */
  readonly reloadRef: RefObject<(() => void) | null>;
}

/**
 * One live copy of an app: in a transcript card, sized to what it reports, or
 * filling a tab's page, where the page gives it its size.
 */
export function AppFrame(props: {
  readonly pluginId: string;
  /** Where in the page it opens; its root otherwise. */
  readonly path?: string;
  readonly client: HostClient | null;
  readonly nonIsolatedFallback?: ReactNode;
  readonly onTitle?: (title: string) => void;
  readonly onUiAction?: (action: AppUiAction) => void;
  readonly tab?: AppTabFrame;
  /** False while the hosting screen is unfocused, preventing background UI actions. */
  readonly uiActionsEnabled?: boolean;
}): ReactNode {
  const { nonIsolatedFallback, onTitle, onUiAction, tab, uiActionsEnabled = true } = props;
  const { view, failed, reason, retry } = useAppView(
    props.client,
    props.pluginId,
    "dark",
    true,
    props.path,
  );
  const failure =
    reason === appAddressUnavailableReason
      ? noAppAddress
      : reason === pluginOffReason
        ? pluginOffMessage
        : reason === pluginNoPageReason
          ? pluginNoPageMessage
          : null;
  // A page whose address names no host never reaches the web view: it is a failed page.
  const viewUrl = view?.url ?? null;
  const mockBridge = props.client?.handleAppBridgeMock !== undefined;
  const source = useMemo(
    () => (viewUrl ? frameSource(viewUrl, mockBridge) : null),
    [mockBridge, viewUrl],
  );
  const unusable = view !== null && source === null;
  useEffect(() => {
    if (view) onTitle?.(view.title);
  }, [view, onTitle]);
  if (
    nonIsolatedFallback !== undefined &&
    view &&
    !isAppOriginUrl(view.url) &&
    props.client?.handleAppBridgeMock === undefined
  ) {
    return nonIsolatedFallback;
  }
  if (tab !== undefined)
    return (
      <TabFrame
        failed={failed || unusable}
        failure={failure}
        onUiAction={onUiAction}
        retry={retry}
        source={source}
        tab={tab}
        uiActionsEnabled={uiActionsEnabled}
        url={view?.url ?? null}
      />
    );
  if (failed || unusable) return <AppFailure message={failure} retry={retry} />;
  if (!view || !source)
    return <ActivityIndicator accessibilityLabel="Loading app" style={styles.notice} />;
  return (
    <CardDocument
      key={view.url}
      onUiAction={onUiAction}
      retry={retry}
      source={source}
      uiActionsEnabled={uiActionsEnabled}
      url={view.url}
    />
  );
}

const noAppAddress = "Pages can’t open in this Opensteer: it has no separate address for them.";
const pluginOffMessage = "Set this plugin to Allow to open its page.";
const pluginNoPageMessage = "This plugin has no page now.";

function AppFailure(props: {
  /** Why it can't load, when retrying won't change it. */
  readonly message?: string | null;
  readonly retry: () => void;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  if (props.message)
    return (
      <View style={props.style ?? styles.notice}>
        <AppText tone="muted">{props.message}</AppText>
      </View>
    );
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.retry}
      style={props.style ?? styles.notice}
    >
      <AppText>Could not load this app. Tap to retry.</AppText>
    </Pressable>
  );
}

function openExternal(url: string): void {
  if (/^https?:\/\//iu.test(url)) void Linking.openURL(url).catch(() => undefined);
}

/**
 * Where a web page a person tapped out of an app opens: where the links of the
 * conversation or tab around it open, which is a tab in Opensteer's browser
 * where this phone can browse, and the system's browser where it cannot or
 * where nothing around the app says.
 */
function useAppLinks(): (url: string) => void {
  const links = useConversationLinks();
  return useCallback(
    (url: string) => {
      if (!/^https?:\/\//iu.test(url)) return;
      if (links) links.open(url);
      else openExternal(url);
    },
    [links],
  );
}

/** What a page's web view loads. */
type FrameSource = { readonly uri: string } | { readonly html: string };

/**
 * What a page's frame loads: its address, which must be http(s) with a host (a web view takes
 * any other for a file, which iOS refuses by ending the app), or, from a mock Home, the page
 * itself when the mock gives it as a `data:` page. Null: nothing to load, so the page failed.
 */
export function frameSource(url: string, mock: boolean): FrameSource | null {
  if (mock && /^data:text\/html[;,]/iu.test(url)) {
    const comma = url.indexOf(",");
    if (url.slice(0, comma).toLowerCase().includes(";base64")) return null;
    try {
      return { html: decodeURIComponent(url.slice(comma + 1)) };
    } catch {
      return null;
    }
  }
  // The address as written must name its host: a URL parser repairs `http:example.com` and
  // `https:///example.com` into one, and the web view, which reads the text itself, finds none.
  if (!/^https?:\/\/[^/?#\\]/iu.test(url)) return null;
  try {
    return new URL(url).hostname ? { uri: url } : null;
  } catch {
    return null;
  }
}

/**
 * What every copy of an app is held to: no shared storage, and only its own pages inside.
 * The WebView opens a window only for a person's tap (it may not open one on its own), and the
 * bootstrap turns a tapped link into one, so only a window reaches `open`'s places. A navigation
 * of the app's frame says nothing reliable about a tap (Android omits its kind, and a script's
 * synthetic click reads as one on iOS), so it goes to the system, as every app link once did.
 */
const allOrigins = ["*"];
const renderAppLoading = () => <ActivityIndicator accessibilityLabel="Loading app" />;

export function useIsolationProps(
  url: string,
  source: FrameSource,
  open: ((url: string) => void) | null,
): WebViewProps {
  return useMemo(
    () => ({
      source,
      // Route every scheme through our policy; WebView otherwise opens non-whitelisted URLs itself.
      originWhitelist: allOrigins,
      // A link preview offers Copy and Share of a URL that can carry the private view token.
      allowsLinkPreview: false,
      sharedCookiesEnabled: false,
      thirdPartyCookiesEnabled: false,
      allowFileAccess: false,
      allowFileAccessFromFileURLs: false,
      allowUniversalAccessFromFileURLs: false,
      mixedContentMode: "never",
      geolocationEnabled: false,
      mediaCapturePermissionGrantType: "deny",
      allowsInlineMediaPlayback: false,
      javaScriptCanOpenWindowsAutomatically: false,
      setSupportMultipleWindows: true,
      onShouldStartLoadWithRequest: (request): boolean => {
        if (request.url === "about:blank" || isAppNavigation(request.url, url)) return true;
        if (
          open &&
          request.isTopFrame !== false &&
          (request.navigationType === "click" || request.navigationType === undefined)
        )
          openExternal(request.url);
        return false;
      },
      onOpenWindow: (event) => open?.(event.nativeEvent.targetUrl),
    }),
    [open, source, url],
  );
}

/**
 * Whether the app has said it is ready, and the load events that decide it
 * failed when it never does. A page's messages carry no native authority, so
 * each is parsed for exactly what it may say.
 */
const uiActionTouchWindowMs = 1_500;

function useAppLoad(
  webView: RefObject<WebView<object> | null>,
  onMessage: (message: unknown) => void,
  onUiAction?: (action: AppUiAction) => void,
  uiActionsEnabled = true,
) {
  const [loadFailed, setLoadFailed] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const ready = useRef(false);
  const lastTouchAt = useRef(0);
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;
  const onUiActionRef = useRef(onUiAction);
  onUiActionRef.current = onUiAction;
  const uiActionsEnabledRef = useRef(uiActionsEnabled);
  uiActionsEnabledRef.current = uiActionsEnabled;
  const noteTouch = useCallback(() => {
    lastTouchAt.current = Date.now();
  }, []);
  const clearRuntimeError = useCallback(() => setRuntimeError(null), []);
  const android = Platform.OS === "android";
  const events = useMemo<WebViewProps>(() => {
    const settle = () => {
      if (!ready.current) setLoadFailed(true);
    };
    return {
      onMessage: (event: WebViewMessageEvent) => {
        let message: unknown;
        try {
          message = JSON.parse(event.nativeEvent.data);
        } catch {
          return;
        }
        if (android && isRecord(message) && message["type"] === "opensteer-app:unprepared") {
          setLoadFailed(true);
          return;
        }
        if (appFrameReady(message)) {
          ready.current = true;
          setLoadFailed(false);
          setRuntimeError(null);
        }
        const reportedError = appFrameErrorReport(message);
        if (reportedError !== null) {
          setRuntimeError(reportedError);
          return;
        }
        const action = appUiActionRequest(message);
        if (action !== null) {
          // Native gesture gate: because app JS can call ReactNativeWebView.postMessage directly,
          // accept at most one UI action within the touch window while this screen is focused.
          if (
            uiActionsEnabledRef.current &&
            Date.now() - lastTouchAt.current <= uiActionTouchWindowMs
          ) {
            lastTouchAt.current = 0;
            onUiActionRef.current?.(action);
          }
          return;
        }
        onMessageRef.current(message);
      },
      onLoadStart: () => {
        ready.current = false;
        setRuntimeError(null);
      },
      onLoad: () => {
        // The Android load event can overtake the bootstrap's ready message.
        // Ask the finished document before replacing its WebView with an error.
        if (!android) settle();
        else if (!ready.current) webView.current?.injectJavaScript(appFrameReadinessScript);
      },
      onError: android ? () => setLoadFailed(true) : settle,
      onHttpError: () => {
        /* A prepared error document can still send ready before onLoadEnd. */
      },
      ...(android ? { onRenderProcessGone: () => setLoadFailed(true) } : { onLoadEnd: settle }),
    };
  }, [android, webView]);
  return {
    events,
    loadFailed,
    noteTouch,
    runtimeError,
    clearRuntimeError,
  };
}

function CardDocument(props: {
  readonly onUiAction?: ((action: AppUiAction) => void) | undefined;
  readonly uiActionsEnabled: boolean;
  readonly url: string;
  readonly source: FrameSource;
  readonly retry: () => void;
}) {
  const [height, setHeight] = useState(280);
  const webView = useRef<WebView<object>>(null);
  const open = useAppLinks();
  const { events, loadFailed, noteTouch, runtimeError, clearRuntimeError } = useAppLoad(
    webView,
    (message) => {
      const reported = appContentHeight(message);
      if (reported !== null) setHeight(reported);
    },
    props.onUiAction,
    props.uiActionsEnabled,
  );
  const isolationProps = useIsolationProps(props.url, props.source, open);
  const frameStyle = useMemo(
    () => ({
      height: Math.max(160, Math.min(640, height)),
      flex: 0,
      backgroundColor: "transparent",
    }),
    [height],
  );
  if (loadFailed) return <AppFailure retry={props.retry} />;
  return (
    <View onTouchEnd={noteTouch} onTouchStart={noteTouch}>
      {runtimeError ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            clearRuntimeError();
            props.retry();
          }}
          style={styles.errorBanner}
        >
          <AppText numberOfLines={2} role="caption" tone="danger">
            App error: {runtimeError} · Tap to reload
          </AppText>
        </Pressable>
      ) : null}
      <WebView
        {...isolationProps}
        {...events}
        ref={webView}
        style={frameStyle}
        containerStyle={frameStyle}
        startInLoadingState
        renderLoading={renderAppLoading}
      />
    </View>
  );
}

/** How long a tab waits on its app before it says it is still loading. */
const waitShown = 400;

/**
 * An app as a tab's page: on the app's own ground from the first frame, shown
 * once it says it is ready rather than painting in pieces, and saying it is
 * loading only when that takes long enough to notice.
 */
function TabFrame(props: {
  readonly failed: boolean;
  readonly failure: string | null;
  readonly onUiAction?: ((action: AppUiAction) => void) | undefined;
  readonly retry: () => void;
  readonly source: FrameSource | null;
  readonly tab: AppTabFrame;
  readonly uiActionsEnabled: boolean;
  readonly url: string | null;
}): ReactNode {
  const { chrome } = props.tab;
  const [ground, setGround] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const markReady = useCallback(() => setReady(true), []);
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setSlow(true), waitShown);
    return () => clearTimeout(timer);
  }, [ready]);
  // On iOS the app itself runs under the chrome, so only what stands over it
  // in place of the app keeps clear here.
  const under = Platform.OS === "ios";
  const statusStyle = [
    styles.status,
    under ? { paddingBottom: chrome.bottom, paddingTop: chrome.top } : null,
  ];
  return (
    <View
      style={[
        styles.fill,
        { backgroundColor: ground ?? color.background },
        under
          ? { paddingLeft: chrome.left, paddingRight: chrome.right }
          : {
              paddingBottom: chrome.bottom,
              paddingLeft: chrome.left,
              paddingRight: chrome.right,
              paddingTop: chrome.top,
            },
      ]}
    >
      {props.failed ? (
        <AppFailure message={props.failure} retry={props.retry} style={statusStyle} />
      ) : (
        <>
          {slow && !ready ? (
            <View pointerEvents="none" style={[StyleSheet.absoluteFill, statusStyle]}>
              <ActivityIndicator accessibilityLabel="Loading app" color={color.muted} />
            </View>
          ) : null}
          {props.url === null || props.source === null ? null : (
            <TabDocument
              chrome={chrome}
              failureStyle={statusStyle}
              key={props.url}
              onGround={setGround}
              onReady={markReady}
              onUiAction={props.onUiAction}
              reloadRef={props.tab.reloadRef}
              retry={props.retry}
              source={props.source}
              uiActionsEnabled={props.uiActionsEnabled}
              url={props.url}
            />
          )}
        </>
      )}
    </View>
  );
}

const revealDuration = 150;

function TabDocument(props: {
  readonly chrome: EdgeInsets;
  readonly failureStyle: StyleProp<ViewStyle>;
  readonly onGround: (ground: string) => void;
  readonly onReady: () => void;
  readonly onUiAction?: ((action: AppUiAction) => void) | undefined;
  readonly reloadRef: RefObject<(() => void) | null>;
  readonly retry: () => void;
  readonly source: FrameSource;
  readonly uiActionsEnabled: boolean;
  readonly url: string;
}): ReactNode {
  const { chrome, onGround, onReady, onUiAction, reloadRef, retry, uiActionsEnabled } = props;
  const webView = useRef<WebView<object>>(null);
  const open = useAppLinks();
  useEffect(() => {
    reloadRef.current = () => {
      if (webView.current) webView.current.reload();
      else retry();
    };
    return () => {
      reloadRef.current = null;
    };
  }, [reloadRef, retry]);
  // `withTiming` honours Reduce Motion, which shows the app at once.
  const opacity = useSharedValue(0);
  const reveal = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const { events, loadFailed, noteTouch } = useAppLoad(
    webView,
    (message) => {
      if (appFrameReady(message)) {
        opacity.value = withTiming(1, { duration: revealDuration });
        onReady();
      }
      const ground = appGround(message);
      if (ground !== null) onGround(ground);
    },
    onUiAction,
    uiActionsEnabled,
  );
  const isolationProps = useIsolationProps(props.url, props.source, open);
  const contentInset = useMemo(
    () => ({ bottom: chrome.bottom, left: 0, right: 0, top: chrome.top }),
    [chrome.bottom, chrome.top],
  );
  if (loadFailed) return <AppFailure retry={props.retry} style={props.failureStyle} />;
  return (
    <Animated.View onTouchEnd={noteTouch} onTouchStart={noteTouch} style={[styles.fill, reveal]}>
      <WebView
        {...isolationProps}
        {...events}
        automaticallyAdjustContentInsets={false}
        containerStyle={styles.fill}
        contentInset={contentInset}
        contentInsetAdjustmentBehavior="never"
        injectedJavaScript={groundScript}
        pullToRefreshEnabled
        ref={webView}
        refreshControlLightMode
        style={styles.fill}
      />
    </Animated.View>
  );
}

/**
 * Posts the colour the app paints behind itself, once it has loaded: its
 * `theme-color`, else its page's own background. Bouncing past either end
 * then shows the app's ground rather than ours.
 */
const groundScript = `(()=>{try{
const meta=[...document.querySelectorAll('meta[name="theme-color"]')].find(m=>!m.media||matchMedia(m.media).matches);
let value=meta?meta.content.trim():'';
if(!value)for(const node of [document.body,document.documentElement]){const painted=node?getComputedStyle(node).backgroundColor:'';if(/^rgb\\(/.test(painted)){value=painted;break}}
if(value)window.ReactNativeWebView.postMessage(JSON.stringify({type:'opensteer-app:theme-color',color:value}));
}catch(_){}})();true;`;

const hexColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu;
const rgbColor = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/u;

/** An opaque colour the app says it is painted with, or null for anything else. */
function appGround(value: unknown): string | null {
  if (!isRecord(value) || value["type"] !== "opensteer-app:theme-color") return null;
  const painted = value["color"];
  if (typeof painted !== "string") return null;
  const trimmed = painted.trim();
  if (hexColor.test(trimmed)) return trimmed;
  const rgb = rgbColor.exec(trimmed);
  return rgb !== null && rgb.slice(1).every((part) => Number(part) <= 255) ? trimmed : null;
}

const styles = StyleSheet.create({
  errorBanner: {
    backgroundColor: color.surface,
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  fill: { flex: 1, backgroundColor: "transparent" },
  notice: { padding: space[12] },
  status: { alignItems: "center", flex: 1, justifyContent: "center", padding: space[24] },
});
