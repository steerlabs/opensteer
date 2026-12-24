import { contactSupport } from "../report-mail.js";
import type { HostClient, PluginEntry } from "@opensteer/client/host";
import { usePlugin } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import {
  memo,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { opensteerAppGlyph } from "../browser/agent-surface.js";
import { color, radius, space } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { notDone, useScreenAction } from "../ui/client-feedback.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { AppFrame } from "./app-frame.js";
import { TranscriptHostClientContext } from "./attachment-views.js";
import { TranscriptAppTabsContext } from "./surface-chips.js";

/**
 * A published plugin's page in its conversation. It runs here until it is opened as a
 * tab; while its tab is open the tab is its one live copy, and this says
 * where it went. Closing the tab brings it back. Publishing never opens a
 * tab: only Open does.
 */
export const AppCard = memo(function AppCard({
  entry,
}: {
  readonly entry: PluginEntry;
}): ReactNode {
  const client = useContext(TranscriptHostClientContext);
  return client === null ? null : <Card client={client} entry={entry} />;
});

function Card(props: { readonly client: HostClient; readonly entry: PluginEntry }): ReactNode {
  const { client, entry } = props;
  const { pluginId } = entry;
  const tabs = useContext(TranscriptAppTabsContext);
  const { plugin } = usePlugin(client, pluginId);
  const [frameTitle, setFrameTitle] = useState(entry.title);
  const title = plugin?.plugin.name || frameTitle;
  const model = client.getSnapshot().tabs;
  // The app's one tab, while it is in the list: only the list's membership changes it.
  const readTab = useCallback((): TabId | null => {
    for (const tab of model.rows.values())
      if (tab.kind === "plugin" && tab.pluginId === pluginId) return tab.tabId;
    return null;
  }, [pluginId, model]);
  const subscribe = useCallback(
    (listener: () => void) => model.subscribeStructure(listener),
    [model],
  );
  const tabId = useSyncExternalStore(subscribe, readTab, readTab);
  const opening = useScreenAction<null, TabId>(client, `open-app:${pluginId}`, {
    label: "open this app",
    done: "opened",
    happened: "this app opened",
    execute: async () => (await client.openTab({ kind: "plugin", pluginId })).tabId,
    // The tab list says whether the lost answer opened it.
    reconcile: async () => {
      const opened = readTab();
      return opened === null ? notDone("opened") : { kind: "confirmed", value: opened };
    },
    retry: () => open(),
  });
  const open = () =>
    void opening.run(null).then((outcome) => {
      if (outcome.kind === "confirmed") tabs?.show(outcome.value);
    });
  if (plugin?.plugin.hasPage === false) return null;
  if (tabId !== null)
    return (
      <Pressable
        accessibilityHint="Goes to this app’s tab"
        accessibilityLabel={`${title}, open in Tabs`}
        accessibilityRole="button"
        onPress={() => tabs?.show(tabId)}
        style={({ pressed }) => [styles.card, styles.tabRow, pressed && styles.pressed]}
      >
        <View style={styles.glyph}>
          <Symbol name={opensteerAppGlyph} size={17} tint={color.muted} />
        </View>
        <View style={styles.words}>
          <AppText numberOfLines={1} role="bodyMedium">
            {title}
          </AppText>
          <AppText numberOfLines={1} role="caption" tone="muted">
            Open in Tabs
          </AppText>
        </View>
        <Symbol name="chevron.right" size={13} tint={color.mutedDim} />
      </Pressable>
    );
  const off = plugin?.plugin.decision === "refuse";
  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <AppText style={styles.title}>{title}</AppText>
        <Pressable
          accessibilityRole="button"
          onPress={() => contactSupport({ kind: "app", id: pluginId })}
          hitSlop={8}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <AppText>Report…</AppText>
        </Pressable>
        {off ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open ${title}`}
            accessibilityState={{ busy: opening.running, disabled: opening.running }}
            disabled={opening.running}
            onPress={open}
            hitSlop={8}
          >
            <AppText tone={opening.running ? "muted" : "default"}>
              {opening.running ? "Opening…" : "Open"}
            </AppText>
          </Pressable>
        )}
      </View>
      {off ? (
        <View style={styles.status}>
          <AppText tone="muted">
            Set this plugin to Allow in Settings → Plugins to open its page.
          </AppText>
        </View>
      ) : (
        <>
          {opening.line === null ? null : (
            <View style={styles.failure}>
              <ActionLine line={opening.line} onDismiss={opening.dismiss} />
            </View>
          )}
          <AppFrame client={client} onTitle={setFrameTitle} pluginId={pluginId} />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderColor: color.line, borderRadius: radius.md, overflow: "hidden" },
  failure: { paddingBottom: space[12], paddingHorizontal: space[12] },
  // The same mark a tab's row wears in Tabs.
  glyph: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.sm,
    height: 32,
    justifyContent: "center",
    width: 32,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space[12],
    padding: space[12],
  },
  pressed: { backgroundColor: color.surfacePressed },
  status: { paddingBottom: space[12], paddingHorizontal: space[12] },
  tabRow: { alignItems: "center", flexDirection: "row", gap: space[12], padding: space[12] },
  title: { flex: 1 },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
