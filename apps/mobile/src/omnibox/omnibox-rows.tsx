import { siteItemName, type HostClient, type StartPageResult } from "@opensteer/client/host";
import { computerNotReadyStatus } from "@opensteer/client/integrations";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { MacAppIcon } from "../computers/app-mark.js";
import { SiteArt } from "../screens/new-tab-library.js";
import { OwnAppMark } from "../screens/own-apps.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { appear } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";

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

/** What typing finds, laid out top-to-bottom on New tab. */
export function OmniboxRows(props: {
  readonly empty?: string;
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: string | null;
  readonly profileId: string | null;
  readonly results: readonly StartPageResult[];
}): ReactNode {
  if (props.results.length === 0)
    return (
      <View style={styles.empty}>
        <AppText role="secondary" tone="muted">
          {props.empty ?? "Nothing matches."}
        </AppText>
      </View>
    );
  return (
    <Animated.View entering={appear} style={styles.matches}>
      {props.results.map((result, index) => (
        <MatchRow
          default={index === 0}
          hostClient={props.hostClient}
          key={result.key}
          onChoose={props.onChoose}
          opening={props.opening === result.key}
          profileId={props.profileId}
          result={result}
          separated={index > 0}
        />
      ))}
    </Animated.View>
  );
}

/**
 * One ranked omnibox result row shared by New tab and Tabs: its mark, title, optional detail,
 * and verb badge. The `default` row wears a raised fill and solid ember badge to show what Return
 * executes.
 */
export function MatchRow(props: {
  /** Whether Return executes this row (when available). */
  readonly default?: boolean;
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: boolean;
  readonly profileId: string | null;
  readonly result: StartPageResult;
  /** Draws a hairline separator above this row. */
  readonly separated: boolean;
}): ReactNode {
  const { hostClient, profileId, result } = props;
  const history = hostClient.browserHistory;
  const disabled = !result.available || result.notReady !== undefined;
  const isDefault = props.default === true && !disabled;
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
      accessibilityHint={isDefault ? "Also what Return does" : undefined}
      accessibilityLabel={[result.title, result.detail, result.label]
        .filter((part) => part !== null && part !== "")
        .join(", ")}
      accessibilityRole="button"
      accessibilityState={{ busy: props.opening, disabled }}
      disabled={disabled}
      onPress={() => props.onChoose(result)}
      style={({ pressed }) => [
        styles.match,
        props.separated && styles.matchSeparated,
        isDefault && styles.matchDefault,
        pressed && styles.matchPressed,
      ]}
      testID={`omnibox-row:${result.kind}`}
    >
      <View style={[styles.matchMark, disabled && styles.dimmed]}>{mark}</View>
      <View style={styles.words}>
        <AppText numberOfLines={1} role="secondaryMedium" tone={disabled ? "muted" : "default"}>
          {result.title}
        </AppText>
        {result.detail === null ? null : (
          <AppText numberOfLines={1} role="caption" tone="muted">
            {result.detail}
          </AppText>
        )}
      </View>
      {props.opening ? (
        <ActivityIndicator color={color.muted} />
      ) : isDefault ? (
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
  empty: { alignItems: "center", paddingHorizontal: space[16], paddingVertical: space[32] },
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
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
