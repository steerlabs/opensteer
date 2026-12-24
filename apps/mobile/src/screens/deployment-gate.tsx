import type { ClientConnection } from "@opensteer/client/connections";
import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import type { HostClient } from "@opensteer/client/host";
import type { DeploymentId } from "@opensteer/core";
import { HeaderHeightContext } from "@react-navigation/elements";
import { useNavigation } from "@react-navigation/native";
import { useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import {
  deploymentStatusDetail,
  deploymentStatusLabel,
  isMacHomeRow,
  type DeploymentRow,
} from "../client/deployment-rows.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { GateAsleepLine } from "./gate-asleep-line.js";
import { resetToDeployments } from "../navigation-ref.js";
import { deploymentsTitle } from "./deployments-title.js";
import { color, space } from "../theme.js";
import { ConnectionGate, type ConnectionGateButton } from "../ui/connection-gate.js";
import { ConnectionRouteGate } from "../ui/route-gate.js";
import { useShellGate } from "../ui/shell-gate.js";
import { useContentInsets } from "../ui/pane.js";
import { useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import {
  AppText,
  DisplayTitle,
  PrimaryButton,
  RowGroup,
  SecondaryButton,
} from "../ui/primitives.js";
import { Screen, useReadingColumn } from "../ui/screen.js";
import { deploymentRecoveryLabel, runDeploymentRecovery } from "./deployment-recovery.js";
import { deploymentUpdateRows } from "./deployment-update.js";
import { useDeploymentUpdate } from "./use-deployment-update.js";
import { useOptionalIphoneApps } from "../iphone-apps/context.js";
import type { IphoneAppsController } from "../iphone-apps/controller.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { removedCopy } from "../phone-setup/removed-copy.js";
import { RemovedView } from "../phone-setup/removed-view.js";
import { setUpPhoneAgain } from "../phone-setup/use-phone-setup.js";

/**
 * The Host a Deployment-bound screen may use, or null.
 *
 * Only the attached Host of that exact Deployment, with no sign-in owed,
 * counts: while the selection is moving, or the Host has refused this phone,
 * a screen shows `DeploymentGate` rather than another Host's work.
 */
export function useAttachedHost(deploymentId: string): HostClient | null {
  const select = useCallback(
    ({ rows, selection }: MobileClientState) => {
      const row = rows.find((candidate) => candidate.deploymentId === deploymentId);
      return row !== undefined && row.signIn === null && selection.deploymentId === deploymentId
        ? selection.hostClient
        : null;
    },
    [deploymentId],
  );
  return useMobileSelector(select);
}

/** `useAttachedHost`, read narrowly: a layout around every screen redraws only when it changes. */
export function useAttachedHostOf(deploymentId: string | null): HostClient | null {
  const client = useMobileClient();
  const read = useCallback(() => {
    if (deploymentId === null) return null;
    const { rows, selection } = client.getSnapshot();
    const row = rows.find((candidate) => candidate.deploymentId === deploymentId);
    return row !== undefined && row.signIn === null && selection.deploymentId === deploymentId
      ? selection.hostClient
      : null;
  }, [client, deploymentId]);
  return useSyncExternalStore(client.subscribe, read, read);
}

interface DeploymentGateState {
  readonly row: DeploymentRow | undefined;
  readonly multipleRows: boolean;
  readonly selectedHere: boolean;
  readonly connection: ClientConnection | null;
}

const sameDeploymentGateState = (left: DeploymentGateState, right: DeploymentGateState): boolean =>
  left.row === right.row &&
  left.multipleRows === right.multipleRows &&
  left.selectedHere === right.selectedHere &&
  left.connection === right.connection;

/**
 * What a Deployment-bound screen says while it cannot show that Deployment's
 * work, and the one thing that would fix it.
 *
 * It stands up before any Host has answered — a notification can open a task
 * on a cold start — so it names what it is waiting for instead of spinning,
 * and it recovers inside the same Deployment rather than choosing another.
 */
export function DeploymentGate(props: {
  readonly deploymentId: string;
  /**
   * Room for a transparent bar above the content. A route with an opaque bar leaves it out (the
   * stack lays the screen out below it), and one with no bar too: the gate clears the status bar.
   */
  readonly paddingTop?: number;
  /** In a route sheet, whose own ground it stands on and whose Close is the one way out. */
  readonly sheet?: boolean;
}): ReactNode {
  const navigation = useNavigation();
  const client = useMobileClient();
  const column = useReadingColumn();
  const { deploymentId } = props;
  const selectGate = useCallback(
    ({ rows, selection }: MobileClientState): DeploymentGateState => {
      const row = rows.find((candidate) => candidate.deploymentId === deploymentId);
      const selectedHere = selection.deploymentId === deploymentId;
      return {
        row,
        multipleRows: row === undefined && rows.length > 1,
        selectedHere,
        connection: selectedHere ? (selection.session?.connection ?? null) : null,
      };
    },
    [deploymentId],
  );
  const { row, multipleRows, selectedHere, connection } = useMobileSelector(
    selectGate,
    sameDeploymentGateState,
  );
  const [working, setWorking] = useState(false);
  // A door that didn't open says so in the gate's own words, until the next try.
  const [refused, setRefused] = useState<string | null>(null);
  const act = (operation: () => Promise<void>, action = "open it"): void => {
    setWorking(true);
    setRefused(null);
    void operation()
      .catch((error: unknown) => {
        const issue = clientIssue(error, { operation: "action", label: action });
        if (issue !== null) setRefused(presentClientIssue(issue).title);
      })
      .finally(() => setWorking(false));
  };
  // Back on a route a person came to.
  const away: ConnectionGateButton | null =
    props.sheet !== true && navigation.canGoBack()
      ? { label: "Back", onPress: () => navigation.goBack() }
      : null;
  const insets = useContentInsets();
  // The safe-area provider stands outside the stack: under an opaque bar its top inset is still the
  // status bar's, which that bar already clears. Only a route with no bar clears it here.
  const bar = useContext(HeaderHeightContext);
  const top = {
    paddingTop: props.paddingTop ?? (bar || props.sheet === true ? 0 : insets.top),
    ...(props.sheet === true ? { backgroundColor: color.surfaceElevated } : {}),
  };
  const iphone = useOptionalIphoneApps();
  const phone = usePhone(iphone);
  const removedFrom = phone?.removedFrom ?? null;
  // Every branch below explains this computer, so the pill would only repeat it.
  useShellGate(true);

  // Removed by its Host: nothing signs back in until the person sets it up again.
  if (iphone !== null && removedFrom?.deploymentId === deploymentId) {
    const copy = removedCopy({
      name: removedFrom.name,
      noun: thisPhoneNoun,
      deploymentName: row?.name ?? removedFrom.deploymentName,
    });
    return (
      <View style={[styles.removed, top]}>
        <RemovedView
          {...copy}
          onOk={resetToDeployments}
          onSetUpAgain={() => act(() => setUpPhoneAgain(iphone, client, deploymentId), "sign in")}
        />
      </View>
    );
  }

  if (row === undefined) {
    return (
      <Screen>
        {/* Centred while it fits; at a large text size it scrolls, from below the bar, so
            the title is never under the bar and the way back is never off the screen. */}
        <ScrollView
          contentContainerStyle={[styles.scrolling, column, top]}
          contentInsetAdjustmentBehavior="never"
        >
          <DisplayTitle size="small">Opensteer isn’t available here</DisplayTitle>
          <AppText role="secondary" tone="muted">
            This computer isn’t on this phone any more.
          </AppText>
          <SecondaryButton
            label={multipleRows ? deploymentsTitle : "Back to Opensteer"}
            onPress={resetToDeployments}
          />
        </ScrollView>
      </Screen>
    );
  }

  // A route that names another computer than the open one: opening it is the
  // person's own choice, never the gate's.
  if (!selectedHere) {
    return (
      <View style={[styles.gate, top]}>
        <ConnectionGate
          detail={refused ?? deploymentStatusDetail(row) ?? deploymentStatusLabel(row.status)}
          primary={{
            busy: working,
            label: `Open ${row.name}`,
            onPress: () => act(() => client.openDeployment(deploymentId)),
          }}
          secondary={away}
          stateKey="elsewhere"
          symbol="computer"
          title={row.name}
        />
      </View>
    );
  }

  // The address answers as a different deployment, or is too old for this
  // phone while a remote update may fix it: facts about the computer, with
  // their own ways on.
  if (row.status === "unverified" || row.verification === "host-too-old") {
    return (
      <Screen>
        {/* Scrolls at a large text size, as the gate above does: the ways on stay in reach. */}
        <ScrollView
          contentContainerStyle={[styles.scrolling, column, top]}
          contentInsetAdjustmentBehavior="never"
        >
          <DisplayTitle size="small">{row.name}</DisplayTitle>
          <AppText role="secondary" tone="muted">
            {refused ?? deploymentStatusDetail(row)}
          </AppText>
          {row.verification === "host-too-old" ? (
            <DeploymentUpdate deploymentId={row.deploymentId} name={row.name} />
          ) : null}
          <PrimaryButton
            busy={working}
            label="Try again"
            onPress={() => act(() => client.retrySelection())}
          />
          {away === null ? null : <SecondaryButton label={away.label} onPress={away.onPress} />}
        </ScrollView>
      </Screen>
    );
  }

  return (
    <View style={[styles.gate, top]}>
      <ConnectionRouteGate
        connection={connection}
        issue={
          row.signIn !== null
            ? {
                code: "sign-in",
                name: row.name,
                ...(row.sessionFailure === "account-required"
                  ? { reason: "account-required" }
                  : // Removed, this phone's session can end before it hears that it was: while it
                    // is a device there as far as it knows, why it is signed out stays unsaid.
                    phone?.snapshot.enrollment?.deploymentId === deploymentId ||
                      (row.signedOut !== true && (row.sessionFailure ?? null) === null)
                    ? { reason: "first-sign-in" }
                    : {}),
              }
            : row.verification === "client-too-old"
              ? { code: "update-app", name: row.name }
              : null
        }
        line={refused}
        name={row.name}
        secondary={away}
        unreachable={<GateAsleepLine deploymentId={deploymentId} macHome={isMacHomeRow(row)} />}
        signIn={{
          busy: working,
          label: deploymentRecoveryLabel(row),
          onPress: () => act(() => runDeploymentRecovery(client, row), "sign in"),
        }}
      />
    </View>
  );
}

/** The way out of a Host too old for this phone: it can't open, but it can update. */
function DeploymentUpdate(props: {
  readonly deploymentId: DeploymentId;
  readonly name: string;
}): ReactNode {
  const update = useDeploymentUpdate(props.deploymentId, props.name);
  return update === null ? null : <RowGroup>{deploymentUpdateRows(update)}</RowGroup>;
}

/** This phone as a device: where it is one, and the Deployment whose Host removed it. */
function usePhone(controller: IphoneAppsController | null) {
  const read = () => controller?.getState() ?? null;
  return useSyncExternalStore(controller?.subscribe ?? noSubscription, read, read);
}
const noSubscription = () => () => undefined;

const styles = StyleSheet.create({
  scrolling: { flexGrow: 1, gap: space[8], justifyContent: "center", paddingVertical: space[16] },
  gate: { backgroundColor: color.background, flex: 1 },
  removed: { backgroundColor: color.background, flex: 1 },
});
