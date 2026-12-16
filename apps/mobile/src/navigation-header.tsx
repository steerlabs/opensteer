import { attentionCount, type HostSnapshot } from "@opensteer/client/host";
import { useNavigation, useNavigationState, useRoute } from "@react-navigation/native";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View, type HostInstance } from "react-native";
import { isTopLevel, topLevelScreenOptions, type StackView } from "./top-level.js";
import {
  sidebarDockedRef,
  sidebarRef,
  useSidebarControl,
  useSidebarDocked,
} from "./sidebar/sidebar-context.js";
import { color, headerFontScaleLimit, space, touchTarget } from "./theme.js";
import { useHostValue, useSelectedHostClient } from "./ui/mobile-client-context.js";
import { AppText } from "./ui/primitives.js";
import { Symbol } from "./ui/symbol.js";
import { attentionPhrase } from "./ui/attention-phrase.js";
import { useVoiceAction } from "./voice/use-voice-action.js";
import { nativeHeaderItem, type HeaderActionSpec } from "./ui/header-item.js";

/**
 * The controls a screen puts in its navigation bar.
 *
 * They live apart from the route table so a screen can set its own bar
 * without importing the table that imports it.
 */

/**
 * What every screen in the stack starts from. The bar has one ground,
 * `headerStyle`. At rest against the scroll edge iOS draws the same bar unless
 * a large style gives it another ground, which would also land under a
 * conversation's transparent bar, glass or blur, and hide what scrolls under
 * it. Where the status bar sits in iPhone Duo's vertical bar, that ground
 * starts below the top of the screen and leaves a strip of conversation
 * showing above it.
 */
export const stackScreenOptions: NativeStackNavigationOptions = {
  contentStyle: { backgroundColor: color.background },
  headerBackButtonDisplayMode: "minimal",
  headerLargeTitleStyle: { color: color.text, fontWeight: "700" },
  headerShadowVisible: false,
  headerStyle: { backgroundColor: color.background },
  headerTintColor: color.ember,
  headerTitleStyle: { color: color.text, fontSize: 17, fontWeight: "600" },
  statusBarStyle: "light",
};

/**
 * A header's own actions. iOS receives native bar button descriptions so UIKit
 * owns their appearance and accessibility; Android receives the equivalent
 * React header controls from the stable slots.
 */
export function headerActions(props: {
  readonly left?: HeaderActionSpec;
  readonly right?: HeaderActionSpec;
}): NativeStackNavigationOptions {
  const left = props.left === undefined ? null : <HeaderAction {...props.left} leading />;
  const right = props.right === undefined ? null : <HeaderAction {...props.right} />;
  return {
    ...(left === null
      ? {}
      : {
          headerLeft: () => left,
          unstable_headerLeftItems: () => [nativeHeaderItem(props.left!)],
        }),
    ...(right === null
      ? {}
      : {
          headerRight: () => right,
          unstable_headerRightItems: () => [nativeHeaderItem(props.right!)],
        }),
  };
}

const selectAttention = (snapshot: HostSnapshot): number =>
  snapshot.pendingRequestCount ?? attentionCount(snapshot.waitingRequests);

/** Whether this screen is a root in charge: the Menu leads its bar and its edge swipe opens the sidebar. */
function useIsTopLevel(): boolean {
  const { key } = useRoute();
  return useNavigationState((state) => isTopLevel(state, key));
}

/**
 * The leading Menu options for a top-level screen. Used both from static
 * `rootScreenOptions` (so the Menu is present on the route's very first frame,
 * before any effect runs) and from `InstallMenu` (which updates the attention
 * screen reader's count and docked state live). It carries no badge: what asks is the first thing
 * Tasks lists, and the dock marks it from Tabs.
 */
export function menuHeaderOptions(options: {
  readonly attention: number;
  readonly docked: boolean;
  readonly onOpen: (trigger?: HostInstance | null) => void;
  readonly voice?: HeaderActionSpec | null;
}): NativeStackNavigationOptions {
  const menu: HeaderActionSpec = {
    accessibilityHint: menuHint,
    accessibilityLabel: menuLabel(options.attention),
    icon: "line.3.horizontal",
    label: "Menu",
    onPress: () => options.onOpen(),
  };
  const voice = options.voice;
  const leading = options.docked ? null : <MenuHeaderButton {...menu} onOpen={options.onOpen} />;
  return {
    headerBackVisible: false,
    headerLeft: () =>
      voice ? (
        <View style={styles.leading}>
          {leading}
          <TalkButton onPress={voice.onPress} />
        </View>
      ) : (
        leading
      ),
    unstable_headerLeftItems: () => [
      ...(options.docked ? [] : [nativeHeaderItem(menu)]),
      ...(voice ? [nativeHeaderItem(voice)] : []),
    ],
  };
}

/**
 * Recomputed as the stack changes, so a root's transition and Menu are in force
 * on its first frame rather than waiting on a post-mount effect. Menu leads a
 * root's bar and native Back leads a drill-in. The voice button sits beside
 * either when this Home supports calls. A presented flow and screens
 * outside a Home (such as Your Opensteers) keep their own leading action.
 */
export function rootScreenOptions({
  navigation,
  route,
}: {
  readonly navigation: { readonly getState: () => StackView };
  readonly route: { readonly key: string };
}): NativeStackNavigationOptions {
  return isTopLevel(navigation.getState(), route.key)
    ? {
        ...stackScreenOptions,
        ...topLevelScreenOptions,
        ...menuHeaderOptions({
          attention: 0,
          docked: sidebarDockedRef.current,
          onOpen: (trigger) => sidebarRef.current?.open(trigger),
        }),
      }
    : stackScreenOptions;
}

/** Keep the native Menu or Back while offering a call wherever the current Home has a bar. */
export function TopLevelMenu(): ReactNode {
  const onHome = useNavigationState((state) => state.routes[0]?.name === "Home");
  const root = useIsTopLevel();
  if (!onHome) return null;
  return root ? <InstallMenu /> : <DrillVoice />;
}

function TalkButton({ onPress }: { readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityLabel="Talk to Opensteer"
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.talk, pressed && { opacity: 0.6 }]}
    >
      <Symbol name="waveform" size={20} tint={color.text} />
    </Pressable>
  );
}

function DrillVoice(): null {
  const navigation = useNavigation();
  const voice = useVoiceAction();
  useLayoutEffect(() => {
    if (!voice) return undefined;
    navigation.setOptions({
      headerBackVisible: true,
      headerLeft: () => <TalkButton onPress={voice.onPress} />,
      unstable_headerLeftItems: () => [nativeHeaderItem(voice)],
    });
    return () =>
      navigation.setOptions({
        headerLeft: () => null,
        unstable_headerLeftItems: () => [],
      });
  }, [navigation, voice]);
  return null;
}

function InstallMenu(): null {
  const navigation = useNavigation();
  const sidebar = useSidebarControl();
  const docked = useSidebarDocked();
  const attention = useMenuAttention();
  const voice = useVoiceAction();
  useLayoutEffect(() => {
    if (sidebar === null) return;
    // Docked, the sidebar is in view with its marks on its rows: there is
    // nothing to open, and a top-level screen has no Back.
    navigation.setOptions(menuHeaderOptions({ attention, docked, onOpen: sidebar.open, voice }));
  }, [attention, docked, navigation, sidebar, voice]);
  return null;
}

const menuHint = "Shows your tasks, Tabs and connected agents";

/**
 * A trailing Search in a root's bar, for finding any task. iOS draws UIKit's own bar item;
 * Android draws Material's icon button, as the Menu beside it is.
 */
export function searchHeaderOptions(onPress: () => void): NativeStackNavigationOptions {
  const search: HeaderActionSpec = {
    accessibilityHint: "Finds any task, open or done",
    accessibilityLabel: "Search tasks",
    icon: "magnifyingglass",
    label: "Search",
    onPress,
  };
  return {
    headerRight: () => <SearchHeaderButton onPress={onPress} />,
    unstable_headerRightItems: () => [nativeHeaderItem(search)],
  };
}

function SearchHeaderButton(props: { readonly onPress: () => void }): ReactNode {
  return (
    <Pressable
      accessibilityHint="Finds any task, open or done"
      accessibilityLabel="Search tasks"
      accessibilityRole="button"
      onPress={props.onPress}
      style={[styles.menu, styles.search]}
    >
      <Symbol name="magnifyingglass" size={22} tint={color.text} />
    </Pressable>
  );
}

/**
 * How many questions wait on the reader: said in the Menu's name for a screen reader, and marked
 * on the dock's Home while Tabs is in front.
 */
export function useMenuAttention(): number {
  return useHostValue(useSelectedHostClient(), selectAttention, 0);
}

/** The Menu's name for a screen reader, with how many questions wait. */
function menuLabel(attention: number): string {
  return attention === 0 ? "Menu" : `Menu, ${attentionPhrase(attention)}`;
}

function MenuHeaderButton(
  props: HeaderActionSpec & { readonly onOpen: (trigger: HostInstance | null) => void },
): ReactNode {
  const button = useRef<HostInstance>(null);
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      onPress={() => props.onOpen(button.current)}
      ref={button}
      style={styles.menu}
    >
      <Symbol name="line.3.horizontal" size={22} tint={color.text} />
    </Pressable>
  );
}

function HeaderAction(props: HeaderActionSpec & { readonly leading?: boolean }): ReactNode {
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      disabled={props.disabled}
      hitSlop={space[8]}
      onPress={props.onPress}
      style={[styles.headerAction, props.leading === true && styles.leadingAction]}
    >
      {/* The native header is a fixed height and its side slots a fixed width,
          so its labels are the one place text stops growing before the control
          it sits in would clip it. */}
      <AppText
        maxFontSizeMultiplier={headerFontScaleLimit}
        numberOfLines={1}
        role="bodyMedium"
        tone={props.disabled === true ? "muted" : "ember"}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  leading: { flexDirection: "row", alignItems: "center" },
  talk: { alignItems: "center", height: 48, justifyContent: "center", width: 48 },
  headerAction: { justifyContent: "center", minHeight: touchTarget },
  // Android's header sets a leading action's words straight against the title: a gap keeps a
  // "Settings" from running into a title such as "Choose where to open Opensteer".
  leadingAction: { marginRight: Platform.OS === "android" ? space[16] : 0 },
  // Material's own icon button: a 48-point target around a 24-point glyph.
  menu: {
    alignItems: "center",
    height: 48,
    justifyContent: "center",
    marginLeft: Platform.OS === "android" ? -space[12] : 0,
    width: 48,
  },
  search: { marginLeft: 0, marginRight: Platform.OS === "android" ? -space[12] : 0 },
});
