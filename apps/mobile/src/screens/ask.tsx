import {
  asksKnown,
  readAskWithNoTask,
  waitingTarget,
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
import { askRoute, targetRoute } from "./open-ask.js";

export type AskScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly requestId: string;
}>;

/**
 * A link that names one ask. It stands over Home until its tasks and asks are read (`asksKnown`),
 * then gives way to where that ask is answered: a task's in the task, a connected agent's in the
 * agent's view, the Home's own in its sheet. One answered since opens where it was asked; one
 * gone: back to Home.
 */
export function AskScreen(props: AskScreenProps): ReactNode {
  const { deploymentId, requestId } = props.route.params;
  const host = useAttachedHost(deploymentId);
  const headerHeight = useHeaderHeight();
  if (host === null)
    return <DeploymentGate deploymentId={deploymentId} paddingTop={headerHeight} />;
  return <OpenAsk deploymentId={deploymentId} host={host} requestId={requestId} />;
}

function OpenAsk(props: {
  readonly deploymentId: string;
  readonly host: HostClient;
  readonly requestId: string;
}): ReactNode {
  const { deploymentId, host, requestId } = props;
  const navigation = useNavigation();
  const read = useHostSelector(host, asksKnown);
  const resolved = useRef(false);
  useEffect(() => {
    if (!read || resolved.current) return;
    resolved.current = true;
    const target = waitingTarget(host.getSnapshot(), requestId);
    if (target !== null) {
      const route = targetRoute(deploymentId, target);
      navigation.dispatch(StackActions.replace(route.name, route.params));
      return;
    }
    void readAskWithNoTask(host, requestId)
      .then((request) => {
        if (request === null) return navigation.dispatch(StackActions.pop());
        const route = askRoute(deploymentId, request);
        navigation.dispatch(StackActions.replace(route.name, route.params));
      })
      .catch(() => navigation.dispatch(StackActions.pop()));
  }, [deploymentId, host, navigation, read, requestId]);
  return (
    <Screen>
      <View style={styles.waiting} testID="ask-waiting">
        <PlaceholderRows count={2} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({ waiting: { paddingTop: space[16] } });
