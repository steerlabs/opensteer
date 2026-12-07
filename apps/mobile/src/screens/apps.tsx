import {
  appCloudStatus,
  appCover,
  appFacts,
  appIsServer,
  appNeedsApiApproval,
  appNoticeTitle,
  appOrigin,
  appServerControls,
  appStatus,
  markColorPaint,
  resolveDeviceDisplayName,
  sameAppOrigin,
  type AppStatus,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import type { AppAction, AppsList } from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import {
  useAppsList,
  useHostSelector,
  useMinuteClock,
  useUiSurfaces,
  type UiSurfacesHook,
} from "@opensteer/client/react";
import type { App } from "@opensteer/core";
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
import { NativeMenu } from "../thread/composer-menu.js";
import { useAppForeground } from "../ui/foreground.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { IconGlyph } from "../ui/icon-glyph.js";
import { AppText, Field, SecondaryButton, StatusDot } from "../ui/primitives.js";
import { Screen, useListContentInsets, useReadingColumn } from "../ui/screen.js";
import { Symbol } from "../ui/symbol.js";
import { confirmDestructive } from "./confirm.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

export type AppsScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/**
 * Apps: what the person has published, whichever chat made it — still listed
 * after that chat is deleted. Each opens as its one tab; a server app starts
 * and stops here, and stays as it was left across reconnects. The list loads
 * when this screen opens, and reloads on a change only while it is in view,
 * so no other screen pays for it.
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
  // Read while in view only: a change elsewhere rereads nothing until the screen is back.
  const { list, state } = useAppsList(hostClient, focused && foreground);
  const surfaces = useUiSurfaces(hostClient, focused && foreground);
  // "Updated 5m ago" stays true while the screen is in front.
  const now = useMinuteClock(focused && foreground);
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
  const apps = state.apps;
  return (
    <Screen edgeToEdge>
      <FlatList
        contentContainerStyle={[styles.content, column, insets]}
        contentInsetAdjustmentBehavior="automatic"
        data={apps ?? []}
        keyExtractor={(app) => app.appId}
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
                Apps your agent publishes appear here.
              </AppText>
            </View>
          )
        }
        ListHeaderComponent={
          state.notices.length === 0 ? undefined : (
            <View style={styles.notices}>
              {/* An app the Host stopped listing still says how its last action went. */}
              {state.notices.map((notice) =>
                notice.message === null ? (
                  <AppText key={notice.appId} role="caption" tone="muted">
                    {appNoticeTitle(notice)}
                  </AppText>
                ) : (
                  <ActionLine
                    key={notice.appId}
                    line={appActionLine(notice.name, notice.action, () => {
                      void list.reload();
                      list.dismissFailure(notice.appId);
                    })}
                  />
                ),
              )}
            </View>
          )
        }
        renderItem={({ item }) => (
          <AppRow
            app={item}
            failed={state.failures.get(item.appId)?.action ?? null}
            hostClient={hostClient}
            list={list}
            now={now}
            onOpenTab={openTab}
            onOpenThread={openThread}
            pending={state.pending.get(item.appId) ?? null}
            surfaces={surfaces}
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
  "grant-api": "updated",
  "revoke-api": "updated",
  rollback: "rolled back",
};

/**
 * An app action that didn't come back as done. The list keeps no reason that
 * is safe to show, so it says only that it couldn't confirm; Check reads the
 * list again, which shows the app as it really is.
 */
function appActionLine(name: string, action: AppAction, check: () => void): ActionLineValue {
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
 * One app: its face and name open it; one line says what it is doing and when it last changed,
 * and a stopped server offers Start beside it. Everything else waits behind its ⋯.
 */
const AppRow = memo(function AppRow(props: {
  readonly app: App;
  /** The last action whose answer never came, kept until the next action or Check. */
  readonly failed: AppAction | null;
  readonly hostClient: HostClient;
  readonly list: AppsList;
  /** The minute clock, so "Updated 5m ago" stays true. */
  readonly now: number;
  readonly onOpenTab: (tabId: Parameters<typeof tabRoute>[1]) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly pending: AppAction | null;
  readonly surfaces: UiSurfacesHook;
}): ReactNode {
  const { app, hostClient, list, surfaces } = props;
  const busy = props.pending !== null;
  const [naming, setNaming] = useState<string | null>(null);
  // Which computer runs it is worth saying only once there is more than one, or if removed.
  const selectComputer = useCallback(
    (snapshot: HostSnapshot) => {
      const name = resolveDeviceDisplayName({
        deviceId: app.computerId,
        machines: snapshot.machines,
        removedDevices: snapshot.removedDevices,
      });
      if (name && name.endsWith(" (removed)")) return name;
      return snapshot.machines.length > 1 ? (name ?? "Removed computer") : null;
    },
    [app.computerId],
  );
  const computer = useHostSelector(hostClient, selectComputer);
  const selectOrigin = useCallback(
    (snapshot: HostSnapshot) => appOrigin(snapshot, app.taskId),
    [app.taskId],
  );
  // The chat that made this app, by its title; it lends the app its mark.
  const origin = useHostSelector(hostClient, selectOrigin, sameAppOrigin);
  const server = appIsServer(app);
  const status = appStatus(app, props.pending);
  const cloud = appCloudStatus(app);
  const run = appServerControls(app);
  const cover = appCover(app, origin?.mark ?? null);
  const paint = markColorPaint[cover.color];
  const grant = app.apiGrant ?? { access: "none" as const, approvedVersion: null, stale: false };
  // The surfaces hook, not the list, so a bind shows the moment it is made.
  const slots = surfaces.surfaces
    .filter((binding) => binding.appId === app.appId)
    .map((binding) => binding.slot);
  const isHomeSurface = slots.includes("home");
  const line = [
    cloud?.label ?? null,
    !server && surfaces.available && appNeedsApiApproval(app) ? "API approval needed" : null,
    ...appFacts(app, { slots, computer, now: new Date(props.now) }),
  ].filter((part): part is string => part !== null);
  const rename = (name: string) => {
    const trimmed = name.trim();
    setNaming(null);
    if (trimmed === "" || trimmed === app.name) return;
    void list.rename(app.appId, trimmed);
  };
  const open = () =>
    void list.track(app.appId, "open", async () => {
      const tab = await hostClient.openTab({ appId: app.appId, kind: "app" });
      props.onOpenTab(tab.tabId);
    });
  const start = () => void list.start(app.appId);
  const stop = () => void list.stop(app.appId);
  const remove = () =>
    confirmDestructive({
      confirm: "Delete app",
      message:
        "Its server stops, its tabs close and its link stops working. Its folder stays on the computer.",
      onConfirm: () => void list.delete(app.appId),
      title: `Delete “${app.name}”?`,
    });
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
                {`${status ? "· " : ""}${line.join(" · ")}`}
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
        <NativeMenu
          accessibilityLabel={`${app.name} actions`}
          disabledReason={busy ? "Wait for the last change to finish." : null}
          options={[
            [
              ...(run.start
                ? [
                    {
                      icon: "arrow.clockwise" as const,
                      id: "start",
                      label: "Start server",
                      onPress: start,
                    },
                  ]
                : []),
              ...(run.stop
                ? [
                    {
                      icon: "stop.circle" as const,
                      id: "stop",
                      label: "Stop server",
                      onPress: stop,
                    },
                  ]
                : []),
              { icon: "pencil", id: "rename", label: "Rename", onPress: () => setNaming(app.name) },
            ],
            ...(!server && surfaces.available
              ? [
                  [
                    {
                      icon: "lock" as const,
                      id: "api-off",
                      label: "API access: Off",
                      selected: grant.access === "none",
                      onPress: () => void list.revokeApiAccess(app.appId),
                    },
                    {
                      icon: "lock" as const,
                      id: "api-read",
                      label: "API access: Read (data may leave app)",
                      selected: grant.access === "read",
                      onPress: () => void list.grantApiAccess(app.appId, app.version, "read"),
                    },
                    {
                      icon: "lock" as const,
                      id: "api-read-write",
                      label: "API access: Read & work",
                      selected: grant.access === "read-write",
                      onPress: () => void list.grantApiAccess(app.appId, app.version, "read-write"),
                    },
                  ],
                  [
                    isHomeSurface
                      ? {
                          icon: "square.grid.2x2" as const,
                          id: "surface-home-reset",
                          label: "Reset default Home",
                          onPress: () => void surfaces.reset("home"),
                        }
                      : {
                          icon: "square.grid.2x2" as const,
                          id: "surface-home-bind",
                          label: "Use as Home",
                          onPress: () => void surfaces.bind("home", app.appId),
                        },
                    ...(app.version > 1
                      ? [
                          {
                            icon: "clock" as const,
                            id: "rollback-prev",
                            label: `Roll back to v${app.version - 1}`,
                            onPress: () => void list.rollback(app.appId, app.version - 1),
                          },
                        ]
                      : []),
                  ],
                ]
              : []),
            [
              {
                destructive: true,
                icon: "xmark.circle",
                id: "delete",
                label: "Delete app",
                onPress: remove,
              },
            ],
          ]}
          style={styles.menu}
        >
          <Symbol name="ellipsis" size={17} tint={color.muted} />
        </NativeMenu>
      </View>
      {app.taskId === null ? (
        <AppText role="caption" style={styles.under} tone="muted">
          Chat deleted
        </AppText>
      ) : (
        <Pressable
          accessibilityHint="Opens the chat that made this app"
          accessibilityRole="link"
          onPress={() => props.onOpenThread(app.taskId!)}
          style={[styles.origin, styles.under]}
        >
          <AppText numberOfLines={1} role="caption" tone="ember">
            {origin?.title ? `From “${origin.title}”` : "Open its chat"}
          </AppText>
        </Pressable>
      )}
      {app.state === "failed" && app.server?.lastError ? (
        <AppText role="caption" style={styles.under} tone="danger">
          {app.server.lastError}
        </AppText>
      ) : null}
      {naming === null ? null : (
        <View style={styles.naming}>
          <Field
            input={{
              autoFocus: true,
              maxLength: 160,
              onChangeText: setNaming,
              onSubmitEditing: () => rename(naming),
              returnKeyType: "done",
              value: naming,
            }}
            label="Name"
          />
          <View style={styles.actions}>
            <SecondaryButton
              compact
              disabled={naming.trim() === ""}
              label="Save"
              onPress={() => rename(naming)}
            />
            <SecondaryButton compact label="Cancel" onPress={() => setNaming(null)} />
          </View>
        </View>
      )}
      {props.failed === null ? null : (
        <ActionLine
          line={appActionLine(app.name, props.failed, () => {
            void list.reload();
            list.dismissFailure(app.appId);
          })}
        />
      )}
    </View>
  );
});

const coverSize = 44;

const styles = StyleSheet.create({
  actions: { flexDirection: "row", gap: space[8] },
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
  menu: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
  },
  naming: { gap: space[8] },
  notices: { gap: space[8], paddingBottom: space[8] },
  opener: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    minWidth: 0,
  },
  origin: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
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
