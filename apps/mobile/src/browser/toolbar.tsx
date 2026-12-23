import {
  createContext,
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import {
  I18nManager,
  Pressable,
  StyleSheet,
  View,
  type HostInstance,
  type PressableProps,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { bottomToolbarHeight, bottomBarRim, tabDockInset } from "../shell/bottom-bar-metrics.js";
import { color, headerFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { NativeMenu, type NativeMenuSection } from "../thread/composer-menu.js";
import { GlassSurface } from "../ui/glass.js";
import { physicalSide } from "../ui/physical-edges.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import {
  capsuleFrame,
  collapseGeometry,
  miniLabelScale,
  phaseProgress,
  type CapsuleTarget,
} from "./bar-collapse.js";
import { countFace } from "./toolbar-model.js";

export { toolbarRoom } from "./toolbar-model.js";

/**
 * A bar floating over a page on this phone, shrunk by `progress` (0 to 1) as the page is read:
 * the round controls slide and fade away and the capsule's single animated glass plate draws in
 * to a compact pill centered on the page column, while full and mini site labels cross-fade as
 * shared elements on the UI thread.
 */
export interface ToolbarShrink {
  readonly edge: "bottom" | "top";
  readonly progress: SharedValue<number>;
  readonly target: SharedValue<CapsuleTarget>;
  readonly reduceMotion: boolean;
  /** The bar, which the capsule slot and side buttons measure themselves against. */
  readonly bar: RefObject<HostInstance | null>;
  readonly onSlot: (slot: {
    readonly width: number;
    readonly x: number;
    readonly y: number;
  }) => void;
  readonly onLabel: (cx: number) => void;
  readonly onMiniLabel: (width: number) => void;
}

const ToolbarShrinkContext = createContext<ToolbarShrink | null>(null);
export const ToolbarShrinkProvider = ToolbarShrinkContext.Provider;
export function useToolbarShrink(): ToolbarShrink | null {
  return useContext(ToolbarShrinkContext);
}

/** A control in a group or capsule stands on that glass rather than its own. */
const ToolbarGroupContext = createContext(false);
const CapsuleSlotRefContext = createContext<RefObject<HostInstance | null> | null>(null);

/**
 * The one bar a page, Mac app or phone is used through, as Safari's and
 * Chrome's are: separate glass controls in one row, the widest of them the
 * place's own capsule. What is about the place is in that capsule; what is about
 * the app stands outside it. On a phone it sits under the page, where a thumb
 * reaches it; where the page has a regular width it sits over it, as Safari's
 * does on iPad.
 *
 * Top bars rely on `TopBandRow` for their vertical gaps so they sit flush inside
 * iPhone Duo's 82pt top band; bottom bars align their capsule centerline to
 * `bottomBarHeight` (matching `TabDock`, `PageRail` and Home's composer).
 */
export function Toolbar(props: {
  readonly children: ReactNode;
  readonly edge: "bottom" | "top";
  readonly testID?: string;
}): ReactNode {
  return (
    // Never flattened: gaining a testID must not re-parent a focused field inside the bar.
    <View
      collapsable={false}
      style={[styles.bar, props.edge === "top" ? styles.top : styles.bottom]}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

/**
 * One glass capsule holding round controls that belong together: a page's Back
 * and Forward, or the way out and Tabs. Each child drops its own glass and
 * renders a bare 44×44 slot. In a bar it is as tall as the bar's other
 * controls; upright on iPhone Duo's rail it is `TabDock`'s own capsule.
 */
export function ToolbarGroup(props: {
  readonly accessibilityLabel: string;
  readonly axis: "horizontal" | "vertical";
  readonly children: ReactNode;
}): ReactNode {
  const shrink = useToolbarShrink();
  const group = (
    <GlassSurface
      interactive
      shape="capsule"
      style={props.axis === "vertical" ? styles.railGroup : null}
      tint={color.floatTint}
    >
      <View
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole="toolbar"
        style={props.axis === "vertical" ? null : styles.row}
      >
        <ToolbarGroupContext value>{props.children}</ToolbarGroupContext>
      </View>
    </GlassSurface>
  );
  return shrink === null ? group : <ShrinkingRound shrink={shrink}>{group}</ShrinkingRound>;
}

/**
 * One round glass control in a toolbar: a symbol, a count drawn as a
 * browser's tab button draws how many tabs are open, or a face of its own.
 */
export const ToolbarButton = memo(function ToolbarButton(
  props: {
    readonly accessibilityHint?: string;
    /** A count drawn over the control's corner; the label must say it too. */
    readonly badge?: string;
    /** A count drawn as the control's face, which its label says after `label` ("Tabs, 3"). */
    readonly count?: number;
    readonly disabled?: boolean;
    /** What the control shows, where a symbol does not say enough. */
    readonly face?: ReactNode;
    readonly label: string;
    readonly onLongPress?: (() => void) | undefined;
    readonly onPress: () => void;
    readonly ref?: Ref<HostInstance>;
    readonly selected?: boolean;
    readonly symbol?: SFSymbolName;
  } & Pick<PressableProps, "accessibilityActions" | "onAccessibilityAction">,
): ReactNode {
  const disabled = props.disabled === true;
  const tint = disabled
    ? color.textDisabled
    : props.selected === true
      ? color.inkOnEmber
      : color.text;
  const count = props.count === undefined ? null : countFace(props.count);
  return (
    <Pressable
      accessibilityActions={props.accessibilityActions}
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={count === null ? props.label : `${props.label}, ${count.said}`}
      accessibilityRole="button"
      accessibilityState={{
        disabled,
        ...(props.selected === undefined ? {} : { selected: props.selected }),
      }}
      disabled={disabled}
      onAccessibilityAction={props.onAccessibilityAction}
      onLongPress={props.onLongPress}
      onPress={props.onPress}
      ref={props.ref}
      style={({ pressed }) => [styles.slot, pressed && styles.pressed]}
    >
      <ToolbarRound selected={props.selected === true}>
        {props.face}
        {count === null ? (
          props.symbol === undefined ? null : (
            <Symbol name={props.symbol} size={19} tint={tint} weight="medium" />
          )
        ) : (
          <View style={[styles.count, { borderColor: tint }]}>
            <AppText
              maxFontSizeMultiplier={headerFontScaleLimit}
              numberOfLines={1}
              style={[
                styles.countText,
                count.drawn.length > 2 && styles.longCount,
                { color: tint },
              ]}
            >
              {count.drawn}
            </AppText>
          </View>
        )}
      </ToolbarRound>
      {props.badge === undefined ? null : (
        <View style={styles.badge}>
          <AppText maxFontSizeMultiplier={1} style={styles.badgeText}>
            {props.badge}
          </AppText>
        </View>
      )}
    </Pressable>
  );
});

/** A round glass control whose choices the system draws as a menu. */
export function ToolbarMenu(props: {
  readonly accessibilityHint?: string;
  /** What the control shows, where a symbol does not say enough. */
  readonly face?: ReactNode;
  readonly label: string;
  readonly sections: readonly NativeMenuSection[];
  readonly symbol?: SFSymbolName;
  readonly title?: string;
}): ReactNode {
  return (
    <NativeMenu
      {...(props.accessibilityHint === undefined
        ? {}
        : { accessibilityHint: props.accessibilityHint })}
      accessibilityLabel={props.label}
      onPresent={noop}
      onSettle={noop}
      options={props.sections}
      style={styles.slot}
      {...(props.title === undefined ? {} : { title: props.title })}
    >
      <ToolbarRound>
        {props.face}
        {props.symbol === undefined ? null : (
          <Symbol name={props.symbol} size={19} tint={color.text} weight="medium" />
        )}
      </ToolbarRound>
    </NativeMenu>
  );
}

function ToolbarRound(props: {
  readonly children: ReactNode;
  readonly selected?: boolean;
}): ReactNode {
  const grouped = useContext(ToolbarGroupContext);
  const shrink = useToolbarShrink();
  if (grouped) return <View style={styles.round}>{props.children}</View>;
  const round = (
    <GlassSurface
      interactive
      shape="capsule"
      style={styles.round}
      {...(props.selected === true
        ? { tint: color.ember }
        : shrink === null
          ? {}
          : { tint: color.floatTint })}
    >
      {props.children}
    </GlassSurface>
  );
  return shrink === null ? round : <ShrinkingRound shrink={shrink}>{round}</ShrinkingRound>;
}

function ShrinkingRound(props: {
  readonly children: ReactNode;
  readonly shrink: ToolbarShrink;
}): ReactNode {
  const { bar, progress, reduceMotion, target } = props.shrink;
  const roundRef = useRef<HostInstance>(null);
  const roundCx = useSharedValue<number | null>(null);
  // Measured once at rest: left of capsule slides +6pt right, right of capsule slides -6pt left.
  const measure = useCallback(() => {
    const base = bar.current;
    if (base !== null) {
      roundRef.current?.measureLayout(base, (x: number, _y: number, width: number) => {
        roundCx.value = x + width / 2;
      });
    }
  }, [bar, roundCx]);
  const style = useAnimatedStyle(() => {
    const p = progress.value;
    const g = collapseGeometry(p, reduceMotion);
    const t = target.value;
    const cx = roundCx.value;
    const sign = cx === null || t.slotWidth <= 0 ? 0 : cx < t.slotX + t.slotWidth / 2 ? 1 : -1;
    return {
      opacity: 1 - phaseProgress(p, 0, 0.4),
      transform: [{ translateX: sign * 6 * g }, { scale: 1 - 0.4 * g }],
    };
  });
  return (
    <View collapsable={false} onLayout={measure} ref={roundRef}>
      <Animated.View style={style}>{props.children}</Animated.View>
    </View>
  );
}

/**
 * The toolbar's widest control: the place itself, as Safari's address field
 * is. It takes whatever the round controls leave.
 */
export function ToolbarCapsule(props: {
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const shrink = useToolbarShrink();
  const children = <ToolbarGroupContext value>{props.children}</ToolbarGroupContext>;
  if (shrink === null) {
    return (
      <GlassSurface interactive shape="capsule" style={[styles.capsule, props.style]}>
        {children}
      </GlassSurface>
    );
  }
  return (
    <ShrinkingCapsule shrink={shrink} style={props.style}>
      {children}
    </ShrinkingCapsule>
  );
}

/**
 * Single-node layout animation for the collapsing capsule:
 * - `CapsuleSlot` never animates; siblings, bar, and `PageEdge` never re-measure.
 * - `Plate` is the only animated layout node (`width`, `height`, `translateX`, `translateY`).
 * - `Content` keeps the resting slot width and counter-translates by `(-x, -y)`, so children stay
 *   fixed in slot coordinates without layout thrashing.
 */
const ShrinkingCapsule = memo(function ShrinkingCapsule(props: {
  readonly children: ReactNode;
  readonly shrink: ToolbarShrink;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const { bar, onSlot, progress, reduceMotion, target } = props.shrink;
  const rtl = I18nManager?.isRTL === true;
  const slotRef = useRef<HostInstance>(null);
  const measureSlot = useCallback(() => {
    const base = bar.current;
    if (base !== null) {
      slotRef.current?.measureLayout(base, (x: number, y: number, width: number) =>
        onSlot({ width, x, y }),
      );
    }
  }, [bar, onSlot]);
  const plateStyle = useAnimatedStyle(() => {
    const t = target.value;
    if (t.slotWidth <= 0) {
      return { transform: [{ translateX: 0 }, { translateY: 0 }] };
    }
    const g = collapseGeometry(progress.value, reduceMotion);
    const frame = capsuleFrame(t, g);
    return {
      height: frame.height,
      transform: [{ translateX: frame.x }, { translateY: frame.y }],
      width: frame.width,
    };
  });
  // Width depends only on `target` (never `progress`), keeping per-frame updates strictly transform-only.
  const contentWidthStyle = useAnimatedStyle(() => {
    const w = target.value.slotWidth;
    return w > 0 ? { width: w } : {};
  });
  const contentTransformStyle = useAnimatedStyle(() => {
    const t = target.value;
    if (t.slotWidth <= 0) {
      return { transform: [{ translateX: 0 }, { translateY: 0 }] };
    }
    const g = collapseGeometry(progress.value, reduceMotion);
    const frame = capsuleFrame(t, g);
    return {
      transform: [{ translateX: -frame.x }, { translateY: -frame.y }],
    };
  });
  const physicalLeftAnchor = physicalSide("left", 0, rtl);
  return (
    <View collapsable={false} onLayout={measureSlot} ref={slotRef} style={styles.capsuleSlot}>
      <CapsuleSlotRefContext.Provider value={slotRef}>
        <Animated.View style={[styles.plate, physicalLeftAnchor, plateStyle]}>
          <GlassSurface
            interactive
            shape="capsule"
            style={styles.plateGlass}
            tint={color.floatTint}
          >
            <Animated.View
              style={[
                styles.content,
                physicalLeftAnchor,
                props.style,
                contentWidthStyle,
                contentTransformStyle,
              ]}
            >
              {props.children}
            </Animated.View>
          </GlassSurface>
        </Animated.View>
      </CapsuleSlotRefContext.Provider>
    </View>
  );
});

/**
 * Fades and gently scales away auxiliary controls inside the capsule (history buttons,
 * favicon, Ask/Agent pill, full activity line) as collapse begins. Passes children straight
 * through when the bar does not shrink.
 */
export function ShrinkFade(props: {
  readonly children: ReactNode;
  readonly pointerEvents?: ViewProps["pointerEvents"];
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const shrink = useToolbarShrink();
  if (shrink === null) return props.children;
  return (
    <ShrinkFadeInner pointerEvents={props.pointerEvents} shrink={shrink} style={props.style}>
      {props.children}
    </ShrinkFadeInner>
  );
}

function ShrinkFadeInner(props: {
  readonly children: ReactNode;
  readonly pointerEvents?: ViewProps["pointerEvents"];
  readonly shrink: ToolbarShrink;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const { progress, reduceMotion } = props.shrink;
  const style = useAnimatedStyle(() => {
    const p = progress.value;
    const g = collapseGeometry(p, reduceMotion);
    return {
      opacity: 1 - phaseProgress(p, 0, 0.35),
      transform: [{ scale: 1 - 0.15 * g }],
    };
  });
  return (
    <Animated.View pointerEvents={props.pointerEvents} style={[props.style, style]}>
      {props.children}
    </Animated.View>
  );
}

/**
 * Flies the full site label toward the mini pill's label center and fades it out as
 * `MiniLayer`'s crisp caption label takes over. Passes children straight through when
 * the bar does not shrink.
 */
export function ShrinkLabel(props: {
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
  /** Drawn visible glyph width when narrower than the container (e.g. HostLine dropping prefixes). */
  readonly visibleWidth?: number | null | undefined;
}): ReactNode {
  const shrink = useToolbarShrink();
  if (shrink === null) return props.children;
  return (
    <ShrinkLabelInner shrink={shrink} style={props.style} visibleWidth={props.visibleWidth}>
      {props.children}
    </ShrinkLabelInner>
  );
}

function ShrinkLabelInner(props: {
  readonly children: ReactNode;
  readonly shrink: ToolbarShrink;
  readonly style?: StyleProp<ViewStyle>;
  readonly visibleWidth?: number | null | undefined;
}): ReactNode {
  const { onLabel, progress, reduceMotion, target } = props.shrink;
  const rtl = I18nManager?.isRTL === true;
  const slotRef = useContext(CapsuleSlotRefContext);
  const labelRef = useRef<HostInstance>(null);
  const boxRef = useRef<{ readonly x: number; readonly width: number } | null>(null);
  const report = useCallback(
    (box: { readonly x: number; readonly width: number }, visible?: number | null) => {
      const drawn =
        visible !== null && visible !== undefined && visible > 0
          ? Math.min(visible, box.width)
          : box.width;
      const cx = rtl ? box.x + box.width - drawn / 2 : box.x + drawn / 2;
      onLabel(cx);
    },
    [onLabel, rtl],
  );
  const measure = useCallback(() => {
    const slot = slotRef?.current ?? null;
    if (slot !== null) {
      labelRef.current?.measureLayout(slot, (x: number, _y: number, width: number) => {
        const box = { width, x };
        boxRef.current = box;
        report(box, props.visibleWidth);
      });
    }
  }, [props.visibleWidth, report, slotRef]);
  useLayoutEffect(() => {
    if (boxRef.current !== null) report(boxRef.current, props.visibleWidth);
  }, [props.visibleWidth, report]);
  const style = useAnimatedStyle(() => {
    const p = progress.value;
    const g = collapseGeometry(p, reduceMotion);
    const t = target.value;
    const scale = t.miniLabel.scale > 0 ? t.miniLabel.scale : miniLabelScale;
    return {
      opacity: 1 - phaseProgress(p, 0.15, 0.55),
      transform: [
        { translateX: (t.miniLabel.cx - t.label.cx) * g },
        { translateY: (t.miniLabel.cy - t.label.cy) * g },
        { scale: 1 + (scale - 1) * g },
      ],
    };
  });
  return (
    <View collapsable={false} onLayout={measure} ref={labelRef} style={props.style}>
      <Animated.View style={style}>{props.children}</Animated.View>
    </View>
  );
}

/**
 * The crisp compact pill content revealed inside the shrinking plate as it settles:
 * optional agent standing dot, caption-sized site label, and inset activity line.
 * Renders nothing when the bar does not shrink.
 */
export function MiniLayer(props: {
  readonly dot?: ReactNode;
  readonly label: ReactNode;
  readonly line?: ReactNode;
  /** Unconstrained caption label measured once at rest to size the mini pill cleanly. */
  readonly probe: ReactNode;
}): ReactNode {
  const shrink = useToolbarShrink();
  if (shrink === null) return null;
  return <MiniLayerInner {...props} shrink={shrink} />;
}

function MiniLayerInner(props: {
  readonly dot?: ReactNode;
  readonly label: ReactNode;
  readonly line?: ReactNode;
  readonly probe: ReactNode;
  readonly shrink: ToolbarShrink;
}): ReactNode {
  const { onMiniLabel, progress, reduceMotion, target } = props.shrink;
  const rtl = I18nManager?.isRTL === true;
  // Positioned solely from `target` (never `progress`), so scrolling triggers zero Yoga layout here.
  const boxStyle = useAnimatedStyle(() => {
    const mini = target.value.mini;
    return {
      height: mini.height,
      ...physicalSide("left", mini.x, rtl),
      top: mini.y,
      width: mini.width,
    };
  });
  const labelStyle = useAnimatedStyle(() => {
    const p = progress.value;
    const g = collapseGeometry(p, reduceMotion);
    const t = target.value;
    const scale = t.miniLabel.scale > 0 ? t.miniLabel.scale : miniLabelScale;
    const inv = 1 / scale;
    return {
      opacity: phaseProgress(p, 0.15, 0.55),
      transform: [
        { translateX: (t.label.cx - t.miniLabel.cx) * (1 - g) },
        { translateY: (t.label.cy - t.miniLabel.cy) * (1 - g) },
        { scale: inv + (1 - inv) * g },
      ],
    };
  });
  const detailStyle = useAnimatedStyle(() => ({
    opacity: phaseProgress(progress.value, 0.55, 0.9),
  }));
  return (
    <>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onLayout={(event) => onMiniLabel(event.nativeEvent.layout.width)}
        pointerEvents="none"
        style={styles.miniProbe}
      >
        {props.probe}
      </View>
      <Animated.View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={[styles.miniBox, boxStyle]}
      >
        {props.dot === null || props.dot === undefined ? null : (
          <Animated.View style={detailStyle}>{props.dot}</Animated.View>
        )}
        <Animated.View style={[styles.miniLabelWrap, labelStyle]}>{props.label}</Animated.View>
        {props.line === null || props.line === undefined ? null : (
          <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, detailStyle]}>
            {props.line}
          </Animated.View>
        )}
      </Animated.View>
    </>
  );
}

function noop(): void {}

const styles = StyleSheet.create({
  // The bar's Menu badge, as the native bar's: amber over the control's trailing corner.
  badge: {
    alignItems: "center",
    backgroundColor: color.amber,
    borderRadius: radius.full,
    height: 16,
    justifyContent: "center",
    minWidth: 16,
    paddingHorizontal: space[4],
    position: "absolute",
    right: 0,
    top: 0,
  },
  badgeText: { color: color.inkOnAmber, fontSize: 11, fontWeight: "700" },
  bar: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    paddingHorizontal: space[12],
  },
  // Aligned to `bottomBarHeight` so the capsule center matches `PageRail`, `TabDock` and Home's composer.
  bottom: {
    minHeight: bottomToolbarHeight,
    paddingBottom: 0,
    paddingTop: space[6],
  },
  capsule: {
    alignItems: "center",
    flexDirection: "row",
    height: touchTarget,
    overflow: "hidden",
  },
  capsuleSlot: { height: touchTarget },
  content: {
    alignItems: "center",
    flexDirection: "row",
    height: touchTarget,
    position: "absolute",
    top: 0,
    width: "100%",
  },
  // Chrome's tab button: the number of tabs in a rounded square.
  count: {
    alignItems: "center",
    borderRadius: radius.xs,
    borderWidth: 1.75,
    minHeight: 21,
    justifyContent: "center",
    minWidth: 21,
    paddingHorizontal: 3,
  },
  countText: { fontSize: 12, fontWeight: "700", lineHeight: 15, fontVariant: ["tabular-nums"] },
  longCount: { fontSize: 10 },
  miniBox: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    justifyContent: "center",
    paddingHorizontal: space[10],
    position: "absolute",
  },
  miniLabelWrap: { flexShrink: 1, minWidth: 0 },
  miniProbe: {
    left: 0,
    maxWidth: 260 - 2 * space[10],
    opacity: 0,
    position: "absolute",
    top: 0,
  },
  plate: {
    borderRadius: radius.full,
    height: touchTarget,
    overflow: "hidden",
    position: "absolute",
    top: 0,
    width: "100%",
  },
  plateGlass: {
    flex: 1,
    overflow: "hidden",
  },
  pressed: { opacity: 0.7 },
  railGroup: {
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: bottomBarRim,
    overflow: "hidden",
    padding: tabDockInset,
  },
  round: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  row: { flexDirection: "row" },
  slot: { flexShrink: 0 },
  // Top vertical gaps live in `TopBandRow` so the row stands flush inside iPhone Duo's 82pt band.
  top: { minHeight: touchTarget, paddingBottom: 0, paddingTop: 0 },
});
