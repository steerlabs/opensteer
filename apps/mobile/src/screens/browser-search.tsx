import {
  browserProfileSettingsRows,
  profileRoomRefusal,
  profileHomeChoice,
  type BrowserIdentityChoice,
  type HostClient,
} from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import {
  CommonActions,
  StackActions,
  useNavigation,
  useIsFocused,
  type NavigationAction,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type TextInputInstance,
} from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useOpeningViewport } from "../browser/opening-viewport.js";
import { paramsTabId, tabRoute } from "../browser/surface-route.js";
import { useHostSelector, useNewProfileSignIns } from "@opensteer/client/react";
import { useHereDeviceId } from "../computers/here-device.js";
import { NewProfileForm, CopyResult } from "./new-profile.js";
import { AppText } from "../ui/primitives.js";
import { BrowseWith } from "../omnibox/browse-with.js";
import { OmniboxField } from "../omnibox/omnibox-field.js";
import { GuestComputers, SearchResults } from "../omnibox/search-results.js";
import { searchSections } from "../omnibox/search-sections.js";
import { SearchStartPage } from "../omnibox/search-start-page.js";
import { useOmnibox } from "../omnibox/use-omnibox.js";
import { bottomBarHeight, bottomBarRim } from "../shell/bottom-bar-metrics.js";
import { color, space } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { GlassSurface } from "../ui/glass.js";
import { dockOffset, useKeyboardLift } from "../ui/keyboard-lift.js";
import { deriveComposerBottomInset, useDuoBottomBarInset } from "../ui/native-layout.js";
import { useContentInsets } from "../ui/pane.js";
import { useCenteredContentInsets } from "../ui/screen.js";
import { useConnectionInBar } from "../ui/shell-gate.js";
import { Symbol } from "../ui/symbol.js";
import { useVerticalBar } from "../ui/vertical-bar.js";
import { useAttachedHost } from "./deployment-gate.js";

/** Where search was opened from, which decides where a choice goes. */
export type BrowserSearchRoute = {
  readonly deploymentId: string;
  /** A tab's own address: a site goes there in that tab. */
  readonly address?: { readonly tabId: TabId; readonly url: string };
  /** The new tab browses as Guest, whatever the person browses with. */
  readonly guest?: true;
  /** From the Tabs field: open tabs come before what else is suggested. */
  readonly tabs?: true;
};

export type BrowserSearchScreenProps = StaticScreenProps<BrowserSearchRoute>;

/**
 * Search, wherever a person types an address or a search: a new tab, Tabs, and a page's own
 * address. It is presented over the whole window, so what is under it stays as it was and closing
 * returns there. A new tab exists only once it has somewhere to go.
 */
export function BrowserSearchScreen(props: BrowserSearchScreenProps): ReactNode {
  const hostClient = useAttachedHost(props.route.params.deploymentId);
  const navigation = useNavigation();
  // With no Home to search, the screen under this one says why.
  useEffect(() => {
    if (hostClient === null && navigation.isFocused()) navigation.goBack();
  }, [hostClient, navigation]);
  return hostClient === null ? null : (
    <BrowserSearch {...props.route.params} hostClient={hostClient} />
  );
}

/** The room between the field and the keyboard, and between results and either side. */
const gap = space[12];
const guest: BrowserIdentityChoice = { kind: "guest" };

function BrowserSearch(props: BrowserSearchRoute & { readonly hostClient: HostClient }): ReactNode {
  const { deploymentId, hostClient } = props;
  const address = props.address ?? null;
  const navigation = useNavigation();
  const input = useRef<TextInputInstance>(null);
  // Null until the person types: a page's address stands in the field, and nothing is searched.
  const [typed, setTyped] = useState<string | null>(null);
  const query = typed ?? "";
  const typing = query.trim() !== "";
  // What needs the Home says so itself, once chosen.
  useConnectionInBar(hostClient.connection);

  /**
   * The page or grid under search, and what closes to reach it: the Tabs sheet goes too. Null once
   * search is no longer in front, when nothing it finds may move the screen.
   */
  const under = useCallback(() => {
    if (!navigation.isFocused()) return null;
    const { index, routes } = navigation.getState()!;
    const sheet = routes[index - 1]?.name === "BrowserTabs";
    const closing = sheet ? 2 : 1;
    const { key, params } = routes[index - closing]!;
    return { closing, key, sheet, tabId: paramsTabId(params) };
  }, [navigation]);
  // Over a page, or the Tabs sheet on one, the tab takes that page's place (`oneBrowser`).
  const show = useCallback(
    (tabId: TabId) => {
      const below = under();
      if (below === null) return;
      navigation.dispatch(
        StackActions.replace("WorkspaceBrowser", {
          ...tabRoute(deploymentId, tabId),
          arrival: "card",
          ...(below.sheet ? { selectedFromTabs: true } : {}),
        }),
      );
    },
    [deploymentId, navigation, under],
  );
  const edited = useMemo(
    () =>
      address === null
        ? null
        : {
            tabId: address.tabId,
            // The page goes there itself as search closes, once it can.
            go: (url: string, typed: boolean) => {
              const below = under();
              if (below === null) return;
              // The page may show another tab by now, which stays as it is.
              if (below.tabId === address.tabId)
                navigation.dispatch({
                  ...CommonActions.setParams({ goTo: { typed, url } }),
                  source: below.key,
                });
              navigation.goBack();
            },
          },
    [address, navigation, under],
  );
  const only = useMemo((): BrowserIdentityChoice | null => {
    if (address === null) return props.guest === true ? guest : null;
    const profileId = hostClient.getSnapshot().tabs.get(address.tabId)?.profile?.profileId;
    return profileId === undefined ? guest : { kind: "profile", profileId };
  }, [address, hostClient, props.guest]);
  const window = useWindowDimensions();
  const insets = useContentInsets();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const omnibox = useOmnibox({
    active: useIsFocused() && foreground,
    address: edited,
    deploymentId,
    hostClient,
    onShow: show,
    only,
    query,
    viewport: useOpeningViewport(window, insets),
  });
  const { browsing, cancelWait, dismiss, line, localProfile, openingKey, profiles } = omnibox;
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      // A quick return may batch both changes before the next render.
      if (state !== "active") cancelWait();
      setForeground(state === "active");
    });
    // Android can lose focus without leaving the active state.
    const blur = Platform.OS === "android" ? AppState.addEventListener("blur", cancelWait) : null;
    return () => {
      blur?.remove();
      subscription.remove();
    };
  }, [cancelWait]);
  const edit = (text: string) => {
    dismiss();
    setTyped(text);
  };
  const fill = (text: string) => {
    edit(text);
    input.current?.focus();
  };
  const submit = (text: string) => {
    // Return on an address left as it was goes there again.
    if (typed === null && text === address?.url) {
      if (text !== "") omnibox.go(text, false);
    } else omnibox.submit(text);
  };
  /** A computer's page, or every app, opens once search has closed: Back returns under it. */
  const leaveFor = (action: NavigationAction) => {
    const below = under();
    if (below === null) return;
    navigation.dispatch(StackActions.pop(below.closing));
    navigation.dispatch(action);
  };

  // Beside iPhone Duo's vertical bar the field spans the whole window, under the time and battery;
  // the results keep clear of them.
  const verticalBar = useVerticalBar();
  const list = useCenteredContentInsets({ left: gap, right: gap });
  const row = verticalBar
    ? { left: space[24], right: space[24] }
    : { left: list.paddingLeft + space[4], right: list.paddingRight + space[4] };
  const rest = deriveComposerBottomInset(insets.bottom, useDuoBottomBarInset());
  const lift = useKeyboardLift({ follow: true, settle: rest - gap });
  // The last row scrolls clear of the field, and of the keyboard while it is up.
  const foot = useAnimatedStyle(() => ({
    height:
      rest +
      bottomBarHeight +
      space[24] -
      dockOffset(true, lift.height.value, lift.progress.value, lift.settle),
  }));

  const [creating, setCreating] = useState(false);
  const hereId = useHereDeviceId(deploymentId);
  const snapshot = hostClient.getSnapshot();
  const noRoom = useHostSelector(hostClient, profileRoomRefusal);
  const signIns = useNewProfileSignIns(
    hostClient,
    creating ? browserProfileSettingsRows(snapshot, hereId).filter((row) => !row.missing) : [],
    creating && snapshot.browserSignInCopyAvailable === true,
  );
  if (creating)
    return (
      <ScrollView
        contentContainerStyle={[list, styles.create]}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        style={{ marginTop: insets.top }}
      >
        <NewProfileForm
          hostClient={hostClient}
          homes={profileHomeChoice(snapshot, hereId)}
          noRoom={noRoom}
          signIns={signIns}
          onDone={(id) => {
            setCreating(false);
            if (id) omnibox.pick({ kind: "profile", profileId: id });
          }}
        />
        <Animated.View style={foot} />
      </ScrollView>
    );
  const browseWith =
    browsing &&
    address === null &&
    (profiles.length > 1 || localProfile.create !== null || !noRoom) ? (
      <BrowseWith
        localProfile={localProfile}
        noRoom={signIns.pending ? "Copying sign-ins…" : noRoom}
        onNew={() => {
          dismiss();
          signIns.choose("");
          setCreating(true);
        }}
        onPick={omnibox.pick}
        profiles={profiles}
        selected={omnibox.selected}
      />
    ) : null;
  const sections = searchSections(omnibox.results, {
    suggests: omnibox.suggests,
    tabsFirst: props.tabs === true,
  });
  return (
    <View onTouchStart={cancelWait} style={styles.screen} testID="browser-search">
      <ScrollView
        contentContainerStyle={list}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        style={{ marginTop: insets.top }}
        testID="search-list"
      >
        {signIns.pending ? (
          <AppText role="caption">Copying sign-ins…</AppText>
        ) : signIns.result &&
          omnibox.choice.kind === "profile" &&
          signIns.result.to === omnibox.choice.profileId ? (
          <CopyResult result={signIns.result} />
        ) : null}
        {omnibox.guestComputers !== null ? (
          <GuestComputers
            computers={omnibox.guestComputers}
            onChoose={omnibox.chooseGuestComputer}
            trailing={browseWith}
          />
        ) : typing ? (
          <SearchResults
            choice={omnibox.choice}
            hostClient={hostClient}
            index={omnibox.sources.index}
            onChoose={omnibox.choose}
            onFill={fill}
            openingKey={openingKey}
            query={query}
            sections={sections}
            trailing={browseWith}
          />
        ) : (
          <View style={styles.startPage}>
            <SearchStartPage
              edge={gap + space[4]}
              hostClient={hostClient}
              launches={address === null}
              omnibox={omnibox}
              onAllApps={() => leaveFor(StackActions.push("Apps", { deploymentId }))}
              onComputer={(machineId) =>
                leaveFor(StackActions.push("SettingsDeviceDetail", { deploymentId, machineId }))
              }
              trailing={browseWith}
              width={window.width - list.paddingLeft - list.paddingRight - 2 * space[4]}
            />
          </View>
        )}
        <Animated.View style={foot} />
      </ScrollView>
      <Animated.View
        pointerEvents="box-none"
        style={[styles.foot, { bottom: rest }, row, lift.style]}
      >
        {line === null ? null : (
          <GlassSurface style={styles.line} tint={color.fieldTint}>
            <ActionLine line={line} onDismiss={dismiss} />
          </GlassSurface>
        )}
        <View style={styles.row}>
          <OmniboxField
            accessibilityHint={
              address === null ? "Return opens the first result" : "Goes there in this tab"
            }
            accessibilityLabel={
              address !== null ? "Address" : browsing ? "Search or enter website" : "Search"
            }
            onChangeText={edit}
            // An address is selected as it opens, so the first key replaces it.
            onFocus={() => {
              if (typed === null && address !== null)
                input.current?.setSelection(0, address.url.length);
            }}
            onSubmitEditing={submit}
            placeholder={browsing ? "Search or enter website" : "Search"}
            ref={input}
            value={typed ?? address?.url ?? ""}
          />
          <GlassSurface interactive shape="capsule" style={styles.close} tint={color.fieldTint}>
            <Pressable
              accessibilityLabel="Close search"
              accessibilityRole="button"
              onPress={() => {
                dismiss();
                navigation.goBack();
              }}
              style={styles.closePress}
              testID="search-close"
            >
              <Symbol name="xmark" size={19} tint={color.text} weight="medium" />
            </Pressable>
          </GlassSurface>
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  create: { gap: space[16], paddingTop: space[16] },
  close: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    height: bottomBarHeight,
    width: bottomBarHeight,
  },
  closePress: { alignItems: "center", flex: 1, justifyContent: "center" },
  foot: { gap: space[8], position: "absolute" },
  line: { paddingHorizontal: space[16], paddingVertical: space[10] },
  row: { alignItems: "center", flexDirection: "row", gap: space[8] },
  // Opaque: the page or grid it stands over never reads through its results.
  screen: { backgroundColor: color.background, flex: 1 },
  startPage: { paddingHorizontal: space[4], paddingTop: space[14] },
});
