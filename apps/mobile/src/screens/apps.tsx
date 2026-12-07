import {
  appCover,
  appFacts,
  appNoticeTitle,
  appOrigin,
  appServerControls,
  appStatus,
  markColorPaint,
  mutationIdempotencyKey,
  sameAppOrigin,
  type AppAction,
  type AppStatus,
  type HostClient,
  type HostSnapshot,
  type PluginsList,
} from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { useHostSelector, useMinuteClock } from "@opensteer/client/react";
import type { PluginSummaryView } from "@opensteer/protocol";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { memo, useCallback, type ReactNode } from "react";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { tabRoute } from "../browser/surface-route.js";
import { color, radius, space, touchTarget } from "../theme.js";
import { useAppForeground } from "../ui/foreground.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { IconGlyph } from "../ui/icon-glyph.js";
import { AppText, SecondaryButton, StatusDot } from "../ui/primitives.js";
import { Screen, useListContentInsets, useReadingColumn } from "../ui/screen.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { useInstalledPlugins } from "./use-installed-plugins.js";

export type AppsScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/**
 * Apps: a launcher of the plugins that have a page, whichever chat or agent published them. Each
 * opens its page as its one tab and links to the same plugin in Settings → Plugins, where it is
 * managed. The list loads when this screen opens, and rereads on a change only while it is in
 * view, so no other screen pays for it.
 */
export function AppsScreen(props: AppsScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null) return <DeploymentGate deploymentId={deploymentId} />;
  return <AttachedApps deploymentId={deploymentId} hostClient={hostClient} />;
}

const selectReader = (snapshot: HostSnapshot) =>
  snapshot.session === "authenticated" ? (snapshot.user?.id ?? null) : null;

function AttachedApps(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}): ReactNode {
  const reader = useHostSelector(props.hostClient, selectReader);
  if (reader === null)
    return (
      <Screen>
        <PlaceholderRows />
      </Screen>
    );
  // Nothing one person was shown is ever shown to another.
  return <AppsForReader key={reader} {...props} />;
}

function AppsForReader(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}): ReactNode {
  const { deploymentId, hostClient } = props;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const column = useReadingColumn();
  const insets = useListContentInsets(space[32]);
  const visible = focused && foreground;
  // Read while in view only: a change elsewhere rereads nothing until the screen is back.
  const installed = useInstalledPlugins(hostClient, { hasPage: true, enabled: visible });
  const { list, state } = installed;
  // "Updated 5m ago" stays true while the screen is in front.
  const now = useMinuteClock(visible);
  const navigation = useNavigation();
  const openThread = useCallback(
    (threadId: string) =>
      navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId })),
    [deploymentId, navigation],
  );
  const openTab = useCallback(
    (tabId: Parameters<typeof tabRoute>[1]) =>
      navigation.dispatch(StackActions.push("WorkspaceBrowser", tabRoute(deploymentId, tabId))),
    [deploymentId, navigation],
  );
  const openSettings = useCallback(
    (pluginId: string) =>
      navigation.dispatch(StackActions.push("PluginDetail", { deploymentId, pluginId })),
    [deploymentId, navigation],
  );
  const apps = installed.plugins;
  return (
    <Screen edgeToEdge>
      <FlatList
        contentContainerStyle={[styles.content, column, insets]}
        contentInsetAdjustmentBehavior="automatic"
        data={apps ?? []}
        keyExtractor={(app) => app.id}
        ListEmptyComponent={
          apps === null ? (
            state.error === null ? (
              <PlaceholderRows />
            ) : (
              <ActionLine
                line={{
                  key: "apps-failed",
                  text: presentClientIssue({ code: "read-failed", resource: "apps" }).title,
                  tone: "muted",
                  link: { label: "Try again", onPress: () => void list.reload() },
                }}
              />
            )
          ) : (
            <View style={styles.empty}>
              <AppText role="bodyMedium">No apps yet</AppText>
              <AppText role="secondary" style={styles.centred} tone="muted">
                Plugins with a page appear here.
              </AppText>
            </View>
          )
        }
        ListHeaderComponent={
          state.notices.length === 0 ? undefined : (
            <View style={styles.notices}>
              {/* A plugin the Host stopped listing still says how its last action went. */}
              {state.notices.map((notice) =>
                notice.message === null ? (
                  <AppText key={notice.pluginId} role="caption" tone="muted">
                    {appNoticeTitle(notice)}
                  </AppText>
                ) : (
                  <ActionLine
                    key={notice.pluginId}
                    line={failedLine(notice.name, notice.action, () => {
                      void list.reload();
                      list.dismissFailure(notice.pluginId);
                    })}
                  />
                ),
              )}
            </View>
          )
        }
        ListFooterComponent={
          installed.hasMore ? (
            <View style={styles.more}>
              <SecondaryButton
                disabled={installed.loadingMore}
                label={installed.loadingMore ? "Loading…" : "Show more apps"}
                onPress={installed.showMore}
              />
              {installed.moreError ? (
                <AppText role="caption" tone="danger">
                  {presentClientIssue({ ...installed.moreError, resource: "more apps" }).title}
                </AppText>
              ) : null}
            </View>
          ) : undefined
        }
        renderItem={({ item }) => (
          <AppCard
            app={item}
            failed={state.failures.get(item.id)?.action ?? null}
            hostClient={hostClient}
            list={list}
            now={now}
            onOpenSettings={openSettings}
            onOpenTab={openTab}
            onOpenThread={openThread}
            pending={state.pending.get(item.id) ?? null}
          />
        )}
      />
    </Screen>
  );
}

const doneWords: Record<AppAction, string> = {
  rename: "renamed",
  start: "started",
  stop: "stopped",
  delete: "deleted",
  open: "opened",
};

/**
 * An action that didn't come back as done. The list keeps no reason that is safe to show, so it
 * says only that it couldn't confirm; Check reads the list again, which shows the app as it is.
 */
function failedLine(name: string, action: AppAction, check: () => void): ActionLineValue {
  return {
    key: `${action}:${name}`,
    text: presentClientIssue({
      code: "unconfirmed",
      happened: `“${name}” was ${doneWords[action]}`,
    }).title,
    tone: "muted",
    link: { label: "Check", onPress: check },
    haptic: "warning",
  };
}

const dotTone: Record<AppStatus["tone"], "green" | "amber" | "red" | "muted" | "ember"> = {
  ok: "green",
  muted: "muted",
  bad: "red",
  warn: "amber",
  busy: "ember",
};

/**
 * One app: its face and name open its page; one line says what its server is doing and when it
 * last changed, and a stopped server offers Start beside it. Under it, the chat that published it
 * when there is one, and the plugin in Settings, where it is managed. A plugin published without
 * a chat, as a connected agent publishes, shows no chat line.
 */
const AppCard = memo(function AppCard(props: {
  readonly app: PluginSummaryView;
  /** The last action whose answer never came, kept until the next action or Check. */
  readonly failed: AppAction | null;
  readonly hostClient: HostClient;
  readonly list: PluginsList;
  /** The minute clock, so "Updated 5m ago" stays true. */
  readonly now: number;
  readonly onOpenSettings: (pluginId: string) => void;
  readonly onOpenTab: (tabId: Parameters<typeof tabRoute>[1]) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly pending: AppAction | null;
}): ReactNode {
  const { app, hostClient, list } = props;
  const busy = props.pending !== null;
  const computerId = app.server?.computerId ?? null;
  // Which computer runs it is worth saying only once there is more than one.
  const selectComputer = useCallback(
    (snapshot: HostSnapshot) =>
      computerId !== null && snapshot.machines.length > 1
        ? (snapshot.machines.find((machine) => machine.id === computerId)?.name ??
          "Removed computer")
        : null,
    [computerId],
  );
  const computer = useHostSelector(hostClient, selectComputer);
  const taskId = app.taskId;
  const selectOrigin = useCallback(
    (snapshot: HostSnapshot) => appOrigin(snapshot, taskId),
    [taskId],
  );
  // The chat that published it, by its title; it lends the app its mark.
  const origin = useHostSelector(hostClient, selectOrigin, sameAppOrigin);
  const status = appStatus(app, props.pending);
  const run = appServerControls(app);
  const cover = appCover(app, origin?.mark ?? null);
  const paint = markColorPaint[cover.color];
  const line = appFacts(app, { computer, now: new Date(props.now) });
  const open = () =>
    void list.track(app.id, "open", async () => {
      const tab = await hostClient.openTab({ kind: "plugin", pluginId: app.id });
      props.onOpenTab(tab.tabId);
    });
  const start = () =>
    void list.track(app.id, "start", () =>
      hostClient.dispatch({
        type: "plugins.server.start",
        pluginId: app.id,
        idempotencyKey: mutationIdempotencyKey("plugins.server.start"),
      }),
    );
  return (
    <View style={styles.row}>
      <View style={styles.head}>
        <Pressable
          accessibilityLabel={`Open ${app.name}`}
          accessibilityRole="button"
          accessibilityState={{ busy, disabled: busy }}
          disabled={busy}
          onPress={open}
          style={({ pressed }) => [styles.opener, pressed ? styles.pressed : null]}
        >
          <View
            style={[styles.cover, { backgroundColor: paint.tile[1], borderColor: paint.tile[0] }]}
          >
            <IconGlyph color={color.text} icon={cover.icon} size={20} strokeWidth={1.8} />
          </View>
          <View style={styles.words}>
            <AppText numberOfLines={1} role="bodyMedium">
              {app.name}
            </AppText>
            <View style={styles.line}>
              {status ? (
                <View style={styles.status}>
                  <StatusDot
                    live={status.tone === "busy"}
                    ring={status.tone === "muted"}
                    size={6}
                    tone={dotTone[status.tone]}
                  />
                  <AppText role="caption" tone={status.tone === "bad" ? "danger" : "soft"}>
                    {status.label}
                  </AppText>
                </View>
              ) : null}
              <AppText numberOfLines={1} role="caption" style={styles.rest} tone="muted">
                {`${status && line.length ? "· " : ""}${line.join(" · ")}`}
              </AppText>
            </View>
          </View>
        </Pressable>
        {run.start && !busy ? (
          <SecondaryButton
            accessibilityLabel={`Start ${app.name}`}
            compact
            label="Start"
            onPress={start}
          />
        ) : null}
      </View>
      <View style={[styles.links, styles.under]}>
        {taskId === null ? null : (
          <Pressable
            accessibilityHint="Opens the chat that published this app"
            accessibilityRole="link"
            onPress={() => props.onOpenThread(taskId)}
            style={styles.link}
          >
            <AppText numberOfLines={1} role="caption" tone="ember">
              {origin?.title ? `From “${origin.title}”` : "Open its chat"}
            </AppText>
          </Pressable>
        )}
        <Pressable
          accessibilityHint="Opens this plugin in Settings"
          accessibilityLabel={`${app.name} settings`}
          accessibilityRole="link"
          onPress={() => props.onOpenSettings(app.id)}
          style={styles.link}
        >
          <AppText role="caption" tone="ember">
            Plugin settings
          </AppText>
        </Pressable>
      </View>
      {props.failed === null ? null : (
        <ActionLine
          line={failedLine(app.name, props.failed, () => {
            void list.reload();
            list.dismissFailure(app.id);
          })}
        />
      )}
    </View>
  );
});

const coverSize = 44;

const styles = StyleSheet.create({
  centred: { textAlign: "center" },
  content: { gap: space[8], paddingTop: space[8] },
  cover: {
    alignItems: "center",
    borderRadius: radius.sm,
    borderWidth: 1,
    height: coverSize,
    justifyContent: "center",
    width: coverSize,
  },
  empty: {
    alignItems: "center",
    gap: space[8],
    paddingHorizontal: space[16],
    paddingVertical: space[48],
  },
  head: { alignItems: "center", flexDirection: "row", gap: space[8] },
  line: { alignItems: "center", flexDirection: "row", gap: space[4], minWidth: 0 },
  link: { justifyContent: "center", minHeight: touchTarget },
  links: { columnGap: space[16], flexDirection: "row", flexWrap: "wrap" },
  more: { gap: space[8], paddingTop: space[8] },
  notices: { gap: space[8], paddingBottom: space[8] },
  opener: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    minWidth: 0,
  },
  pressed: { opacity: 0.6 },
  rest: { flexShrink: 1 },
  row: {
    backgroundColor: color.surface,
    borderRadius: radius.md,
    gap: space[4],
    padding: space[12],
  },
  status: { alignItems: "center", flexDirection: "row", gap: space[6] },
  /** Lines under the head start where its words do, past the cover. */
  under: { marginLeft: coverSize + space[12] },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
