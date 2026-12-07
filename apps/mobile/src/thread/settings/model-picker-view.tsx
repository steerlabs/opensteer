import type { ExecutionMenuEngine, ModelSetting } from "@opensteer/client/host";
import * as Haptics from "expo-haptics";
import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../../theme.js";
import { AppText, SwitchRow } from "../../ui/primitives.js";
import { SheetGroup, SheetRail, sheetRow, sheetRowPressed } from "../../ui/sheet-scroll.js";
import { Symbol } from "../../ui/symbol.js";
import { NativeMenu } from "../composer-menu.js";
import { EngineMark } from "./engine-mark.js";
import { ReasoningSlider } from "./reasoning-slider.js";

/*
 * What the AI picker draws, apart from what it decides. Every piece stands in the sheet's one
 * column (`SheetScroll`) and is built from the sheets' shared shapes: a rail that scrolls
 * sideways to the column's gutters, and recessed groups of rows. The accent marks only the
 * choice that is in force — a check — never a row's fill, so the one ember thing on the sheet is
 * the answer to "which AI is this?".
 */

/**
 * Every agent this computer can run, one capsule each, the one being browsed lifted. A capsule
 * holds its mark and its name whole at any text size; the rail scrolls instead.
 */
export function EngineRail(props: {
  readonly browsed: string | null;
  readonly engines: readonly ExecutionMenuEngine[];
  readonly onEngine: (driverKind: string) => void;
}): ReactNode {
  return (
    <SheetRail>
      {props.engines.map((engine) => {
        const selected = props.browsed === engine.driverKind;
        return (
          <Pressable
            accessibilityLabel={`Agent: ${engine.name}${engine.note ? `, ${engine.note}` : ""}`}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            key={engine.driverKind}
            onPress={() => props.onEngine(engine.driverKind)}
            style={({ pressed }) => [
              styles.engine,
              pressed && styles.enginePressed,
              selected && styles.engineSelected,
              engine.status !== "ready" && styles.dimmed,
            ]}
          >
            <EngineMark
              driverKind={engine.driverKind}
              tint={selected ? color.background : color.textSoft}
            />
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="secondaryMedium"
              style={selected ? styles.engineSelectedName : null}
              tone="soft"
            >
              {engine.name}
            </AppText>
          </Pressable>
        );
      })}
    </SheetRail>
  );
}

/**
 * One choice in a group of choices — a model, an access mode, an account — with what it is,
 * one line about it, and a check when it is the one in force. A choice that cannot be made says
 * why on its second line and stays dimmed.
 */
export function PickerChoice(props: {
  readonly detail?: string | null;
  readonly detailTone?: "muted" | "danger";
  readonly disabled?: boolean;
  /** Reads as unavailable, though it can still be pressed to hear why. */
  readonly dimmed?: boolean;
  readonly onPress: () => void;
  readonly selected: boolean;
  readonly title: string;
}): ReactNode {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ disabled: props.disabled === true, selected: props.selected }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        sheetRow,
        pressed && sheetRowPressed,
        (props.disabled === true || props.dimmed === true) && styles.dimmed,
      ]}
    >
      <View style={styles.words}>
        <AppText role="bodyMedium" tone={props.selected ? "default" : "soft"}>
          {props.title}
        </AppText>
        {props.detail ? (
          <AppText role="caption" tone={props.detailTone ?? "muted"}>
            {props.detail}
          </AppText>
        ) : null}
      </View>
      <View style={styles.check}>
        {props.selected ? (
          <Symbol name="checkmark" size={16} tint={color.ember} weight="semibold" />
        ) : null}
      </View>
    </Pressable>
  );
}

/**
 * The way to this conversation's own settings — how much the agent may do, and on which account
 * — stated as their current values, so the picker's first page answers both without a step.
 */
export function ConversationLink(props: {
  readonly access: string;
  readonly account: string;
  readonly locked: boolean;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <SheetGroup>
      <Pressable
        accessibilityHint="Shows access and account for this conversation"
        accessibilityLabel="This conversation"
        accessibilityRole="button"
        onPress={props.onPress}
        style={({ pressed }) => [sheetRow, pressed && sheetRowPressed]}
      >
        <View style={styles.glyph}>
          <Symbol name={props.locked ? "lock" : "lock.open"} size={15} tint={color.muted} />
        </View>
        <View style={styles.words}>
          <AppText numberOfLines={1} role="secondaryMedium">
            {props.access}
          </AppText>
          <AppText numberOfLines={1} role="caption" tone="muted">
            {props.account}
          </AppText>
        </View>
        <Symbol name="chevron.right" size={13} tint={color.muted} />
      </Pressable>
    </SheetGroup>
  );
}

/** The chosen model's own settings, one row each, as one group under the models. */
export function ModelOptions(props: {
  readonly applyingKey: string | null;
  readonly disabledReason: string | null;
  readonly onChange: (id: string, value: boolean | string) => void;
  readonly options: readonly ModelSetting[];
}): ReactNode {
  if (props.options.length === 0) return null;
  return (
    <SheetGroup label="Settings">
      {props.options.map((option) => (
        <View key={option.id} style={styles.option}>
          <OptionField
            busy={props.applyingKey === `option:${option.id}`}
            disabledReason={props.disabledReason}
            onChange={props.onChange}
            option={option}
          />
        </View>
      ))}
    </SheetGroup>
  );
}

function OptionField(props: {
  readonly busy: boolean;
  readonly disabledReason: string | null;
  readonly onChange: (id: string, value: boolean | string) => void;
  readonly option: ModelSetting;
}): ReactNode {
  const { option } = props;
  if (option.kind === "switch") {
    return (
      <View style={styles.setting}>
        <View style={styles.words}>
          <SwitchRow
            detail={option.description}
            disabled={props.disabledReason !== null || props.busy}
            label={option.label}
            onChange={(next) => props.onChange(option.id, next)}
            value={option.on}
          />
        </View>
        {props.busy ? <ActivityIndicator color={color.ember} /> : null}
      </View>
    );
  }
  if (option.kind === "ladder")
    return (
      <ReasoningLadder
        // A different ladder is a different slider: no step under a finger
        // or on its way carries over to steps that are not there.
        key={option.steps.map((step) => step.value).join("\n")}
        busy={props.busy}
        disabled={props.disabledReason !== null || props.busy}
        onChange={props.onChange}
        option={option}
      />
    );
  // A native menu holds any number of values, where a segmented control
  // squeezes past four into labels nobody can read.
  return (
    <NativeMenu
      accessibilityHint={`Choose ${option.label.toLocaleLowerCase()}`}
      accessibilityLabel={`${option.label}: ${option.valueLabel}`}
      disabledReason={props.disabledReason}
      fill
      onPresent={noop}
      onSettle={noop}
      options={option.choices.map((value) => ({
        id: value.value,
        label: value.label,
        onPress: () => {
          if (value.value !== option.value) props.onChange(option.id, value.value);
        },
        selected: value.value === option.value,
      }))}
      style={styles.menuTrigger}
      title={option.label}
    >
      <View style={styles.setting}>
        <AppText role="bodyMedium" style={styles.words}>
          {option.label}
        </AppText>
        {props.busy ? (
          <ActivityIndicator color={color.ember} />
        ) : (
          <>
            <AppText role="body" style={styles.value} tone="muted">
              {option.valueLabel}
            </AppText>
            <Symbol name="chevron.right" size={12} tint={color.muted} />
          </>
        )}
      </View>
    </NativeMenu>
  );
}

function noop(): void {}

function ReasoningLadder({
  busy,
  disabled,
  onChange,
  option,
}: {
  /** This setting's change is on its way to the Host. */
  busy: boolean;
  disabled: boolean;
  onChange: (id: string, value: string) => void;
  option: Extract<ModelSetting, { kind: "ladder" }>;
}): ReactNode {
  // The step under a finger, and a step let go of that is still being applied:
  // a round trip on a slow link must not snap the slider back meanwhile.
  const [preview, setPreview] = useState<number | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  useEffect(() => {
    if (!busy) setHeld(null);
  }, [busy, held]);
  const applied = held ?? option.step;
  const shown = preview ?? applied;
  const valueText = shown === null ? option.valueLabel : option.steps[shown]!.label;
  return (
    <View style={styles.ladder}>
      <View style={styles.ladderHead}>
        <AppText role="bodyMedium">{option.label}</AppText>
        <AppText style={styles.words} tone={preview === null ? "muted" : "default"}>
          {valueText}
        </AppText>
        {option.automatic ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: option.step === null, disabled }}
            disabled={disabled}
            hitSlop={space[8]}
            onPress={() => {
              void Haptics.selectionAsync();
              onChange(option.id, option.automatic!.value);
            }}
            style={[styles.automatic, option.step === null && material.selected]}
          >
            <AppText role="caption" tone={option.step === null ? "default" : "muted"}>
              {option.automatic.label}
            </AppText>
          </Pressable>
        ) : null}
      </View>
      <ReasoningSlider
        disabled={disabled}
        label={option.label}
        onPreview={setPreview}
        onSettle={(step) => {
          setPreview(null);
          if (step === applied) return;
          setHeld(step);
          onChange(option.id, option.steps[step]!.value);
        }}
        step={shown}
        steps={option.steps.map((step) => step.label)}
        valueText={valueText}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  automatic: {
    ...material.quiet,
    borderColor: "transparent",
    borderRadius: radius.full,
    borderWidth: 1,
    paddingHorizontal: space[10],
    paddingVertical: space[2],
  },
  // Wide enough for the check whether or not it is drawn, so titles never shift when it moves.
  check: { alignItems: "flex-end", width: 18 },
  dimmed: { opacity: 0.5 },
  // Agents are quiet capsules, and the one being browsed is filled, as the system's own filter
  // chips are — light, never the accent, which belongs to the choice in force.
  engine: {
    ...material.raised,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget - space[4],
    paddingHorizontal: space[14],
  },
  enginePressed: { ...material.raisedPressed },
  engineSelected: { ...material.chosen },
  engineSelectedName: { color: color.background },
  glyph: { alignItems: "center", width: 20 },
  ladder: { gap: space[10], paddingVertical: space[12] },
  ladderHead: { alignItems: "center", flexDirection: "row", gap: space[8], minHeight: 28 },
  menuTrigger: { alignSelf: "stretch" },
  option: { paddingHorizontal: space[14] },
  setting: { alignItems: "center", flexDirection: "row", gap: space[12], minHeight: 52 },
  value: { flexShrink: 1, textAlign: "right" },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
