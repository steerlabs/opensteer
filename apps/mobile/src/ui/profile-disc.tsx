import type { browserProfileMark } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Text, View } from "react-native";

export type ProfileMark = ReturnType<typeof browserProfileMark>;

/** Decorative beside the profile's full name, which the control already speaks. */
export function ProfileDisc({
  mark,
  size,
}: {
  readonly mark: ProfileMark;
  readonly size: number;
}): ReactNode {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        alignItems: "center",
        justifyContent: "center",
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: mark.tint,
      }}
    >
      <Text
        maxFontSizeMultiplier={1}
        numberOfLines={1}
        style={{
          color: "#fff",
          fontSize: Math.round(size * 0.55),
          fontWeight: "600",
          lineHeight: size,
        }}
      >
        {mark.initial}
      </Text>
    </View>
  );
}
