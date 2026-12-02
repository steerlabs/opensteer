import {
  personDoneTaskList,
  quietSeenScope,
  seenThroughOf,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useCallback, useEffect, type ReactNode } from "react";
import { StyleSheet } from "react-native";
import type { RootParamList } from "../navigation.js";
import { TasksPane } from "../threads/tasks-pane.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { Gated } from "../ui/connection-gate.js";
import { Screen } from "../ui/screen.js";
import { ScrollEdgeSurface } from "../ui/scroll-edge.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

export type DoneTasksScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/**
 * Done, newest Done first, from the last line of the drawer's Tasks. A task
 * opened here is pushed over the list, so Back returns to it.
 */
export function DoneTasksScreen(props: DoneTasksScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const hostClient = useAttachedHost(deploymentId);
  const openTask = useCallback(
    (threadId: string): void =>
      navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId })),
    [deploymentId, navigation],
  );
  return (
    <Gated gate={hostClient === null ? <DeploymentGate deploymentId={deploymentId} /> : null}>
      {hostClient === null ? null : (
        <Screen edgeToEdge>
          <SeeQuietMoves hostClient={hostClient} />
          <ScrollEdgeSurface style={styles.list}>
            <TasksPane
              deploymentId={deploymentId}
              done
              hostClient={hostClient}
              onOpenTask={openTask}
              query=""
            />
          </ScrollEdgeSurface>
        </Screen>
      )}
    </Gated>
  );
}

const newestShown = (snapshot: HostSnapshot): string | null =>
  seenThroughOf(personDoneTaskList(snapshot)?.rows ?? [], null);

/** What the Done page shows of quiet moves is seen, so "+N" stops counting it. */
function SeeQuietMoves(props: { readonly hostClient: HostClient }): null {
  const focused = useIsFocused();
  const { quietSeen } = useMobileClient();
  const scope = useHostSelector(props.hostClient, quietSeenScope);
  const through = useHostSelector(props.hostClient, newestShown);
  useEffect(() => {
    if (focused && scope !== null && through !== null) quietSeen.see(scope, through);
  }, [focused, quietSeen, scope, through]);
  return null;
}

const styles = StyleSheet.create({
  list: { flex: 1 },
});
