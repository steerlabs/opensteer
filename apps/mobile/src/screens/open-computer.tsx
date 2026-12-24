import { clientIssue } from "@opensteer/client/feedback";
import { accountSignInProviderLabel } from "@opensteer/core";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, ScrollView, StyleSheet } from "react-native";
import type { MobileClientState } from "../client/mobile-client.js";
import { useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import { useOptionalMobileNotifications } from "../ui/notifications-context.js";
import { ActionLine } from "../ui/action-line.js";
import { AppText, DisplayTitle, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { color, space } from "../theme.js";
import { useCloudComputerIds } from "./cloud-computer-ids.js";
import { signOutOfAccount } from "./phone-sign-out.js";
import { Modal } from "../ui/modal.js";

/**
 * Visible above any selected computer: a link must never silently disappear. At the largest text
 * sizes it scrolls, so every answer can be reached, and its title grows only as far as
 * `displayFontScaleLimit`, where its widest word fits the narrowest phone. The link is the
 * client's; this sheet shows it, with its own progress and failure line.
 */
interface OpenComputerSlice {
  readonly pending: MobileClientState["pendingComputer"];
  readonly accountAvailable: boolean;
  readonly accountDetail: string | null;
  readonly signingIn: boolean;
  readonly signInHint: MobileClientState["signInHint"];
}

const selectOpenComputer = (state: MobileClientState): OpenComputerSlice => ({
  pending: state.pendingComputer,
  accountAvailable: state.account.account.available || state.account.account.status === "error",
  accountDetail: state.account.account.detail,
  signingIn: state.accountSignIn !== null,
  signInHint: state.signInHint,
});

const sameOpenComputer = (left: OpenComputerSlice, right: OpenComputerSlice): boolean =>
  left.pending === right.pending &&
  left.accountAvailable === right.accountAvailable &&
  left.accountDetail === right.accountDetail &&
  left.signingIn === right.signingIn &&
  left.signInHint === right.signInHint;

export function OpenComputer(): ReactNode {
  const client = useMobileClient();
  const notifications = useOptionalMobileNotifications();
  const cloudIds = useCloudComputerIds();
  const { pending, accountAvailable, accountDetail, signingIn, signInHint } = useMobileSelector(
    selectOpenComputer,
    sameOpenComputer,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  // An account with no Opensteer at all is the empty-account screen's to explain: it carries
  // the provider the Mac's link hinted and the way to sign in with it instead.
  if (pending === null || pending.status === "empty-account") return null;
  const run = (operation: () => Promise<void>, failed: string): Promise<void> => {
    setFailure(null);
    return operation().catch((error: unknown) => {
      // Nothing to say to someone who cancelled.
      if (clientIssue(error, { operation: "action", label: failed }) !== null) setFailure(failed);
    });
  };
  // The one account sign-out, to go on opening this computer with a different account: the
  // client keeps the link, and it waits at Sign in once the account has signed out.
  const switchAccount = (): void =>
    signOutOfAccount({ client, notifications, cloudIds, continueOpening: true }, (signOut) => {
      setSigningOut(true);
      void run(signOut, "Couldn't sign out. Try again.").finally(() => setSigningOut(false));
    });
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
              busy={signingIn}
              disabled={!accountAvailable || signingIn}
              label={signingIn ? "Signing in…" : "Sign in"}
              onPress={() =>
                void run(
                  () => client.signInAccount(signInHint ? { providerHint: signInHint } : undefined),
                  "Couldn't sign in. Try again.",
                )
              }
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
              disabled={signingOut}
              label="Try again"
              onPress={() =>
                void run(
                  () => client.retryOpenComputer(),
                  "Couldn't look for your computer. Try again.",
                )
              }
            />
            {pending.status === "not-listed" ? (
              <SecondaryButton
                busy={signingOut}
                disabled={signingOut}
                label="Use a different account"
                onPress={switchAccount}
              />
            ) : null}
          </>
        )}
        {failure || accountDetail ? (
          <ActionLine
            line={{
              key: failure ?? accountDetail ?? "",
              text: failure ?? accountDetail ?? "",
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
