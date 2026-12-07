import { clientIssue } from "@opensteer/client/feedback";
import { accountSignInProviderLabel } from "@opensteer/core";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Modal, ScrollView, StyleSheet } from "react-native";
import { useMobileClient, useMobileState } from "../ui/mobile-client-context.js";
import { ActionLine } from "../ui/action-line.js";
import { AppText, DisplayTitle, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { color, space } from "../theme.js";

/**
 * Visible above any selected computer: a link must never silently disappear. At the largest text
 * sizes it scrolls, so every answer can be reached, and its title grows only as far as
 * `displayFontScaleLimit`, where its widest word fits the narrowest phone.
 */
export function OpenComputer(): ReactNode {
  const client = useMobileClient();
  const { pendingComputer: pending, account, signInHint } = useMobileState();
  const [failure, setFailure] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  // An account with no Opensteer at all is the empty-account screen's to explain: it carries
  // the provider the Mac's link hinted and the way to sign in with it instead.
  if (pending === null || pending.status === "empty-account") return null;
  const run = (operation: () => Promise<void>, failed: string): void => {
    setFailure(null);
    void operation().catch((error: unknown) => {
      // Nothing to say to someone who cancelled.
      if (clientIssue(error, { operation: "action", label: failed }) !== null) setFailure(failed);
    });
  };
  return (
    <Modal
      animationType="slide"
      onRequestClose={() => client.cancelOpenComputer()}
      presentationStyle="pageSheet"
    >
      <ScrollView contentContainerStyle={styles.sheet} style={styles.scroll}>
        <DisplayTitle>Open your computer</DisplayTitle>
        {pending.status === "needs-sign-in" ? (
          <>
            {signInHint ? (
              <AppText role="body" tone="soft">
                {`Continue with ${accountSignInProviderLabel(signInHint)}, like on your Mac`}
              </AppText>
            ) : null}
            <PrimaryButton
              label="Sign in"
              disabled={!account.account.available || signingIn}
              onPress={() => {
                setSigningIn(true);
                run(async () => {
                  try {
                    await client.signInAccount(
                      signInHint ? { providerHint: signInHint } : undefined,
                    );
                  } finally {
                    setSigningIn(false);
                  }
                }, "Couldn't sign in. Try again.");
              }}
            />
          </>
        ) : pending.status === "finding" ? (
          <>
            <ActivityIndicator color={color.ember} />
            <AppText>Finding your computer…</AppText>
          </>
        ) : (
          <>
            <AppText>
              {pending.status === "not-listed"
                ? "This computer isn't in your Account yet"
                : pending.status === "offline"
                  ? "Your computer is offline"
                  : "Your computer could not be found. Try again."}
            </AppText>
            <PrimaryButton
              label="Try again"
              onPress={() =>
                run(() => client.retryOpenComputer(), "Couldn't look for your computer. Try again.")
              }
            />
            {pending.status === "not-listed" ? (
              <SecondaryButton
                label="Use a different account"
                onPress={() => run(() => client.signOutAccount(), "Couldn't sign out. Try again.")}
              />
            ) : null}
          </>
        )}
        {failure || account.account.detail ? (
          <ActionLine
            line={{
              key: failure ?? account.account.detail ?? "",
              text: failure ?? account.account.detail ?? "",
              tone: "muted",
            }}
          />
        ) : null}
        <SecondaryButton label="Cancel" onPress={() => client.cancelOpenComputer()} />
      </ScrollView>
    </Modal>
  );
}
const styles = StyleSheet.create({
  scroll: { backgroundColor: color.background, flex: 1 },
  sheet: {
    flexGrow: 1,
    padding: space[24],
    gap: space[24],
    justifyContent: "center",
  },
});
