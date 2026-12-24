import {
  pluginOwnAppSteps,
  readPluginAccountReview,
  type PluginConnectField,
  type PluginConnectPick,
  type PluginConnectPress,
  type PluginConnectView,
  type PluginRequirementTarget,
} from "@opensteer/client/plugins";
import { usePluginConnect } from "@opensteer/client/react";
import type { HostClient } from "@opensteer/client/host";
import { useHeaderHeight } from "@react-navigation/elements";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  BackHandler,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from "react-native";
import { KeyboardAvoidingView, KeyboardController } from "react-native-keyboard-controller";
import Animated, { LayoutAnimationConfig } from "react-native-reanimated";
import { color, material, radius, space, touchTarget } from "../theme.js";
import { AddressText } from "../ui/address-text.js";
import { isAddress } from "../ui/address-words.js";
import { ChoiceMenu } from "../ui/choice-menu.js";
import { useCopy } from "../ui/copy-mark.js";
import { RowMarkIcon, type RowMark } from "../ui/integration-icon.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { appear, bubblePop, enter } from "../ui/motion.js";
import { useContentInsets } from "../ui/pane.js";
import { PluginFact } from "../ui/plugin-fact.js";
import {
  AppText,
  DisplayTitle,
  Field,
  monoFontFamily,
  PrimaryButton,
  QuietButton,
} from "../ui/primitives.js";
import { useCenteredContentInsets } from "../ui/screen.js";
import { SecretField } from "../ui/secret-field.js";
import { SheetGroup, sheetRow, sheetRowPressed } from "../ui/sheet-scroll.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { Symbol } from "../ui/symbol.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { usePluginRead } from "./use-plugin-read.js";

type Params = StaticScreenProps<{
  readonly deploymentId: string;
  readonly pluginId: string;
  readonly requirement: string;
  readonly scope: "app" | "user";
  /** `own-app` only adds an app of the person's own, to sign in with later. */
  readonly purpose?: "connect" | "own-app";
  /** The plugin was installed the moment before. */
  readonly installed?: boolean;
}>;

/**
 * Connecting an account to one plugin requirement, wherever it was asked for: the connect window
 * a computer shows, drawn for a phone. Leaving it leaves a sign-in in the browser running; only
 * Cancel ends it.
 */
export function PluginConnectScreen({ route }: Params): ReactNode {
  const {
    deploymentId,
    installed = false,
    pluginId,
    purpose = "connect",
    requirement,
    scope,
  } = route.params;
  const host = useAttachedHost(deploymentId);
  const target = useMemo(() => ({ pluginId, requirement, scope }), [pluginId, requirement, scope]);
  return host ? (
    <Connect
      deploymentId={deploymentId}
      host={host}
      installed={installed}
      purpose={purpose}
      target={target}
    />
  ) : (
    <DeploymentGate deploymentId={deploymentId} />
  );
}

function Connect({
  deploymentId,
  host,
  installed,
  purpose,
  target,
}: {
  readonly deploymentId: string;
  readonly host: HostClient;
  readonly installed: boolean;
  readonly purpose: "connect" | "own-app";
  readonly target: PluginRequirementTarget;
}) {
  const navigation = useNavigation();
  const mobile = useMobileClient();
  const surface = useMemo(() => mobile.pluginSignInSurface(), [mobile]);
  const read = usePluginRead(
    host,
    () => readPluginAccountReview(host, target),
    `plugin-account-review:${target.pluginId}:${target.requirement}:${target.scope}`,
    "what this plugin asks for",
    { pluginId: target.pluginId },
  );
  const review = read.data ?? null;
  const connecting = usePluginConnect({
    client: host,
    surface,
    target,
    review,
    purpose,
    onReviewChanged: () => void read.reload(),
    onConnected: () => undefined,
    onOpenAccount: () => navigation.navigate("SettingsAccount", { deploymentId }),
    onDone: () => {
      if (navigation.canGoBack()) navigation.goBack();
    },
  });
  const view: PluginConnectView =
    !review && read.error
      ? {
          ...connecting,
          loading: false,
          error: read.error,
          primary: { label: "Try again", press: () => void read.reload() },
        }
      : connecting;
  return (
    <ConnectWindow
      installed={installed}
      mark={
        review && {
          definitionId: review.requirement.provider,
          name: review.requirement.providerName,
          plugin: { hostClient: host, iconRef: review.plugin.iconRef },
        }
      }
      view={view}
    />
  );
}

const canPress = (press: PluginConnectPress | null): press is PluginConnectPress =>
  press !== null && !press.busy && !press.disabled;
const follow = ({ press, url }: PluginConnectPress) => {
  if (url) void Linking.openURL(url).catch(() => undefined);
  press();
};

/**
 * One screen of the window: its parts from the top, and at its foot the main button, which stays
 * where it is from the first screen to the last and stands on the keyboard while someone types.
 */
export function ConnectWindow({
  installed = false,
  mark,
  view,
}: {
  readonly installed?: boolean;
  /** Null until what the plugin asks for is read. */
  readonly mark: RowMark | null;
  readonly view: PluginConnectView;
}): ReactNode {
  const column = useCenteredContentInsets();
  const { bottom } = useContentInsets();
  const bar = useHeaderHeight();
  // On a phone on its side the button follows what it agrees to, which it would otherwise cover.
  const pinned = useWindowDimensions().height >= shortWindow;
  const { accounts, back, copy, fields, primary, ways } = view;
  const waiting = view.screen === "waiting" && primary?.busy === true;
  const scroll = useRef<ScrollViewInstance>(null);
  /** Where the fields stand, the one typed in, and what the keyboard leaves to read them in. */
  const typing = useRef({ at: null as number | null, room: 0, top: 0, fields: [] as Place[] });
  const reveal = () => {
    const { at, fields: places, room, top } = typing.current;
    const here = at === null ? undefined : places[at];
    if (at === null || !here) return;
    const next = (at + 1 < fields.length ? places[at + 1] : undefined) ?? here;
    const y = typingOffset(top + here.y, top + next.y + next.height, room);
    scroll.current?.scrollTo({ animated: false, y });
  };
  /** An account was picked, and what it asks for may stand below where the screen ends. */
  const picked = useRef(false);
  // Each screen starts at its own top.
  useEffect(() => scroll.current?.scrollTo({ animated: false, y: 0 }), [view.screen]);
  useSaid(view);
  useSystemBack(back);
  const submit = () => {
    if (canPress(primary) && !primary.url) follow(primary);
  };
  const foot = (
    <View
      style={[
        styles.foot,
        pinned ? column : styles.footFollowing,
        { paddingBottom: bottom + space[8] },
      ]}
    >
      {primary ? (
        <PrimaryButton
          busy={primary.busy === true}
          disabled={primary.disabled === true}
          label={primary.label}
          onPress={() => follow(primary)}
          prominent
          // Under way in the browser, not in this button.
          quietBusy={waiting}
        />
      ) : view.loading ? (
        <PrimaryButton busy label="Getting ready" onPress={() => undefined} prominent />
      ) : null}
      {/* Its line stays when it is empty, so the button above never shifts. */}
      <View style={styles.links}>
        {view.note ? (
          <AppText role="secondary" style={styles.note} tone="muted">
            {view.note}
          </AppText>
        ) : null}
        {back ? <QuietButton label="Back" onPress={back} tone="soft" /> : null}
        {view.links.map((link) => (
          <QuietButton
            disabled={link.disabled === true}
            key={link.label}
            label={link.label}
            onPress={() => follow(link)}
            tone="soft"
          />
        ))}
      </View>
    </View>
  );
  return (
    <KeyboardAvoidingView
      // iOS finds where it stands in the card. Android can ask before the bar above it is laid out,
      // and there the window's foot is the screen's: the bar's height is all it needs.
      automaticOffset={Platform.OS === "ios"}
      behavior="padding"
      // The foot's own rest below the button goes under the keyboard, not above it.
      keyboardVerticalOffset={(Platform.OS === "ios" ? 0 : bar) - bottom}
      style={styles.screen}
    >
      <LayoutAnimationConfig skipEntering>
        <ScrollView
          contentContainerStyle={[styles.content, column]}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => {
            if (!picked.current) return;
            picked.current = false;
            scroll.current?.scrollToEnd({ animated: true });
          }}
          // The keyboard comes up under it, and what is left for the fields gets shorter.
          onLayout={({ nativeEvent }) => {
            typing.current.room = nativeEvent.layout.height;
            reveal();
          }}
          ref={scroll}
          style={styles.scroll}
        >
          {/* It stays while the words under it change, so the screens read as one window. */}
          <View style={styles.mark}>
            {mark ? <RowMarkIcon mark={mark} size={markSize} /> : <View style={styles.markPlace} />}
            {view.screen === "done" ? (
              <Animated.View entering={bubblePop} style={styles.tick}>
                <Symbol name="checkmark" size={13} tint={color.background} weight="bold" />
              </Animated.View>
            ) : null}
          </View>
          <Animated.View
            entering={enter}
            key={mark ? view.screen : "reading"}
            onLayout={({ nativeEvent }) => (typing.current.top = nativeEvent.layout.y)}
            style={styles.parts}
          >
            <View style={styles.head}>
              {view.step ? (
                <View
                  accessibilityLabel={`Step ${view.step} of ${pluginOwnAppSteps}`}
                  accessible
                  style={styles.steps}
                >
                  {Array.from({ length: pluginOwnAppSteps }, (_, index) => (
                    <View
                      key={index}
                      style={[styles.step, index < view.step! && styles.stepReached]}
                    />
                  ))}
                  <AppText role="caption" tone="muted">
                    Step {view.step} of {pluginOwnAppSteps}
                  </AppText>
                </View>
              ) : installed && view.screen === "connect" ? (
                <View style={styles.steps}>
                  <Symbol name="checkmark" size={13} tint={color.green} />
                  <AppText role="caption" tone="muted">
                    Installed. Now connect it.
                  </AppText>
                </View>
              ) : null}
              <View accessibilityRole="header">
                <DisplayTitle size="small">{view.title}</DisplayTitle>
              </View>
              {view.text ? (
                <View style={styles.text}>
                  {waiting ? <ActivityIndicator color={color.muted} /> : null}
                  <AppText style={styles.textWords} tone="soft">
                    {view.text}
                  </AppText>
                </View>
              ) : null}
            </View>
            {view.facts.length ? (
              <View style={styles.facts}>
                {view.facts.map((fact) => (
                  <PluginFact fact={fact} key={fact.key} />
                ))}
              </View>
            ) : null}
            {accounts ? (
              <AccountPick
                pick={{
                  ...accounts,
                  pick: (value) => {
                    picked.current = true;
                    accounts.pick(value);
                  },
                }}
              />
            ) : null}
            {ways ? <MenuField pick={ways} /> : null}
            {copy ? <CopyValue label={copy.label} value={copy.value} /> : null}
            {view.permissions.length ? <Permissions permissions={view.permissions} /> : null}
            {fields.map((field, index) => (
              <View
                key={field.key}
                onLayout={({ nativeEvent }) => (typing.current.fields[index] = nativeEvent.layout)}
              >
                <ConnectField
                  field={field}
                  last={index === fields.length - 1}
                  onSubmit={submit}
                  onTyping={(on) => {
                    if (on) typing.current.at = index;
                    else if (typing.current.at === index) typing.current.at = null;
                    reveal();
                  }}
                />
              </View>
            ))}
            {/* With what it is about, not at the foot, where a long one would move the button. */}
            {view.error ? (
              <Animated.View
                accessibilityRole="alert"
                entering={appear}
                onLayout={() => scroll.current?.scrollToEnd({ animated: true })}
              >
                <AppText role="secondary" tone="danger">
                  {view.error}
                </AppText>
              </Animated.View>
            ) : null}
          </Animated.View>
          {pinned ? null : foot}
        </ScrollView>
        {pinned ? foot : null}
      </LayoutAnimationConfig>
    </KeyboardAvoidingView>
  );
}

interface Place {
  readonly height: number;
  readonly y: number;
}
/**
 * How far to scroll in `room` for the field typed in, from its `top`, and the next, to its `end`.
 * Where there is no room for both, it is the one typed in.
 */
export const typingOffset = (top: number, end: number, room: number) =>
  Math.max(0, Math.min(top, end + space[12] - room));

/** What changed is said aloud and felt: the control that led here may be gone. */
function useSaid({ error, screen, text, title }: PluginConnectView): void {
  const words = error ?? [title, text].filter(Boolean).join(". ");
  const last = useRef(words);
  useEffect(() => {
    if (last.current === words) return;
    last.current = words;
    AccessibilityInfo.announceForAccessibility(words);
  }, [words]);
  useEffect(() => {
    if (screen === "done") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }, [screen]);
  useEffect(() => {
    if (error) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
  }, [error]);
}

/** Android's Back takes one step back in setup, and closes the window from its first screen. */
function useSystemBack(back: (() => void) | null): void {
  const latest = useRef(back);
  latest.current = back;
  const steps = back !== null;
  useFocusEffect(
    useCallback(() => {
      if (!steps) return;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        latest.current?.();
        return true;
      });
      return () => subscription.remove();
    }, [steps]),
  );
}

/** Saved accounts to use, one of them chosen, as a list whose names are read whole. */
function AccountPick({ pick }: { readonly pick: PluginConnectPick }): ReactNode {
  return (
    <View accessibilityLabel={pick.label} accessibilityRole="radiogroup">
      <SheetGroup>
        {pick.choices.map((choice) => {
          const checked = choice.value === pick.value;
          return (
            <Pressable
              accessibilityRole="radio"
              accessibilityState={{ checked }}
              key={choice.value}
              onPress={() => pick.pick(choice.value)}
              style={({ pressed }) => [sheetRow, pressed && sheetRowPressed]}
            >
              <View style={styles.words}>
                <AppText role={checked ? "bodyMedium" : "body"}>{choice.label}</AppText>
                {choice.detail ? (
                  <AppText role="secondary" tone="muted">
                    {choice.detail}
                  </AppText>
                ) : null}
              </View>
              {checked ? <Symbol name="checkmark" size={15} tint={color.ember} /> : null}
            </Pressable>
          );
        })}
      </SheetGroup>
    </View>
  );
}

/** One of a few answers, named beside its label and changed in the platform's own menu. */
function MenuField({
  pick,
}: {
  readonly pick: Pick<PluginConnectPick, "choices" | "label" | "pick" | "value">;
}): ReactNode {
  const chosen = pick.choices.find(({ value }) => value === pick.value)?.label ?? "Choose…";
  return (
    <View style={styles.menuField}>
      <AppText role="secondaryMedium" tone="soft">
        {pick.label}
      </AppText>
      <ChoiceMenu
        accessibilityLabel={`${pick.label}, ${chosen}`}
        choices={pick.choices.map(({ label, value }) => ({ id: value, title: label }))}
        label={chosen}
        onChoose={pick.pick}
      />
    </View>
  );
}

/** Something to paste at the service: the whole of it copies. */
function CopyValue({ label, value }: { readonly label: string; readonly value: string }) {
  const { copied, copy } = useCopy({ onFailure: () => Alert.alert("Couldn’t copy", value) });
  const stacked = useStackedLayout();
  return (
    <Pressable
      accessibilityHint="Copies it"
      accessibilityLabel={copied ? "Copied" : `${label}, ${value}`}
      accessibilityRole="button"
      onPress={() => void copy(value)}
      style={({ pressed }) => [
        styles.copy,
        stacked ? styles.copyStacked : styles.copyRow,
        pressed && styles.pressed,
      ]}
    >
      <View style={stacked ? undefined : styles.words}>
        <AddressText role="secondary" style={styles.mono} value={value} />
      </View>
      <AppText role="secondaryMedium" tone="ember">
        {copied ? "Copied" : "Copy"}
      </AppText>
    </Pressable>
  );
}

function Permissions({ permissions }: { readonly permissions: readonly string[] }): ReactNode {
  const [shown, setShown] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityLabel={`Permissions it needs, ${permissions.length}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: shown }}
        onPress={() => setShown((current) => !current)}
        style={({ pressed }) => [styles.disclosure, pressed && styles.disclosurePressed]}
      >
        <AppText role="secondary" tone="soft">
          Permissions it needs
        </AppText>
        <AppText role="secondary" tone="muted">
          {permissions.length}
        </AppText>
        <Symbol name={shown ? "chevron.up" : "chevron.down"} size={12} tint={color.muted} />
      </Pressable>
      {shown ? (
        <Animated.View entering={enter} style={styles.permissions}>
          {permissions.map((permission) =>
            isAddress(permission) ? (
              <AddressText key={permission} role="caption" style={styles.mono} value={permission} />
            ) : (
              <AppText key={permission} role="caption" style={styles.mono}>
                {permission}
              </AppText>
            ),
          )}
        </Animated.View>
      ) : null}
    </View>
  );
}

function ConnectField({
  field,
  last,
  onSubmit,
  onTyping,
}: {
  readonly field: PluginConnectField;
  readonly last: boolean;
  readonly onSubmit: () => void;
  readonly onTyping: (on: boolean) => void;
}): ReactNode {
  const label = field.optional ? `${field.label} (optional)` : field.label;
  if (field.choices)
    return (
      <MenuField
        pick={{
          label,
          choices: field.choices.map((value) => ({ value, label: value, detail: null })),
          value: field.value,
          pick: field.change,
        }}
      />
    );
  const Input = field.secret ? SecretField : Field;
  return (
    <Input
      {...(field.description ? { hint: field.description } : {})}
      input={{
        autoCapitalize: "none",
        autoComplete: "off",
        autoCorrect: false,
        keyboardType: field.numeric ? "decimal-pad" : "default",
        onBlur: () => onTyping(false),
        onChangeText: field.change,
        onFocus: () => onTyping(true),
        // The keyboard's own key goes on to the next field, and from the last does what the
        // button does.
        onSubmitEditing: last ? onSubmit : () => KeyboardController.setFocusTo("next"),
        returnKeyType: last ? "done" : "next",
        spellCheck: false,
        submitBehavior: last ? "blurAndSubmit" : "submit",
        // A name over a hidden code reads to iOS as a website's login, unless neither is one.
        textContentType: "oneTimeCode",
        value: field.value,
      }}
      label={label}
    />
  );
}

/** Shorter than any phone held upright. */
const shortWindow = 480;
const markSize = 56;
const tickSize = 24;

const styles = StyleSheet.create({
  content: { flexGrow: 1, paddingTop: space[16] },
  copy: {
    ...material.plate,
    borderRadius: radius.md,
    gap: space[12],
    minHeight: touchTarget + space[12],
    paddingHorizontal: space[14],
    paddingVertical: space[10],
  },
  copyRow: { alignItems: "center", flexDirection: "row" },
  // The address takes the whole width, with Copy under it.
  copyStacked: { alignItems: "stretch" },
  disclosure: {
    alignItems: "center",
    alignSelf: "flex-start",
    borderRadius: radius.sm,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
  },
  disclosurePressed: { opacity: 0.6 },
  facts: { gap: space[16] },
  foot: { gap: space[4], paddingTop: space[12] },
  footFollowing: { marginTop: "auto" },
  head: { gap: space[8] },
  links: {
    alignContent: "center",
    alignItems: "center",
    columnGap: space[8],
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    minHeight: touchTarget,
  },
  mark: { height: markSize, marginBottom: space[20], width: markSize },
  markPlace: {
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.lg,
    height: markSize,
    width: markSize,
  },
  menuField: { alignItems: "flex-start", gap: space[6] },
  mono: { fontFamily: monoFontFamily },
  note: { flexShrink: 1, textAlign: "center" },
  parts: { gap: space[24], paddingBottom: space[24] },
  permissions: { gap: space[8], paddingTop: space[4] },
  pressed: { backgroundColor: color.surfacePressed },
  screen: { backgroundColor: color.background, flex: 1 },
  scroll: { flex: 1 },
  step: { backgroundColor: color.lineStrong, borderRadius: radius.full, height: 4, width: 24 },
  stepReached: { backgroundColor: color.ember },
  steps: { alignItems: "center", flexDirection: "row", gap: space[6] },
  text: { alignItems: "center", flexDirection: "row", gap: space[10] },
  textWords: { flexShrink: 1 },
  // Cut out of the mark's corner by a ring of the ground it stands on.
  tick: {
    alignItems: "center",
    backgroundColor: color.green,
    borderColor: color.background,
    borderRadius: radius.full,
    borderWidth: 2,
    bottom: -space[6],
    height: tickSize,
    justifyContent: "center",
    position: "absolute",
    right: -space[6],
    width: tickSize,
  },
  words: { flex: 1, minWidth: 0 },
});
