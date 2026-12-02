import {
  agentSentence,
  agentText,
  agentWords,
  guideStep,
  phoneSentence,
  type ExternalAgentGuide,
  type ExternalAgentSetup,
  type guideAddress,
  type SentencePart,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { ActivityIndicator, Linking, Pressable, StyleSheet, View } from "react-native";
import { color, radius, space } from "../theme.js";
import { useCopy } from "../ui/copy-mark.js";
import {
  AppText,
  CodeBlock,
  monoFontFamily,
  PrimaryButton,
  SecondaryButton,
} from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { Symbol } from "../ui/symbol.js";
import { ExternalAgentMark } from "./external-agent-mark.js";
import { CopyableAddressText } from "../ui/copyable-address-text.js";

/**
 * How to add one agent: three plain steps, the first its link or command where Opensteer has
 * one (else the address). Pressing that first action tells the Home this agent's sign-in is
 * expected (`onExpect`), and the sheet says it is waiting; the sign-in then opens straight into
 * its consent (the page does that). What else changes while it is open: a sign-in that arrived
 * without being expected, to review, and the new connection once approved on another device.
 * Its bar's Close is its one way out.
 */
export function ExternalAgentSetupSheet(props: {
  readonly guide: ExternalAgentGuide | null;
  /** Null while the address is still being read. */
  readonly address: ReturnType<typeof guideAddress> | null;
  /** The connection this sheet was waiting for, once it exists. */
  readonly connected: { readonly label: string } | null;
  /** Its first action was pressed: the sheet waits for the agent to ask. */
  readonly waiting: boolean;
  /** A sign-in that arrived while it was open without being expected, to review. */
  readonly arrived: { readonly name: SentencePart; readonly onReview: () => void } | null;
  /** Runs inside the first action's press, before the link opens or anything is copied. */
  readonly onExpect: () => void;
  readonly onClose: () => void;
  readonly onRemoteAccess: () => void;
}): ReactNode {
  const guide = props.guide;
  const setup = props.address?.kind === "address" ? (props.address.setup ?? null) : null;
  return (
    <Sheet open={guide !== null} onClose={props.onClose} title={guide ? `Add ${guide.name}` : ""}>
      {guide === null ? null : (
        <View style={styles.body}>
          <View style={styles.hero}>
            <ExternalAgentMark providerId={guide.providerId} size={56} />
            <AppText role="secondary" tone="muted" style={styles.center}>
              {guide.summary}
            </AppText>
          </View>
          {props.connected === null ? (
            <>
              {setup === null ? (
                <Step number={1} title={agentWords("agents.add.copyAddress")}>
                  <AddressStep
                    address={props.address}
                    onCopy={props.onExpect}
                    onRemoteAccess={props.onRemoteAccess}
                  />
                </Step>
              ) : (
                <SetupStep guide={guide} onExpect={props.onExpect} setup={setup} />
              )}
              <Step number={2} title={guideStep(guide, setup)} />
              <Step number={3} title={agentText("agents.add.step3", { name: guide.name })} />
              {props.arrived !== null ? (
                <View accessibilityLiveRegion="polite" style={styles.status}>
                  <AppText role="secondary" style={styles.statusText}>
                    {phoneSentence(
                      agentSentence("agents.add.arrived", { agent: props.arrived.name }),
                      { quoteNames: true },
                    )}
                  </AppText>
                  <SecondaryButton
                    compact
                    label={agentWords("agents.add.review")}
                    onPress={props.arrived.onReview}
                  />
                </View>
              ) : props.waiting ? (
                <View accessibilityLiveRegion="polite" style={styles.status}>
                  <ActivityIndicator color={color.muted} size="small" />
                  <AppText role="secondary" style={styles.statusText} tone="muted">
                    {agentWords("agents.add.waiting", { product: guide.name })}
                  </AppText>
                </View>
              ) : null}
            </>
          ) : (
            <View accessibilityLiveRegion="polite" style={styles.done}>
              <Symbol name="checkmark.circle.fill" size={40} tint={color.green} />
              <AppText role="title" style={styles.center}>
                {phoneSentence(
                  agentSentence("agents.add.connected", { agent: { name: props.connected.label } }),
                )}
              </AppText>
            </View>
          )}
        </View>
      )}
    </Sheet>
  );
}

function Step(props: {
  readonly children?: ReactNode;
  readonly number: number;
  readonly title: string;
}): ReactNode {
  return (
    <View style={styles.step}>
      <View accessibilityElementsHidden importantForAccessibility="no" style={styles.number}>
        <AppText role="secondaryMedium" tone="soft">
          {String(props.number)}
        </AppText>
      </View>
      <View style={styles.stepBody}>
        <AppText accessibilityLabel={`Step ${props.number}. ${props.title}`} role="body">
          {props.title}
        </AppText>
        {props.children}
      </View>
    </View>
  );
}

/** The first step where Opensteer has the agent's own link or command. */
function SetupStep(props: {
  readonly guide: ExternalAgentGuide;
  readonly setup: ExternalAgentSetup;
  readonly onExpect: () => void;
}): ReactNode {
  const { guide, setup } = props;
  if (setup.kind === "link")
    return (
      <Step number={1} title={agentWords("agents.add.openLink", { product: guide.name })}>
        <View style={styles.action}>
          <PrimaryButton
            compact
            label={agentWords("agents.add.open", { product: guide.name })}
            onPress={() => {
              props.onExpect();
              void Linking.openURL(setup.value).catch(() => undefined);
            }}
          />
        </View>
      </Step>
    );
  if (setup.kind === "command")
    return (
      <Step number={1} title={agentWords("agents.add.runCommand")}>
        <CodeBlock
          label={agentWords("agents.add.command")}
          onCopy={props.onExpect}
          text={setup.value}
        />
      </Step>
    );
  // An app's own link is copied, never opened from here: it belongs to the computer's app.
  return (
    <Step number={1} title={agentWords("agents.add.installLink", { product: guide.name })}>
      <CodeBlock
        label={agentWords("agents.add.installLinkLabel")}
        onCopy={props.onExpect}
        text={setup.value}
      />
      <AppText role="caption" tone="muted">
        {agentWords("agents.add.installLinkHint", { product: guide.name })}
      </AppText>
    </Step>
  );
}

function AddressStep(props: {
  readonly address: ReturnType<typeof guideAddress> | null;
  readonly onCopy: () => void;
  readonly onRemoteAccess: () => void;
}): ReactNode {
  const { copied, copy } = useCopy();
  const address = props.address;
  if (address === null)
    return (
      <AppText role="secondary" tone="muted">
        Finding your address…
      </AppText>
    );
  if (address.kind === "blocked")
    return (
      <View style={styles.blocked}>
        <AppText role="secondary" tone="soft">
          {address.detail}
        </AppText>
        <SecondaryButton compact label="Open Account" onPress={props.onRemoteAccess} />
      </View>
    );
  return (
    <View style={styles.address}>
      {/* Copied whole by its button: drawn text holds joiners, so it is not selectable. */}
      <CopyableAddressText
        layoutStyle={styles.urlRoom}
        role="caption"
        style={styles.url}
        value={address.url}
      />
      <Pressable
        accessibilityLabel={copied ? "Copied" : "Copy address"}
        accessibilityRole="button"
        hitSlop={space[8]}
        onPress={() => {
          props.onCopy();
          void copy(address.url);
        }}
        style={({ pressed }) => [styles.copy, pressed && styles.copyPressed]}
      >
        <AppText role="secondaryMedium" tone="ember">
          {copied ? "Copied" : "Copy"}
        </AppText>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  action: { alignItems: "flex-start" },
  address: {
    alignItems: "center",
    backgroundColor: color.surfaceCode,
    borderColor: color.lineStrong,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[12],
    paddingLeft: space[12],
    paddingVertical: space[4],
  },
  blocked: { alignItems: "flex-start", gap: space[10] },
  body: { gap: space[24], paddingHorizontal: space[20], paddingTop: space[12] },
  center: { textAlign: "center" },
  copy: { borderRadius: radius.xs, paddingHorizontal: space[12], paddingVertical: space[8] },
  copyPressed: { backgroundColor: color.surfacePressed },
  done: { alignItems: "center", gap: space[16], paddingTop: space[8] },
  hero: { alignItems: "center", gap: space[12] },
  number: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.full,
    height: 28,
    justifyContent: "center",
    width: 28,
  },
  status: { alignItems: "center", flexDirection: "row", gap: space[10], paddingLeft: space[2] },
  statusText: { flex: 1 },
  step: { flexDirection: "row", gap: space[14] },
  stepBody: { flex: 1, gap: space[10], paddingTop: space[2] },
  url: { color: color.text, fontFamily: monoFontFamily },
  // Beside its Copy button, the address takes the rest of the row and wraps there.
  urlRoom: { flex: 1 },
});
