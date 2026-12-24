import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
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
  standing: { acting: color.green, holding: color.muted },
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
  standing: { acting: "#1d8461", holding: "#76716c" },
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

/** The ground a turn passes through, where the marks of both tones read as well as each other. */
export const halfwayGround = "#787878";
const halfway: Readonly<Record<PageTone["scheme"], PageTone>> = {
  dark: { ...darkTone, glass: "rgba(120, 120, 120, 0.6)", ground: halfwayGround },
  light: { ...lightTone, glass: "rgba(120, 120, 120, 0.6)", ground: halfwayGround },
};

const ToneContext = createContext<PageTone>(darkTone);

export function usePageTone(): PageTone {
  return useContext(ToneContext);
}

/** How long the ground takes to come halfway, with what `ui/glass.tsx` crossfades. */
const halfwayMs = 100;

/** How long it stands there while the marks change: it can start to move before they are drawn. */
const changeMs = 50;

/** How long a tone then stands, so a page that keeps changing colour does not keep the bar turning. */
const restMs = 500;

/**
 * Turns the controls in it to the page's tone. The marks are never gone, nor on a ground they do
 * not read on, however slow the phone: the ground comes halfway under the old ones, stands there as
 * they change, and goes on under the new. A turn ends in the tone the page has by then, and the
 * next one waits.
 */
export function PageToneProvider(props: {
  readonly children: ReactNode;
  /** The tone it begins in, when it takes over from another bar: it turns from there. */
  readonly from?: PageTone;
  readonly tone: PageTone;
}): ReactNode {
  const [tone, setTone] = useState(props.from ?? props.tone);
  const wanted = useRef(props.tone);
  wanted.current = props.tone;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const turn = useCallback(function turn(from: PageTone): void {
    timer.current = null;
    if (wanted.current === from) return;
    setTone(halfway[from.scheme]);
    timer.current = setTimeout(() => {
      const next = wanted.current;
      setTone(halfway[next.scheme]);
      timer.current = setTimeout(() => {
        setTone(next);
        timer.current = setTimeout(() => turn(next), restMs);
      }, changeMs);
    }, halfwayMs);
  }, []);
  useEffect(() => {
    // One under way ends in what is wanted by then.
    if (timer.current === null) turn(tone);
  }, [props.tone, tone, turn]);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  return <ToneContext value={tone}>{props.children}</ToneContext>;
}

/** What an agent is doing in the place, as a dot. The control or label beside it says so. */
export function StandingMark(props: {
  readonly standing: PlaceStanding;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const tone = usePageTone();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.dot, { backgroundColor: tone.standing[props.standing] }, props.style]}
    />
  );
}

const styles = StyleSheet.create({
  dot: { borderRadius: radius.full, height: 6, width: 6 },
});
