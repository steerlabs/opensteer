import { useNavigation } from "@react-navigation/native";
import { useLayoutEffect, useRef } from "react";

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
