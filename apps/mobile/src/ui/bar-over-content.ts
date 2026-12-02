import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { Platform } from "react-native";
import { color } from "../theme.js";

/**
 * What keeps a transparent bar's words apart from what scrolls under it — a
 * transcript, or an app. The route table paints every header with the
 * product's ground, so each answer says its own.
 */
export function barOverContentOptions(glass: boolean): NativeStackNavigationOptions {
  if (glass)
    return {
      headerStyle: { backgroundColor: "transparent" },
      // iOS 26/27 automatic scroll-edge blur keeps transparent bar chrome legible
      // over scrolling transcripts and reaches under iPhone Duo's vertical bar
      // via `ScrollEdgeSurface`. `soft`: iOS 27 resolves `automatic` here to a
      // hard edge, a band and separator line that make the bar read as a block.
      // Bottom/side edges stay hidden so custom docks never double-haze.
      scrollEdgeEffects: { bottom: "hidden", left: "hidden", right: "hidden", top: "soft" },
    };
  return Platform.OS === "ios"
    ? {
        headerBlurEffect: "systemChromeMaterialDark",
        headerStyle: { backgroundColor: "transparent" },
      }
    : // Android's bar is solid.
      { headerStyle: { backgroundColor: color.surface } };
}
