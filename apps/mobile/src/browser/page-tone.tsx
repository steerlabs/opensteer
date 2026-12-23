import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { color, radius } from "../theme.js";
import type { PlaceStanding } from "./place-agents.js";

/**
 * The few colours a page's own controls are drawn in, following the page under their glass as
 * Safari's do: dark marks on light glass over a light page, light on dark over a dark one. The
 * rest of the app stays dark, as does a page whose colour this phone cannot know.
 */
export interface PageTone {
  readonly scheme: "dark" | "light";
  /** Laid into the glass, so marks read over whatever scrolls beneath it. */
  readonly glass: string;
  /** What stands in for glass where a phone has none, and rings a dot on a glyph. */
  readonly ground: string;
  readonly rim: string;
  readonly mark: string;
  readonly disabled: string;
  readonly muted: string;
  readonly loading: string;
  readonly standing: Readonly<Record<PlaceStanding, string>>;
}

export const darkTone: PageTone = {
  disabled: color.textDisabled,
  glass: color.floatTint,
  ground: color.surfaceElevated,
  loading: color.blue,
  mark: color.text,
  muted: color.muted,
  rim: color.lineStrong,
  scheme: "dark",
  standing: { acting: color.green, holding: color.muted, "needs-you": color.amber },
};

export const lightTone: PageTone = {
  disabled: "rgba(23, 23, 23, 0.32)",
  glass: "rgba(255, 255, 255, 0.2)",
  ground: "#f7f6f4",
  loading: "#2473ab",
  mark: "#171717",
  muted: "#66625e",
  rim: "rgba(0, 0, 0, 0.1)",
  scheme: "light",
  standing: { acting: "#1d8461", holding: "#76716c", "needs-you": "#a5690b" },
};

/** The tone over a page of this colour (`#rrggbb`): whichever marks stand out more against it. */
export function toneOver(pageColor: string | null): PageTone {
  if (pageColor === null || !/^#[0-9a-f]{6}$/iu.test(pageColor)) return darkTone;
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => {
    const part = Number.parseInt(pageColor.slice(at, at + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  // The luminance black and white stand out against equally (WCAG).
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue > 0.179 ? lightTone : darkTone;
}

const ToneContext = createContext<{
  readonly shown: SharedValue<number> | null;
  readonly tone: PageTone;
}>({ shown: null, tone: darkTone });

export function usePageTone(): PageTone {
  return useContext(ToneContext).tone;
}

/** Each half of a change of tone: the marks leave, the glass turns under them, they return. */
const halfMs = 90;

/**
 * Turns the controls in it to the page's tone. The marks fade through the turn, so they are never
 * read against glass that has not turned yet.
 */
export function PageToneProvider(props: {
  readonly children: ReactNode;
  readonly tone: PageTone;
}): ReactNode {
  // By name: what comes back from the UI thread is a copy.
  const wanted = props.tone.scheme;
  const [scheme, setScheme] = useState(wanted);
  const shown = useSharedValue(1);
  useEffect(() => {
    if (scheme === wanted) {
      shown.value = withTiming(1, { duration: halfMs });
      return;
    }
    shown.value = withTiming(0, { duration: halfMs }, (finished) => {
      "worklet";
      if (finished === true) scheduleOnRN(setScheme, wanted);
    });
  }, [scheme, shown, wanted]);
  const value = useMemo(
    () => ({ shown, tone: scheme === "light" ? lightTone : darkTone }),
    [scheme, shown],
  );
  return <ToneContext value={value}>{props.children}</ToneContext>;
}

/** What is drawn on a control's glass, apart from the glass, whose own opacity must never change. */
export function ToneMarks(props: {
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const { shown } = useContext(ToneContext);
  const style = useAnimatedStyle(() => ({ opacity: shown === null ? 1 : shown.value }));
  return <Animated.View style={[props.style, style]}>{props.children}</Animated.View>;
}

/** What an agent is doing in the place, as a dot. The control or label beside it says so. */
export function StandingMark(props: {
  readonly standing: PlaceStanding;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const tone = usePageTone();
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.dot, { backgroundColor: tone.standing[props.standing] }, props.style]}
    />
  );
}

const styles = StyleSheet.create({
  dot: { borderRadius: radius.full, height: 6, width: 6 },
});
