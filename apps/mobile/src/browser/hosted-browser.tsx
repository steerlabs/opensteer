import {
  hostedNoRoom,
  hostedOpeningMessage,
  hostedRetryMessage,
  type HostedBrowser,
  type HostedFrameHost,
  type HostClient,
} from "@opensteer/client/host";
import {
  useHostedExit,
  useHostedLaunch,
  useHostedMissing,
  useHostedState,
  useHostedDownloadNotice,
  useHostedRestore,
  useHostedWatch,
} from "@opensteer/client/react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import type { NativeMenuOption } from "../thread/composer-menu.js";
import { Button, Image, StyleSheet, View, TextInput } from "react-native";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { WebView } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useScreenDrawn } from "../ui/page-presence.js";
import { useAppForeground } from "../ui/foreground.js";
import { AppText } from "../ui/primitives.js";
import { color, space } from "../theme.js";
import { usePageChrome } from "./floating-page.js";
import { LaunchProfileMenu } from "./page-profile.js";
import { hostedDownloadsFor } from "./hosted-downloads.js";
import { BrowserPage } from "./browser-page.js";
import { Modal } from "../ui/modal.js";

// A delayed release must never cancel another frame, voice, or a later playback.
let nextVideo = 0;
function holdScreen() {
  const tag = "opensteer-browser-video-" + ++nextVideo;
  const activation = activateKeepAwakeAsync(tag).catch(() => undefined);
  return () => {
    void activation.then(() => deactivateKeepAwake(tag)).catch(() => undefined);
  };
}

interface Load {
  source: { uri: string };
  origin: string;
  receive: (message: unknown) => void;
  terminated: () => void;
}
function matches(load: Load, url: string) {
  try {
    return new URL(url).origin === load.origin;
  } catch {
    return false;
  }
}

/** A native carrier has no parent window or transferable ports. One native view per load. */
export function NativeFrame({
  browser,
  shown,
  focused,
  tabId,
  frontTab = false,
  missing = null,
}: {
  browser: HostedBrowser;
  shown: boolean;
  focused: boolean;
  tabId?: string;
  frontTab?: boolean;
  /** Why the browser is not there, while it is not. */
  missing?: string | null;
}) {
  const view = useRef<WebView<object>>(null);
  const active = useRef<Load | null>(null);
  const [version, setVersion] = useState(0);
  const foreground = useAppForeground();
  const state = useHostedState(browser);
  const { phase } = state;
  const [, refresh] = useReducer((n) => n + 1, 0);
  const downloads = useMemo(
    () => (browser.frame.watch ? null : hostedDownloadsFor(browser)),
    [browser],
  );
  useLayoutEffect(() => downloads?.subscribe(refresh), [downloads]);
  const ready = downloads?.ready ?? null;
  const activeTab = browser.guest(tabId) ?? state.active;
  const tabKey = activeTab ? browser.id(activeTab) : null;
  const currentTab = useRef(activeTab);
  const download =
    state.caps.downloadChunks && state.download?.tabId === activeTab ? state.download : undefined;
  const pending =
    download?.state === "begun" || download?.state === "coming" ? download.id : undefined;
  const status = useHostedDownloadNotice(
    state,
    download?.state !== "done" && download?.id !== downloads?.stopped ? download?.tabId : undefined,
  );
  useLayoutEffect(() => {
    currentTab.current = activeTab;
    return () => downloads?.clear(tabKey);
  }, [downloads, activeTab, tabKey]);
  useLayoutEffect(() => {
    if (!downloads) return;
    if (phase === "signedOut") downloads.clear();
    else if (phase === "closed" || phase === "ended") downloads.clear(tabKey);
    else if (!foreground || !shown || phase !== "live") downloads.interrupt(pending, tabKey);
  }, [downloads, foreground, shown, phase, pending, tabKey]);
  useLayoutEffect(() => {
    if (!downloads || !tabKey) return;
    if (download?.state === "failed") downloads.failed(download.id, download.missing, tabKey);
    if (download?.state === "done") downloads.completed(download.id, download.total, tabKey);
  }, [downloads, download, tabKey]);
  const retryMessage = hostedRetryMessage(phase);
  const mismatch = !browser.frame.watch && !!tabId && browser.inputTab() !== browser.guest(tabId);
  const error = downloads?.errorFor(tabKey) ?? null;
  const notice = ready?.name ?? (!mismatch ? (error ?? status) : null);
  useLayoutEffect(() => {
    const host: HostedFrameHost = {
      keys: [],
      frontTab,
      holdScreen,
      downloadChunk(piece) {
        if (!downloads || piece.tabId !== currentTab.current || piece.tabId !== browser.inputTab())
          return false;
        return downloads.write(piece, browser.id(piece.tabId));
      },
      load(uri, receive, _recovered, terminated) {
        active.current = { source: { uri }, origin: new URL(uri).origin, receive, terminated };
        setVersion((n) => n + 1);
      },
      post(message) {
        view.current?.injectJavaScript(
          "window.__opensteerBrowser?.receive(" + JSON.stringify(message) + ");true;",
        );
      },
      clear() {
        // A replacement WebView on this page must keep its interrupted notice.
        downloads?.interrupt(undefined, currentTab.current ? browser.id(currentTab.current) : null);
        active.current = null;
        setVersion((n) => n + 1);
      },
    };
    return browser.mount(host);
  }, [browser, frontTab, downloads]);
  useLayoutEffect(() => {
    browser.visibility(shown && foreground, focused && foreground, tabId);
    const id = browser.guest(tabId);
    if (shown && foreground && id && !browser.frame.watch) browser.select(id);
  }, [browser, shown, foreground, focused, tabId]);
  const load = active.current;
  const surface = browser.frame.watch ? styles.watch : styles.fill;
  return (
    <View style={surface}>
      {load ? (
        <WebView
          key={version}
          pointerEvents={mismatch || retryMessage ? "none" : "auto"}
          ref={view}
          source={load.source}
          incognito
          cacheEnabled={false}
          sharedCookiesEnabled={false}
          mediaCapturePermissionGrantType="deny"
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          setSupportMultipleWindows={false}
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={(request) =>
            active.current === load && matches(load, request.url)
          }
          onMessage={({ nativeEvent }) => {
            if (active.current !== load || !matches(load, nativeEvent.url)) return;
            let value: unknown;
            try {
              value = JSON.parse(nativeEvent.data);
            } catch {
              return;
            }
            load.receive(value);
          }}
          onError={(event) => {
            const failedUrl = event?.nativeEvent?.url;
            if (active.current !== load) return;
            if (failedUrl && !matches(load, failedUrl)) return;
            load.receive({ t: "open", reason: "startup" });
          }}
          onContentProcessDidTerminate={load.terminated}
          onRenderProcessGone={load.terminated}
          renderError={() => <View />}
          style={surface}
        />
      ) : null}
      {downloads && foreground && shown && phase !== "signedOut" && notice ? (
        <View style={styles.search}>
          <AppText style={styles.fillText} numberOfLines={3}>
            {notice}
          </AppText>
          {ready ? <Button title="Share" onPress={() => void downloads.share(ready.id)} /> : null}
          {ready || error ? (
            <Button title="Dismiss" onPress={() => downloads.dismiss(ready?.id)} />
          ) : null}
        </View>
      ) : null}
      {!browser.frame.watch && (mismatch || retryMessage || !load) ? (
        <View style={styles.message}>
          <AppText style={styles.words}>
            {phase === "closed"
              ? "This browser has closed."
              : phase === "signedOut"
                ? "Sign in to use this browser."
                : phase === "capacity"
                  ? hostedNoRoom
                  : ((phase === "offline" || phase === "retrying") && missing) ||
                    retryMessage ||
                    hostedOpeningMessage(phase)}
          </AppText>
          {retryMessage ? <Button title="Try again" onPress={() => browser.frame.retry()} /> : null}
        </View>
      ) : null}
    </View>
  );
}

function PageContent({
  browser,
  tabId,
  shown,
  focused,
  missing,
}: {
  browser: HostedBrowser;
  tabId: string;
  shown: boolean;
  focused: boolean;
  missing: string | null;
}) {
  // Leaving the app hides the current WebView. Only leaving the route
  // should give up its live document and require another browser open.
  const drawn = useScreenDrawn();
  const insets = usePageChrome()?.barInsets;
  return (
    <View style={[styles.fill, { paddingTop: insets?.top, paddingBottom: insets?.bottom }]}>
      {drawn ? (
        <NativeFrame
          browser={browser}
          tabId={tabId}
          shown={shown}
          focused={focused}
          frontTab
          missing={missing}
        />
      ) : null}
    </View>
  );
}

/** Keep the mobile address editor, tab switcher and menus. Only the content owns a WebView. */
export function HostedMobilePage({
  browser,
  ...props
}: Omit<ComponentProps<typeof BrowserPage>, "session" | "sessionId"> & { browser: HostedBrowser }) {
  const state = useHostedState(browser);
  const { tabId, presence, onSwitchTab } = props;
  const visible = useAppForeground() && presence.shown;
  const { asleep, restore, opening } = useHostedRestore(
    props.hostClient,
    tabId,
    presence.interactive,
    onSwitchTab,
  );
  const id = browser.guest(tabId);
  const tab = asleep ? undefined : state.tabs.find((t) => t.id === id);
  useEffect(() => {
    if (visible && state.phase === "live" && state.caps.history && id) browser.history(id);
  }, [browser, id, visible, state.phase, state.caps.history, tab?.url, tab?.documentId]);
  useEffect(
    () => browser.onTabSwitch(presence.shown ? id : undefined, onSwitchTab),
    [browser, id, presence.shown, onSwitchTab],
  );
  const [query, setQuery] = useState<string | null>(null);
  useEffect(() => setQuery(null), [id]);
  const { caps } = state;
  const menu: NativeMenuOption[] = [];
  if (id && caps.hardReload)
    menu.push({
      id: "hard-reload",
      label: "Reload without cache",
      onPress: () => {
        browser.send({ t: "reload", tabId: id, hard: true });
      },
    });
  if (caps.print)
    menu.push({
      id: "print",
      label: "Print",
      onPress: () => {
        browser.send({ t: "print" });
      },
    });
  if (caps.find) menu.push({ id: "find", label: "Find in page", onPress: () => setQuery("") });
  if (id && caps.zoom) {
    const factor = tab?.zoom ?? 1;
    for (const [key, label, next] of [
      ["in", "Zoom in", factor + 0.1],
      ["out", "Zoom out", factor - 0.1],
      ["reset", "Actual size", 1],
    ] as const) {
      menu.push({
        id: "zoom-" + key,
        label,
        onPress: () => {
          browser.zoom(id, Math.max(0.25, Math.min(5, next)));
        },
      });
    }
  }
  const exit = useHostedExit(props.hostClient, browser);
  const missing = useHostedMissing(props.hostClient, browser);
  const waiting = exit?.notice ? exit.description : undefined;
  const status = useHostedDownloadNotice(state, caps.downloadChunks ? undefined : tab?.id);
  const download =
    status && state.download?.state === "done"
      ? (state.download.name || "The download") +
        " finished in the cloud browser. This phone didn’t save a copy."
      : status;
  const notice = state.error ?? tab?.loadError?.name ?? waiting;
  const notices =
    query !== null && caps.find ? (
      <View style={styles.search}>
        <TextInput
          accessibilityLabel="Find in page"
          autoFocus
          style={styles.input}
          value={query}
          onChangeText={(text) => {
            setQuery(text);
            browser.send({ t: "find", text, forward: true });
          }}
        />
        <AppText>
          {state.find?.active ?? 0}/{state.find?.matches ?? 0}
        </AppText>
        <Button
          title="Next"
          onPress={() => browser.send({ t: "find", text: query, forward: true })}
        />
        <Button
          title="Done"
          onPress={() => {
            setQuery(null);
            browser.send({ t: "find-stop", action: "clear" });
          }}
        />
      </View>
    ) : notice ? (
      <AppText>{notice}</AppText>
    ) : download && !props.notices ? (
      <AppText numberOfLines={3}>{download}</AppText>
    ) : (
      props.notices
    );
  return (
    <BrowserPage
      {...props}
      session={null}
      sessionId={undefined}
      notices={notices}
      hosted={{ state, tab, menu }}
      nativeContent={
        asleep || missing.erased ? (
          <View style={styles.message}>
            <AppText style={styles.words}>
              {opening && !missing.erased ? "Opening…" : (missing.words ?? "This page has closed.")}
            </AppText>
            {!opening && !missing.erased ? (
              <Button title={missing.words ? "Try again" : "Open page"} onPress={restore} />
            ) : null}
          </View>
        ) : (
          <PageContent
            browser={browser}
            tabId={tabId}
            shown={presence.shown}
            focused={presence.interactive}
            missing={missing.words}
          />
        )
      }
    />
  );
}

export function HostedLaunch({ client, onManage }: { client: HostClient; onManage: () => void }) {
  const browser = useHostedLaunch(client);
  const missing = useHostedMissing(client, browser);
  // A modal stands outside the screens, where a SafeAreaView finds no insets of its own.
  const { top, bottom } = useSafeAreaInsets();
  if (!browser) return null;
  return (
    <Modal visible onRequestClose={() => browser.cancel()}>
      <View style={[styles.fill, { paddingTop: top, paddingBottom: bottom }]}>
        <View style={styles.launch}>
          <LaunchProfileMenu
            client={client}
            browser={browser}
            onManage={() => {
              browser.cancel();
              onManage();
            }}
          />
          <Button title="Cancel" onPress={() => browser.cancel()} />
        </View>
        <NativeFrame
          key={browser.placement.browserId}
          browser={browser}
          shown
          focused
          missing={missing.words}
        />
      </View>
    </Modal>
  );
}

export function HostedMobileWatch({
  person,
  hostClient,
  tabId,
  threadId,
  active,
  onPainted,
  onWords,
}: {
  person: HostedBrowser;
  hostClient: HostClient;
  tabId: string;
  threadId: string;
  active: boolean;
  onPainted: (value: boolean) => void;
  onWords: (value: string | null) => void;
}) {
  const foreground = useAppForeground();
  const shown = active && foreground;
  const { watch, live, painted, picture, phase } = useHostedWatch(
    hostClient,
    person,
    tabId,
    threadId,
    shown,
    onPainted,
  );
  useEffect(
    () =>
      onWords(
        live
          ? null
          : painted
            ? "Earlier picture"
            : phase === "sleeping"
              ? "This tab is asleep."
              : "Connecting…",
      ),
    [live, painted, phase, onWords],
  );
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <NativeFrame browser={watch} tabId={tabId} shown={shown} focused={false} />
      {!live && picture ? (
        <Image source={{ uri: picture.uri }} resizeMode="contain" style={StyleSheet.absoluteFill} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: color.background },
  launch: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space[12],
  },
  watch: { flex: 1, backgroundColor: "transparent" },
  fillText: { flex: 1, paddingHorizontal: space[12] },
  input: { flex: 1, color: color.text },
  search: { flexDirection: "row", alignItems: "center", backgroundColor: color.surface, zIndex: 1 },
  message: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space[24],
    backgroundColor: color.background,
  },
  words: { textAlign: "center" },
});
