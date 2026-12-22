import { computerGlyph } from "@opensteer/client/computers";
import {
  sameIdentity,
  siteItemName,
  startPageResultProfile,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type StartPageIndex,
  type StartPageResult,
} from "@opensteer/client/host";
import { computerNotReadyStatus } from "@opensteer/client/integrations";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { MacAppIcon } from "../computers/app-mark.js";
import { SiteArt } from "../screens/new-tab-library.js";
import { OwnAppMark } from "../screens/own-apps.js";
import { computerSymbols } from "../screens/settings-model.js";
import {
  color,
  controlFontScaleLimit,
  displayFontScaleLimit,
  radius,
  space,
  stackedFontScale,
  touchTarget,
} from "../theme.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import type { SearchSection } from "./search-sections.js";

const glyphs: Record<StartPageResult["kind"], SFSymbolName> = {
  address: "globe",
  app: "square.grid.2x2",
  phone: "smartphone",
  recent: "clock",
  search: "magnifyingglass",
  tab: "rectangle.on.rectangle",
};

/** What a row's mark stands in, so every title starts on one line. */
const markSize = 30;

interface RowContext {
  /** What typed words open with: a page in another profile says which. */
  readonly choice: BrowserIdentityChoice;
  readonly hostClient: HostClient;
  readonly index: Pick<StartPageIndex, "profiles">;
  readonly onChoose: (result: StartPageResult) => void;
  /** Puts a suggestion's words in the field without going there. */
  readonly onFill: (text: string) => void;
  readonly openingKey: string | null;
  readonly query: string;
}

/**
 * What search found, top down as Safari draws it: what was typed raised in its own row, since
 * Return opens it, then plain rows under quiet headings.
 */
export function SearchResults(
  props: RowContext & {
    readonly sections: readonly SearchSection[];
    /** Stands at the end of the first heading's line. */
    readonly trailing: ReactNode;
  },
): ReactNode {
  return props.sections.map(({ rows, title }, section) => (
    <View key={title} testID={`search-section:${title}`}>
      <SearchHeading trailing={section === 0 ? props.trailing : null}>{title}</SearchHeading>
      {rows.map((result, row) => (
        <ResultRow
          {...props}
          key={result.key}
          raised={section === 0 && row === 0}
          result={result}
        />
      ))}
    </View>
  ));
}

/** The computers Guest can browse on, while the Home needs one named. */
export function GuestComputers(props: {
  readonly computers: readonly HostSnapshot["machines"][number][];
  readonly onChoose: (computerId: string) => void;
  readonly trailing: ReactNode;
}): ReactNode {
  return (
    <View testID="search-guest-computers">
      <SearchHeading trailing={props.trailing}>
        {props.computers.length === 0
          ? "No computer is available for Guest"
          : "Choose a computer for Guest"}
      </SearchHeading>
      {props.computers.map((machine) => (
        <Pressable
          accessibilityLabel={`Open as Guest on ${machine.name}`}
          accessibilityRole="button"
          key={machine.id}
          onPress={() => props.onChoose(machine.id)}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <View style={styles.mark}>
            <Symbol
              name={computerSymbols[computerGlyph(machine)]}
              size={17}
              tint={color.textSoft}
            />
          </View>
          <AppText numberOfLines={2} style={styles.words}>
            {machine.name}
          </AppText>
        </Pressable>
      ))}
    </View>
  );
}

function SearchHeading(props: {
  readonly children: string;
  readonly trailing: ReactNode;
}): ReactNode {
  return (
    <View style={styles.heading}>
      <View accessibilityRole="header" style={styles.headingWords}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          role="secondaryMedium"
          style={styles.headingText}
          tone="muted"
        >
          {props.children}
        </AppText>
      </View>
      {props.trailing}
    </View>
  );
}

function ResultRow(
  props: RowContext & { readonly raised: boolean; readonly result: StartPageResult },
): ReactNode {
  const { openingKey, query, raised, result } = props;
  const lines = useWindowDimensions().fontScale >= stackedFontScale ? 2 : 1;
  const { detail, title } = rowWords(props);
  const ready = result.available && result.notReady === undefined;
  // A site or a search that can't open now says why when it is tried.
  const site = result.action.kind === "open-url" || result.action.kind === "search-web";
  const disabled = (!ready && !site) || openingKey !== null;
  const busy = openingKey === result.key;
  const suggested = result.kind === "search" && !raised;
  return (
    <View style={[styles.line, raised && styles.raised]}>
      <Pressable
        accessibilityLabel={[title, detail, result.label].filter(Boolean).join(", ")}
        accessibilityRole="button"
        accessibilityState={{ busy, disabled }}
        disabled={disabled}
        onPress={() => props.onChoose(result)}
        style={({ pressed }) => [
          styles.row,
          detail !== null && styles.twoLines,
          !ready && !raised && styles.unavailable,
          pressed && styles.pressed,
        ]}
        testID={raised ? "search-typed" : `search-row:${result.kind}`}
      >
        <View style={[styles.mark, raised && styles.raisedMark]}>
          <ResultMark hostClient={props.hostClient} raised={raised} result={result} />
        </View>
        <View style={styles.words}>
          {suggested ? (
            <Suggestion lines={lines} query={query.trim()} text={title} />
          ) : (
            <AppText maxFontSizeMultiplier={displayFontScaleLimit} numberOfLines={lines}>
              {title}
            </AppText>
          )}
          {detail === null ? null : (
            <AppText
              maxFontSizeMultiplier={displayFontScaleLimit}
              numberOfLines={1}
              role="caption"
              tone="muted"
            >
              {detail}
            </AppText>
          )}
        </View>
        {busy ? <ActivityIndicator color={color.textSoft} /> : null}
      </Pressable>
      {suggested ? (
        <Pressable
          accessibilityLabel={`Put ${title} in the search field`}
          accessibilityRole="button"
          onPress={() => props.onFill(title)}
          style={({ pressed }) => [styles.fill, pressed && styles.pressed]}
          testID="search-fill"
        >
          <Symbol name="arrow.down.backward.circle" size={18} tint={color.muted} />
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * A row's two lines: a page by its title, then its site, and the profile it opens in where that is
 * not the one search browses with.
 */
function rowWords({ choice, index, result }: RowContext & { readonly result: StartPageResult }): {
  readonly title: string;
  readonly detail: string | null;
} {
  const { detail, place, title } = result;
  if (result.notReady !== undefined)
    return { detail: computerNotReadyStatus(result.notReady).label, title };
  if (result.kind === "recent" && result.historyUrl !== undefined) {
    const profile = startPageResultProfile(index, result, choice);
    const parts = [
      detail === null ? null : siteItemName(result.historyUrl),
      sameIdentity(profile.identity, choice) ? null : profile.presentation.name,
    ].filter((part) => part !== null);
    return { detail: parts.join(" · ") || null, title: detail ?? title };
  }
  // An open page's address gives way to its site; what tells two alike apart stays after it.
  if (place?.kind === "page" && place.site !== null && detail !== null) {
    const { fillText = "" } = result;
    return { detail: siteItemName(fillText) + detail.slice(fillText.length), title };
  }
  return { detail, title };
}

/** What was typed bright, and what Google adds to it quieter. */
function Suggestion(props: {
  readonly lines: number;
  readonly query: string;
  readonly text: string;
}): ReactNode {
  const { query, text } = props;
  const typed = text.toLocaleLowerCase().startsWith(query.toLocaleLowerCase()) ? query.length : 0;
  return (
    <AppText maxFontSizeMultiplier={displayFontScaleLimit} numberOfLines={props.lines} tone="muted">
      <AppText maxFontSizeMultiplier={displayFontScaleLimit}>{text.slice(0, typed)}</AppText>
      {text.slice(typed)}
    </AppText>
  );
}

function ResultMark(props: {
  readonly hostClient: HostClient;
  readonly raised: boolean;
  readonly result: StartPageResult;
}): ReactNode {
  const { hostClient, result } = props;
  const { app, historyUrl, place, plugin } = result;
  if (place !== undefined) return <PlaceMark hostClient={hostClient} icon={place.icon} size={20} />;
  if (plugin !== undefined)
    return <OwnAppMark hostClient={hostClient} plugin={plugin} size={markSize} />;
  if (app?.target.kind === "app")
    return (
      <MacAppIcon
        app={app.target.app}
        fitArtwork
        hostClient={hostClient}
        iconPng={app.iconPng}
        machineId={app.machineId}
        size={markSize}
      />
    );
  if (historyUrl !== undefined) {
    const { browserHistory } = hostClient;
    return (
      <SiteArt
        compact
        favicon={browserHistory.icon(
          browserHistory.iconRef(result.historyProfileId ?? null, historyUrl),
        )}
        name={siteItemName(historyUrl)}
      />
    );
  }
  return props.raised ? (
    <Symbol name={glyphs[result.kind]} size={18} tint={color.text} weight="semibold" />
  ) : (
    <Symbol name={glyphs[result.kind]} size={17} tint={color.textSoft} />
  );
}

const styles = StyleSheet.create({
  fill: {
    alignItems: "center",
    alignSelf: "stretch",
    borderRadius: radius.xl,
    justifyContent: "center",
    minWidth: touchTarget,
    paddingHorizontal: space[20],
  },
  heading: {
    alignItems: "center",
    columnGap: space[12],
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 37,
    paddingHorizontal: space[16],
    paddingTop: space[12],
  },
  headingText: { fontWeight: "600" },
  headingWords: { flexShrink: 1 },
  line: { alignItems: "center", flexDirection: "row" },
  mark: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.sm,
    height: markSize,
    justifyContent: "center",
    overflow: "hidden",
    width: markSize,
  },
  pressed: { backgroundColor: color.surfacePressed },
  // What Return opens: the one raised row.
  raised: { backgroundColor: color.surfaceRaised, borderRadius: radius.xxl },
  raisedMark: { backgroundColor: color.lineStrong },
  row: {
    alignItems: "center",
    borderRadius: radius.xxl,
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    minHeight: 52,
    paddingHorizontal: space[16],
    paddingVertical: space[4],
  },
  twoLines: { minHeight: 57 },
  unavailable: { opacity: 0.5 },
  words: { flex: 1, minWidth: 0 },
});
