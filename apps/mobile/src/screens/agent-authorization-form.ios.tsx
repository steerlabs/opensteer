import { accessCopy, agentUseWords } from "@opensteer/client/access";
import {
  Button,
  HStack,
  Image,
  ProgressView,
  RNHostView,
  Section,
  Spacer,
  Text,
  TextField,
  useNativeState,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityHidden,
  accessibilityHint,
  accessibilityLabel,
  autocorrectionDisabled,
  contentShape,
  disabled,
  font,
  foregroundStyle,
  lineLimit,
  shapes,
  dynamicTypeSize,
  keyboardType,
  monospacedDigit,
  opacity,
  textContentType,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import { useEffect, type ReactNode } from "react";
import { color, displayDynamicTypeLimit } from "../theme.js";
import {
  agentAuthorizationCode,
  agentAuthorizationLabelLimit,
  type AgentAuthorizationFormProps,
} from "./agent-authorization-form.types.js";
import { agentWords } from "@opensteer/client/host";
import { ExternalAgentMark } from "./external-agent-mark.js";
import { NativeSettingsSections } from "./native-settings-page.ios.js";
import { ErrorText, Footer, Lines } from "./settings-form-primitives.ios.js";
import { SettingsPageLayout } from "./settings-page-layout.js";
import { useStackedLayout } from "../ui/stacked-layout.js";

const secondary = foregroundStyle({ type: "hierarchical", style: "secondary" });

export function AgentAuthorizationForm(props: AgentAuthorizationFormProps): ReactNode {
  return (
    <SettingsPageLayout modal>
      <Body {...props} />
    </SettingsPageLayout>
  );
}

function Body(props: AgentAuthorizationFormProps): ReactNode {
  const stacked = useStackedLayout();
  if (props.kind === "loading")
    return (
      <Section>
        <HStack>
          <Spacer />
          <ProgressView />
          <Spacer />
        </HStack>
      </Section>
    );
  if (props.kind === "failed")
    return (
      <Section>
        <Lines detail={props.detail} title={props.title} />
        {props.onRetry === null ? null : (
          <Button label="Try again" modifiers={[tint(color.ember)]} onPress={props.onRetry} />
        )}
      </Section>
    );
  if (props.kind === "done")
    return (
      <Section>
        <HStack alignment="firstTextBaseline" spacing={10}>
          <Image
            color={props.approved ? color.green : color.muted}
            size={17}
            systemName={props.approved ? "checkmark.circle.fill" : "xmark.circle.fill"}
          />
          <Text modifiers={[font({ textStyle: "body" }), foregroundStyle(color.text)]}>
            {props.title}
          </Text>
          <Spacer />
        </HStack>
      </Section>
    );
  const busy = props.busy !== null;
  return (
    <>
      <Section>
        <VStack alignment="leading" spacing={8}>
          {props.mark === null ? null : (
            <RNHostView matchContents>
              <ExternalAgentMark
                initial={props.mark.initial}
                providerId={props.mark.providerId}
                size={38}
              />
            </RNHostView>
          )}
          <Text
            modifiers={[
              font({ textStyle: "title2", weight: "bold" }),
              dynamicTypeSize({ max: displayDynamicTypeLimit }),
              foregroundStyle(color.text),
            ]}
          >
            {props.title}
          </Text>
          <HStack alignment="firstTextBaseline" spacing={6}>
            {props.who.verified ? (
              <Image color={color.green} size={13} systemName="checkmark.seal.fill" />
            ) : null}
            <Text
              modifiers={[
                font({ textStyle: "subheadline" }),
                foregroundStyle(color.text),
                // A name cut off at a large text size could be any agent's.
                lineLimit(stacked ? 4 : 1),
              ]}
            >
              {props.who.heading}
            </Text>
          </HStack>
          {props.who.origins.map((line) => (
            <Text
              key={line}
              modifiers={[font({ textStyle: "subheadline" }), foregroundStyle(color.textSoft)]}
            >
              {line}
            </Text>
          ))}
          {props.destination === null ? null : (
            <Text modifiers={[secondary, font({ textStyle: "footnote" })]}>
              {props.destination}
            </Text>
          )}
          {props.who.warning === null ? (
            <Text modifiers={[font({ textStyle: "footnote" }), secondary]}>
              {agentUseWords.started}
            </Text>
          ) : (
            <Text modifiers={[font({ textStyle: "footnote", weight: "semibold" })]}>
              {props.who.warning}
            </Text>
          )}
          {props.sameAgent === null ? null : (
            <Text
              modifiers={[
                font({ textStyle: "footnote", weight: "semibold" }),
                foregroundStyle(color.amber),
              ]}
            >
              {props.sameAgent}
            </Text>
          )}
        </VStack>
      </Section>
      <NativeSettingsSections sections={props.sections} />
      {props.editing !== false ? (
        <Section
          footer={<Footer text={props.finePrint} />}
          title={agentWords("consent.name.title")}
        >
          <Name busy={busy} label={props.label} onLabel={props.onLabel} />
        </Section>
      ) : null}
      <Section title={agentAuthorizationCode.label}>
        <Text modifiers={[font({ textStyle: "footnote" }), secondary]}>{props.code.prompt}</Text>
        <Code busy={busy} code={props.code} />
        <ErrorText detail={props.code.error} />
      </Section>

      <Section
        footer={
          <Text
            modifiers={[
              font({ textStyle: "footnote" }),
              secondary,
              opacity(props.allowAgain ? 1 : 0),
              accessibilityHidden(!props.allowAgain),
            ]}
          >
            {agentWords("consent.allowAgain")}
          </Text>
        }
      >
        {props.warning ? (
          <Text modifiers={[font({ textStyle: "footnote", weight: "semibold" })]}>
            {props.warning}
          </Text>
        ) : null}
        {props.notice === null ? null : (
          <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(color.amber)]}>
            {props.notice}
          </Text>
        )}
        <ErrorText detail={props.error} />
        <Button
          label={props.busy === "deny" ? agentWords("consent.denying") : accessCopy.notNow}
          modifiers={[disabled(busy)]}
          onPress={props.onDeny}
        />
        <Button
          modifiers={[
            disabled(
              busy ||
                props.selectionInvalid === true ||
                !props.label.trim() ||
                props.code.value.length !== 6,
            ),
            tint(color.ember),
          ]}
          onPress={props.onAllow}
        >
          <HStack modifiers={[contentShape(shapes.rectangle())]}>
            <Text modifiers={[font({ textStyle: "body", weight: "semibold" })]}>
              {props.busy === "allow"
                ? agentWords("consent.allowing")
                : agentWords("consent.allow")}
            </Text>
            <Spacer />
          </HStack>
        </Button>
      </Section>
    </>
  );
}

function Name(props: {
  readonly busy: boolean;
  readonly label: string;
  readonly onLabel: (label: string) => void;
}): ReactNode {
  // Seeded once: the field owns its text, and edits flow back through onLabel.
  const text = useNativeState(props.label);
  return (
    <TextField
      maxLength={agentAuthorizationLabelLimit}
      modifiers={[autocorrectionDisabled(), disabled(props.busy)]}
      placeholder={agentWords("consent.name.placeholder")}
      text={text}
      onTextChange={props.onLabel}
    />
  );
}

/** The code typed or pasted: digits only, on the number pad, offered from Messages' code bar. */
function Code(props: {
  readonly busy: boolean;
  readonly code: Extract<AgentAuthorizationFormProps, { kind: "ready" }>["code"];
}): ReactNode {
  const text = useNativeState(props.code.value);
  // A paste such as "482 913" is kept as its digits, and the field shows what was kept.
  useEffect(() => {
    if (text.value !== props.code.value) text.set(props.code.value);
  }, [text, props.code.value]);
  return (
    <TextField
      modifiers={[
        keyboardType("numeric"),
        textContentType("oneTimeCode"),
        autocorrectionDisabled(),
        monospacedDigit(),
        font({ textStyle: "title3", weight: "semibold" }),
        accessibilityLabel(agentAuthorizationCode.label),
        accessibilityHint(agentAuthorizationCode.warning),
        disabled(props.busy),
      ]}
      placeholder={agentAuthorizationCode.placeholder}
      text={text}
      onTextChange={props.code.onChange}
    />
  );
}
