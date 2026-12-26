import { useIsFocused } from "@react-navigation/native";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  type Ref,
} from "react";
import {
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
  type ScrollViewProps,
} from "react-native";
import {
  KeyboardChatScrollView,
  useKeyboardContext,
  type KeyboardChatScrollViewProps,
  useKeyboardHandler,
  type NativeEvent,
} from "react-native-keyboard-controller";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";
import { bottomBarHeight, useBottomBar } from "../shell/bottom-bar.js";
import { useTabDockReserve } from "../shell/tab-dock-room.js";
import { color, space } from "../theme.js";
import { FieldTapAway } from "../ui/field-tap-away.js";
import { dockOffset } from "../ui/keyboard-lift.js";
import { focusedNativeField } from "../ui/native-field-focus.js";
import { ComposerCameraLayer } from "./composer-camera.js";

export { dockOffset };

// The controller still derives its ref from the pre-0.88 ScrollView class type.
const KeyboardDockScrollView = KeyboardChatScrollView as ComponentType<
  KeyboardChatScrollViewProps & { readonly ref?: Ref<ScrollViewInstance> }
>;

/** The resting bar and the air above it, until the dock has measured itself. */
const firstGuess = 56;

interface DockLayout {
  readonly tabDock: boolean;
  readonly height: SharedValue<number>;
  readonly progress: SharedValue<number>;
  readonly raised: SharedValue<boolean>;
  /** A screen over this one has the keyboard, so nothing under the dock follows it. */
  readonly away: SharedValue<boolean>;
  /** False where a parent already keeps the pane clear of the keyboard. */
  readonly follow: boolean;
  /** The bottom inset the dock gives up while the keyboard covers it. */
  readonly settle: number;
}

const DockLayoutContext = createContext<DockLayout | null>(null);

export function useComposerTabDock(): boolean {
  return use(DockLayoutContext)?.tabDock ?? false;
}

export interface ComposerMenu {
  readonly held: boolean;
  readonly hold: () => void;
  readonly settle: () => void;
}

/**
 * A native menu can take focus from the editor. Keep its anchor in the open row
 * until it closes. SwiftUI can dismiss without a close event, so the next touch
 * in the scrolling content, refocus of the field or leaving the pane releases it too.
 */
export function useComposerMenu(active: boolean): ComposerMenu {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!active) setHeld(false);
  }, [active]);
  return useMemo(
    () => ({
      held,
      hold: () => setHeld(true),
      settle: () => setHeld(false),
    }),
    [held],
  );
}

/** Only the bottom controls share space with the switch. Cards and notices above keep the full column. */
export function ComposerDockRow({ children }: { readonly children: ReactNode }): ReactNode {
  const active = useComposerTabDock();
  const reserve = useTabDockReserve(active);
  return (
    <Animated.View
      style={[styles.row, active && styles.sharedRow, reserve]}
      testID="composer-dock-row"
    >
      {children}
    </Animated.View>
  );
}

/**
 * A pane whose scrolling content runs to its bottom edge, with the composer
 * and everything docked into it floating over the foot of that content.
 *
 * The scrolling content is handed `clearance`: how much of the pane's foot the
 * dock covers, so its last line can scroll clear of the glass while the lines
 * before it pass under it. The dock keeps clear of the home indicator, the
 * navigation bar and whatever the surface reserved at the bottom.
 *
 * The keyboard moves the dock and nothing else lays out again: the dock rides
 * the keyboard's own frames on the UI thread, swipe-to-dismiss included, and
 * content scrolled in a `DockScrollView` gains the same room as an inset. The
 * pane must reach the window's bottom edge, as every screen that docks does.
 *
 * `avoidKeyboard` is false where a parent already keeps this pane clear of
 * the keyboard: following it here too would lift the dock twice.
 *
 * A tap on the content that nothing in it takes lowers the keyboard, on
 * every platform (`FieldTapAway`); a tap in the dock never does.
 *
 * On the new task and in standalone threads, ComposerDockRow keeps room for
 * the switch and takes it back when the switch hides. The row stands on
 * the ground rather than over the content: what scrolls fades out just above
 * the row and the whole width under it, the dock's column included, is the
 * ground, so no line of the list is ever read beside, between or through the
 * bar and the dock.
 */
export function ComposerDockLayout(props: {
  readonly avoidKeyboard: boolean;
  readonly children: (clearance: number) => ReactNode;
  /** The notices, requests, queued words and composer standing over the content. */
  readonly dock: ReactNode;
  /** Whether the bottom row shares its space with the tab dock. */
  readonly tabDock?: boolean;
}): ReactNode {
  const bar = useBottomBar();
  const [height, setHeight] = useState(firstGuess);
  const measure = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.height;
    setHeight((current) => (current === next ? current : next));
  }, []);
  const { bottom } = bar;
  const clearance = height + bottom;
  const layout = useDockLayout(props.avoidKeyboard, bottom - space[8], props.tabDock === true);
  return (
    <DockLayoutContext value={layout}>
      <ComposerCameraLayer
        // It rides the keyboard with the bar it grows out of.
        place={(panel) => (
          <OverDock>
            <View pointerEvents="box-none" style={[styles.fill, bar.column]}>
              {panel}
            </View>
          </OverDock>
        )}
        tabDock={props.tabDock === true}
      >
        {/* A tap on the content, not the dock, lets the composer go. */}
        <FieldTapAway>{props.children(clearance)}</FieldTapAway>
        <OverDock>
          {/* Grow upwards in one layout. Animating this origin lets a newly inserted
              button travel through the input's hit area. OverDock owns keyboard motion. */}
          <View pointerEvents="box-none" style={styles.dock}>
            {props.tabDock === true ? (
              <>
                <View
                  pointerEvents="none"
                  style={[styles.fade, dockFadeStyle]}
                  testID="composer-dock-fade"
                />
                {/* The opaque area between controls also covers scrolling buttons. */}
                <View
                  pointerEvents="box-only"
                  style={styles.ground}
                  testID="composer-dock-ground"
                />
              </>
            ) : (
              <View pointerEvents="none" style={[styles.scrim, dockScrimStyle]} />
            )}
            <View
              pointerEvents="box-none"
              style={[
                bar.column,
                { paddingBottom: bottom, paddingLeft: bar.left, paddingRight: bar.right },
              ]}
              testID="composer-dock"
            >
              <View
                onLayout={measure}
                pointerEvents="box-none"
                style={styles.stack}
                testID="composer-dock-stack"
              >
                {props.dock}
              </View>
            </View>
          </View>
        </OverDock>
      </ComposerCameraLayer>
    </DockLayoutContext>
  );
}

/**
 * The controller's start event gives the destination on iOS. Only the movement events give
 * the frames between here and there. One subscription keeps the dock and the stage together,
 * including interactive drags. A keyboard opened by a screen above this one belongs to it,
 * even if navigation gives this screen focus again before the keyboard has finished closing.
 */
function useDockLayout(follow: boolean, settle: number, tabDock: boolean): DockLayout {
  const focused = useIsFocused();
  const height = useSharedValue(0);
  const progress = useSharedValue(0);
  const raised = useSharedValue(false);
  const active = useSharedValue(focused);
  const away = useSharedValue(!focused);
  const { height: keyboardHeight, progress: keyboardProgress } = useKeyboardContext().reanimated;
  const frame = (event: NativeEvent) => {
    "worklet";
    height.value = -event.height;
    progress.value = event.progress;
  };
  const move = (event: NativeEvent) => {
    "worklet";
    if (active.value && (raised.value || height.value !== 0)) frame(event);
  };
  useKeyboardHandler(
    {
      onStart(event) {
        "worklet";
        if (active.value) {
          raised.value = event.height > 0;
          if (event.height > 0) away.value = false;
        }
      },
      onInteractive: move,
      onMove: move,
      onEnd(event) {
        "worklet";
        // Focus may have arrived after onStart. Always settle the active screen.
        if (!active.value && event.height > 0) return;
        frame(event);
        raised.value = event.height > 0;
        away.value = !active.value;
      },
    },
    [],
  );
  const hasBlurred = useRef(false);
  useLayoutEffect(() => {
    // Subscribe first, then sample on the UI thread. A hide can finish while JS is
    // mounting a result and still reporting the Search keyboard's full height.
    if (!focused) hasBlurred.current = true;
    const restore = !hasBlurred.current || focusedNativeField() !== null;
    scheduleOnUI(() => {
      "worklet";
      active.value = focused;
      // Keep the outgoing dock still during the fade. On return only restore a
      // native editor, never the Search field that is leaving over this screen.
      if (!focused) {
        // The person's own keyboard still leaves this screen, with what it lifted.
        if (height.value === 0) away.value = true;
        return;
      }
      if (restore || keyboardHeight.value === 0) away.value = false;
      height.value = restore ? keyboardHeight.value : 0;
      progress.value = restore ? keyboardProgress.value : 0;
      raised.value = height.value !== 0;
    });
  }, [active, away, focused, height, keyboardHeight, keyboardProgress, progress, raised]);
  return useMemo(
    () => ({ follow, settle, tabDock, height, progress, raised, away }),
    [follow, settle, tabDock, height, progress, raised, away],
  );
}

export function useDockKeyboard(): DockLayout {
  const layout = use(DockLayoutContext);
  if (!layout) throw new Error("A docked view needs a ComposerDockLayout");
  return layout;
}

/**
 * A layer over the whole pane that moves with the dock as the keyboard comes
 * and goes, for what floats just above the dock, such as a jump-to-latest pill.
 */
export function OverDock(props: { readonly children: ReactNode }): ReactNode {
  const { follow, height, progress, settle } = useDockKeyboard();
  const lift = useAnimatedStyle(() => ({
    transform: [{ translateY: dockOffset(follow, height.value, progress.value, settle) }],
  }));
  return (
    <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, lift]}>
      {props.children}
    </Animated.View>
  );
}

/**
 * The scroll view for content under the dock. While the keyboard is up it adds
 * the keyboard's height as an inset and lifts the content with the dock, in the
 * same frames. FlatList takes it through `renderScrollComponent`.
 */
export function DockScrollView(
  props: ScrollViewProps & {
    readonly inverted?: boolean;
    /** The insets, keyboard included, for code that scrolls to the end itself. */
    readonly onContentInsetChange?: (insets: {
      readonly bottom: number;
      readonly top: number;
    }) => void;
    readonly ref?: Ref<ScrollViewInstance>;
    /** Whether the content rises with the keyboard (the default) or stays where it is. */
    readonly keyboardLiftBehavior?: KeyboardChatScrollViewProps["keyboardLiftBehavior"] | undefined;
  },
): ReactNode {
  const layout = use(DockLayoutContext);
  if (!layout?.follow) {
    const {
      inverted: _inverted,
      keyboardLiftBehavior: _lift,
      onContentInsetChange: _onInset,
      ...rest
    } = props;
    return <ScrollView {...rest} />;
  }
  const { keyboardLiftBehavior, ...rest } = props;
  return (
    <KeyboardDockScrollView
      {...rest}
      {...(keyboardLiftBehavior === undefined ? {} : { keyboardLiftBehavior })}
      freeze={layout.away}
      offset={layout.settle}
    />
  );
}

const dockScrimStyle = {
  backgroundImage: `linear-gradient(to bottom, rgba(8, 8, 8, 0) 0%, rgba(8, 8, 8, 0.88) 28%, ${color.background} 62%, ${color.background} 100%)`,
};

/** How far above the row what scrolls fades into the ground, past the row's own air. */
const rootFade = space[16];

/** Clear above, the ground by the time it reaches the row's air. */
const dockFadeStyle = {
  backgroundImage: `linear-gradient(to bottom, rgba(8, 8, 8, 0) 0%, ${color.background} 100%)`,
};

const styles = StyleSheet.create({
  dock: { alignItems: "center", bottom: 0, left: 0, position: "absolute", right: 0 },
  fade: { height: rootFade, left: 0, position: "absolute", right: 0, top: -rootFade },
  fill: { flex: 1 },
  ground: {
    backgroundColor: color.background,
    bottom: 0,
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  scrim: { bottom: 0, left: 0, position: "absolute", right: 0, top: -space[12] },
  row: { gap: space[8] },
  sharedRow: { minHeight: bottomBarHeight },
  stack: { gap: space[8], paddingTop: space[8] },
});
