import { accessCopy, agentUseWords } from "@opensteer/client/access";
import {
  Box,
  CircularProgressIndicator,
  RNHostView,
  Text,
  TextButton,
} from "@expo/ui/jetpack-compose";
import { fillMaxWidth, padding, semantics } from "@expo/ui/jetpack-compose/modifiers";
import type { ReactNode } from "react";
import { Text as NativeText, View } from "react-native";
import { color } from "../theme.js";
import {
  agentAuthorizationCode,
  agentAuthorizationLabelLimit,
  type AgentAuthorizationFormProps,
} from "./agent-authorization-form.types.js";
import { agentWords, signInCodeInput } from "@opensteer/client/host";
import { ExternalAgentMark } from "./external-agent-mark.js";
import { NativeSettingsSections } from "./native-settings-page.android.js";
import {
  ActionRow,
  ErrorText,
  InputRow,
  LinkRow,
  NoteRow,
  PrimaryButton,
  Section,
} from "./settings-form-primitives.android.js";
import { SettingsPageLayout } from "./settings-page-layout.android.js";

const allowAgainStyle = { color: color.muted, fontSize: 12, lineHeight: 16 } as const;

export function AgentAuthorizationForm(props: AgentAuthorizationFormProps): ReactNode {
  return (
    <SettingsPageLayout modal>
      <Body {...props} />
    </SettingsPageLayout>
  );
}

function Body(props: AgentAuthorizationFormProps): ReactNode {
  if (props.kind === "loading")
    return (
      <Box contentAlignment="center" modifiers={[fillMaxWidth(), padding(0, 48, 0, 0)]}>
        <CircularProgressIndicator color={color.muted} />
      </Box>
    );
  if (props.kind === "failed")
    return (
      <Section>
        <LinkRow detail={props.detail} title={props.title} />
        {props.onRetry === null ? null : <ActionRow label="Try again" onPress={props.onRetry} />}
      </Section>
    );
  if (props.kind === "done")
    return (
      <Section>
        <LinkRow title={props.approved ? `✓ ${props.title}` : props.title} />
      </Section>
    );
  const busy = props.busy !== null;
  return (
    <>
      {props.mark === null ? null : (
        <Box modifiers={[padding(16, 8, 16, 0)]}>
          <RNHostView matchContents>
            <ExternalAgentMark
              initial={props.mark.initial}
              providerId={props.mark.providerId}
              size={56}
            />
          </RNHostView>
        </Box>
      )}
      <Text
        color={color.text}
        modifiers={[padding(16, 8, 16, 4)]}
        style={{ typography: "headlineSmall" }}
      >
        {props.title}
      </Text>
      <Text
        color={color.textSoft}
        modifiers={[padding(16, 8, 16, 8)]}
        maxLines={1}
        style={{ typography: "bodyMedium" }}
      >
        {props.who.verified ? `✓ ${props.who.heading}` : props.who.heading}
      </Text>
      {props.who.origins.map((line) => (
        <NoteRow key={line} text={line} />
      ))}
      {props.destination === null ? null : <NoteRow text={props.destination} />}
      {props.who.warning === null ? (
        <NoteRow text={agentUseWords.started} />
      ) : (
        <Text
          color={color.text}
          modifiers={[padding(16, 0, 16, 8)]}
          style={{ typography: "bodySmall" }}
        >
          {props.who.warning}
        </Text>
      )}
      {props.sameAgent === null ? null : (
        <Text
          color={color.amber}
          modifiers={[padding(16, 0, 16, 8)]}
          style={{ typography: "bodySmall" }}
        >
          {props.sameAgent}
        </Text>
      )}
      <NativeSettingsSections sections={props.sections} />
      {props.editing !== false ? (
        <Section footer={props.finePrint} title={agentWords("consent.name.title")}>
          <InputRow
            label={agentWords("consent.name.placeholder")}
            maxLength={agentAuthorizationLabelLimit}
            onChange={props.onLabel}
            value={props.label}
            disabled={busy}
          />
        </Section>
      ) : null}
      <Section title={agentAuthorizationCode.label}>
        <Box
          modifiers={[
            semantics({
              contentDescription: [props.code.prompt, agentAuthorizationCode.warning].join(" "),
            }),
          ]}
        >
          <NoteRow text={props.code.prompt} />
        </Box>
        <InputRow
          digits
          disabled={busy}
          label={agentAuthorizationCode.placeholder}
          // Room for a pasted "482 913"; what is kept is its six digits, and the field shows them
          // at once: a seventh digit or a space never stands in the field over the code sent.
          maxLength={7}
          onChange={(raw) => props.code.onChange(signInCodeInput(raw))}
          value={props.code.value}
        />
        <ErrorText detail={props.code.error} />
      </Section>

      {props.warning ? <NoteRow text={props.warning} /> : null}
      {props.notice === null ? null : (
        <Text
          color={color.amber}
          modifiers={[padding(16, 8, 16, 0)]}
          style={{ typography: "bodySmall" }}
        >
          {props.notice}
        </Text>
      )}
      <ErrorText detail={props.error} />
      <RNHostView
        matchContents={{ vertical: true }}
        modifiers={[fillMaxWidth(), padding(16, 4, 16, 0)]}
      >
        <View
          accessibilityElementsHidden={!props.allowAgain}
          importantForAccessibility={props.allowAgain ? "auto" : "no-hide-descendants"}
          pointerEvents="none"
          style={{ opacity: props.allowAgain ? 1 : 0 }}
        >
          <NativeText style={allowAgainStyle}>{agentWords("consent.allowAgain")}</NativeText>
        </View>
      </RNHostView>
      <PrimaryButton
        disabled={
          busy ||
          props.selectionInvalid === true ||
          !props.label.trim() ||
          props.code.value.length !== 6
        }
        label={
          props.busy === "allow" ? agentWords("consent.allowing") : agentWords("consent.allow")
        }
        onPress={props.onAllow}
      />
      <Box contentAlignment="center" modifiers={[fillMaxWidth()]}>
        <TextButton enabled={!busy} onClick={props.onDeny}>
          <Text color={busy ? color.mutedDim : color.text}>
            {props.busy === "deny" ? agentWords("consent.denying") : accessCopy.notNow}
          </Text>
        </TextButton>
      </Box>
    </>
  );
}
