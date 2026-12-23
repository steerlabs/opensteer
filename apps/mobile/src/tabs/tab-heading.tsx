import type { ClientConnection } from "@opensteer/client/connections";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { useLayoutEffect, useMemo, type ReactElement, type ReactNode } from "react";
import { I18nManager, Platform, Pressable, StyleSheet, View } from "react-native";
import {
  color,
  controlFontScaleLimit,
  headerFontScaleLimit,
  space,
  touchTarget,
} from "../theme.js";
import { NativeMenu, type NativeMenuSection } from "../thread/composer-menu.js";
import { barGlassInset, barItemWidth, useBarTitleWidth } from "../ui/bar-title.js";
import { useBarConnectionStatus } from "../ui/connection-status.js";
import { useLiquidGlass } from "../ui/glass.js";
import { AppText } from "../ui/primitives.js";
import { useConnectionInBar } from "../ui/shell-gate.js";
import { Symbol } from "../ui/symbol.js";
import { useVoiceAction } from "../voice/use-voice-action.js";

export interface ScopeFilter {
  readonly agents: boolean;
  readonly computerId: string | null;
}

export interface TaskScope {
  readonly only: boolean;
  readonly onChange: (only: boolean) => void;
}

export type SetTabHeader = (options: NativeStackNavigationOptions | null) => void;

interface TitleProps {
  readonly label: string;
  readonly count: number;
  readonly connection: ClientConnection;
  readonly groupColor?: string | undefined;
  readonly onBack?: (() => void) | undefined;
}

/** A single title and trailing action, in the stack's bar or in the pane when it has no bar. */
export function TabHeading(
  props: TitleProps & {
    readonly onHeaderChange?: SetTabHeader | undefined;
    readonly action: ReactElement | null;
  },
): ReactNode {
  const { action, connection, count, label, groupColor, onBack, onHeaderChange } = props;
  const title = useMemo(
    () => ({ connection, count, label, groupColor, onBack }),
    [connection, count, label, groupColor, onBack],
  );
  useLayoutEffect(() => {
    onHeaderChange?.({
      headerTitle: () => <StackTitle {...title} hasAction={action !== null} />,
      headerRight: () => action,
      unstable_headerRightItems: () =>
        action === null ? [] : [{ type: "custom", element: action }],
    });
  }, [action, onHeaderChange, title]);
  useLayoutEffect(() => () => onHeaderChange?.(null), [onHeaderChange]);
  if (onHeaderChange) return null;
  return (
    <View style={styles.row} testID="tabs-heading">
      <View style={styles.inlineTitle}>
        <Title {...title} />
      </View>
      {action}
    </View>
  );
}

function StackTitle({
  hasAction,
  ...props
}: TitleProps & { readonly hasAction: boolean }): ReactElement {
  // UIKit keeps a custom title at its reported width. Leave space for Talk
  // beside Menu/Back and for both edges of each glass button group.
  const voice = useVoiceAction();
  const glass = useLiquidGlass();
  const leading = Platform.OS === "ios" && voice ? barItemWidth : 0;
  const insets = glass ? (hasAction ? 4 : 2) * barGlassInset : 0;
  const maxWidth = useBarTitleWidth(leading + insets + (hasAction ? barItemWidth : 0));
  return (
    <View style={{ maxWidth }}>
      <Title {...props} stackWidth={maxWidth} />
    </View>
  );
}

/**
 * The Home still being tried is said on a second line, as under a task's title: floating, it would
 * cover the first card and its Close. It opens the connection's details, where Retry is.
 */
function Title({
  connection,
  ...name
}: TitleProps & { readonly stackWidth?: number }): ReactElement {
  const navigation = useNavigation();
  const status = useBarConnectionStatus(connection);
  useConnectionInBar(connection);
  return (
    <View style={styles.lines}>
      <Name {...name} short={status !== null} />
      {status === null ? null : (
        <Pressable
          accessibilityHint="Opens connection details."
          accessibilityLabel={status.label}
          accessibilityRole="button"
          hitSlop={{ bottom: space[12], left: space[8], right: space[8] }}
          onPress={() => navigation.navigate("ConnectionDetails", { session: "tasks" })}
          style={({ pressed }) => pressed && styles.pressed}
        >
          <AppText
            maxFontSizeMultiplier={headerFontScaleLimit}
            numberOfLines={1}
            role="caption"
            tone="muted"
          >
            {status.label}
          </AppText>
        </Pressable>
      )}
    </View>
  );
}

function Name({
  count,
  label,
  groupColor,
  onBack,
  short,
  stackWidth,
}: Omit<TitleProps, "connection"> & {
  /** A line stands under it: the two share the bar's height, and Back reaches up instead. */
  readonly short: boolean;
  readonly stackWidth?: number;
}): ReactElement {
  const fontScaleLimit = stackWidth === undefined ? controlFontScaleLimit : headerFontScaleLimit;
  const summary = `${label}, ${count} ${count === 1 ? "tab" : "tabs"}`;
  const words = (
    <>
      <AppText
        maxFontSizeMultiplier={fontScaleLimit}
        numberOfLines={1}
        role="title"
        style={styles.shrink}
      >
        {label}
      </AppText>
      <AppText
        maxFontSizeMultiplier={fontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
        tone="muted"
        style={styles.count}
      >
        {count}
      </AppText>
    </>
  );
  const chevron = I18nManager.isRTL ? "chevron.right" : "chevron.left";
  // A separate Back, group name and count need four slots. In a tighter
  // header the whole breadcrumb goes back, keeping a full-height target.
  if (onBack && stackWidth !== undefined && stackWidth <= 4 * barItemWidth) {
    return (
      <Pressable
        accessibilityLabel={`Back to Tabs, ${summary}`}
        accessibilityRole="button"
        onPress={onBack}
        hitSlop={short ? backSlop : undefined}
        style={({ pressed }) => [styles.row, short && styles.short, pressed && styles.pressed]}
      >
        <Symbol name={chevron} size={13} tint={groupColor ?? color.textSoft} weight="semibold" />
        {words}
      </Pressable>
    );
  }
  return (
    <View style={[styles.row, short && styles.short]}>
      {onBack ? (
        <Pressable
          accessibilityHint="Shows every tab"
          accessibilityLabel="Tabs"
          accessibilityRole="button"
          onPress={onBack}
          hitSlop={short ? backSlop : undefined}
          style={({ pressed }) => [styles.back, short && styles.short, pressed && styles.pressed]}
        >
          <Symbol name={chevron} size={13} tint={color.textSoft} weight="semibold" />
          <AppText maxFontSizeMultiplier={fontScaleLimit} role="caption" tone="soft">
            Tabs
          </AppText>
        </Pressable>
      ) : null}
      {groupColor ? <View style={[styles.dot, { backgroundColor: groupColor }]} /> : null}
      <View
        accessible
        accessibilityRole="header"
        accessibilityLabel={summary}
        style={[styles.row, short && styles.short, styles.shrink]}
      >
        {words}
      </View>
    </View>
  );
}

interface FilterProps {
  readonly hasAgents: boolean;
  readonly devices: readonly { readonly id: string; readonly name: string }[];
  readonly filter: ScopeFilter;
  readonly onChange: (filter: ScopeFilter) => void;
  readonly task: TaskScope | null;
  readonly onReset: () => void;
}

/** Scope and computer are independent. Keep the way back even when a filter now matches nothing. */
export function tabFilterHeading({
  hasAgents,
  devices,
  filter,
  onChange,
  task,
  onReset,
}: FilterProps) {
  const device = devices.find(({ id }) => id === filter.computerId);
  const scope = filter.agents ? "Agents" : task?.only ? "This task" : null;
  const label = [scope, device?.name].filter(Boolean).join(" · ") || "Tabs";
  const active = scope !== null || device !== undefined;
  const options: NativeMenuSection[] = [];
  if (task || hasAgents || filter.agents) {
    const choose = (next: typeof scope) => {
      if (scope === next) return;
      task?.onChange(next === "This task");
      onChange({ ...filter, agents: next === "Agents" });
    };
    options.push([
      { id: "all", label: "All tabs", selected: scope === null, onPress: () => choose(null) },
      ...(task
        ? [
            {
              id: "task",
              label: "This task",
              selected: task.only,
              onPress: () => choose("This task"),
            },
          ]
        : []),
      ...(hasAgents || filter.agents
        ? [
            {
              id: "agents",
              label: "Agents",
              selected: filter.agents,
              onPress: () => choose("Agents"),
            },
          ]
        : []),
    ]);
  }
  if (devices.length > 0) {
    options.push([
      {
        id: "computers",
        label: "All computers",
        selected: !device,
        onPress: () => onChange({ ...filter, computerId: null }),
      },
      ...devices.map(({ id, name }) => ({
        id: `device:${id}`,
        label: name,
        selected: id === filter.computerId,
        onPress: () => onChange({ ...filter, computerId: id }),
      })),
    ]);
  }
  if (device && scope) options.push([{ id: "clear", label: "Clear filters", onPress: onReset }]);
  const action =
    options.length === 0 ? null : (
      <NativeMenu
        accessibilityLabel={active ? `Filter tabs, ${label}` : "Filter tabs"}
        accessibilityState={{ selected: active }}
        options={options}
        triggerStyle={styles.trigger}
      >
        <Symbol
          name="line.3.horizontal.decrease"
          size={20}
          weight="semibold"
          tint={active ? color.ember : color.text}
        />
      </NativeMenu>
    );
  return { label, action };
}

const backSlop = { left: space[8], right: space[8], top: space[12] };

const styles = StyleSheet.create({
  lines: { alignItems: "flex-start", flexShrink: 1, justifyContent: "center", minWidth: 0 },
  short: { minHeight: 0 },
  row: { alignItems: "center", flexDirection: "row", gap: space[8], minHeight: touchTarget },
  inlineTitle: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1, minWidth: 0 },
  count: { fontVariant: ["tabular-nums"] },
  back: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: touchTarget,
    minWidth: touchTarget,
    gap: space[2],
  },
  pressed: { opacity: 0.65 },
  dot: { borderRadius: 5, height: 10, width: 10 },
  trigger: {
    width: touchTarget,
    height: touchTarget,
    alignItems: "center",
    justifyContent: "center",
  },
});
