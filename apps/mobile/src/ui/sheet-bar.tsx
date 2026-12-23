import { useContext, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { Pressable, StyleSheet, View, type ViewInstance } from "react-native";
import { nativeHeaderItem } from "./header-item.js";
import { SheetChromeContext } from "./sheet-chrome-context.js";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { GlassSurface, useLiquidGlass } from "./glass.js";
import { useContentInsets } from "./pane.js";
import { AppText, PrimaryButton } from "./primitives.js";
import { Symbol } from "./symbol.js";

/**
 * A route sheet's bar, the same in every sheet on iOS and Android: the sheet's title at the
 * leading edge, with one line under it when the sheet has one (a count, a status), and one Close
 * at the trailing edge, which closes the sheet and nothing else. A sheet that steps inside itself
 * puts Back to its first step before the title. A sheet that is one choice to commit, such as Add
 * tabs, has its button (`action`) at the trailing edge, where no keyboard covers it, and Close
 * moves to the leading one; any other commits with a button in its content.
 *
 * A sheet that scrolls makes this its list's first child and holds it there
 * (`stickyHeaderIndices={[0]}`), so the list stays the sheet's own child, which iOS sizes to each
 * detent, and scrolls beneath the bar. A sheet that fits its contents holds the bar among them,
 * so it is measured with them. The bar stands below the grabber; at any text size the title
 * keeps to one line and truncates, and Close keeps its full touch target.
 */
export function SheetBar(props: SheetBarProps): ReactNode {
  return useContext(SheetChromeContext) === null ? (
    <DrawnBar {...props} />
  ) : (
    <NativeBar {...props} />
  );
}

interface SheetBarProps {
  readonly ref?: Ref<ViewInstance>;
  readonly action?: {
    readonly disabled: boolean;
    readonly label: string;
    readonly onPress: () => void;
  };
  readonly back?: { readonly hint: string; readonly onPress: () => void };
  readonly detail?: string | null;
  readonly onClose: () => void;
  readonly title: string;
}

/**
 * The bar as the sheet's own navigation bar (`sheet-chrome.ios.tsx`): the title and Close as
 * UIKit's bar items, and Back before the title when the sheet steps inside itself. UIKit places
 * them — in the bar's row, or in iPhone Duo's vertical bar beside the sheet — and draws them as
 * every system sheet's. It draws nothing in the content.
 */
function NativeBar(props: SheetBarProps): null {
  const { setOptions } = useContext(SheetChromeContext)!;
  // The options are set once per title, line and Back, not per render: setting them redraws the
  // chrome, which redraws this bar. The controls read the latest callbacks when pressed.
  const latest = useRef(props);
  latest.current = props;
  const hasBack = props.back !== undefined;
  const backHint = props.back?.hint;
  const detail = props.detail ?? null;
  const actionLabel = props.action?.label ?? null;
  const actionDisabled = props.action?.disabled === true;
  useLayoutEffect(() => {
    const close = nativeHeaderItem({
      accessibilityHint: "Closes this sheet",
      icon: "xmark",
      label: "Close",
      onPress: () => latest.current.onClose(),
    });
    setOptions({
      headerTitle:
        detail === null
          ? props.title
          : () => (
              <View accessibilityRole="header" style={styles.nativeTitle}>
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  numberOfLines={1}
                  role="title"
                >
                  {props.title}
                </AppText>
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  numberOfLines={1}
                  role="caption"
                  tone="muted"
                >
                  {detail}
                </AppText>
              </View>
            ),
      title: props.title,
      unstable_headerLeftItems: () => [
        ...(hasBack
          ? [
              nativeHeaderItem({
                ...(backHint === undefined ? {} : { accessibilityHint: backHint }),
                icon: "chevron.left",
                label: "Back",
                onPress: () => latest.current.back?.onPress(),
              }),
            ]
          : []),
        ...(actionLabel === null ? [] : [close]),
      ],
      unstable_headerRightItems: () => [
        actionLabel === null
          ? close
          : nativeHeaderItem({
              disabled: actionDisabled,
              label: actionLabel,
              onPress: () => latest.current.action?.onPress(),
              tintColor: color.ember,
              variant: "prominent",
            }),
      ],
    });
  }, [actionDisabled, actionLabel, backHint, detail, hasBack, props.title, setOptions]);
  return null;
}

/** The bar drawn in the sheet's content, where the sheet has no navigation bar of its own. */
function DrawnBar(props: SheetBarProps): ReactNode {
  const insets = useContentInsets();
  const close = (
    <BarButton hint="Closes this sheet" icon="xmark" label="Close" onPress={props.onClose} />
  );
  return (
    <View
      ref={props.ref}
      style={[
        styles.bar,
        {
          paddingLeft:
            insets.left + (props.back === undefined && !props.action ? space[16] : space[4]),
          paddingRight: insets.right + (props.action ? space[12] : space[4]),
        },
      ]}
    >
      {props.back === undefined ? null : (
        <BarButton
          hint={props.back.hint}
          icon="chevron.left"
          label="Back"
          onPress={props.back.onPress}
        />
      )}
      {props.action ? close : null}
      <View accessibilityRole="header" style={styles.title}>
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} numberOfLines={1} role="title">
          {props.title}
        </AppText>
        {props.detail === undefined || props.detail === null ? null : (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            tone="muted"
          >
            {props.detail}
          </AppText>
        )}
      </View>
      {props.action ? <PrimaryButton compact {...props.action} /> : close}
    </View>
  );
}

/** The bar's round button: glass where the system draws glass, a quiet disc elsewhere. */
function BarButton(props: {
  readonly hint: string;
  readonly icon: "chevron.left" | "xmark";
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  const glass = useLiquidGlass();
  return (
    <Pressable
      accessibilityHint={props.hint}
      accessibilityLabel={props.label}
      accessibilityRole="button"
      hitSlop={space[4]}
      onPress={props.onPress}
      style={styles.hit}
    >
      {({ pressed }) => {
        const icon = <Symbol name={props.icon} size={17} weight="semibold" />;
        return glass ? (
          <GlassSurface interactive shape="capsule" style={styles.round}>
            {icon}
          </GlassSurface>
        ) : (
          <View style={[styles.round, styles.disc, pressed && styles.pressed]}>{icon}</View>
        );
      }}
    </Pressable>
  );
}

/** The round face inside a button's touch target. */
const faceSize = 36;

const styles = StyleSheet.create({
  // The top clears iOS's grabber (5 pt tall, 5 pt from the sheet's top) whatever the bar holds.
  bar: {
    alignItems: "center",
    backgroundColor: color.surfaceElevated,
    flexDirection: "row",
    gap: space[4],
    minHeight: touchTarget + space[12],
    paddingTop: space[12],
  },
  disc: { ...material.quiet, borderRadius: radius.full },
  hit: {
    alignItems: "center",
    flexShrink: 0,
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  pressed: { backgroundColor: material.selected.backgroundColor },
  nativeTitle: { alignItems: "center", maxWidth: 240 },
  round: { alignItems: "center", height: faceSize, justifyContent: "center", width: faceSize },
  title: { flex: 1, gap: space[2], minWidth: 0 },
});
