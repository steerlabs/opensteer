import { useCompanyGate, companyWords } from "@opensteer/client/company";
import type { HostClient } from "@opensteer/client/host";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Linking, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { DeploymentRow } from "../client/deployment-rows.js";
import { resetToDeployment } from "../navigation-ref.js";
import { deploymentCanOpen, shownDeployments } from "../screens/account-door.js";
import { useCloudComputerIds } from "../screens/cloud-computer-ids.js";
import { signOutOfAccount } from "../screens/phone-sign-out.js";
import { color, space } from "../theme.js";
import { OnlyWindow } from "../ui/only-window.js";
import { failureWords } from "../ui/client-feedback.js";
import { useMobileClient, useMobileState } from "../ui/mobile-client-context.js";
import { useOptionalMobileNotifications } from "../ui/notifications-context.js";
import {
  AppText,
  DisplayTitle,
  PrimaryButton,
  QuietButton,
  SecondaryButton,
} from "../ui/primitives.js";
import { openSystemBrowser, useRefusalSpoken } from "./settings-company-controller.js";

/**
 * The computer the agents run on waits for its company: the whole phone says what happened, who
 * to ask and the one way on, and can still sign out. It scrolls at the largest text sizes.
 */
export function CompanyGate(props: { readonly hostClient: HostClient }): ReactNode {
  return (
    <OnlyWindow>
      <Gate {...props} />
    </OnlyWindow>
  );
}

function Gate({ hostClient }: { readonly hostClient: HostClient }): ReactNode {
  const client = useMobileClient();
  const notifications = useOptionalMobileNotifications();
  const { rows, selection } = useMobileState();
  const cloudIds = useCloudComputerIds();
  const insets = useSafeAreaInsets();
  const gate = useCompanyGate(hostClient, openSystemBrowser);
  const { joined, view, waiting } = gate;
  const [signingOut, setSigningOut] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const signOut = () =>
    signOutOfAccount({ client, notifications, cloudIds }, (run) => {
      setFailure(null);
      setSigningOut(true);
      void run()
        .catch((error: unknown) =>
          setFailure(
            failureWords(
              error,
              { label: "sign out" },
              "Sign-out didn’t finish. Try again while this phone is online.",
            ),
          ),
        )
        .finally(() => setSigningOut(false));
    });
  // Only this Opensteer waits. The others open as they do from the phone's own list.
  const others = shownDeployments(rows, null).filter(
    (row) => row.deploymentId !== selection.deploymentId && deploymentCanOpen(row),
  );
  const open = ({ deploymentId, name }: DeploymentRow) => {
    setFailure(null);
    const stop = client.subscribe(() => {
      if (client.getSnapshot().selection.deploymentId !== deploymentId) return;
      stop();
      resetToDeployment(deploymentId);
    });
    void client
      .openDeployment(deploymentId)
      .catch((error: unknown) => setFailure(failureWords(error, { label: `open ${name}` })))
      .finally(stop);
  };
  const said = failure ?? gate.error;
  useRefusalSpoken(said);
  const { help, join: way } = view;
  return (
    <ScrollView
      contentContainerStyle={[
        styles.content,
        {
          paddingBottom: insets.bottom + space[24],
          paddingLeft: insets.left + space[24],
          paddingRight: insets.right + space[24],
          paddingTop: insets.top + space[24],
        },
      ]}
      style={styles.ground}
    >
      {joined ? (
        <>
          <ActivityIndicator color={color.muted} />
          <AppText role="secondary" style={styles.centred} tone="muted">
            {view.title}
          </AppText>
        </>
      ) : (
        <>
          <DisplayTitle>{view.title}</DisplayTitle>
          {view.detail ? (
            <AppText role="body" tone="soft">
              {view.detail}
            </AppText>
          ) : null}
          {waiting ? (
            <>
              <SecondaryButton label={companyWords.openAgain} onPress={waiting.again} />
              <SecondaryButton label={companyWords.cancel} onPress={gate.cancel} />
            </>
          ) : null}
          {view.facts ? (
            <View style={styles.facts}>
              {view.facts.map(({ key, text }) => (
                <AppText key={key} role="secondary" tone="soft">
                  {`• ${text}`}
                </AppText>
              ))}
            </View>
          ) : null}
          {said === null ? null : (
            <AppText role="secondary" tone="danger">
              {said}
            </AppText>
          )}
          {way === null ? null : (
            <PrimaryButton
              busy={gate.starting}
              label={way.label}
              onPress={() => gate.start(way.server)}
              prominent
            />
          )}
        </>
      )}
      <View style={styles.foot}>
        {help ? (
          <QuietButton
            label={help.label}
            onPress={() => void Linking.openURL(help.url).catch(() => undefined)}
          />
        ) : (
          <AppText role="secondary" style={styles.centred} tone="muted">
            {companyWords.askIt}
          </AppText>
        )}
        {others.map((row) => (
          <SecondaryButton
            disabled={signingOut}
            key={row.deploymentId}
            label={`Open ${row.name}`}
            onPress={() => open(row)}
          />
        ))}
        <SecondaryButton
          disabled={signingOut}
          label={signingOut ? "Signing out…" : "Sign out"}
          onPress={signOut}
        />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  centred: { textAlign: "center" },
  content: {
    alignSelf: "center",
    flexGrow: 1,
    gap: space[16],
    justifyContent: "center",
    maxWidth: 560,
    width: "100%",
  },
  facts: { gap: space[8] },
  foot: { gap: space[8], paddingTop: space[8] },
  ground: { backgroundColor: color.background, flex: 1 },
});
