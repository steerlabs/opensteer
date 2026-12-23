import { useState, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet } from "react-native";
import { color, radius, space, touchTarget } from "../theme.js";
import { AppText, Field } from "./primitives.js";

/** A field for a key or a code: hidden as it is typed, with Show to check what was pasted. */
export function SecretField(
  props: Omit<ComponentProps<typeof Field>, "hintPosition" | "trailing">,
): ReactNode {
  const [shown, setShown] = useState(false);
  return (
    <Field
      {...props}
      input={{
        autoCapitalize: "none",
        autoComplete: "off",
        autoCorrect: false,
        spellCheck: false,
        // Said to be anything else, iOS takes a hidden field for a website's password: it offers
        // saved ones, and asks to save this one.
        textContentType: "oneTimeCode",
        ...props.input,
        // Shown, it is still a secret: Android's keyboard would otherwise suggest it and learn it.
        ...(shown && Platform.OS === "android" ? { keyboardType: "visible-password" } : {}),
        secureTextEntry: !shown,
      }}
      trailing={
        <Pressable
          accessibilityLabel={shown ? "Hide what you typed" : "Show what you typed"}
          accessibilityRole="button"
          onPress={() => setShown((current) => !current)}
          style={({ pressed }) => [styles.reveal, pressed && styles.pressed]}
        >
          <AppText role="secondaryMedium" tone="ember">
            {shown ? "Hide" : "Show"}
          </AppText>
        </Pressable>
      }
    />
  );
}

const styles = StyleSheet.create({
  pressed: { backgroundColor: color.surfacePressed },
  reveal: {
    alignItems: "center",
    borderRadius: radius.xs,
    justifyContent: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
    paddingHorizontal: space[10],
  },
});
