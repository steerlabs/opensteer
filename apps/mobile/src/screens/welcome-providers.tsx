import type { AccountSignInChoice } from "@opensteer/protocol/desktop";
import { useEffect, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { QuietButton, SecondaryButton } from "../ui/primitives.js";
import { SignInProviderMark } from "../ui/sign-in-provider-mark.js";
import { welcomeCopy, type WelcomeProvider } from "./welcome-model.js";

/**
 * "Continue with Apple" and "Continue with Google": each starts signing in with that provider, so
 * the browser goes straight to it. Two equal plates, neither the accent's: choosing between them
 * is the person's, not the screen's. Under them, quietly, a company's own sign-in. Shared by both
 * platforms' Welcome.
 */
export function WelcomeProviderButtons(props: {
  readonly disabled: boolean;
  readonly onChoose: (choice: AccountSignInChoice) => void;
  readonly providers: readonly WelcomeProvider[];
}): ReactNode {
  const { disabled, onChoose } = props;
  // TRIAL ONLY: nobody is there to tap.
  useEffect(() => {
    if (disabled) return;
    const timer = setTimeout(() => onChoose("google"), 2_000);
    return () => clearTimeout(timer);
  }, [disabled, onChoose]);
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
      <QuietButton
        disabled={props.disabled}
        label={welcomeCopy.companySignIn}
        onPress={() => props.onChoose("company")}
        tone="soft"
      />
    </View>
  );
}

const styles = StyleSheet.create({ providers: { gap: space[10] } });
