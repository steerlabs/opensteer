import { attentionCount, type HostSnapshot } from "@opensteer/client/host";
import { useNavigation, useNavigationState, useRoute } from "@react-navigation/native";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type HostInstance } from "react-native";
import { presentedFrom } from "./navigation-presentations.js";
import {
  isTopLevel,
  showsSidebarMenu,
  topLevelScreenOptions,
  type StackView,
} from "./top-level.js";
import {
  sidebarDockedRef,
  sidebarRef,
  useSidebarControl,
  useSidebarDocked,
} from "./sidebar/sidebar-context.js";
import { color, headerFontScaleLimit, radius, space, touchTarget } from "./theme.js";
import { useHostValue, useSelectedHostClient } from "./ui/mobile-client-context.js";
import { AppText } from "./ui/primitives.js";
import { Symbol } from "./ui/symbol.js";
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
  const left = props.left === undefined ? null : <HeaderAction {...props.left} />;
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

/** Whether this screen is top-level: the Menu leads its bar and its edge swipe opens the sidebar. */
export function useIsTopLevel(): boolean {
  const { key } = useRoute();
  return useNavigationState((state) => isTopLevel(state, key));
}

/**
 * How many buttons lead this screen's bar: Back below the top level, and the
 * Menu inside a Home while the sidebar is a drawer, as `rootScreenOptions` and
 * `InstallMenu` put them there.
 */
export function useBarLeadingItems(): number {
  const { key } = useRoute();
  const docked = useSidebarDocked();
  return useNavigationState((state) => {
    const index = state.routes.findIndex((route) => route.key === key);
    const back = index > 0 && !isTopLevel(state, key);
    const menu = !docked && showsSidebarMenu(state, key);
    return (back ? 1 : 0) + (menu ? 1 : 0);
  });
}

export function useIsPresented(): boolean {
  const { key } = useRoute();
  return useNavigationState((state) => {
    const from = presentedFrom(state);
    return from >= 0 && state.routes.findIndex((route) => route.key === key) >= from;
  });
}

/**
 * The leading Menu options for a screen inside a Home. Used both from static
 * `rootScreenOptions` (so the Menu is present on the route's very first frame,
 * before any effect runs) and from `InstallMenu` (which updates the attention
 * badge and docked state live).
 */
export function menuHeaderOptions(options: {
  readonly attention: number;
  readonly docked: boolean;
  readonly onOpen: (trigger?: HostInstance | null) => void;
  readonly topLevel: boolean;
}): NativeStackNavigationOptions {
  if (options.docked) {
    return {
      headerBackVisible: !options.topLevel,
      headerLeft: () => null,
      unstable_headerLeftItems: () => [],
    };
  }
  const menu: HeaderActionSpec = {
    accessibilityHint: menuHint,
    accessibilityLabel: menuLabel(options.attention),
    ...(options.attention === 0 ? {} : { badge: attentionBadge(options.attention) }),
    icon: "line.3.horizontal",
    label: "Menu",
    onPress: () => options.onOpen(),
  };
  return {
    headerBackVisible: !options.topLevel,
    headerLeft: () => <MenuHeaderButton {...menu} onOpen={options.onOpen} />,
    unstable_headerLeftItems: () => [nativeHeaderItem(menu)],
  };
}

/**
 * Recomputed as the stack changes, so a top-level screen's transition and Menu
 * are in force on its first frame rather than waiting on a post-mount effect.
 * A page below the top level keeps the native Back, with the Menu beside it
 * inside a Home; a presented flow and screens outside a Home (such as Your
 * Opensteers) keep their own leading action.
 */
export function rootScreenOptions({
  navigation,
  route,
}: {
  readonly navigation: { readonly getState: () => StackView };
  readonly route: { readonly key: string };
}): NativeStackNavigationOptions {
  const state = navigation.getState();
  const topLevel = isTopLevel(state, route.key);
  const options = topLevel
    ? { ...stackScreenOptions, ...topLevelScreenOptions }
    : stackScreenOptions;
  return showsSidebarMenu(state, route.key)
    ? {
        ...options,
        ...menuHeaderOptions({
          attention: 0,
          docked: sidebarDockedRef.current,
          onOpen: (trigger) => sidebarRef.current?.open(trigger),
          topLevel,
        }),
      }
    : options;
}

/** Menu stays beside Back on screens inside a Home; the Home list and presented flows keep their own controls. */
export function TopLevelMenu(): ReactNode {
  const { key } = useRoute();
  const hasMenu = useNavigationState((state) => showsSidebarMenu(state, key));
  return hasMenu ? <InstallMenu /> : null;
}

function InstallMenu(): null {
  const navigation = useNavigation();
  const topLevel = useIsTopLevel();
  const sidebar = useSidebarControl();
  const docked = useSidebarDocked();
  const attention = useMenuAttention();
  useLayoutEffect(() => {
    if (sidebar === null) return;
    // Docked, the sidebar is in view with its marks on its rows: there is
    // nothing to open, and a top-level screen has no Back.
    navigation.setOptions(menuHeaderOptions({ attention, docked, onOpen: sidebar.open, topLevel }));
  }, [attention, docked, navigation, sidebar, topLevel]);
  return null;
}

export const menuHint = "Shows your tasks, Tabs, connected agents and this Home";

/**
 * The questions waiting on the reader, which the Menu carries in the amber the
 * sidebar marks each of their tasks with: a question asked in another task is
 * otherwise invisible until the sidebar happens to be opened.
 */
export function useMenuAttention(): number {
  return useHostValue(useSelectedHostClient(), selectAttention, 0);
}

/** The Menu's name for a screen reader, saying what its badge says. */
export function menuLabel(attention: number): string {
  return attention === 0 ? "Menu" : `Menu, ${attentionPhrase(attention)}`;
}

/** The count in words, for a screen reader: what the badge says by its number. */
function attentionPhrase(count: number): string {
  return count === 1 ? "1 question needs you" : `${count} questions need you`;
}

/** The count as the badge draws it: past two digits the exact number stops helping. */
export function attentionBadge(count: number): string {
  return count > 99 ? "99+" : String(count);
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
      {props.badge === undefined ? null : (
        <View style={styles.menuBadge}>
          <Text allowFontScaling={false} style={styles.menuBadgeText}>
            {props.badge}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

function HeaderAction(props: HeaderActionSpec): ReactNode {
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      disabled={props.disabled}
      hitSlop={space[8]}
      onPress={props.onPress}
      style={styles.headerAction}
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
  headerAction: { justifyContent: "center", minHeight: touchTarget },
  // Material's own icon button: a 48-point target around a 24-point glyph.
  menu: {
    alignItems: "center",
    height: 48,
    justifyContent: "center",
    marginLeft: Platform.OS === "android" ? -space[12] : 0,
    width: 48,
  },
  // Material's small badge, over the glyph's trailing corner.
  menuBadge: {
    alignItems: "center",
    backgroundColor: color.amber,
    borderRadius: radius.full,
    height: 16,
    justifyContent: "center",
    minWidth: 16,
    paddingHorizontal: space[4],
    position: "absolute",
    right: space[4],
    top: space[6],
  },
  menuBadgeText: { color: color.inkOnAmber, fontSize: 11, fontWeight: "700" },
});
