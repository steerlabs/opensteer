import { useNavigation } from "@react-navigation/native";
import { useLayoutEffect, useRef } from "react";
import { Platform } from "react-native";

/**
 * Hides this screen's status bar declaratively through react-native-screens
 * (`prefersStatusBarHidden`) while `veil` is true, and restores it as soon as
 * `veil` clears or the screen unmounts. Never touches screen options while a
 * screen never enters the veil.
 */
export function useStatusBarVeil(veil: boolean): void {
  const navigation = useNavigation();
  const veiled = useRef(false);
  useLayoutEffect(() => {
    if (!veil && !veiled.current) return;
    veiled.current = veil;
    navigation.setOptions({ statusBarAnimation: "fade", statusBarHidden: veil });
  }, [navigation, veil]);
  useLayoutEffect(
    () => () => {
      if (!veiled.current) return;
      veiled.current = false;
      navigation.setOptions({ statusBarAnimation: "fade", statusBarHidden: false });
    },
    [navigation],
  );
}

/**
 * The status bar over a page. Since iOS 26 it reads what is really under it, a page's own fixed
 * head included, once it is left to choose (`auto`, `patches/react-native-screens`). Elsewhere it
 * stands on the page's colour and takes the page's scheme.
 */
export function usePageStatusBar(scheme: "dark" | "light"): void {
  const navigation = useNavigation();
  const reads = Platform.OS === "ios" && Number.parseInt(String(Platform.Version), 10) >= 26;
  const style = reads ? "auto" : scheme === "light" ? "dark" : "light";
  useLayoutEffect(() => {
    navigation.setOptions({ statusBarStyle: style });
    return () => navigation.setOptions({ statusBarStyle: "light" });
  }, [navigation, style]);
}
