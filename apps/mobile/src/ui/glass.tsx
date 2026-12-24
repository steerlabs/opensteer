import { GlassView, isGlassEffectAPIAvailable, isLiquidGlassAvailable } from "expo-glass-effect";
import type { ReactNode } from "react";
import { StyleSheet, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import Animated, { type CSSTransitionProperties } from "react-native-reanimated";
import { material, radius } from "../theme.js";

/**
 * Glass, and the opaque surface that stands in for it.
 *
 * The fallback is not a nicety: Liquid Glass exists on iOS 26 and nowhere
 * else, so iOS 18 and every Android build are half the platforms this app
 * ships to and they need a real answer rather than a degraded one. The
 * fallback is the opaque float material, with the same rim and top light as
 * the rest of the chrome. It never samples the content beneath it.
 *
 * Glass is chrome and never holds primary content. It belongs to a composer's
 * capsule, a header's capsule, a jump-to-latest pill: things that float over
 * the transcript and want to show what is under them. A material that samples
 * whatever is behind it cannot promise a contrast ratio, so anything a person
 * has to read sits on an opaque surface instead.
 */

export type GlassShape = "capsule" | "rounded";

export function GlassSurface(props: {
  readonly children: ReactNode;
  /** The opaque colour that stands in for glass over a page: everything else has the app's own. */
  readonly ground?: string;
  /** Glass that deforms under a touch. Only for chrome a finger acts on. */
  readonly interactive?: boolean;
  readonly onLayout?: ViewProps["onLayout"];
  readonly radius?: number;
  /** Light only over a light page (`browser/page-tone.tsx`): everything else in the app is dark. */
  readonly scheme?: "dark" | "light";
  readonly shape?: GlassShape;
  readonly style?: StyleProp<ViewStyle>;
  readonly tint?: string;
}): ReactNode {
  const shape = props.shape ?? "rounded";
  const scheme = props.scheme ?? "dark";
  // A capsule's radius is whatever exceeds half its height; the platform
  // clamps it, so one number serves every bar height this shape is used at.
  const corner = props.radius ?? (shape === "capsule" ? radius.full : radius.lg);

  if (useLiquidGlass()) {
    return (
      <GlassView
        // Told rather than read: the app never honours the system's appearance.
        colorScheme={scheme}
        // `regular` is the material that stays legible over arbitrary content;
        // `clear` is for glass over imagery the person is meant to keep seeing.
        glassEffectStyle="regular"
        isInteractive={props.interactive ?? false}
        onLayout={props.onLayout}
        style={[{ borderRadius: corner }, props.style]}
        {...(props.tint === undefined ? {} : { tintColor: props.tint })}
      >
        {props.children}
      </GlassView>
    );
  }

  return (
    <Animated.View
      onLayout={props.onLayout}
      style={[
        styles.fallback,
        turning,
        { borderRadius: corner },
        props.style,
        // Callers may lay out chrome, but cannot make its ground translucent.
        { backgroundColor: props.ground ?? material.float.backgroundColor },
        scheme === "light" ? styles.lightRim : null,
      ]}
    >
      {props.children}
    </Animated.View>
  );
}

/** Asked once per process and kept: see `useLiquidGlass`. */
let liquidGlass: boolean | null = null;

/**
 * Whether this build draws real glass.
 *
 * The answer cannot change while the process lives — it is the SDK the binary
 * was linked against and the system it was launched on — so it crosses the
 * native bridge once instead of on every render of every capsule. The Android
 * and web builds of `expo-glass-effect` answer `false` outright, which is why
 * there is no `Platform` branch here to keep in step with them.
 *
 * `isGlassEffectAPIAvailable` joins the answer because some iOS 26 betas ship
 * the design without the view API, and constructing a `GlassView` on one of
 * them crashes (expo/expo#40911).
 */
export function useLiquidGlass(): boolean {
  liquidGlass ??= isLiquidGlassAvailable() && isGlassEffectAPIAvailable();
  return liquidGlass;
}

/** The stand-in turns as real glass does, in a crossfade, each half of it (`PageToneProvider`). */
const turning: CSSTransitionProperties = {
  transitionDuration: 90,
  transitionProperty: ["backgroundColor", "borderColor"],
};

const styles = StyleSheet.create({
  fallback: { ...material.float, overflow: "hidden" },
  lightRim: { borderColor: "rgba(0, 0, 0, 0.1)" },
});
