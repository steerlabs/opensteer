import {
  FAVORITES_BROWSER_ID,
  formatCatalogFreshnessLabel,
  placementAccountTitle,
  type ExecutionMenuEngine,
  type ExecutionMenuFreshness,
  type ModelSetting,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import type { HarnessUpdateRequiredModel } from "@opensteer/protocol";
import * as Haptics from "expo-haptics";
import { memo, useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../../theme.js";
import { AppText, Notice, PrimaryButton, SwitchRow } from "../../ui/primitives.js";
import { SheetGroup, SheetRail, sheetRow, sheetRowPressed } from "../../ui/sheet-scroll.js";
import { Symbol } from "../../ui/symbol.js";
import { NativeMenu } from "../composer-menu.js";
import { AccentDot, EngineMark, ProviderMark, StarMark } from "./engine-mark.js";
import { brandMark } from "./provider-brand.js";
import { ReasoningSlider } from "./reasoning-slider.js";
import type { AccountRecovery, AccountRef, ModelSection } from "./settings-controller.js";

/*
 * What the AI picker draws, apart from what it decides. Every piece stands in the sheet's one
 * column (`SheetScroll`) and is built from the sheets' shared shapes: a rail that scrolls
 * sideways to the column's gutters, and recessed groups of rows. The accent marks only the
 * choice that is in force — a check — never a row's fill, so the one ember thing on the sheet is
 * the answer to "which AI is this?".
 */

/**
 * The person's starred models, then every agent this computer can run, one capsule each, the one
 * being browsed lifted. A capsule holds its mark and its name whole at any text size; the rail
 * scrolls instead.
 */
export function EngineRail(props: {
  readonly browsed: string | null;
  readonly engines: readonly ExecutionMenuEngine[];
  /** Whether any starred model can run, which is when there is anything to look at. */
  readonly favorites?: boolean;
  readonly onEngine: (driverKind: string) => void;
}): ReactNode {
  const favorites = props.browsed === FAVORITES_BROWSER_ID;
  return (
    <SheetRail>
      {props.favorites === true ? (
        <RailChip
          accessibilityLabel="Favorites"
          key={FAVORITES_BROWSER_ID}
          label="Favorites"
          mark={<StarMark filled size={14} tint={favorites ? color.background : color.amber} />}
          onPress={() => props.onEngine(FAVORITES_BROWSER_ID)}
          selected={favorites}
        />
      ) : null}
      {props.engines.map((engine) => {
        const selected = props.browsed === engine.driverKind;
        return (
          <RailChip
            accessibilityLabel={`Agent: ${engine.name}${engine.note ? `, ${engine.note}` : ""}`}
            dimmed={engine.status !== "ready"}
            key={engine.driverKind}
            label={engine.name}
            mark={
              <EngineMark
                driverKind={engine.driverKind}
                tint={selected ? color.background : color.textSoft}
              />
            }
            onPress={() => props.onEngine(engine.driverKind)}
            selected={selected}
          />
        );
      })}
    </SheetRail>
  );
}

/** The accounts of the AI being browsed, when it has more than one: each has models of its own. */
export function AccountRail(props: {
  readonly accounts: readonly ThreadPlacementOption[];
  readonly browsed: AccountRef;
  readonly onAccount: (account: AccountRef) => void;
}): ReactNode {
  return (
    <SheetRail>
      {props.accounts.map((account) => {
        const title = placementAccountTitle(account);
        return (
          <RailChip
            accessibilityLabel={`Account: ${title}${account.available ? "" : `, ${account.detail}`}`}
            dimmed={!account.available}
            key={`${account.environmentId}/${account.harnessInstanceId}`}
            label={title}
            mark={<AccentDot accent={account.accentColor} />}
            onPress={() =>
              props.onAccount({
                environmentId: account.environmentId,
                harnessInstanceId: account.harnessInstanceId,
              })
            }
            selected={
              account.environmentId === props.browsed.environmentId &&
              account.harnessInstanceId === props.browsed.harnessInstanceId
            }
          />
        );
      })}
    </SheetRail>
  );
}

function RailChip(props: {
  readonly accessibilityLabel: string;
  readonly dimmed?: boolean;
  readonly label: string;
  readonly mark: ReactNode;
  readonly onPress: () => void;
  readonly selected: boolean;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      hitSlop={{ bottom: space[2], top: space[2] }}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.engine,
        pressed && styles.enginePressed,
        props.selected && styles.engineSelected,
        props.dimmed === true && styles.dimmed,
      ]}
    >
      {props.mark}
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
        style={props.selected ? styles.engineSelectedName : null}
        tone="soft"
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}

/**
 * The list's name, and how old it is: a tap looks again. It stands over the models rather than
 * under them, where a list of hundreds would hide it.
 */
export function ModelsHeader(props: {
  readonly disabled: boolean;
  readonly freshness: ExecutionMenuFreshness | null;
  readonly now?: number;
  readonly onRefresh: () => void;
  readonly refreshing: boolean;
}): ReactNode {
  const age = formatCatalogFreshnessLabel(props.freshness, props.now);
  return (
    <View style={styles.header}>
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="caption"
        style={styles.headerName}
        tone="muted"
      >
        Models
      </AppText>
      <Pressable
        accessibilityLabel={`Refresh models${age === null ? "" : `, ${age.toLocaleLowerCase()}`}`}
        accessibilityRole="button"
        accessibilityState={{ busy: props.refreshing, disabled: props.disabled }}
        disabled={props.disabled || props.refreshing}
        hitSlop={{ bottom: space[6], left: space[12], right: space[12], top: space[6] }}
        onPress={props.onRefresh}
        style={({ pressed }) => [styles.refresh, pressed && styles.dimmed]}
      >
        {age === null ? null : (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="caption"
            style={styles.shrink}
            tone="muted"
          >
            {age}
          </AppText>
        )}
        <View style={styles.refreshMark}>
          {props.refreshing ? (
            <ActivityIndicator color={color.muted} size="small" />
          ) : (
            <Symbol name="arrow.clockwise" size={14} tint={color.muted} />
          )}
        </View>
      </Pressable>
    </View>
  );
}

/**
 * One model: what it is, one line about it, a check when it is the one in force, and a star to
 * keep it close. The star is a control of its own beside the row, never inside it. Memoized on
 * plain values, so a list of hundreds redraws only the rows a change touches.
 */
export const ModelChoice = memo(function ModelChoice(props: {
  readonly detail: string | null;
  readonly disabled: boolean;
  readonly favorite: boolean;
  readonly isNew: boolean;
  readonly onFavorite: ((key: string) => void) | null;
  readonly onPress: (key: string) => void;
  readonly rowKey: string;
  readonly selected: boolean;
  readonly title: string;
}): ReactNode {
  return (
    <View style={styles.model}>
      <Pressable
        accessibilityRole="radio"
        accessibilityState={{ disabled: props.disabled, selected: props.selected }}
        disabled={props.disabled}
        onPress={() => props.onPress(props.rowKey)}
        style={({ pressed }) => [
          sheetRow,
          styles.modelRow,
          props.onFavorite !== null && styles.modelBesideStar,
          pressed && sheetRowPressed,
          props.disabled && styles.dimmed,
        ]}
      >
        <View style={styles.words}>
          <View style={styles.modelTitle}>
            <AppText
              role="bodyMedium"
              style={styles.shrink}
              tone={props.selected ? "default" : "soft"}
            >
              {props.title}
            </AppText>
            {props.isNew ? (
              <View style={styles.badge}>
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  role="caption"
                  style={styles.badgeText}
                >
                  New
                </AppText>
              </View>
            ) : null}
          </View>
          {props.detail ? (
            <AppText role="caption" tone="muted">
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
      {props.onFavorite === null ? null : (
        <Pressable
          accessibilityLabel={`Favorite ${props.title}`}
          accessibilityRole="switch"
          accessibilityState={{ checked: props.favorite }}
          onPress={() => props.onFavorite?.(props.rowKey)}
          style={({ pressed }) => [styles.star, pressed && styles.dimmed]}
        >
          <StarMark
            filled={props.favorite}
            tint={props.favorite ? color.amber : color.lineControl}
          />
        </Pressable>
      )}
    </View>
  );
});

/** One provider behind an AI: its name opens and closes its models, or says how to sign in. */
export function ProviderHeader(props: {
  readonly disabled: boolean;
  readonly onSignIn: (setupMethodId: string) => void;
  readonly onToggle: (key: string) => void;
  readonly section: ModelSection;
}): ReactNode {
  const { section } = props;
  const provider = section.provider!;
  const mark = brandMark(provider.id) === null ? null : provider.id;
  const words = (
    <>
      {mark === null ? null : (
        <View style={styles.glyph}>
          <ProviderMark providerId={mark} size={15} tint={color.muted} />
        </View>
      )}
      <View style={styles.words}>
        <AppText role="secondaryMedium">{provider.label}</AppText>
        {provider.unavailableReason === null ? null : (
          <AppText role="caption" tone="muted">
            {provider.unavailableReason}
          </AppText>
        )}
      </View>
    </>
  );
  const setupMethodId = provider.setupMethodId;
  // Nothing to open: what it needs is said in its place, with the way to it when there is one.
  if (provider.unavailableReason !== null)
    return setupMethodId === null ? (
      <View style={sheetRow}>{words}</View>
    ) : (
      <Pressable
        accessibilityHint={provider.unavailableReason}
        accessibilityLabel={`Sign in to ${provider.label}`}
        accessibilityRole="button"
        disabled={props.disabled}
        onPress={() => props.onSignIn(setupMethodId)}
        style={({ pressed }) => [sheetRow, pressed && sheetRowPressed]}
      >
        {words}
        <AppText role="secondaryMedium" tone="ember">
          Sign in
        </AppText>
      </Pressable>
    );
  return (
    <Pressable
      accessibilityLabel={`${provider.label}, ${provider.count} ${provider.count === 1 ? "model" : "models"}`}
      accessibilityRole="button"
      accessibilityState={{ expanded: section.expanded }}
      onPress={() => props.onToggle(section.key)}
      style={({ pressed }) => [sheetRow, pressed && sheetRowPressed]}
    >
      {words}
      <AppText role="caption" tone="muted">
        {String(provider.count)}
      </AppText>
      <Symbol
        name={section.expanded ? "chevron.down" : "chevron.right"}
        size={13}
        tint={color.muted}
      />
    </Pressable>
  );
}

/** Why the account being looked at can't run, on which computer, with the one step that helps. */
export function RecoveryRow(props: {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly recovery: AccountRecovery;
}): ReactNode {
  const { action, detail, title } = props.recovery;
  const words = (
    <View style={styles.words}>
      <AppText role="secondaryMedium">{title}</AppText>
      <AppText role="caption" tone="muted">
        {detail}
      </AppText>
    </View>
  );
  return (
    <SheetGroup>
      {action === null ? (
        <View style={sheetRow}>{words}</View>
      ) : (
        <Pressable
          accessibilityHint={detail}
          accessibilityLabel={`${action.label}, ${title}`}
          accessibilityRole="button"
          accessibilityState={{ busy: props.busy, disabled: props.disabled }}
          disabled={props.disabled}
          onPress={props.onPress}
          style={({ pressed }) => [
            sheetRow,
            pressed && sheetRowPressed,
            props.disabled && styles.dimmed,
          ]}
        >
          {words}
          <AppText role="secondaryMedium" tone="ember">
            {props.busy ? "Checking…" : action.label}
          </AppText>
        </Pressable>
      )}
    </SheetGroup>
  );
}

/** Older models, behind a count until they are asked for. */
export function OlderModels(props: {
  readonly count: number;
  readonly onPress: () => void;
  readonly shown: boolean;
}): ReactNode {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.shown }}
      onPress={props.onPress}
      style={({ pressed }) => [sheetRow, pressed && sheetRowPressed]}
    >
      <AppText role="secondaryMedium" tone="muted">
        {props.shown ? "Show fewer" : `Show more (${String(props.count)})`}
      </AppText>
    </Pressable>
  );
}

/** Models this engine is too old to run. They are news about the engine, not choices. */
export function UpdateRequired(props: {
  readonly engineName: string;
  readonly models: readonly HarnessUpdateRequiredModel[];
}): ReactNode {
  const first = props.models[0];
  if (first === undefined) return null;
  const names = props.models.slice(0, 3).map(({ displayName }) => displayName);
  const rest = props.models.length - names.length;
  return (
    <Notice
      detail={
        props.models.length === 1
          ? first.reason
          : `${names.join(", ")}${rest > 0 ? ` and ${String(rest)} more` : ""}`
      }
      title={
        props.models.length === 1
          ? `Update ${props.engineName} to use ${first.displayName}`
          : `Update ${props.engineName} for newer models`
      }
      tone="neutral"
    />
  );
}

const firstRows = 30;
const rowsAFrame = 60;

/**
 * How many of a long list's rows to draw now. The sheet opens with a screenful and fills the rest
 * in over the next frames, so a gateway with hundreds of models opens as fast as one with ten.
 * The sheet scrolls as one column, so its rows can't be a list of their own inside it.
 */
export function useRowBudget(total: number, list: string): number {
  const [drawn, setDrawn] = useState({ list, rows: firstRows });
  const rows = drawn.list === list ? drawn.rows : firstRows;
  useEffect(() => {
    if (rows >= total) return undefined;
    const frame = requestAnimationFrame(() => setDrawn({ list, rows: rows + rowsAFrame }));
    return () => cancelAnimationFrame(frame);
  }, [list, rows, total]);
  return rows;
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

/**
 * The chosen model's own settings, one row each, for the group the model stands in: they open
 * right under it, so they are in reach however long the list is. Done closes the sheet once a
 * model has been picked here and there was something left to set.
 */
export function modelOptionRows(props: {
  readonly applyingKey: string | null;
  readonly disabledReason: string | null;
  readonly onChange: (id: string, value: boolean | string) => void;
  readonly onDone: (() => void) | null;
  readonly options: readonly ModelSetting[];
}): readonly ReactNode[] {
  const rows: ReactNode[] = props.options.map((option) => (
    <View key={`option:${option.id}`} style={styles.option}>
      <OptionField
        busy={props.applyingKey === `option:${option.id}`}
        disabledReason={props.disabledReason}
        onChange={props.onChange}
        option={option}
      />
    </View>
  ));
  if (rows.length > 0 && props.onDone !== null)
    rows.push(
      <View key="done" style={[styles.option, styles.done]}>
        <PrimaryButton label="Done" onPress={props.onDone} />
      </View>,
    );
  return rows;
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
  badge: {
    backgroundColor: color.greenWash,
    borderColor: color.greenLine,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space[6],
  },
  badgeText: { color: color.green },
  check: { alignItems: "flex-end", width: 18 },
  dimmed: { opacity: 0.5 },
  done: { paddingVertical: space[12] },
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
  header: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: space[4],
  },
  headerName: { fontWeight: "600" },
  ladder: { gap: space[10], paddingVertical: space[12] },
  ladderHead: { alignItems: "center", flexDirection: "row", gap: space[8], minHeight: 28 },
  menuTrigger: { alignSelf: "stretch" },
  model: { alignItems: "stretch", flexDirection: "row" },
  modelBesideStar: { paddingRight: space[4] },
  modelRow: { flex: 1, minWidth: 0 },
  modelTitle: { alignItems: "center", flexDirection: "row", gap: space[8] },
  // A step back from the rows around it, so settings read as the model's above them.
  option: { backgroundColor: color.surface, paddingHorizontal: space[14] },
  refresh: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    justifyContent: "flex-end",
    minHeight: 32,
    minWidth: touchTarget,
  },
  refreshMark: { alignItems: "center", width: 18 },
  setting: { alignItems: "center", flexDirection: "row", gap: space[12], minHeight: 52 },
  shrink: { flexShrink: 1 },
  star: { alignItems: "center", justifyContent: "center", width: touchTarget },
  value: { flexShrink: 1, textAlign: "right" },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
