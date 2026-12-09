import { useState, type ReactNode } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { color, radius } from "../theme.js";
import type { ShellPerson } from "./shell-person.js";

/**
 * The signed-in person's picture, or their initials when there is no picture or it doesn't load.
 * Decorative: the name beside it is what a screen reader hears.
 */
export function PersonAvatar(props: {
  readonly person: Pick<ShellPerson, "image" | "initials">;
  readonly size?: number;
}): ReactNode {
  const size = props.size ?? 28;
  const [failed, setFailed] = useState<string | null>(null);
  const image = props.person.image && failed !== props.person.image ? props.person.image : null;
  if (image !== null) {
    return (
      <Image
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onError={() => setFailed(image)}
        source={{ uri: image }}
        style={[styles.image, { borderRadius: size / 2, height: size, width: size }]}
      />
    );
  }
  const fontSize = Math.max(11, Math.round(size * 0.43));
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.circle, { borderRadius: size / 2, height: size, width: size }]}
    >
      <Text allowFontScaling={false} style={[styles.initials, { fontSize }]}>
        {props.person.initials}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  circle: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    justifyContent: "center",
  },
  image: {
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.full,
  },
  initials: {
    color: color.textSoft,
    fontWeight: "700",
    letterSpacing: -0.2,
  },
});
