import { SelectableText, useInSelectableText } from "@opensteer/mobile-selectable-text";
import { useEffect, type ReactNode } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import {
  color,
  material,
  controlFontScaleLimit,
  displayFontScaleLimit,
  heroFontScaleLimit,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import { AddressSentence } from "./address-text.js";
import { useCopy } from "./copy-mark.js";
import { useAppForeground } from "./foreground.js";
import { useReduceMotion } from "./reduce-motion.js";
import { plainSentence, type SentencePart } from "./sentence-parts.js";

/**
 * The pieces every screen is built from.
 *
 * There is no component here that only decorates. A pressed state, a spinner,
 * a status dot and its pulse each answer something the person did or needs to
 * know, and nothing here moves for any other reason.
 */

export type TextRole = keyof typeof type;

export function AppText(props: {
  /** What the text means beyond its words, for a screen reader: a phone has no tooltip. */
  readonly accessibilityHint?: string;
  readonly accessibilityLabel?: string;
  /**
   * Break a title's lines evenly, never leaving one word alone on its last line: UIKit's
   * push-out strategy and Android's balanced breaking, as the web's `text-wrap: balance`.
   */
  readonly balanced?: boolean;
  readonly children: ReactNode;
  /** Which end a one-line text gives up; `head` keeps the newest words of a live caption, `middle` both ends of a name. */
  readonly ellipsizeMode?: "head" | "middle" | "tail";
  /** Set only where a fixed-height control would clip the text it holds. */
  readonly maxFontSizeMultiplier?: number;
  /** Never hyphenate on Android, whatever its default: set by `AddressText` (`address-text.tsx`). */
  readonly noHyphens?: boolean;
  /** Part of the text around it: no style or tone of its own, inheriting the surrounding text's. */
  readonly inline?: boolean;
  readonly numberOfLines?: number;
  readonly selectable?: boolean;
  readonly role?: TextRole;
  readonly tone?: "default" | "soft" | "muted" | "ember" | "emberDim" | "danger";
  readonly style?: StyleProp<TextStyle>;
}): ReactNode {
  const role = props.role ?? "body";
  const inSelectable = useInSelectableText();
  const resolvedStyle =
    props.inline === true
      ? props.style
      : [type[role], { color: textTone(props.tone ?? "default") }, props.style];
  if (props.selectable === true || inSelectable) {
    return (
      <SelectableText
        accessibilityHint={props.accessibilityHint}
        accessibilityLabel={props.accessibilityLabel}
        {...(props.noHyphens === true ? { android_hyphenationFrequency: "none" as const } : {})}
        {...(props.balanced === true
          ? { lineBreakStrategyIOS: "push-out" as const, textBreakStrategy: "balanced" as const }
          : {})}
        ellipsizeMode={props.ellipsizeMode}
        maxFontSizeMultiplier={props.maxFontSizeMultiplier}
        numberOfLines={props.numberOfLines}
        selectable
        selectionColor={color.selectionHighlight}
        style={resolvedStyle}
      >
        {props.children}
      </SelectableText>
    );
  }
  return (
    <Text
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel}
      {...(props.noHyphens === true ? { android_hyphenationFrequency: "none" as const } : {})}
      {...(props.balanced === true
        ? { lineBreakStrategyIOS: "push-out" as const, textBreakStrategy: "balanced" as const }
        : {})}
      ellipsizeMode={props.ellipsizeMode}
      maxFontSizeMultiplier={props.maxFontSizeMultiplier}
      numberOfLines={props.numberOfLines}
      selectable={props.selectable}
      style={resolvedStyle}
    >
      {props.children}
    </Text>
  );
}

/**
 * A screen's display title, the only way one is drawn (`tests/mobile-display-title.test.ts`): it
 * grows only as far as `displayFontScaleLimit`, where its widest word fits the narrowest phone, so
 * it never breaks inside a word, at any text size.
 */
export function DisplayTitle(props: {
  readonly children: ReactNode;
  /**
   * The type scale's large display title (the default) or its small one; or Home's question in
   * the display face, at the size its stage asks for. The question grows only to
   * `heroFontScaleLimit` and breaks its lines evenly, so no word stands alone on the last.
   */
  readonly size?: "large" | "small" | HeroSize;
  readonly style?: StyleProp<TextStyle>;
}): ReactNode {
  const size = props.size ?? "large";
  const hero = size !== "large" && size !== "small";
  return (
    <AppText
      balanced={hero}
      maxFontSizeMultiplier={hero ? heroFontScaleLimit : displayFontScaleLimit}
      role={hero ? size : size === "small" ? "displaySmall" : "displayLarge"}
      style={props.style}
    >
      {props.children}
    </AppText>
  );
}

/** The sizes of Home's question: by default, on a short stage, and centred in a wide pane. */
export type HeroSize = "hero" | "heroCompact" | "heroWide";

function textTone(tone: "default" | "soft" | "muted" | "ember" | "emberDim" | "danger"): string {
  switch (tone) {
    case "danger":
      return color.red;
    case "ember":
      return color.ember;
    case "emberDim":
      return color.emberDim;
    case "muted":
      return color.muted;
    case "soft":
      return color.textSoft;
    case "default":
      return color.text;
  }
}

/**
 * A set of rows that belong together, drawn as one plate with a hairline
 * between each row — the shape the web's directory,
 * its option rows and its settings groups all share.
 *
 * It is what turns a stack of text into a list: the frame says where the list
 * starts and stops, so no row has to shout to be seen as one.
 */
export function RowGroup(props: { readonly children: readonly ReactNode[] }): ReactNode {
  const rows = props.children.filter((row) => row !== null && row !== false);
  return (
    <View style={styles.rowGroup}>
      {rows.map((row, index) => (
        // A group's rows are written out at the call site in a fixed order, so
        // the position in the frame is the identity: nothing here reorders.
        <View key={index} style={index === 0 ? undefined : styles.rowGroupSeparated}>
          {row}
        </View>
      ))}
    </View>
  );
}

/**
 * The name of a group of rows. It is sentence case in the quiet weight because
 * it is a signpost, not a heading: the rows under it are the screen's subject
 * and nothing above them should compete.
 */
export function SectionLabel(props: { readonly children: string }): ReactNode {
  return (
    <AppText role="secondaryMedium" tone="muted">
      {props.children}
    </AppText>
  );
}

export function PrimaryButton(props: {
  readonly busy?: boolean;
  /**
   * Sizes the button to its label instead of the line it sits on. A full-width
   * ember bar is the loudest thing a screen can hold, which is right for the
   * one action a step exists for and wrong for an action offered beside a list.
   */
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onPress: () => void;
  /** The platform's large capsule, for the one action a whole screen leads to. */
  readonly prominent?: boolean;
  /** Busy keeps the label: an attempt the screen itself reports, such as Try again. */
  readonly quietBusy?: boolean;
}): ReactNode {
  const disabled = props.disabled === true || props.busy === true;
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ busy: props.busy ?? false, disabled }}
      disabled={disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.primaryButton,
        props.compact === true && styles.buttonCompact,
        props.prominent === true && styles.buttonProminent,
        pressed && styles.primaryButtonPressed,
        disabled && styles.buttonDisabled,
      ]}
    >
      {props.busy === true && props.quietBusy !== true ? (
        <ActivityIndicator color={color.inkOnEmber} />
      ) : (
        <Text
          maxFontSizeMultiplier={controlFontScaleLimit}
          style={[type.action, styles.primaryButtonLabel]}
        >
          {props.label}
        </Text>
      )}
    </Pressable>
  );
}

export function SecondaryButton(props: {
  readonly accessibilityLabel?: string;
  readonly busy?: boolean;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  /** Its words; one that holds an address comes as parts (`sentence-parts.ts`). */
  readonly label: string | readonly SentencePart[];
  /** A mark drawn before the words, such as a sign-in provider's logo; never read aloud. */
  readonly mark?: ReactNode;
  readonly onPress: () => void;
  /** The platform's large capsule, for the ways a whole screen leads on (`PrimaryButton`'s). */
  readonly prominent?: boolean;
  /** Red for an act that takes something away, so the colour is the warning. */
  readonly tone?: "default" | "danger";
}): ReactNode {
  const danger = props.tone === "danger";
  const accessibilityLabel =
    props.accessibilityLabel ??
    (typeof props.label === "string" ? undefined : plainSentence(props.label));
  const marked = props.mark !== undefined && props.mark !== null;
  const words =
    typeof props.label === "string" ? (
      // A label a person reads whole: it wraps inside the button, which grows to hold it.
      <Text
        maxFontSizeMultiplier={controlFontScaleLimit}
        style={[
          styles.centredLabel,
          props.compact === true ? type.secondaryMedium : type.action,
          danger ? styles.secondaryButtonDangerLabel : styles.secondaryButtonLabel,
          marked && styles.markedWords,
        ]}
      >
        {props.label}
      </Text>
    ) : (
      <AddressSentence
        maxFontSizeMultiplier={controlFontScaleLimit}
        parts={props.label}
        role={props.compact === true ? "secondaryMedium" : "action"}
        style={[
          styles.centredLabel,
          danger ? styles.secondaryButtonDangerLabel : styles.secondaryButtonLabel,
          marked && styles.markedWords,
        ]}
      />
    );
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ busy: props.busy ?? false, disabled: props.disabled ?? false }}
      disabled={props.disabled === true || props.busy === true}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.secondaryButton,
        props.compact === true && styles.buttonCompact,
        props.prominent === true && styles.buttonProminent,
        danger && styles.secondaryButtonDanger,
        pressed && (danger ? styles.secondaryButtonDangerPressed : styles.secondaryButtonPressed),
        (props.disabled === true || props.busy === true) && styles.buttonDisabled,
      ]}
    >
      {props.busy === true ? (
        <ActivityIndicator color={danger ? color.red : color.ember} />
      ) : marked ? (
        <View style={styles.markedLabel}>
          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            {props.mark}
          </View>
          {words}
        </View>
      ) : (
        words
      )}
    </Pressable>
  );
}

/**
 * A quiet way on beside a screen's own buttons — "Can't wake it?", "Other ways to sign in": its
 * words only, at a full touch target, so it is easy to reach and never competes with them.
 */
export function QuietButton(props: {
  readonly accessibilityHint?: string;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onPress: () => void;
  /** The accent for a way on that leads somewhere; the soft ink for help beside the screen's own. */
  readonly tone?: "ember" | "soft";
}): ReactNode {
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled ?? false }}
      disabled={props.disabled === true}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.quietButton,
        pressed && styles.rowPressed,
        props.disabled === true && styles.buttonDisabled,
      ]}
    >
      <Text
        maxFontSizeMultiplier={controlFontScaleLimit}
        style={[
          type.secondaryMedium,
          styles.centredLabel,
          { color: props.tone === "soft" ? color.textSoft : color.ember },
        ]}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * One of the doors on the Deployments empty state, and the rows of the
 * add-deployment sheet: a title, and the sentence that says who it is for.
 */
export function ChoiceRow(props: {
  readonly description: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly title: string;
}): ReactNode {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled ?? false }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.choiceRow,
        pressed && styles.rowPressed,
        props.disabled === true && styles.buttonDisabled,
      ]}
    >
      <AppText role="bodyMedium">{props.title}</AppText>
      <AppText role="secondary" tone="muted">
        {props.description}
      </AppText>
    </Pressable>
  );
}

/**
 * One setting that is on or off, stated as what it turns on. The label is the
 * whole control: there is no second line explaining what a switch does, because
 * a switch that needs one is named wrong.
 */
export function SwitchRow(props: {
  /** What turning it on costs or changes, in one line under the label. */
  readonly detail?: string | null;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onChange: (value: boolean) => void;
  readonly value: boolean;
}): ReactNode {
  return (
    <View style={styles.switchRow}>
      {props.detail ? (
        <View style={styles.switchLabel}>
          <AppText role="body">{props.label}</AppText>
          <AppText role="caption" tone="muted">
            {props.detail}
          </AppText>
        </View>
      ) : (
        <AppText role="body" style={styles.switchLabel}>
          {props.label}
        </AppText>
      )}
      <Toggle
        {...(props.detail ? { accessibilityHint: props.detail } : {})}
        accessibilityLabel={props.label}
        disabled={props.disabled}
        onChange={props.onChange}
        value={props.value}
      />
    </View>
  );
}

/** The platform switch in the app's colours, for a row that lays out its own label. */
export function Toggle(props: {
  readonly accessibilityHint?: string | undefined;
  readonly accessibilityLabel: string;
  readonly disabled?: boolean | undefined;
  readonly onChange: (value: boolean) => void;
  readonly value: boolean;
}): ReactNode {
  return (
    <Switch
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      ios_backgroundColor={color.surfaceRaised}
      onValueChange={props.onChange}
      thumbColor={color.text}
      trackColor={{ false: color.surfaceRaised, true: color.ember }}
      value={props.value}
    />
  );
}

/**
 * One state, as a colour. With `live` it breathes: that is the whole of how the
 * app says something is happening right now rather than merely being in a
 * state, and it is the one motion on screen that is not answering a touch — so
 * it is slow, shallow, and kept for work in progress and connections being
 * made. Reanimated skips it for anyone who has asked the system for less
 * movement; the colour alone still says the state.
 */
export function StatusDot(props: {
  readonly live?: boolean;
  /** Points across; a task's line uses the smaller dot beside its words. */
  readonly size?: 6 | 8;
  /** `ember` is the agent itself at work somewhere, as a live computer-use session is. */
  readonly tone: "green" | "amber" | "red" | "muted" | "ember";
  /** Drawn as a ring rather than filled: something stopped, which no colour alone can say. */
  readonly ring?: boolean;
  /** How strongly the fill reads; a settled subagent's dot is the muted one at 70%. */
  readonly opacity?: number;
}): ReactNode {
  const reduceMotion = useReduceMotion();
  const foreground = useAppForeground();
  const breathing = props.live === true && !reduceMotion && foreground;
  const opacity = useSharedValue(1);

  useEffect(() => {
    if (!breathing) {
      opacity.value = 1;
      return;
    }
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.35, { duration: 900, easing: Easing.inOut(Easing.sin) }),
        withTiming(1, { duration: 900, easing: Easing.inOut(Easing.sin) }),
      ),
      -1,
    );
    return () => {
      cancelAnimation(opacity);
      opacity.value = 1;
    };
  }, [breathing, opacity]);

  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      style={[
        styles.statusDot,
        props.size === undefined ? null : { height: props.size, width: props.size },
        props.ring === true
          ? { borderColor: dotColor(props.tone), borderWidth: 1.5 }
          : { backgroundColor: dotColor(props.tone) },
        animated,
        // After the breathing, which holds a still dot at full strength.
        props.opacity === undefined ? null : { opacity: props.opacity },
      ]}
    />
  );
}

/**
 * Three dots rising in turn: someone composing a message. Under Reduce Motion
 * they hold still at a middle ink, which still reads as a message on its way.
 * `inline` is the same dots at the size of the words they follow, for a line
 * of text that is still being worked on.
 */
/** `still` holds the dots at full colour: the work is said, not claimed as happening now. */
export function TypingDots(props: {
  readonly inline?: boolean;
  readonly still?: boolean;
}): ReactNode {
  const inline = props.inline === true;
  const still = props.still === true;
  const foreground = useAppForeground();
  return (
    <View style={inline ? styles.typingDotsInline : styles.typingDots}>
      <TypingDot active={foreground} delay={0} inline={inline} still={still} />
      <TypingDot active={foreground} delay={150} inline={inline} still={still} />
      <TypingDot active={foreground} delay={300} inline={inline} still={still} />
    </View>
  );
}

function TypingDot(props: {
  readonly active: boolean;
  readonly delay: number;
  readonly inline: boolean;
  readonly still: boolean;
}): ReactNode {
  const reduceMotion = useReduceMotion();
  const opacity = useSharedValue(props.still ? 1 : reduceMotion ? 0.6 : 0.3);
  useEffect(() => {
    if (props.still) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    if (reduceMotion) {
      opacity.value = 0.6;
      return;
    }
    if (!props.active) return;
    opacity.value = withDelay(
      props.delay,
      withRepeat(
        withSequence(
          withTiming(1, { duration: 360, easing: Easing.inOut(Easing.sin) }),
          withTiming(0.3, { duration: 360, easing: Easing.inOut(Easing.sin) }),
        ),
        -1,
      ),
    );
    return () => cancelAnimation(opacity);
  }, [opacity, props.active, props.delay, props.still, reduceMotion]);
  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View style={[props.inline ? styles.typingDotInline : styles.typingDot, animated]} />
  );
}

function dotColor(tone: "green" | "amber" | "red" | "muted" | "ember"): string {
  switch (tone) {
    case "ember":
      return color.ember;
    case "amber":
      return color.amber;
    case "green":
      return color.green;
    case "muted":
      return color.muted;
    case "red":
      return color.red;
  }
}

export function Field(props: {
  readonly hint?: string;
  readonly hintPosition?: "before" | "after";
  readonly label: string;
  readonly input: TextInputProps;
  /** A small control at the field's end, inside its border, that belongs with what is typed. */
  readonly trailing?: ReactNode;
}): ReactNode {
  const hint =
    props.hint === undefined ? null : (
      <AppText role="caption" tone="muted">
        {props.hint}
      </AppText>
    );
  return (
    <View style={styles.field}>
      <AppText role="secondaryMedium" tone="soft">
        {props.label}
      </AppText>
      {props.hintPosition === "before" ? hint : null}
      {props.trailing === undefined ? (
        <FieldInput {...props} style={styles.input} />
      ) : (
        <View style={[styles.input, styles.inputWithTrailing]}>
          <FieldInput {...props} style={styles.inputInner} />
          {props.trailing}
        </View>
      )}
      {props.hintPosition === "before" ? null : hint}
    </View>
  );
}

function FieldInput(props: {
  readonly hint?: string;
  readonly label: string;
  readonly input: TextInputProps;
  readonly style: TextInputProps["style"];
}): ReactNode {
  return (
    <TextInput
      accessibilityHint={props.hint}
      accessibilityLabel={props.label}
      {...props.input}
      cursorColor={color.ember}
      maxFontSizeMultiplier={controlFontScaleLimit}
      placeholderTextColor={color.muted}
      selectionColor={color.ember}
      // No line height: iOS sets a field's text low inside a fixed one, and cuts off its tails.
      style={[{ fontSize: type.body.fontSize, fontWeight: type.body.fontWeight }, props.style]}
    />
  );
}

/**
 * What happened, and what to do next. Both halves are required: a failure with
 * no next step is a dead end, and this app has none.
 */
export function Notice(props: {
  readonly action?: { readonly label: string; readonly onPress: () => void };
  readonly secondaryAction?: { readonly label: string; readonly onPress: () => void };
  /** Its sentence; one that holds an address comes as parts (`sentence-parts.ts`). */
  readonly detail: string | readonly SentencePart[] | null;
  readonly title: string;
  readonly tone?: "danger" | "neutral";
}): ReactNode {
  const danger = props.tone !== "neutral";
  return (
    <View style={[styles.notice, danger ? styles.noticeDanger : styles.noticeNeutral]}>
      <AppText role="secondaryMedium" tone={danger ? "danger" : "default"}>
        {props.title}
      </AppText>
      {typeof props.detail === "string" ? (
        <AppText role="secondary" tone="soft">
          {props.detail}
        </AppText>
      ) : props.detail === null ? null : (
        <AddressSentence parts={props.detail} role="secondary" tone="soft" />
      )}
      {props.action === undefined &&
      props.secondaryAction === undefined ? null : props.secondaryAction === undefined ? (
        <SecondaryButton label={props.action!.label} onPress={props.action!.onPress} />
      ) : (
        <View style={styles.noticeActions}>
          {props.action === undefined ? null : (
            <View style={styles.noticeActionButton}>
              <SecondaryButton label={props.action.label} onPress={props.action.onPress} />
            </View>
          )}
          <View style={styles.noticeActionButton}>
            <SecondaryButton
              label={props.secondaryAction.label}
              onPress={props.secondaryAction.onPress}
            />
          </View>
        </View>
      )}
    </View>
  );
}

/**
 * A small control that states one current choice and opens the sheet that
 * changes it. The label is the choice, never the category: "Supervised", not
 * "Access: Supervised".
 */
export function Chip(props: {
  readonly accessibilityLabel: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  const disabled = props.disabled === true || props.busy === true;
  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={space[6]}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.chip,
        pressed && styles.chipPressed,
        disabled && styles.buttonDisabled,
      ]}
    >
      <Text maxFontSizeMultiplier={controlFontScaleLimit} style={[type.caption, styles.chipLabel]}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/** The one place text stops wrapping: a command or a file is one long line. */
export const monoFontFamily = Platform.select({ android: "monospace", default: "Menlo" });

/**
 * Verbatim output — a command, a patch, a stack trace — inside its own scroller
 * so a long line moves sideways within the block instead of widening the page.
 *
 * Every block can be copied, because verbatim text on a phone is almost always
 * on its way somewhere else: a terminal, a message, a search. The control is
 * quiet caption text on the block's own top line; it says "Copied" for a
 * moment because the clipboard gives no other sign.
 */
export function CodeBlock(props: {
  readonly label?: string;
  readonly text: string;
  /** Runs inside the press, before the text is copied. */
  readonly onCopy?: () => void;
}): ReactNode {
  const { copied, copy } = useCopy();
  return (
    <View style={styles.codeBlock}>
      <View style={styles.codeHead}>
        <AppText role="caption" style={styles.codeLabel} tone="muted">
          {props.label ?? ""}
        </AppText>
        <Pressable
          accessibilityLabel={copied ? "Copied" : "Copy this block"}
          accessibilityRole="button"
          hitSlop={space[12]}
          onPress={() => {
            props.onCopy?.();
            void copy(props.text);
          }}
          style={styles.codeCopy}
        >
          <AppText role="caption" tone={copied ? "ember" : "muted"}>
            {copied ? "Copied" : "Copy"}
          </AppText>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator
        style={styles.codeScroll}
        // A code block inside a transcript must not steal the vertical drag.
        directionalLockEnabled
      >
        <SelectableText
          selectable
          selectionColor={color.selectionHighlight}
          style={[type.caption, styles.codeText]}
        >
          {props.text}
        </SelectableText>
      </ScrollView>
    </View>
  );
}

export function Divider(): ReactNode {
  return <View style={styles.divider} />;
}

const styles = StyleSheet.create({
  buttonCompact: { alignSelf: "flex-start", paddingHorizontal: space[14] - 1 },
  buttonDisabled: { opacity: 0.45 },
  rowGroup: {
    ...material.plate,
    borderRadius: radius.lg,
    overflow: "hidden",
  },
  rowGroupSeparated: { borderColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  switchRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    justifyContent: "space-between",
    minHeight: touchTarget,
  },
  switchLabel: { flexShrink: 1 },
  // The composer's one accent belongs to Send; execution choices stay neutral.
  chip: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.full,
    justifyContent: "center",
    maxWidth: 200,
    minHeight: 32,
    paddingHorizontal: space[12] - 1,
  },
  chipLabel: { color: color.textSoft },
  chipPressed: { ...material.platePressed },
  codeBlock: {
    // The web's own code ground, a step darker than the surface it sits on, at
    // the web's own measure: verbatim output needs room around it to be read as
    // a separate voice rather than as indented prose.
    backgroundColor: color.surfaceCode,
    borderColor: color.line,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space[4],
    paddingHorizontal: space[14],
    paddingVertical: space[10],
  },
  codeCopy: { justifyContent: "center" },
  codeHead: { alignItems: "center", flexDirection: "row", gap: space[12] },
  codeLabel: { flex: 1 },
  codeScroll: { maxHeight: 320 },
  codeText: { color: color.textSoft, fontFamily: monoFontFamily },
  choiceRow: {
    borderRadius: radius.md,
    gap: space[4],
    minHeight: touchTarget,
    paddingHorizontal: space[16],
    paddingVertical: space[14],
  },
  divider: { backgroundColor: color.line, height: StyleSheet.hairlineWidth },
  field: { gap: space[6] },
  input: {
    ...material.control,
    borderRadius: radius.sm,
    color: color.text,
    minHeight: touchTarget,
    paddingHorizontal: space[12],
    paddingVertical: space[10],
  },
  inputWithTrailing: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    paddingEnd: 0,
    paddingVertical: 0,
  },
  inputInner: { color: color.text, flex: 1, minHeight: touchTarget, paddingVertical: space[10] },
  notice: {
    ...material.plate,
    borderRadius: radius.md,
    gap: space[8],
    padding: space[14],
  },
  noticeActions: { flexDirection: "row", gap: space[8] },
  noticeActionButton: { flex: 1 },
  noticeDanger: { backgroundColor: color.redWash, borderColor: color.redLine },
  noticeNeutral: { ...material.plate },
  primaryButton: {
    ...material.accent,
    alignItems: "center",
    borderRadius: radius.sm,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[20] - 1,
    paddingVertical: space[12] - 1,
  },
  buttonProminent: { borderRadius: radius.full, minHeight: 50 },
  centredLabel: { textAlign: "center" },
  primaryButtonLabel: { color: color.inkOnEmber },
  primaryButtonPressed: { ...material.accentPressed },
  rowPressed: { ...material.quiet },
  secondaryButton: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.sm,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[20],
    paddingVertical: space[12],
  },
  secondaryButtonDanger: { borderColor: color.redLine },
  secondaryButtonDangerLabel: { color: color.red },
  secondaryButtonDangerPressed: { backgroundColor: color.redWash },
  secondaryButtonLabel: { color: color.text },
  quietButton: {
    alignItems: "center",
    alignSelf: "center",
    borderRadius: radius.sm,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  // A mark beside the words: the pair stays centred, and the words wrap beside the mark.
  markedLabel: { alignItems: "center", flexDirection: "row", flexShrink: 1, gap: space[10] },
  markedWords: { flexShrink: 1 },
  secondaryButtonPressed: { ...material.platePressed },
  statusDot: { borderRadius: radius.full, height: 8, width: 8 },
  typingDot: { backgroundColor: color.muted, borderRadius: radius.full, height: 7, width: 7 },
  typingDotInline: { backgroundColor: color.muted, borderRadius: radius.full, height: 3, width: 3 },
  typingDots: { flexDirection: "row", gap: 5 },
  typingDotsInline: { flexDirection: "row", gap: 2.5 },
});
