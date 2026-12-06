import {
  formatTimeAgo,
  mutationIdempotencyKey,
  threadInDirectory,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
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
import { memo, useCallback, useState, type ReactNode } from "react";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { tabRoute } from "../browser/surface-route.js";
import { color, radius, space, touchTarget } from "../theme.js";
import { useAppForeground } from "../ui/foreground.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { PluginIcon } from "../ui/integration-icon.js";
import { AppText, SecondaryButton, StatusDot } from "../ui/primitives.js";
import { Screen, useListContentInsets, useReadingColumn } from "../ui/screen.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { usePluginRead } from "./use-plugin-read.js";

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
  const read = usePluginRead(
    hostClient,
    visible
      ? () => hostClient.rpc["plugins.installed.list"]({ hasPage: true }).then(unwrapRpcResult)
      : null,
    "apps",
    "apps",
  );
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
  const apps = read.data?.plugins ?? null;
  return (
    <Screen edgeToEdge>
      <FlatList
        contentContainerStyle={[styles.content, column, insets]}
        contentInsetAdjustmentBehavior="automatic"
        data={apps ?? []}
        keyExtractor={(app) => app.id}
        ListEmptyComponent={
          apps === null ? (
            read.error === null ? (
              <PlaceholderRows />
            ) : (
              <ActionLine
                line={{
                  key: "apps-failed",
                  text: presentClientIssue({ code: "read-failed", resource: "apps" }).title,
                  tone: "muted",
                  link: { label: "Try again", onPress: () => void read.reload() },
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
        renderItem={({ item }) => (
          <AppCard
            app={item}
            hostClient={hostClient}
            now={now}
            onOpenSettings={openSettings}
            onOpenTab={openTab}
            onOpenThread={openThread}
          />
        )}
      />
    </Screen>
  );
}

const serverWords: Record<
  NonNullable<PluginSummaryView["server"]>["state"],
  { readonly label: string; readonly tone: "green" | "amber" | "red" | "muted" }
> = {
  running: { label: "Running", tone: "green" },
  stopped: { label: "Stopped", tone: "muted" },
  failed: { label: "Failed", tone: "red" },
  offline: { label: "Computer offline", tone: "amber" },
};

/** What a card says under an app's name: its server's state, and when it last changed. */
export function appCardFacts(
  app: Pick<PluginSummaryView, "server" | "updatedAt">,
  now: Date,
): {
  readonly status: (typeof serverWords)[keyof typeof serverWords] | null;
  readonly line: string;
} {
  const updated = formatTimeAgo(app.updatedAt, now);
  return {
    status: app.server ? serverWords[app.server.state] : null,
    line: updated ? `Updated ${updated}` : "",
  };
}

type Pending = "open" | "start";

/**
 * One app: its face and name open its page; one line says what its server is doing and when it
 * last changed, and a stopped server offers Start beside it. Under it, the chat that published it
 * when there is one, and the plugin in Settings, where it is managed.
 */
const AppCard = memo(function AppCard(props: {
  readonly app: PluginSummaryView;
  readonly hostClient: HostClient;
  /** The minute clock, so "Updated 5m ago" stays true. */
  readonly now: number;
  readonly onOpenSettings: (pluginId: string) => void;
  readonly onOpenTab: (tabId: Parameters<typeof tabRoute>[1]) => void;
  readonly onOpenThread: (threadId: string) => void;
}): ReactNode {
  const { app, hostClient } = props;
  const [pending, setPending] = useState<Pending | null>(null);
  const [failed, setFailed] = useState<Pending | null>(null);
  const taskId = app.taskId;
  const selectOrigin = useCallback(
    (snapshot: HostSnapshot) =>
      taskId === null ? null : (threadInDirectory(taskId, snapshot)?.title.trim() ?? ""),
    [taskId],
  );
  // The chat that published it, by its title. A plugin published without one shows none.
  const origin = useHostSelector(hostClient, selectOrigin);
  const facts = appCardFacts(app, new Date(props.now));
  const busy = pending !== null;
  const act = (kind: Pending, work: () => Promise<void>) => {
    if (busy) return;
    setPending(kind);
    setFailed(null);
    void work()
      .catch(() => setFailed(kind))
      .finally(() => setPending(null));
  };
  const open = () =>
    act("open", async () => {
      const tab = await hostClient.openTab({ kind: "plugin", pluginId: app.id });
      props.onOpenTab(tab.tabId);
    });
  const start = () =>
    act("start", async () => {
      await hostClient.dispatch({
        type: "plugins.server.start",
        pluginId: app.id,
        idempotencyKey: mutationIdempotencyKey("plugins.server.start"),
      });
    });
  const stopped = app.server?.state === "stopped" || app.server?.state === "failed";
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
          <PluginIcon
            definitionId={app.slug}
            hostClient={hostClient}
            iconRef={app.iconRef}
            name={app.name}
            size={coverSize}
          />
          <View style={styles.words}>
            <AppText numberOfLines={1} role="bodyMedium">
              {app.name}
            </AppText>
            <View style={styles.line}>
              {facts.status ? (
                <View style={styles.status}>
                  <StatusDot
                    ring={facts.status.tone === "muted"}
                    size={6}
                    tone={facts.status.tone}
                  />
                  <AppText role="caption" tone={facts.status.tone === "red" ? "danger" : "soft"}>
                    {pending === "start" ? "Starting…" : facts.status.label}
                  </AppText>
                </View>
              ) : null}
              <AppText numberOfLines={1} role="caption" style={styles.rest} tone="muted">
                {`${facts.status && facts.line ? "· " : ""}${facts.line}`}
              </AppText>
            </View>
          </View>
        </Pressable>
        {stopped && !busy ? (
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
              {origin ? `From “${origin}”` : "Open its chat"}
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
      {failed === null ? null : <ActionLine line={failedLine(app.name, failed)} />}
    </View>
  );
});

/** An action whose answer never came: it says only that it couldn't confirm. */
function failedLine(name: string, action: Pending): ActionLineValue {
  return {
    key: `${action}:${name}`,
    text: presentClientIssue({
      code: "unconfirmed",
      happened: `“${name}” was ${action === "open" ? "opened" : "started"}`,
    }).title,
    tone: "muted",
    haptic: "warning",
  };
}

const coverSize = 44;

const styles = StyleSheet.create({
  centred: { textAlign: "center" },
  content: { gap: space[8], paddingTop: space[8] },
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
