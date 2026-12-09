import { formatRelativeTime, onPluginData, type HostClient } from "@opensteer/client/host";
import { useClientRead } from "@opensteer/client/react";
import { createClientRead, type ClientRead } from "@opensteer/client/reads";
import {
  phoneScreenPath,
  type PhoneLayout,
  type PhoneLayoutRow,
  type PhoneLayoutSection,
} from "@opensteer/protocol";
import { memo, useCallback, useEffect, useMemo, type ReactNode } from "react";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import { readSectionRows, type SectionRows } from "../layout/phone-interface.js";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { AppText, StatusDot } from "../ui/primitives.js";

/** How old a section's last read may be when the sidebar comes into view before it reads again. */
export const sectionStaleMs = 30_000;

interface SectionRead {
  readonly section: PhoneLayoutSection;
  readonly read: ClientRead<SectionRows>;
  /** When the section's tool was last called, if it has been on this Home's client. */
  readonly readAt: () => number | undefined;
}

/** When each section's tool was last called, by read key, for each Home's client. */
const readTimes = new WeakMap<HostClient, Map<string, number>>();

/**
 * The active layout's sections, each read through this Home's client. A section reads its tool
 * once, then whenever its plugin says its data changed or the plugin itself changes (Off, On,
 * removed, a new version), after a reconnect (when a notice may have been missed), on a pull, and
 * when the sidebar comes into view with rows older than `sectionStaleMs`. Nothing reads on a
 * timer, so a Home that sleeps when idle stays asleep. A section keeps its last rows while it
 * reads again. With no layout there is nothing to read or draw.
 */
export function useLayoutSections(
  hostClient: HostClient | null,
  layout: PhoneLayout | null,
  visible: boolean,
): { readonly sections: readonly SectionRead[]; readonly refresh: () => Promise<void> } | null {
  // A settings read hands over a new layout object each time; only what it says starts new reads.
  const shape = layout === null ? null : JSON.stringify(layout.sidebar);
  const sections = useMemo(() => {
    if (hostClient === null || shape === null) return null;
    const sidebar = JSON.parse(shape) as PhoneLayout["sidebar"];
    let times = readTimes.get(hostClient);
    if (!times) readTimes.set(hostClient, (times = new Map()));
    const calls = times;
    return sidebar.map((section): SectionRead => {
      const key = `phone-layout:${section.id}:${section.rows.plugin}:${section.rows.tool}`;
      return {
        section,
        read: createClientRead(hostClient, {
          key,
          label: section.title,
          remember: "across-mounts",
          read: (signal) => {
            calls.set(key, Date.now());
            return readSectionRows(hostClient, section, signal);
          },
          subscribeInvalidation: (invalidate) =>
            onSectionPlugin(hostClient, section.rows.plugin, invalidate),
        }),
        readAt: () => calls.get(key),
      };
    });
  }, [hostClient, shape]);
  useEffect(() => {
    if (!visible || sections === null) return;
    const now = Date.now();
    for (const { read, readAt } of sections) {
      const at = readAt();
      // A section never read is reading now, as it is drawn.
      if (at !== undefined && now - at >= sectionStaleMs) read.invalidate();
    }
  }, [sections, visible]);
  const refresh = useCallback(async () => {
    await Promise.all((sections ?? []).map(({ read }) => read.refresh()));
  }, [sections]);
  return useMemo(() => (sections === null ? null : { sections, refresh }), [refresh, sections]);
}

/**
 * Calls `listener` whenever a section's plugin may answer differently: its data changed, or its
 * record did (turned Off or On, removed, installed again, a new version), so an Off line or a
 * plugin's return shows without a pull. Both come from this Home's own notices.
 */
function onSectionPlugin(hostClient: HostClient, pluginId: string, listener: () => void) {
  const record = () => hostClient.getSnapshot().pluginRecordVersions?.[pluginId] ?? 0;
  let seen = record();
  const releaseRecord = hostClient.subscribe(() => {
    const version = record();
    if (version === seen) return;
    seen = version;
    listener();
  });
  const releaseData = onPluginData(hostClient, pluginId, listener);
  return () => {
    releaseRecord();
    releaseData();
  };
}

/**
 * Where a row's tap goes: the screen its section names (a page of the interface's own, with the
 * row's id), else what the row names: its plugin's page at a path, a task on this Home, or a link.
 */
export interface LayoutSectionActions {
  readonly onOpenPage: (pageId: string, path: string, title: string) => void;
  readonly onOpenTask: (threadId: string) => void;
}

/** The sections, drawn with the sidebar's own heads and rows, below the Home's tasks. */
export const LayoutSections = memo(function LayoutSections(
  props: LayoutSectionActions & {
    readonly sections: readonly SectionRead[];
    /** The interface's screens' page id, while it has screens. */
    readonly screens: string | null;
  },
): ReactNode {
  const { onOpenPage, onOpenTask, screens, sections } = props;
  return sections.map(({ section, read }) => (
    <LayoutSectionView
      key={section.id}
      onOpenPage={onOpenPage}
      onOpenTask={onOpenTask}
      read={read}
      screens={screens}
      section={section}
    />
  ));
});

function LayoutSectionView(
  props: LayoutSectionActions & {
    readonly read: ClientRead<SectionRows>;
    readonly screens: string | null;
    readonly section: PhoneLayoutSection;
  },
): ReactNode {
  const { onOpenPage, onOpenTask, screens, section } = props;
  // Subscribed while the layout is active, so a plugin's notice refreshes it even out of view.
  const state = useClientRead(props.read);
  // The layout picks the screen; a row only says which row it is.
  const screen = section.open && screens !== null ? section.open.screen : null;
  const open = useCallback(
    (row: PhoneLayoutRow) => {
      if (screen !== null && screens !== null) {
        onOpenPage(screens, phoneScreenPath(screen, row.id), row.title);
        return;
      }
      const target = row.open;
      if (!target) return;
      if ("page" in target) onOpenPage(section.rows.plugin, target.page.path, row.title);
      else if ("task" in target) onOpenTask(target.task);
      else void Linking.openURL(target.url).catch(() => undefined);
    },
    [onOpenPage, onOpenTask, screen, screens, section.rows.plugin],
  );
  const data = state.data;
  const now = Date.now();
  let line: string | null = null;
  if (data !== null && "unavailable" in data) line = data.unavailable;
  else if (state.status === "failed") line = "Couldn’t load this section.";
  else if (data !== null && data.rows.length === 0) line = "Nothing here right now.";
  return (
    <View>
      <View accessibilityRole="header" style={styles.head}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.title}
          tone="muted"
        >
          {section.title}
        </AppText>
      </View>
      {data !== null && "rows" in data
        ? data.rows.map((row) => (
            <LayoutRow
              key={row.id}
              now={now}
              onOpen={open}
              opens={screen !== null || row.open !== undefined}
              row={row}
            />
          ))
        : null}
      {line === null ? null : (
        <AppText role="caption" style={styles.line} tone="muted">
          {line}
        </AppText>
      )}
    </View>
  );
}

const statusTone = {
  working: "ember",
  "needs-you": "amber",
  ready: "green",
  failed: "red",
  done: "muted",
} as const;

const LayoutRow = memo(function LayoutRow(props: {
  readonly now: number;
  readonly onOpen: (row: PhoneLayoutRow) => void;
  readonly opens: boolean;
  readonly row: PhoneLayoutRow;
}): ReactNode {
  const { onOpen, opens, row } = props;
  const time = row.time === undefined ? null : formatRelativeTime(row.time, new Date(props.now));
  const label = [row.title, row.status?.replace("-", " "), row.subtitle, row.badge, time]
    .filter(Boolean)
    .join(", ");
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole={opens ? "button" : "text"}
      disabled={!opens}
      onPress={() => onOpen(row)}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <View style={styles.mark}>
        {row.status === undefined ? null : (
          <StatusDot
            live={row.status === "working"}
            ring={row.status === "done"}
            size={6}
            tone={statusTone[row.status]}
          />
        )}
      </View>
      <View style={styles.words}>
        <AppText numberOfLines={1} role="secondary">
          {row.title}
        </AppText>
        {row.subtitle === undefined ? null : (
          <AppText numberOfLines={1} role="caption" tone="muted">
            {row.subtitle}
          </AppText>
        )}
      </View>
      {row.badge === undefined ? null : (
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" style={styles.badge}>
          {row.badge}
        </AppText>
      )}
      {time === null ? null : (
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
          {time}
        </AppText>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  badge: {
    backgroundColor: color.emberWash,
    borderRadius: radius.full,
    color: color.ember,
    fontVariant: ["tabular-nums"],
    overflow: "hidden",
    paddingHorizontal: space[6],
  },
  head: {
    paddingBottom: space[4],
    paddingHorizontal: space[12],
    paddingTop: space[16],
  },
  line: { paddingBottom: space[6], paddingHorizontal: space[12], paddingTop: space[4] },
  mark: { alignItems: "center", width: space[20] },
  pressed: { ...material.quiet },
  row: {
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: space[8],
    paddingVertical: space[4],
  },
  title: { fontWeight: "600" },
  words: { flex: 1, minWidth: 0 },
});
