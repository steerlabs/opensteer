import type { ProfileHomeChoice, ProfileHomeOption } from "@opensteer/client/host";
import { MenuView, type MenuComponentRef } from "../ui/platform-menu.js";
import { useRef, type ReactNode } from "react";
import { Platform, StyleSheet, Text, View, type AccessibilityActionEvent } from "react-native";
import { color, controlFontScaleLimit, space, touchTarget, type } from "../theme.js";
import { Symbol } from "../ui/symbol.js";
import { computerSymbols } from "./settings-model.js";

/** This phone, as the phone itself says it; every other device by its name. */
export function homeName(option: Pick<ProfileHomeOption, "here" | "name">): string {
  if (!option.here) return option.name;
  return Platform.OS === "ios" ? "This iPhone" : "This phone";
}

/** The device a new profile keeps its sign-ins on, chosen inside its name field. */
export function HomeMenu(props: {
  readonly disabled: boolean;
  readonly home: string;
  readonly homes: ProfileHomeChoice;
  readonly onChoose: (id: string) => void;
}): ReactNode {
  const chosen = props.homes.options.find(({ id }) => id === props.home)!;
  const name = homeName(chosen);
  const menu = useRef<MenuComponentRef>(null);
  const label = `Keep its sign-ins on ${name}`;
  const trigger = (
    <View
      // Android's menu trigger leaves the node to this view, so TalkBack's activation opens the
      // menu here; iOS's SwiftUI menu answers VoiceOver itself.
      {...(Platform.OS === "android" && !props.disabled
        ? {
            accessibilityActions: [{ label, name: "activate" }],
            onAccessibilityAction: ({ nativeEvent }: AccessibilityActionEvent) => {
              if (nativeEvent.actionName === "activate") menu.current?.show();
            },
          }
        : {})}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      accessible
      style={[styles.homeTrigger, props.disabled && styles.disabled]}
    >
      <Symbol name={computerSymbols[chosen.glyph]} size={15} tint={color.muted} />
      <Text
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        style={[type.secondary, styles.homeName]}
      >
        {name}
      </Text>
      <Symbol name="chevron.down" size={11} tint={color.muted} />
    </View>
  );
  if (props.disabled) return trigger;
  return (
    <MenuView
      actions={props.homes.options.map((option) => ({
        id: option.id,
        image: computerSymbols[option.glyph],
        state: option.id === props.home ? ("on" as const) : ("off" as const),
        title: homeName(option),
      }))}
      onPressAction={({ nativeEvent }) => props.onChoose(nativeEvent.event)}
      {...(Platform.OS === "android" ? { ref: menu } : {})}
      style={styles.homeMenu}
      title="Keep its sign-ins on"
    >
      {trigger}
    </MenuView>
  );
}

const styles = StyleSheet.create({
  disabled: { opacity: 0.5 },
  homeName: { color: color.muted, flexShrink: 1 },
  homeMenu: { alignSelf: "stretch", flexShrink: 1, justifyContent: "center", maxWidth: "50%" },
  homeTrigger: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    minHeight: touchTarget,
    paddingHorizontal: space[12],
  },
});
