import { computerGlyph } from "@opensteer/client/computers";
import { siteItemName, type HostClient, type StartPageResult } from "@opensteer/client/host";
import { computerNotReadyStatus } from "@opensteer/client/integrations";
import { useCallback, useEffect, type ReactNode } from "react";
import {
  AccessibilityInfo,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import Animated, { type useAnimatedStyle } from "react-native-reanimated";
import { MacAppIcon } from "../computers/app-mark.js";
import { SiteArt } from "../screens/new-tab-library.js";
import { OwnAppMark } from "../screens/own-apps.js";
import { computerSymbols } from "../screens/settings-model.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import type { GuestPicker } from "./use-omnibox.js";

export const matchGlyph: Record<StartPageResult["kind"], SFSymbolName> = {
  address: "globe",
  app: "square.grid.2x2",
  phone: "smartphone",
  recent: "clock",
  search: "magnifyingglass",
  tab: "rectangle.on.rectangle",
};

/** Short verb badge drawn at the row's trailing end; screen readers still hear `result.label`. */
export function matchVerb(result: StartPageResult): string {
  if (result.notReady !== undefined) return computerNotReadyStatus(result.notReady).label;
  switch (result.kind) {
    case "tab":
      return "Switch";
    case "address":
      return "Go";
    case "recent": {
      const sep = result.label.indexOf(" · ");
      const profile = sep >= 0 ? result.label.slice(sep + 3) : "";
      return profile ? `Go · ${profile}` : "Go";
    }
    case "search":
      return "Search";
    case "app":
    case "phone":
      return "Open";
  }
}

const resultKey = (item: StartPageResult) => item.key;

/** Keep the Return action beside the field as matches, text size or keyboard height change. */
export function OmniboxRows(props: {
  readonly empty?: string;
  readonly guestPicker: GuestPicker | null;
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: string | null;
  readonly profileId: string | null;
  readonly results: readonly StartPageResult[];
  readonly style?: ReturnType<typeof useAnimatedStyle>;
  readonly testID?: string;
}): ReactNode {
  const { guestPicker, hostClient, onChoose, opening, profileId, results } = props;
  const prompt = guestPicker
    ? guestPicker.computers.length > 0
      ? "Choose a computer for Guest"
      : "No computer is available for Guest."
    : null;
  // Announce result counts to screen readers after typing pauses briefly.
  useEffect(() => {
    const count = results.length;
    const timer = setTimeout(() => {
      AccessibilityInfo.announceForAccessibility?.(
        prompt ?? (count === 0 ? "No results" : count === 1 ? "1 result" : `${count} results`),
      );
    }, 600);
    return () => clearTimeout(timer);
  }, [prompt, results]);

  const renderResult = useCallback(
    ({ item, index }: { readonly item: StartPageResult; readonly index: number }) => (
      <MatchRow
        default={index === 0}
        hostClient={hostClient}
        onChoose={onChoose}
        opening={opening}
        profileId={profileId}
        result={item}
        separated={index < results.length - 1}
      />
    ),
    [hostClient, onChoose, opening, profileId, results.length],
  );
  return (
    <Animated.View style={[styles.matches, props.style]} testID={props.testID}>
      {guestPicker ? (
        <ScrollView keyboardShouldPersistTaps="handled" style={styles.pickerList}>
          <View style={styles.pickerHeading}>
            <AppText role="secondaryMedium" style={styles.words}>
              {prompt}
            </AppText>
            <Pressable
              accessibilityLabel="Cancel computer selection"
              accessibilityRole="button"
              onPress={guestPicker.dismiss}
              style={styles.cancel}
            >
              <Symbol name="xmark" size={14} tint={color.textSoft} />
            </Pressable>
          </View>
          {guestPicker.computers.map((machine) => (
            <Pressable
              accessibilityLabel={`Open as Guest on ${machine.name}`}
              accessibilityRole="button"
              key={machine.id}
              onPress={() => guestPicker.choose(machine.id)}
              style={({ pressed }) => [
                styles.match,
                styles.matchSeparated,
                pressed && styles.matchPressed,
              ]}
            >
              <View style={styles.matchMark}>
                <Symbol
                  name={computerSymbols[computerGlyph(machine)]}
                  size={18}
                  tint={color.textSoft}
                />
              </View>
              <AppText numberOfLines={2} role="secondary" style={styles.words}>
                {machine.name}
              </AppText>
            </Pressable>
          ))}
        </ScrollView>
      ) : results.length === 0 ? (
        <View style={styles.empty}>
          <AppText role="secondary" tone="muted">
            {props.empty ?? "Nothing matches."}
          </AppText>
        </View>
      ) : (
        <FlatList
          data={results}
          inverted
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
          keyExtractor={resultKey}
          renderItem={renderResult}
          showsVerticalScrollIndicator={false}
        />
      )}
    </Animated.View>
  );
}

/**
 * One ranked omnibox result row shared by New tab and Tabs: its mark, title, optional detail,
 * and verb badge. The `default` row wears a raised fill and solid ember badge to show what Return
 * executes.
 */
function MatchRow(props: {
  /** Whether Return executes this row (when available). */
  readonly default?: boolean;
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: string | null;
  readonly profileId: string | null;
  readonly result: StartPageResult;
  /** Draws a hairline separator above this row. */
  readonly separated: boolean;
}): ReactNode {
  const { hostClient, profileId, result } = props;
  const history = hostClient.browserHistory;
  const disabled = !result.available || result.notReady !== undefined;
  const isDefault = props.default === true && !disabled;
  const busy = props.opening === result.key;
  const blocked = disabled || props.opening !== null;
  // Until the page supplies a title, its address can occupy both lines.
  const detail = result.detail === result.title ? null : result.detail;
  const app = result.app;
  const mark =
    result.place !== undefined ? (
      <PlaceMark hostClient={hostClient} icon={result.place.icon} size={20} />
    ) : result.plugin !== undefined ? (
      <OwnAppMark hostClient={hostClient} plugin={result.plugin} size={32} />
    ) : app !== undefined && app.target.kind === "app" ? (
      <MacAppIcon
        app={app.target.app}
        fitArtwork
        hostClient={hostClient}
        iconPng={app.iconPng}
        machineId={app.machineId}
        size={32}
      />
    ) : result.historyUrl ? (
      <SiteArt
        compact
        favicon={history.icon(
          history.iconRef(result.historyProfileId ?? profileId, result.historyUrl),
        )}
        name={siteItemName(result.historyUrl)}
      />
    ) : (
      <Symbol name={matchGlyph[result.kind]} size={16} tint={color.textSoft} />
    );
  const verb = matchVerb(result);
  return (
    <Pressable
      accessibilityHint={isDefault && !blocked ? "Also what Return does" : undefined}
      accessibilityLabel={[result.title, detail, result.label]
        .filter((part) => part !== null && part !== "")
        .join(", ")}
      accessibilityRole="button"
      accessibilityState={{ busy, disabled: blocked }}
      disabled={blocked}
      onPress={() => props.onChoose(result)}
      style={({ pressed }) => [
        styles.match,
        props.separated && styles.matchSeparated,
        (props.opening === null ? isDefault : busy) && styles.matchDefault,
        pressed && styles.matchPressed,
      ]}
      testID={`omnibox-row:${result.kind}`}
    >
      <View style={[styles.matchMark, disabled && styles.dimmed]}>{mark}</View>
      <View style={styles.words}>
        <AppText numberOfLines={1} role="secondaryMedium" tone={disabled ? "muted" : "default"}>
          {result.title}
        </AppText>
        {detail === null ? null : (
          <AppText numberOfLines={1} role="caption" tone="muted">
            {detail}
          </AppText>
        )}
      </View>
      {isDefault ? (
        <View style={styles.defaultBadge}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.defaultBadgeText}
          >
            {verb}
          </AppText>
        </View>
      ) : (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.matchTag}
          tone={disabled ? "muted" : "ember"}
        >
          {verb}
        </AppText>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  cancel: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  defaultBadge: {
    backgroundColor: color.ember,
    borderRadius: radius.full,
    flexShrink: 0,
    maxWidth: "35%",
    paddingHorizontal: space[8],
    paddingVertical: space[2],
  },
  defaultBadgeText: { color: color.inkOnEmber, fontWeight: "600" },
  dimmed: { opacity: 0.45 },
  empty: { alignItems: "center", paddingHorizontal: space[16], paddingVertical: space[20] },
  match: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[8],
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  matchDefault: { backgroundColor: color.surfaceRaised },
  matchMark: {
    alignItems: "center",
    height: 32,
    justifyContent: "center",
    width: 32,
  },
  matchPressed: { backgroundColor: color.surfacePressed },
  matchSeparated: { borderColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  matchTag: { flexShrink: 0, maxWidth: "35%" },
  matches: {
    flexShrink: 1,
    backgroundColor: color.surface,
    borderRadius: radius.lg,
    overflow: "hidden",
  },
  pickerHeading: { alignItems: "center", flexDirection: "row", paddingStart: space[16] },
  pickerList: { flexGrow: 0 },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
