import {
  DeviceIdSchema,
  devicePermissionLabel,
  isDeviceNeedMet,
  type DeviceCapabilitySwitch,
  type DeviceNeed,
  type DeviceNeedEvaluationState,
  type Request,
  type RequestSettlement,
} from "@opensteer/core";
import { deviceCapabilityName } from "@opensteer/client/computers";
import {
  pausedTaskView,
  removedDeviceForId,
  removedDeviceLabel,
  threadPlacementOptions,
  type ExecutionSelection,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { useHostSelector, useThreadRow } from "@opensteer/client/react";
import { deviceAccess, type MachineSummary, type RemovedDeviceSummary } from "@opensteer/protocol";
import { useMemo, useState, type ReactNode } from "react";
import { Linking, StyleSheet, View } from "react-native";
import { color, radius, space } from "../theme.js";
import { AppText, Notice, StatusDot } from "../ui/primitives.js";
import { AnswerPill, AnswerRow } from "./answer-pill.js";

function evaluationStateForMachine(machine: MachineSummary): DeviceNeedEvaluationState {
  const policy = machine.access?.policy;
  return {
    deviceId: DeviceIdSchema.parse(machine.id),
    online: machine.status === "online",
    asleep: machine.asleepSince !== null && machine.asleepSince !== undefined,
    switches: policy ? deviceAccess(policy) : { browser: false, apps: false, files: false },
    facts: machine.facts ?? null,
    appApprovalMode: machine.computerUse?.appApproval ?? null,
    runtimeVersion: machine.facts?.runtimeVersion ?? null,
    updateRequired: machine.status === "needs-update",
  };
}

function needLabel(need: DeviceNeed): string {
  switch (need.kind) {
    case "awake":
      return `Waiting for ${need.deviceName}`;
    case "switch":
      return `Turn on ${deviceCapabilityName(need.capability)}`;
    case "app-approval":
      return `Allow ${need.appName}`;
    case "os-permission":
      return `Allow ${devicePermissionLabel(need.permission)}`;
    case "update":
      return `Update Opensteer on ${need.deviceName}`;
  }
}

export interface UnifiedRequestBodyProps {
  readonly canRespond: boolean;
  readonly machines: readonly MachineSummary[];
  readonly removedDevices?: readonly RemovedDeviceSummary[];
  readonly pendingId: string | null;
  readonly request: Request;
  readonly settlement: RequestSettlement;
  readonly onDecline: () => void;
  readonly onTurnOnSwitch?: (deviceId: string, capability: DeviceCapabilitySwitch) => void;
}

/**
 * A task its AI account could not run: signed out, or out of usage. The sheet's title says which;
 * `pausedTaskView` says the one line under it and the ways forward, each one pill.
 */
export function PausedTaskBody(props: {
  readonly canRespond: boolean;
  readonly hostClient: HostClient;
  readonly pendingId: string | null;
  readonly request: Request;
  /** A `home-auth` settlement: the account the task could not run on, and why. */
  readonly settlement: RequestSettlement;
  readonly onDecline: () => void;
  /** This client's own sign-in for the account; absent where none can run. */
  readonly onSignIn?: () => void;
  /** Moves the task to an account with capacity; the Home continues it once moved. */
  readonly onSwitchAccount: (selection: ExecutionSelection) => Promise<void>;
  /**
   * Reads the account again, for a sign-in made outside Opensteer; answers whether it was read,
   * a failure having been shown already.
   */
  readonly onCheckAgain: (placement: ThreadPlacementOption) => Promise<boolean>;
}): ReactNode {
  const { canRespond, hostClient, pendingId } = props;
  const environments = useHostSelector(hostClient, (snapshot) => snapshot.environments);
  const harnesses = useHostSelector(hostClient, (snapshot) => snapshot.harnesses);
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const thread = useThreadRow(hostClient, props.request.originatingThreadId);
  const [checked, setChecked] = useState(false);
  const view = pausedTaskView({
    canSignIn: props.onSignIn !== undefined,
    checked,
    placements,
    settlement: props.settlement,
    thread,
  });
  const { checkAgain, switchTo } = view;
  const blocked = !canRespond || pendingId !== null;
  return (
    <View style={styles.container}>
      {view.note === null ? null : (
        <AppText role="secondary" tone="soft">
          {view.note}
        </AppText>
      )}
      <AnswerRow>
        {view.signIn && props.onSignIn ? (
          <AnswerPill
            disabled={blocked}
            label={view.signIn.buttonLabel}
            onPress={props.onSignIn}
            tone="primary"
          />
        ) : null}
        {switchTo ? (
          <AnswerPill
            busy={pendingId === "paused-switch"}
            disabled={blocked}
            label={`Switch to ${switchTo.accountName}`}
            onPress={() => void props.onSwitchAccount(switchTo.selection)}
            tone="primary"
          />
        ) : null}
        {checkAgain ? (
          <AnswerPill
            busy={pendingId === "paused-check"}
            disabled={blocked}
            label="Check again"
            onPress={() =>
              void props.onCheckAgain(checkAgain).then((read) => {
                if (read) setChecked(true);
              })
            }
            tone="secondary"
          />
        ) : null}
        <AnswerPill
          busy={pendingId === "unified-decline"}
          disabled={pendingId !== null}
          label={view.declineLabel}
          onPress={props.onDecline}
          tone="secondary"
        />
      </AnswerRow>
    </View>
  );
}

/**
 * Unified Mobile Request sheet body driven by a `device-needs` `request.settlement`. Renders live
 * checklist progress, inline switch toggles for `any-client` needs, and crisp "Waiting for <Mac>"
 * / "Finish on <Mac>" status for Mac-bound steps.
 */
export function UnifiedRequestBody(props: UnifiedRequestBodyProps): ReactNode {
  const { canRespond, machines, pendingId, settlement } = props;

  const deviceId = settlement.deviceId ?? null;
  const machine = deviceId ? machines.find((entry) => entry.id === deviceId) : undefined;
  const removedDevice =
    !machine && deviceId ? removedDeviceForId(deviceId, props.removedDevices) : null;
  const deviceName = removedDevice
    ? removedDeviceLabel(removedDevice.name)
    : (settlement.deviceName ?? "your device");
  const evalState = machine ? evaluationStateForMachine(machine) : null;
  const needs = settlement.needs ?? [];

  const unmetSwitch = needs.find(
    (need): need is Extract<DeviceNeed, { kind: "switch" }> =>
      need.kind === "switch" && (!evalState || !isDeviceNeedMet(need, evalState)),
  );
  const waitingForWake = needs.some(
    (need) => need.kind === "awake" && (!evalState || !isDeviceNeedMet(need, evalState)),
  );
  const hasOnDeviceUnmet = needs.some(
    (need) =>
      need.settledOn === "device" &&
      need.kind !== "awake" &&
      (!evalState || !isDeviceNeedMet(need, evalState)),
  );
  const isPassiveWait =
    waitingForWake || needs.every((need) => need.kind === "awake" || need.kind === "update");
  const openExternalUrl =
    settlement.externalAction?.kind === "open-url" &&
    settlement.externalAction.url?.startsWith("https://")
      ? settlement.externalAction
      : null;

  return (
    <View style={styles.container}>
      <View style={styles.list}>
        {needs.map((need, index) => {
          const met = evalState ? isDeviceNeedMet(need, evalState) : false;
          return (
            <View key={`${need.kind}:${index}`} style={styles.row}>
              <StatusDot tone={met ? "green" : need.kind === "awake" ? "muted" : "amber"} />
              <AppText style={[styles.rowText, met && styles.rowTextMet]} role="body">
                {needLabel(need)}
              </AppText>
              <AppText style={styles.rowState} role="caption">
                {met ? "Ready" : need.settledOn === "device" ? `On ${deviceName}` : "Needed"}
              </AppText>
            </View>
          );
        })}
      </View>

      {waitingForWake ? (
        <Notice
          title={`Waiting for ${deviceName}`}
          detail={`This task will continue automatically once ${deviceName} wakes up.`}
          tone="neutral"
        />
      ) : hasOnDeviceUnmet ? (
        <Notice
          title={`Finish on ${deviceName}`}
          detail={`Complete this step on ${deviceName}. Opensteer will continue automatically once allowed there.`}
          tone="neutral"
        />
      ) : null}

      <AnswerRow>
        {unmetSwitch && deviceId && props.onTurnOnSwitch ? (
          <AnswerPill
            busy={pendingId === `switch:${unmetSwitch.capability}`}
            disabled={!canRespond || pendingId !== null}
            label={`Turn on ${deviceCapabilityName(unmetSwitch.capability)}`}
            onPress={() => props.onTurnOnSwitch?.(deviceId, unmetSwitch.capability)}
            tone="primary"
          />
        ) : null}
        {openExternalUrl && openExternalUrl.url ? (
          <AnswerPill
            disabled={pendingId !== null}
            label={openExternalUrl.label}
            onPress={() => void Linking.openURL(openExternalUrl.url!).catch(() => undefined)}
            tone="primary"
          />
        ) : null}
        <AnswerPill
          busy={pendingId === "unified-decline"}
          disabled={pendingId !== null}
          label={isPassiveWait ? "Not now" : "Don’t Allow"}
          onPress={props.onDecline}
          tone="secondary"
        />
      </AnswerRow>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: space[12],
  },
  list: {
    backgroundColor: color.surfaceElevated,
    borderColor: color.line,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  row: {
    alignItems: "center",
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[8],
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  rowText: {
    color: color.text,
    flex: 1,
  },
  rowTextMet: {
    color: color.muted,
    textDecorationLine: "line-through",
  },
  rowState: {
    color: color.muted,
  },
});
