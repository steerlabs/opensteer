import { useHeaderHeight } from "@react-navigation/elements";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { AddressText } from "../ui/address-text.js";
import { AgentOrb } from "../ui/agent-orb.js";
import {
  AppText,
  DisplayTitle,
  PrimaryButton,
  QuietButton,
  SecondaryButton,
} from "../ui/primitives.js";
import { Screen, useReadingColumn } from "../ui/screen.js";
import {
  shareMacLink,
  welcomeCopy,
  welcomePresentation,
  type WelcomePresentation,
  type WelcomeProps,
} from "./welcome-model.js";
import { WelcomeProviderButtons } from "./welcome-providers.js";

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
  // Opening, and back from the browser while sign-in finishes: one muted line under a spinner.
  const settling = view.mode === "opening" || view.waiting?.finishing === true;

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
        <View accessibilityLiveRegion="polite" style={styles.intro}>
          <AgentOrb size={56} />
          {settling ? (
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
              {view.waiting === null ? null : <ActivityIndicator color={color.muted} />}
            </>
          )}
        </View>

        {view.failure === null ? null : (
          <AppText role="secondary" style={styles.centred} tone="danger">
            {view.failure}
          </AppText>
        )}

        {view.signIn === null ? null : (
          <View style={styles.signIn}>
            <WelcomeProviderButtons
              disabled={view.signIn.disabled}
              onChoose={(provider) => props.onAccount(provider)}
              providers={view.signIn.providers}
            />
            <AppText role="secondary" style={styles.centred} tone="muted">
              {view.signIn.already}
            </AppText>
            <QuietButton
              disabled={view.signIn.disabled}
              label={view.signIn.otherWays}
              onPress={() => props.onAccount()}
            />
          </View>
        )}

        {view.waiting !== null && !view.waiting.finishing && props.onCancelSignIn ? (
          <SecondaryButton label={welcomeCopy.cancel} onPress={props.onCancelSignIn} />
        ) : null}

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
          <View style={styles.actions}>
            <PrimaryButton
              busy={props.refreshing === true}
              label={welcomeCopy.tryAgain}
              onPress={() => void props.onRefresh?.()}
              prominent
            />
            {view.cloudComputer && props.onCloudComputer !== undefined ? (
              <SecondaryButton
                label={welcomeCopy.seeCloudComputer}
                onPress={props.onCloudComputer}
              />
            ) : null}
            {view.asleep && props.onCantWake !== undefined ? (
              <QuietButton label={welcomeCopy.cantWake} onPress={props.onCantWake} tone="soft" />
            ) : null}
            {view.help === null ? null : <WelcomeHelp help={view.help} />}
          </View>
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
                onPress={
                  // "Use a different sign-in" is a switch, not a plain sign-out.
                  view.switchSignIn?.kind === "different" && props.onSwitchSignIn !== undefined
                    ? () => props.onSwitchSignIn?.()
                    : props.onSignOut
                }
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

/** What else helps, behind its label ("Still not working?"), as the desktop app keeps it. */
function WelcomeHelp(props: {
  readonly help: NonNullable<WelcomePresentation["help"]>;
}): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.help}>
      <QuietButton label={props.help.label} onPress={() => setOpen((was) => !was)} tone="soft" />
      {open
        ? props.help.tips.map((tip) => (
            <AppText key={tip} role="secondary" style={styles.centred} tone="soft">
              {tip}
            </AppText>
          ))
        : null}
    </View>
  );
}

const styles = StyleSheet.create({
  accountFoot: { gap: space[12] },
  actions: { gap: space[12] },
  centred: { textAlign: "center" },
  content: { flexGrow: 1, gap: space[24], justifyContent: "center", paddingBottom: space[24] },
  help: { gap: space[8] },
  intro: { alignItems: "center", gap: space[12] },
  signIn: { gap: space[16] },
});
