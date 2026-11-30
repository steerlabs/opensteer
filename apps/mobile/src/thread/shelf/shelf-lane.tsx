import type { ShelfPlaceKind } from "@opensteer/client/composer-shelf";
import type { HostClient, PlaceIcon } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color } from "../../theme.js";
import { PlaceMark } from "./place-mark.js";

/** What the field asks once the message carries a place: about the first one. */
export function askAbout(kind: ShelfPlaceKind): string {
  return `Ask about this ${kind}…`;
}

/**
 * The page a resting bar picked up by itself, as its mark in the capsule's
 * lane, before "Ask about this page…": which page that is costs no height. It
 * is decoration; the placeholder says it, and the open bar names it.
 */
export function RestMark(props: {
  readonly hostClient: HostClient | null;
  readonly icon: PlaceIcon;
}): ReactNode {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={styles.mark}
    >
      <PlaceMark hostClient={props.hostClient} icon={props.icon} size={16} />
    </View>
  );
}

const styles = StyleSheet.create({
  mark: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderColor: color.line,
    borderRadius: 6,
    borderWidth: 1,
    height: 22,
    justifyContent: "center",
    width: 22,
  },
});
