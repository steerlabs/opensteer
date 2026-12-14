import type { MenuComponentRef, NativeActionEvent } from "@expo/ui/community/menu";
import {
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import {
  Dimensions,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ColorSchemeName,
  type HostInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { color, radius } from "../theme.js";
import { useKeyboardVisible } from "./keyboard.js";
import {
  deriveMenuHorizontalPlacement,
  deriveMenuVerticalPlacement,
  deriveOverlayKeyboardInset,
} from "./menu-placement.js";
import {
  MenuPopup,
  menuItemHeight,
  menuWidth,
  type AnchoredMenuAction,
  type MenuFrame,
} from "./menu-popup.android.js";
import { OverlayPortal, useOverlayBack } from "./overlay-portal.js";

const screenMargin = 12;
const anchorGap = 6;
const inlinePadding = 8;

export interface AndroidAnchoredMenuProps {
  readonly actions: readonly AnchoredMenuAction[];
  readonly children?: ReactNode;
  /** Accepted for `MenuView`'s sake: Android's menus are always drawn in the app's dark theme. */
  readonly colorScheme?: ColorSchemeName;
  readonly onCloseMenu?: () => void;
  readonly onOpenMenu?: () => void;
  readonly onPressAction?: (event: NativeActionEvent) => void;
  /** `show()` opens the menu without a touch: a card's own hold, or a screen reader's action. */
  readonly ref?: Ref<MenuComponentRef>;
  readonly shouldOpenOnLongPress?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
  /** What the menu is about, over its choices. */
  readonly title?: string;
}

/**
 * Where the trigger was when the menu opened, how tall the keyboard was then (0 while down), and
 * the window it was measured in: a menu drawn in the window stands only while all three hold.
 */
interface Anchor extends MenuFrame {
  readonly keyboardHeight: number;
  readonly keyboardScreenY: number | undefined;
  readonly windowHeight: number;
  readonly windowWidth: number;
}

/** A change smaller than this is rounding between two readings of the same keyboard or window. */
const geometryTolerance = 1;

/** The key a choice is found by again, as `onPressAction` names it. */
function actionKey(action: AnchoredMenuAction): string {
  return action.id ?? action.title;
}

/**
 * The submenus drilled into, read from the menu's current choices: as far down `path` as they
 * still go, so a submenu that changed while open shows its current choices, and one that went
 * away leaves the menu at the level above it.
 */
export function resolveMenuPath(
  actions: readonly AnchoredMenuAction[],
  path: readonly string[],
): readonly AnchoredMenuAction[] {
  const resolved: AnchoredMenuAction[] = [];
  let level = actions;
  for (const key of path) {
    const next = level.find(
      (action) =>
        actionKey(action) === key &&
        (action.subactions?.length ?? 0) > 0 &&
        action.displayInline !== true,
    );
    if (next === undefined) break;
    resolved.push(next);
    level = next.subactions ?? [];
  }
  return resolved;
}

/**
 * Android's menu, anchored to a React Native trigger, as a drop-in for `@expo/ui`'s `MenuView`.
 *
 * The trigger is a plain React Native view: no Compose host is mounted for it while the menu is
 * closed. `@expo/ui`'s menu hosted every trigger in a Compose view of its own, which a long list
 * of cards paid for once per card — and which, re-laid out under a scroll view, could draw a card
 * black. Here the Compose menu mounts only while open:
 *
 * - with the keyboard down, as Material's `DropdownMenu`, a popup window of its own over the
 *   trigger, which places itself against the screen's edges and answers Back and an outside tap;
 * - with the keyboard up, in its window's overlay layer (`overlay-portal.tsx`: the app's, or a
 *   sheet's own), because a popup window takes the keyboard's focus and would close it under a
 *   composer's menu. There it is placed clear of the keyboard (`menu-placement.ts`), Back steps
 *   out of it, and it closes once the keyboard or the window it was placed against changes.
 *
 * A choice with `subactions` drills in place, with a back row; a section (`displayInline`) is
 * drawn between rules.
 */
export function AndroidAnchoredMenu(props: AndroidAnchoredMenuProps): ReactNode {
  const triggerRef = useRef<HostInstance>(null);
  const overlayRef = useRef<HostInstance>(null);
  const openRef = useRef(false);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [overlay, setOverlay] = useState<MenuFrame | null>(null);
  // The submenus drilled into, by their choices' keys: read against the current `actions` each
  // render, never kept as the choices they were when opened.
  const [path, setPath] = useState<readonly string[]>([]);
  const keyboardVisible = useKeyboardVisible();
  const windowSize = useWindowDimensions();
  const { onCloseMenu, onOpenMenu } = props;

  const open = useCallback(() => {
    const node = triggerRef.current;
    if (openRef.current || node === null) return;
    openRef.current = true;
    const metrics = Keyboard.isVisible() ? Keyboard.metrics() : undefined;
    const keyboardHeight = metrics?.height ?? 0;
    const keyboardScreenY = metrics?.screenY;
    const { height: windowHeight, width: windowWidth } = Dimensions.get("window");
    node.measureInWindow((x, y, width, height) => {
      if (!openRef.current) return;
      setAnchor({
        x,
        y,
        width,
        height,
        keyboardHeight,
        keyboardScreenY,
        windowHeight,
        windowWidth,
      });
      onOpenMenu?.();
    });
  }, [onOpenMenu]);

  const close = useCallback(() => {
    if (!openRef.current) return;
    openRef.current = false;
    setAnchor(null);
    setOverlay(null);
    setPath([]);
    onCloseMenu?.();
  }, [onCloseMenu]);

  useImperativeHandle(props.ref, () => ({ show: open }), [open]);

  const inline = anchor !== null && anchor.keyboardHeight > 0;
  const resolved = resolveMenuPath(props.actions, path);
  const depth = resolved.length;

  // A submenu that went away while open: the menu stays at the level above it.
  useEffect(() => {
    if (depth < path.length) setPath((current) => current.slice(0, depth));
  }, [depth, path.length]);

  // Drawn in the window at the trigger's place over the keyboard: once the keyboard has gone the
  // trigger has moved, and the menu no longer stands beside it.
  useEffect(() => {
    if (inline && !keyboardVisible) close();
  }, [close, inline, keyboardVisible]);

  // Placed against the window and the keyboard as they were when it opened: a turn of the phone,
  // a split screen resized, or a keyboard that grew (a suggestion strip, another keyboard) moves
  // the trigger or the room around it, so the menu closes rather than standing where it no
  // longer belongs.
  const windowChanged =
    anchor !== null &&
    (Math.abs(windowSize.width - anchor.windowWidth) > geometryTolerance ||
      Math.abs(windowSize.height - anchor.windowHeight) > geometryTolerance);
  useEffect(() => {
    if (inline && windowChanged) close();
  }, [close, inline, windowChanged]);
  const keyboardHeight = inline ? anchor.keyboardHeight : null;
  const keyboardScreenY = inline ? anchor.keyboardScreenY : undefined;
  useEffect(() => {
    if (keyboardHeight === null) return;
    const moved = (event: {
      readonly endCoordinates?: { readonly height?: number; readonly screenY?: number };
    }) => {
      const height = event.endCoordinates?.height;
      const screenY = event.endCoordinates?.screenY;
      const heightChanged =
        height !== undefined && Math.abs(height - keyboardHeight) > geometryTolerance;
      const screenYChanged =
        screenY !== undefined &&
        keyboardScreenY !== undefined &&
        Math.abs(screenY - keyboardScreenY) > geometryTolerance;
      if (heightChanged || screenYChanged) close();
    };
    const subscriptions = [
      Keyboard.addListener("keyboardDidShow", moved),
      Keyboard.addListener("keyboardDidChangeFrame", moved),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [close, keyboardHeight, keyboardScreenY]);

  // The popup window answers Back itself; the in-window menu steps out of a submenu, then closes,
  // ahead of the screen or sheet beneath it.
  const stepBack = useCallback(() => {
    if (openRef.current && depth > 0) setPath((current) => current.slice(0, depth - 1));
    else close();
  }, [close, depth]);
  useOverlayBack(inline, stepBack);

  const parent = resolved[depth - 1] ?? null;
  const level = parent?.subactions ?? props.actions;
  const back = () => setPath((current) => current.slice(0, Math.max(0, depth - 1)));
  const press = (action: AnchoredMenuAction) => {
    if ((action.subactions?.length ?? 0) > 0 && action.displayInline !== true) {
      setPath([...resolved.map(actionKey), actionKey(action)]);
      return;
    }
    close();
    props.onPressAction?.({ nativeEvent: { event: actionKey(action) } });
  };

  const long = props.shouldOpenOnLongPress === true;
  return (
    <>
      <View collapsable={false} ref={triggerRef} style={props.style} testID={props.testID}>
        {/* As `@expo/ui`'s trigger: no click sound, no focus ring, and no node of its own to a
            screen reader. What it holds says what it is, and opens the menu through `show()`. */}
        <Pressable
          accessible={false}
          android_disableSound
          focusable={false}
          onLongPress={long ? open : undefined}
          onPress={long ? undefined : open}
        >
          {props.children}
        </Pressable>
        {anchor === null || inline ? null : (
          <MenuPopup
            actions={level}
            anchor={{ x: 0, y: 0, width: anchor.width, height: anchor.height }}
            onBack={back}
            onClose={close}
            onPress={press}
            parent={parent}
            title={props.title}
          />
        )}
      </View>
      {anchor === null || !inline ? null : (
        <OverlayPortal>
          {/* The menu is a dialog over the window while open: a screen reader stays in it, as in
              Material's own popup, and leaves by its back row, Back, or a tap outside. */}
          <View
            accessibilityViewIsModal
            collapsable={false}
            importantForAccessibility="yes"
            onLayout={() =>
              overlayRef.current?.measureInWindow((x, y, width, height) =>
                setOverlay({ x, y, width, height }),
              )
            }
            ref={overlayRef}
            style={StyleSheet.absoluteFill}
          >
            <Pressable accessible={false} onPress={close} style={StyleSheet.absoluteFill} />
            {overlay === null ? null : (
              <InlineMenu
                actions={level}
                anchor={anchor}
                onBack={back}
                onClose={close}
                onPress={press}
                overlay={overlay}
                parent={parent}
                title={props.title}
              />
            )}
          </View>
        </OverlayPortal>
      )}
    </>
  );
}

/** The menu drawn in the app's window, beside its trigger and clear of the keyboard. */
function InlineMenu(props: {
  readonly actions: readonly AnchoredMenuAction[];
  readonly anchor: Anchor;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly onPress: (action: AnchoredMenuAction) => void;
  readonly overlay: MenuFrame;
  readonly parent: AnchoredMenuAction | null;
  readonly title: string | undefined;
}): ReactNode {
  const safeTop = useContext(SafeAreaInsetsContext)?.top ?? 0;
  const local: MenuFrame = {
    x: props.anchor.x - props.overlay.x,
    y: props.anchor.y - props.overlay.y,
    width: props.anchor.width,
    height: props.anchor.height,
  };
  const horizontal = deriveMenuHorizontalPlacement({
    anchorX: local.x,
    anchorWidth: local.width,
    overlayWidth: props.overlay.width,
    desiredWidth: menuWidth,
    margin: screenMargin,
  });
  const keyboardInset = deriveOverlayKeyboardInset({
    keyboardHeight: props.anchor.keyboardHeight,
    keyboardScreenY: props.anchor.keyboardScreenY,
    overlayHeight: props.overlay.height,
    overlayY: props.overlay.y,
    windowHeight: props.anchor.windowHeight,
  });
  const vertical = deriveMenuVerticalPlacement({
    anchorY: local.y,
    anchorHeight: local.height,
    overlayHeight: props.overlay.height,
    keyboardInset,
    gap: anchorGap,
    margin: screenMargin,
    topMargin: safeTop + screenMargin,
    minHeight: 2 * menuItemHeight + 2 * inlinePadding,
  });
  return (
    <View style={[styles.inline, { left: horizontal.left, width: horizontal.width }, vertical]}>
      {/* The first tap on a choice acts while the keyboard stays up. */}
      <ScrollView
        bounces={false}
        contentContainerStyle={styles.inlineContent}
        keyboardShouldPersistTaps="always"
        showsVerticalScrollIndicator={false}
      >
        <MenuPopup
          actions={props.actions}
          anchor={local}
          inline
          menuWidth={horizontal.width}
          onBack={props.onBack}
          onClose={props.onClose}
          onPress={props.onPress}
          parent={props.parent}
          title={props.title}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  inline: {
    backgroundColor: color.surfaceElevated,
    borderColor: color.lineStrong,
    borderRadius: radius.xs,
    borderWidth: StyleSheet.hairlineWidth,
    // Material's menu elevation, as a shadow the dark ground can still show.
    boxShadow: "0 6px 18px rgba(0, 0, 0, 0.5)",
    overflow: "hidden",
    position: "absolute",
  },
  inlineContent: { paddingVertical: inlinePadding },
});
