import { useHeaderHeight } from "@react-navigation/elements";
import type { ReactNode } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { AddressText } from "../ui/address-text.js";
import { AgentOrb } from "../ui/agent-orb.js";
import { AppText, DisplayTitle, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { Screen, useReadingColumn } from "../ui/screen.js";
import {
  shareMacLink,
  welcomeCopy,
  welcomePresentation,
  type WelcomeProps,
} from "./welcome-model.js";

/**
 * The root Welcome, Opening, Empty, and Unreachable states on Android (and tests).
 */
export function Welcome(props: WelcomeProps): ReactNode {
  const view = welcomePresentation(props);
  const hintSwitch = view.switchSignIn?.kind === "hint" ? view.switchSignIn : null;
  const column = useReadingColumn();
  const headerHeight = useHeaderHeight();
  const canRefresh =
    (view.mode === "empty" || view.mode === "unreachable") && props.onRefresh !== undefined;

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={[styles.content, column, { paddingTop: headerHeight }]}
        contentInsetAdjustmentBehavior="never"
        refreshControl={
          canRefresh ? (
            <RefreshControl
              // Android's spinner, on the app's raised ground in its accent, starts below the
              // transparent header rather than hidden under it. iOS reads only the tint.
              colors={[color.ember]}
              onRefresh={() => void props.onRefresh?.()}
              progressBackgroundColor={color.surfaceRaised}
              progressViewOffset={headerHeight}
              refreshing={props.refreshing === true}
              tintColor={color.muted}
            />
          ) : undefined
        }
      >
        <View style={styles.intro}>
          <AgentOrb size={56} />
          {view.mode === "opening" ? (
            <>
              {view.failure === null ? <ActivityIndicator color={color.muted} /> : null}
              <AppText role="secondary" style={styles.centred} tone="muted">
                {view.title}
              </AppText>
            </>
          ) : (
            <>
              {view.signInLine === null ? null : (
                <AppText role="secondary" style={styles.centred} tone="muted">
                  {view.signInLine}
                </AppText>
              )}
              {view.mismatchLine === null ? null : (
                <AppText role="body" style={styles.centred} tone="soft">
                  {view.mismatchLine}
                </AppText>
              )}
              <DisplayTitle style={styles.centred}>{view.title}</DisplayTitle>
              {view.detail === null ? null : (
                <AppText role="body" style={styles.centred} tone="soft">
                  {view.detail}
                </AppText>
              )}
            </>
          )}
        </View>

        {view.failure === null ? null : (
          <AppText role="secondary" style={styles.centred} tone="danger">
            {view.failure}
          </AppText>
        )}

        {view.account === null ? null : (
          <PrimaryButton
            busy={props.signingIn}
            disabled={view.account.disabled}
            label={view.account.label}
            onPress={props.onAccount}
            prominent
          />
        )}

        {view.mode === "empty" ? (
          <View style={styles.actions}>
            {hintSwitch !== null && props.onSwitchSignIn !== undefined ? (
              <PrimaryButton
                busy={props.signingOut === true}
                disabled={props.signingOut === true}
                label={hintSwitch.label}
                onPress={() => props.onSwitchSignIn?.(hintSwitch.provider)}
                prominent
              />
            ) : null}
            {view.macLink === null ? null : hintSwitch !== null ? (
              <SecondaryButton
                label={welcomeCopy.mac}
                onPress={() => shareMacLink(view.macLink!)}
              />
            ) : (
              <PrimaryButton
                label={welcomeCopy.mac}
                onPress={() => shareMacLink(view.macLink!)}
                prominent
              />
            )}
            {props.onCloudComputer === undefined ? null : (
              <SecondaryButton label={welcomeCopy.cloudComputer} onPress={props.onCloudComputer} />
            )}
          </View>
        ) : null}

        {(view.mode === "unreachable" || (view.mode === "opening" && view.failure !== null)) &&
        props.onRefresh !== undefined ? (
          <PrimaryButton
            busy={props.refreshing === true}
            label={welcomeCopy.tryAgain}
            onPress={() => void props.onRefresh?.()}
            prominent
          />
        ) : null}

        {view.mode === "empty" || view.mode === "unreachable" ? (
          <View style={styles.accountFoot}>
            {view.signedInAs === null ? null : (
              <AddressText
                role="secondary"
                style={styles.centred}
                tone="muted"
                value={view.signedInAs}
              />
            )}
            {props.onSignOut === undefined ? null : (
              <SecondaryButton
                disabled={props.signingOut === true}
                label={
                  props.signingOut
                    ? welcomeCopy.signingOut
                    : view.switchSignIn?.kind === "different"
                      ? view.switchSignIn.label
                      : welcomeCopy.signOut
                }
                onPress={props.onSignOut}
              />
            )}
            {view.footer === null ? null : (
              <AppText role="caption" style={styles.centred} tone="muted">
                {view.footer}
              </AppText>
            )}
          </View>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  accountFoot: { gap: space[12] },
  actions: { gap: space[12] },
  centred: { textAlign: "center" },
  content: { flexGrow: 1, gap: space[24], justifyContent: "center", paddingBottom: space[24] },
  intro: { alignItems: "center", gap: space[12] },
});
