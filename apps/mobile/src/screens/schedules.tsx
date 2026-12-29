import { presentClientIssue } from "@opensteer/client/feedback";
import {
  schedulesClient,
  sectionAutomations,
  type HostClient,
  type HostSnapshot,
  type ScheduleState,
} from "@opensteer/client/host";
import { useHostSelector, useMinuteClock, useSchedules } from "@opensteer/client/react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useLayoutEffect, useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { headerActions } from "../navigation-header.js";
import { space } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { readLine } from "../ui/client-feedback.js";
import { useAppForeground } from "../ui/foreground.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { Notice } from "../ui/primitives.js";
import { Screen } from "../ui/screen.js";
import { AutomationList } from "./automation-list.js";
import { automationRow } from "./automation-row.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { HostPage } from "./host-page.js";

export type SchedulesScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly threadId?: string;
}>;

/**
 * Automations: everything set to run on this Deployment on its own, from
 * Scheduled at the end of Tasks, in the web's groups — what waits on the person, what comes up,
 * what repeats, what waits for an event, what is paused, and Opensteer's own
 * upkeep. A row opens the automation; its thread is one tap from there.
 *
 * With a `threadId`, from that conversation's menu, it asks the Home for that
 * conversation's family only, and its title says so.
 *
 * It reads only while it is in front: the list is a Host read this screen
 * asks for, never part of attaching, and a screen covered by another releases
 * it.
 */
export function SchedulesScreen(props: SchedulesScreenProps): ReactNode {
  const { deploymentId, threadId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null) return <DeploymentGate deploymentId={deploymentId} />;
  return (
    <SchedulesForHost
      deploymentId={deploymentId}
      hostClient={hostClient}
      threadId={threadId ?? null}
    />
  );
}

const selectReader = (snapshot: HostSnapshot) =>
  snapshot.session === "authenticated" ? (snapshot.user?.id ?? null) : null;

export const scheduleLoading = (
  <Screen>
    <PlaceholderRows />
  </Screen>
);

/** Nothing one person was shown is ever shown to another: each reader starts afresh. */
function SchedulesForHost(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly threadId: string | null;
}): ReactNode {
  const { deploymentId, hostClient } = props;
  const reader = useHostSelector(hostClient, selectReader);
  if (reader === null) {
    return (
      <HostPage
        deploymentId={deploymentId}
        host={hostClient}
        loading={scheduleLoading}
        read={false}
      >
        {scheduleLoading}
      </HostPage>
    );
  }
  return <ScheduleList key={reader} {...props} />;
}

/** The schedule's own answer, kept through outages and refreshes; null until one arrived. */
export function useShownSchedule<T>(state: ScheduleState<T>): T | null {
  return state.status === "ready" ? state.data : null;
}

/**
 * Why a schedule read shows nothing, or that an asked-for refresh failed:
 * still placeholders while waiting, a fact about the read, never the connection.
 */
export function ScheduleProblem(props: {
  readonly onRetry: () => void;
  readonly state: ScheduleState<unknown>;
}): ReactNode {
  const { state } = props;
  if (state.issue?.code === "access-lost") {
    const copy = presentClientIssue(state.issue);
    return <Notice title={copy.title} detail={copy.detail ?? ""} tone="neutral" />;
  }
  const line = readLine(state, props.onRetry);
  if (line !== null)
    return (
      <View style={styles.line}>
        <ActionLine line={line} />
      </View>
    );
  return state.status === "ready" ? null : <PlaceholderRows />;
}

function ScheduleList(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly threadId: string | null;
}): ReactNode {
  const { deploymentId, hostClient, threadId } = props;
  const navigation = useNavigation();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const state = useSchedules(hostClient, undefined, focused && foreground, threadId);
  const items = useShownSchedule(state);
  const now = useMinuteClock(focused && foreground);

  // A new one is asked for in words: in a new task from Home, or in the conversation that listed these.
  useLayoutEffect(() => {
    navigation.setOptions(
      headerActions({
        right:
          threadId === null
            ? {
                accessibilityHint: "Opens Home, where you ask your agent for one",
                icon: "plus",
                label: "New",
                onPress: () => navigation.dispatch(StackActions.popToTop()),
              }
            : {
                accessibilityHint:
                  "Goes back to the conversation, where you ask your agent for one",
                icon: "plus",
                label: "New",
                onPress: () => navigation.goBack(),
              },
      }),
    );
  }, [navigation, threadId]);

  // A failed re-read is the resource's state; the screen shows it from there.
  const reload = useCallback(
    () =>
      schedulesClient(hostClient)
        .listFor(threadId)
        .refresh()
        .catch(() => undefined),
    [hostClient, threadId],
  );
  const open = useCallback(
    (triggerId: string) =>
      navigation.dispatch(StackActions.push("Schedule", { deploymentId, triggerId })),
    [deploymentId, navigation],
  );
  const sections = useMemo(
    () =>
      items === null
        ? []
        : sectionAutomations(items, now).map((section) => ({
            id: section.id,
            rows: section.items.map(({ item, problem }) => automationRow(item, problem, now)),
            title: section.title,
          })),
    [items, now],
  );

  if (items === null) {
    return (
      <HostPage
        deploymentId={deploymentId}
        host={hostClient}
        loading={scheduleLoading}
        read={false}
      >
        <Screen>
          <ScheduleProblem onRetry={() => void reload()} state={state} />
        </Screen>
      </HostPage>
    );
  }
  return (
    <AutomationList
      banner={
        state.issue === null ? null : (
          <ScheduleProblem onRetry={() => void reload()} state={state} />
        )
      }
      onOpen={open}
      onRefresh={reload}
      sections={sections}
    />
  );
}

const styles = StyleSheet.create({
  line: { paddingHorizontal: space[16], paddingVertical: space[8] },
});
