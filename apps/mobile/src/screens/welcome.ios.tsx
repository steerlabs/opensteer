import {
  Button,
  Form,
  Host,
  ProgressView,
  RNHostView,
  Section,
  Text,
  VStack,
} from "@expo/ui/swift-ui";
import {
  buttonBorderShape,
  buttonStyle,
  controlSize,
  disabled,
  dynamicTypeSize,
  font,
  foregroundStyle,
  frame,
  listRowBackground,
  listRowInsets,
  listRowSeparator,
  listStyle,
  multilineTextAlignment,
  refreshable,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import { color, displayDynamicTypeLimit } from "../theme.js";
import { isAddress } from "../ui/address-words.js";
import { AgentOrb } from "../ui/agent-orb.js";
import { ErrorText, Footer, Lines } from "./settings-form-primitives.ios.js";
import {
  shareMacLink,
  welcomeCopy,
  welcomePresentation,
  type WelcomeProps,
} from "./welcome-model.js";

const secondary = foregroundStyle({ type: "hierarchical", style: "secondary" });
const centred = multilineTextAlignment("center");
/** A row drawn on the page itself rather than on the section's plate. */
const bare = (top: number, bottom: number) => [
  listRowBackground("clear"),
  listRowSeparator("hidden"),
  listRowInsets({ bottom, leading: 0, top, trailing: 0 }),
];

export function Welcome(props: WelcomeProps): ReactNode {
  const view = welcomePresentation(props);
  const hintSwitch = view.switchSignIn?.kind === "hint" ? view.switchSignIn : null;
  const link = view.macLink;
  const canRefresh =
    (view.mode === "empty" || view.mode === "unreachable") && props.onRefresh !== undefined;

  return (
    <Host style={{ flex: 1 }} useViewportSizeMeasurement>
      <Form
        modifiers={[
          listStyle("insetGrouped"),
          ...(canRefresh ? [refreshable(async () => void (await props.onRefresh?.()))] : []),
        ]}
      >
        <Section>
          <VStack modifiers={[...bare(0, 12), frame({ maxWidth: Infinity })]} spacing={12}>
            <RNHostView matchContents>
              <AgentOrb size={56} />
            </RNHostView>
            {view.mode === "opening" ? (
              <>
                {view.failure === null ? <ProgressView /> : null}
                <Text modifiers={[font({ textStyle: "body" }), secondary, centred]}>
                  {view.title}
                </Text>
              </>
            ) : (
              <>
                {view.signInLine === null ? null : (
                  <Text modifiers={[font({ textStyle: "subheadline" }), secondary, centred]}>
                    {view.signInLine}
                  </Text>
                )}
                {view.mismatchLine === null ? null : (
                  <Text modifiers={[font({ textStyle: "body" }), secondary, centred]}>
                    {view.mismatchLine}
                  </Text>
                )}
                <Text
                  modifiers={[
                    font({ textStyle: "title", weight: "bold" }),
                    dynamicTypeSize({ max: displayDynamicTypeLimit }),
                    foregroundStyle(color.text),
                    centred,
                  ]}
                >
                  {view.title}
                </Text>
                {view.detail === null ? null : (
                  <Text modifiers={[font({ textStyle: "body" }), secondary, centred]}>
                    {view.detail}
                  </Text>
                )}
              </>
            )}
          </VStack>
          <ErrorText detail={view.failure} />
          {view.account === null ? null : (
            <Wide
              disabled={view.account.disabled || props.signingIn}
              label={view.account.label}
              onPress={props.onAccount}
              prominent
            />
          )}
          {view.mode === "empty" && hintSwitch !== null && props.onSwitchSignIn !== undefined ? (
            <Wide
              disabled={props.signingOut === true}
              label={hintSwitch.label}
              onPress={() => props.onSwitchSignIn?.(hintSwitch.provider)}
              prominent
            />
          ) : null}
          {view.mode === "empty" && link !== null ? (
            <Wide
              label={welcomeCopy.mac}
              onPress={() => shareMacLink(link)}
              prominent={hintSwitch === null}
            />
          ) : null}
          {view.mode === "empty" && props.onCloudComputer !== undefined ? (
            <Wide
              label={welcomeCopy.cloudComputer}
              onPress={props.onCloudComputer}
              prominent={link === null && hintSwitch === null}
            />
          ) : null}
          {(view.mode === "unreachable" || (view.mode === "opening" && view.failure !== null)) &&
          props.onRefresh !== undefined ? (
            <Wide
              disabled={props.refreshing === true}
              label={welcomeCopy.tryAgain}
              onPress={() => void props.onRefresh?.()}
              prominent
            />
          ) : null}
        </Section>

        {view.mode === "empty" || view.mode === "unreachable" ? (
          <Section footer={view.footer === null ? undefined : <Footer text={view.footer} />}>
            {view.signedInAs === null ? null : (
              <Lines
                detail="Opensteer account"
                title={view.signedInAs}
                {...(isAddress(view.signedInAs) ? { addressIn: "title" as const } : {})}
              />
            )}
            {props.onSignOut === undefined ? null : view.switchSignIn?.kind === "different" ? (
              <Button
                label={props.signingOut ? welcomeCopy.signingOut : view.switchSignIn.label}
                modifiers={[disabled(props.signingOut === true)]}
                onPress={props.onSignOut}
              />
            ) : (
              <Button
                label={props.signingOut ? welcomeCopy.signingOut : welcomeCopy.signOut}
                modifiers={[disabled(props.signingOut === true)]}
                onPress={props.onSignOut}
                role="destructive"
              />
            )}
          </Section>
        ) : null}
      </Form>
    </Host>
  );
}

function Wide(props: {
  readonly disabled?: boolean;
  readonly label: string;
  readonly onPress: () => void;
  readonly prominent: boolean;
}): ReactNode {
  return (
    <Button
      modifiers={[
        disabled(props.disabled === true),
        ...bare(12, 0),
        buttonStyle(props.prominent ? "borderedProminent" : "bordered"),
        buttonBorderShape("capsule"),
        controlSize("large"),
        tint(color.ember),
      ]}
      onPress={props.onPress}
    >
      <Text
        modifiers={[
          font({ textStyle: "headline" }),
          foregroundStyle(props.prominent ? color.inkOnEmber : color.ember),
          frame({ maxWidth: Infinity }),
        ]}
      >
        {props.label}
      </Text>
    </Button>
  );
}
