import {
  attentionKnown,
  attentionTarget,
  readAskWithNoTask,
  type HostClient,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useHeaderHeight } from "@react-navigation/elements";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useRef, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { Screen } from "../ui/screen.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { askRoute, attentionRoute } from "./open-ask.js";

export type NeedsYouScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  /** The ask the link named, when it named one; otherwise whatever waits first. */
  readonly requestId?: string;
}>;

/**
 * A Needs you link, which names a Home with something waiting on the person, and the ask when it
 * names one. It stands over Home until its tasks and asks are read (`attentionKnown`), then gives
 * way to where that ask is answered
 * (`attentionTarget`): a task's in the task, a connected agent's in the agent's view, the Home's
 * own in its sheet. A named ask answered since opens where it was asked (`askRoute`), never
 * another ask that happens to be waiting; one gone, or nothing named and nothing waiting: back to
 * Home.
 */
export function NeedsYouScreen(props: NeedsYouScreenProps): ReactNode {
  const { deploymentId, requestId } = props.route.params;
  const host = useAttachedHost(deploymentId);
  const headerHeight = useHeaderHeight();
  if (host === null)
    return <DeploymentGate deploymentId={deploymentId} paddingTop={headerHeight} />;
  return <ResolveAttention deploymentId={deploymentId} host={host} requestId={requestId ?? null} />;
}

function ResolveAttention(props: {
  readonly deploymentId: string;
  readonly host: HostClient;
  readonly requestId: string | null;
}): ReactNode {
  const { deploymentId, host, requestId } = props;
  const navigation = useNavigation();
  const read = useHostSelector(host, attentionKnown);
  const resolved = useRef(false);
  useEffect(() => {
    if (!read || resolved.current) return;
    resolved.current = true;
    const snapshot = host.getSnapshot();
    if (requestId && !snapshot.waitingRequests.some(({ request }) => request.id === requestId)) {
      void readAskWithNoTask(host, requestId)
        .then((request) => {
          if (request === null) return navigation.dispatch(StackActions.pop());
          const route = askRoute(deploymentId, request);
          navigation.dispatch(StackActions.replace(route.name, route.params));
        })
        .catch(() => navigation.dispatch(StackActions.pop()));
      return;
    }
    const target = attentionTarget(snapshot, requestId);
    if (target === null) {
      navigation.dispatch(StackActions.pop());
      return;
    }
    const route = attentionRoute(deploymentId, target);
    navigation.dispatch(StackActions.replace(route.name, route.params));
  }, [deploymentId, host, navigation, read, requestId]);
  return (
    <Screen>
      <View style={styles.waiting} testID="needs-you-waiting">
        <PlaceholderRows count={2} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({ waiting: { paddingTop: space[16] } });
