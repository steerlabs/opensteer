import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import type { VerifiedPersonalHostEndpoint } from "@opensteer/client/connections";
import { useNavigation, useRoute, type RouteProp } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import {
  addPersonalDeployment,
  defaultDeploymentName,
  verifyPersonalDeployment,
} from "../client/add-deployment.js";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type { AddParamList } from "../navigation.js";
import { resetToDeployment } from "../navigation-ref.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { ActionLine } from "../ui/action-line.js";
import { AppText, DisplayTitle, Field, PrimaryButton, RowGroup } from "../ui/primitives.js";
import { Screen, useReadingColumn } from "../ui/screen.js";
import { DeploymentDoorSymbol } from "./add-deployment.js";
import { AddressSentence, AddressText } from "../ui/address-text.js";
import { sentence } from "../ui/sentence-parts.js";
import { CopyableAddressText } from "../ui/copyable-address-text.js";

/**
 * The personal-computer door.
 *
 * The address and the code are asked for together because they arrive together:
 * the computer that hosts a Personal deployment shows both. The route is
 * verified first, then the code is redeemed exactly once for a session this
 * phone keeps. A Host that will not hand a phone a session says so — there is
 * no cookie for a phone to fall back on, and pretending otherwise would leave a
 * row in the list that can never open.
 *
 * A pairing link or a scanned code arrives as route params. They are moved into
 * this screen's state and cleared from its route at once, so the code lives only
 * as long as the Add flow that carried it in, and nothing is sent anywhere until
 * the person confirms the address with Connect.
 */
export function AddPersonalScreen(): ReactNode {
  const client = useMobileClient();
  const column = useReadingColumn();
  const navigation = useNavigation<NativeStackNavigationProp<AddParamList, "AddPersonal">>();
  const offered = useRoute<RouteProp<AddParamList, "AddPersonal">>().params;
  const [origin, setOrigin] = useState(offered?.origin ?? "https://");
  const [pairingCode, setPairingCode] = useState(offered?.code ?? "");
  const [confirming, setConfirming] = useState(offered?.code !== undefined);
  const [verified, setVerified] = useState<VerifiedPersonalHostEndpoint | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const attempt = useRef(0);
  useEffect(
    () => () => {
      attempt.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (offered?.code === undefined) return;
    attempt.current += 1;
    setBusy(false);
    setOrigin(offered.origin ?? "https://");
    setPairingCode(offered.code);
    setConfirming(true);
    setVerified(null);
    setFailure(null);
    navigation.setParams({ code: undefined, origin: undefined });
  }, [navigation, offered?.code, offered?.origin]);

  const connect = useCallback(() => {
    const current = ++attempt.current;
    setBusy(true);
    setFailure(null);
    void (async () => {
      const endpoint =
        verified ??
        (await verifyPersonalDeployment({ fetch: globalThis.fetch, origin: origin.trim() }));
      if (attempt.current !== current) return;
      setVerified(endpoint);
      await addPersonalDeployment({
        catalog: client.catalog,
        exchange: client.sessionExchange,
        name: defaultDeploymentName(endpoint.endpoint.origin, true),
        pairingCode: pairingCode.trim(),
        sessions: client.sessions,
        verified: endpoint,
      });
      if (attempt.current !== current) return;
      setPairingCode("");
      await client.reconcile();
      if (attempt.current !== current) return;
      const deploymentId = endpoint.discovery.deploymentId;
      await client.openDeployment(deploymentId);
      if (attempt.current !== current) return;
      resetToDeployment(deploymentId);
    })()
      .catch((error: unknown) => {
        if (attempt.current !== current) return;
        const issue = clientIssue(error, { operation: "action", label: "connect" });
        if (issue === null) return;
        // A refusal says so, with the computer's own reason where it gave a safe one.
        setFailure(
          issue.code === "rejected"
            ? presentClientIssue({ ...issue, action: "connect this phone", done: "connected" })
                .title
            : issue.code === "update-app"
              ? "That computer runs a newer Opensteer. Update Opensteer to connect this phone."
              : "Couldn't reach that computer. Check the address and try again.",
        );
      })
      .finally(() => {
        if (attempt.current === current) setBusy(false);
      });
  }, [client, origin, pairingCode, verified]);

  const failureNotice =
    failure === null ? null : (
      <ActionLine line={{ key: failure, text: failure, tone: "danger", haptic: "error" }} />
    );

  if (confirming) {
    return (
      <Screen>
        <ScrollView contentContainerStyle={[styles.content, column]}>
          <Heading title="Connect to this computer?" />
          <AppText role="secondary" tone="muted">
            Connect only if you just scanned this code on your own computer. The code works once and
            expires in a few minutes.
          </AppText>
          {failureNotice}
          <RowGroup>
            {[
              <View key="address" style={styles.summary}>
                {/* Once selectable: Copy in the system's menu gives each exactly. */}
                <CopyableAddressText role="title" value={hostOf(origin)} />
                <CopyableAddressText role="caption" tone="muted" value={origin} />
              </View>,
            ]}
          </RowGroup>
          <PrimaryButton busy={busy} label="Connect" onPress={connect} prominent />
        </ScrollView>
      </Screen>
    );
  }

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={[styles.content, column]}
        keyboardShouldPersistTaps="handled"
      >
        <Heading title="Pair your Mac" />
        <AppText role="secondary" tone="muted">
          Enter the address and pairing code your computer shows under Connect your phone.
        </AppText>
        {failureNotice}
        {verified === null ? null : (
          <RowGroup>
            {[
              <View key="summary" style={styles.summary}>
                <AddressText role="title" value={verified.discovery.canonicalOrigin} />
                <AddressSentence
                  parts={sentence`Reached at ${verified.endpoint.origin}`}
                  role="caption"
                  tone="muted"
                />
              </View>,
            ]}
          </RowGroup>
        )}
        <RowGroup>
          {[
            <View key="address" style={styles.fieldRow}>
              <Field
                hint="The HTTPS address that computer is published at"
                input={{
                  autoCapitalize: "none",
                  autoCorrect: false,
                  inputMode: "url",
                  onChangeText: (value) => {
                    setOrigin(value);
                    setVerified(null);
                  },
                  placeholder: "https://",
                  value: origin,
                }}
                label="Address"
              />
            </View>,
            <View key="code" style={styles.fieldRow}>
              <Field
                hint="One use only. Ask that computer for a new one if this fails."
                input={{
                  autoCapitalize: "none",
                  // A code that arrived in a message is offered from the keyboard
                  // instead of being retyped from the other screen.
                  autoComplete: "one-time-code",
                  autoCorrect: false,
                  onChangeText: setPairingCode,
                  onSubmitEditing: connect,
                  placeholder: "Pairing code",
                  returnKeyType: "go",
                  textContentType: "oneTimeCode",
                  value: pairingCode,
                }}
                label="Pairing code"
              />
            </View>,
          ]}
        </RowGroup>
        <PrimaryButton
          busy={busy}
          disabled={pairingCode.trim().length === 0}
          label="Connect"
          onPress={connect}
          prominent
        />
        <Pressable
          accessibilityRole="button"
          onPress={() => navigation.navigate("AddServer")}
          style={({ pressed }) => [styles.quiet, pressed && styles.pressed]}
        >
          <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="secondary" tone="ember">
            Add a server instead
          </AppText>
        </Pressable>
      </ScrollView>
    </Screen>
  );
}

function Heading(props: { readonly title: string }): ReactNode {
  return (
    <View style={styles.heading}>
      <View style={styles.headingMark}>
        <DeploymentDoorSymbol kind="computer" size={22} />
      </View>
      <DisplayTitle size="small" style={styles.headingText}>
        {props.title}
      </DisplayTitle>
    </View>
  );
}

/** The computer's name in its address, which is what a person recognises. */
function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

const styles = StyleSheet.create({
  content: { gap: space[16], paddingBottom: space[32], paddingTop: space[8] },
  fieldRow: { padding: space[12] },
  heading: { alignItems: "center", flexDirection: "row", gap: space[12] },
  headingMark: {
    alignItems: "center",
    backgroundColor: color.emberWash,
    borderColor: color.emberLine,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  headingText: { flex: 1 },
  pressed: { backgroundColor: color.surfacePressed },
  quiet: {
    alignItems: "center",
    alignSelf: "center",
    borderRadius: radius.full,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[12],
  },
  summary: {
    gap: space[4],
    padding: space[14],
  },
});
