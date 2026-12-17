import type { AccountSignInProvider } from "@opensteer/core";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { SecondaryButton } from "../ui/primitives.js";
import { SignInProviderMark } from "../ui/sign-in-provider-mark.js";
import type { WelcomeProvider } from "./welcome-model.js";

/**
 * "Continue with Apple" and "Continue with Google": each starts signing in with that provider, so
 * the browser goes straight to it. Two equal plates, neither the accent's: choosing between them
 * is the person's, not the screen's. Shared by both platforms' Welcome.
 */
export function WelcomeProviderButtons(props: {
  readonly disabled: boolean;
  readonly onChoose: (provider: AccountSignInProvider) => void;
  readonly providers: readonly WelcomeProvider[];
}): ReactNode {
  return (
    <View style={styles.providers}>
      {props.providers.map(({ label, provider }) => (
        <SecondaryButton
          disabled={props.disabled}
          key={provider}
          label={label}
          mark={<SignInProviderMark provider={provider} />}
          onPress={() => props.onChoose(provider)}
          prominent
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({ providers: { gap: space[10] } });
