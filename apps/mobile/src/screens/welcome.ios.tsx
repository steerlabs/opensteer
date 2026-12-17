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
import { useState, type ReactNode } from "react";
import { color, displayDynamicTypeLimit } from "../theme.js";
import { isAddress } from "../ui/address-words.js";
import { AgentOrb } from "../ui/agent-orb.js";
import { ErrorText, Footer, Lines } from "./settings-form-primitives.ios.js";
import {
  shareMacLink,
  welcomeCopy,
  welcomePresentation,
  type WelcomePresentation,
  type WelcomeProps,
} from "./welcome-model.js";
import { WelcomeProviderButtons } from "./welcome-providers.js";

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
  // Opening, and back from the browser while sign-in finishes: one line under a spinner.
  const settling = view.mode === "opening" || view.waiting?.finishing === true;
  const signIn = view.signIn;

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
            {settling ? (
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
                {view.waiting === null ? null : <ProgressView />}
              </>
            )}
          </VStack>
          <ErrorText detail={view.failure} />
          {signIn === null ? null : (
            // The providers' own marks are drawn by React Native: SwiftUI has no Google "G".
            <VStack modifiers={[...bare(12, 0), frame({ maxWidth: Infinity })]}>
              <RNHostView matchContents={{ vertical: true }}>
                <WelcomeProviderButtons
                  disabled={signIn.disabled}
                  onChoose={(provider) => props.onAccount(provider)}
                  providers={signIn.providers}
                />
              </RNHostView>
            </VStack>
          )}
          {signIn === null ? null : (
            <VStack modifiers={[...bare(16, 0), frame({ maxWidth: Infinity })]} spacing={4}>
              <Text modifiers={[font({ textStyle: "subheadline" }), secondary, centred]}>
                {signIn.already}
              </Text>
              <Quiet
                disabled={signIn.disabled}
                label={signIn.otherWays}
                onPress={() => props.onAccount()}
              />
            </VStack>
          )}
          {view.waiting !== null && !view.waiting.finishing && props.onCancelSignIn ? (
            <Wide label={welcomeCopy.cancel} onPress={props.onCancelSignIn} prominent={false} />
          ) : null}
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
          {view.mode === "unreachable" &&
          view.cloudComputer &&
          props.onCloudComputer !== undefined ? (
            <Wide
              label={welcomeCopy.seeCloudComputer}
              onPress={props.onCloudComputer}
              prominent={false}
            />
          ) : null}
          {view.asleep && props.onRefresh !== undefined && props.onCantWake !== undefined ? (
            <VStack modifiers={[...bare(8, 0), frame({ maxWidth: Infinity })]}>
              <Quiet label={welcomeCopy.cantWake} onPress={props.onCantWake} soft />
            </VStack>
          ) : null}
          {view.mode === "unreachable" && view.help !== null ? (
            <WelcomeHelp help={view.help} />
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
            {/* Signing out isn't deleting anything, so it isn't drawn red. */}
            {props.onSignOut === undefined ? null : (
              <Button
                label={
                  props.signingOut
                    ? welcomeCopy.signingOut
                    : view.switchSignIn?.kind === "different"
                      ? view.switchSignIn.label
                      : welcomeCopy.signOut
                }
                modifiers={[disabled(props.signingOut === true)]}
                onPress={
                  // "Use a different sign-in" is a switch, not a plain sign-out.
                  view.switchSignIn?.kind === "different" && props.onSwitchSignIn !== undefined
                    ? () => props.onSwitchSignIn?.()
                    : props.onSignOut
                }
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

/** What else helps, behind its label ("Still not working?"), as the desktop app keeps it. */
function WelcomeHelp(props: {
  readonly help: NonNullable<WelcomePresentation["help"]>;
}): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <VStack modifiers={[...bare(8, 0), frame({ maxWidth: Infinity })]} spacing={8}>
      <Quiet label={props.help.label} onPress={() => setOpen((was) => !was)} soft />
      {open
        ? props.help.tips.map((tip) => (
            <Text key={tip} modifiers={[font({ textStyle: "subheadline" }), secondary, centred]}>
              {tip}
            </Text>
          ))
        : null}
    </VStack>
  );
}

/** A quiet way on beside the screen's own buttons: its words only, centred, a full touch target. */
function Quiet(props: {
  readonly disabled?: boolean;
  readonly label: string;
  readonly onPress: () => void;
  /** The soft ink for help beside the screen's own buttons; otherwise the accent. */
  readonly soft?: boolean;
}): ReactNode {
  return (
    <Button
      modifiers={[
        disabled(props.disabled === true),
        buttonStyle("borderless"),
        controlSize("large"),
        tint(props.soft === true ? color.textSoft : color.ember),
        frame({ maxWidth: Infinity }),
      ]}
      onPress={props.onPress}
    >
      <Text modifiers={[font({ textStyle: "subheadline", weight: "semibold" }), centred]}>
        {props.label}
      </Text>
    </Button>
  );
}
