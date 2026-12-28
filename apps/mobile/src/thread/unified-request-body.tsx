import {
  deviceFeaturePermission,
  deviceFeatures,
  DeviceIdSchema,
  isDeviceNeedMet,
  type DeviceNeed,
  type DeviceNeedEvaluationState,
  type Request,
  type RequestSettlement,
} from "@opensteer/core";
import { phoneRemedy } from "@opensteer/client/access";
import {
  agentAskAnswers,
  finishOn,
  goesOnWhenAwake,
  pausedTaskView,
  removedDeviceForId,
  removedDeviceLabel,
  threadPlacementOptions,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { useHostSelector, useThreadRow, type AnswerPlace } from "@opensteer/client/react";
import type { MachineSummary, RemovedDeviceSummary } from "@opensteer/protocol";
import { useMemo, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { usePhoneRemedy } from "../iphone-apps/phone-features.js";
import { space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { AnswerPill, AnswerRow } from "./answer-pill.js";

function evaluationStateForMachine(machine: MachineSummary): DeviceNeedEvaluationState {
  return {
    deviceId: DeviceIdSchema.parse(machine.id),
    online: machine.status === "online",
    asleep: machine.asleepSince !== null && machine.asleepSince !== undefined,
    facts: machine.facts ?? null,
    runtimeVersion: machine.facts?.runtimeVersion ?? null,
    updateRequired: machine.status === "needs-update",
  };
}

export interface UnifiedRequestBodyProps {
  readonly machines: readonly MachineSummary[];
  readonly removedDevices?: readonly RemovedDeviceSummary[];
  readonly pendingId: string | null;
  readonly request: Request;
  readonly settlement: RequestSettlement;
  readonly delay: AnswerPlace;
  readonly onDecline: () => void;
  /** The device this phone is there, or null: only on it can iOS be asked. */
  readonly hereId: string | null;
}

/**
 * A task whose AI account is signed out. The sheet's title says which account;
 * `pausedTaskView` says the one line under it and the ways forward, each one pill.
 */
export function PausedTaskBody(props: {
  readonly canRespond: boolean;
  readonly hostClient: HostClient;
  readonly pendingId: string | null;
  readonly request: Request;
  /** A `home-auth` settlement: the signed-out account the task could not run on. */
  readonly settlement: RequestSettlement;
  readonly delay: AnswerPlace;
  readonly onDecline: () => void;
  /** This client's own sign-in for the account; absent where none can run. */
  readonly onSignIn?: () => void;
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
  const { checkAgain } = view;
  const blocked = !canRespond || pendingId !== null;
  return (
    <View style={styles.container}>
      {view.note === null ? null : (
        <AppText role="secondary" tone="soft">
          {view.note}
        </AppText>
      )}
      <AnswerRow delay={props.delay}>
        <AnswerPill
          busy={pendingId === "unified-decline"}
          disabled={pendingId !== null}
          label={view.declineLabel}
          onPress={props.onDecline}
          tone="secondary"
        />
        {checkAgain ? (
          <AnswerPill
            busy={pendingId === "paused-check"}
            disabled={blocked}
            label="Try again"
            onPress={() =>
              void props.onCheckAgain(checkAgain).then((read) => {
                if (read) setChecked(true);
              })
            }
            tone="secondary"
          />
        ) : null}
        {view.signIn && props.onSignIn ? (
          <AnswerPill
            disabled={blocked}
            label={view.signIn.buttonLabel}
            onPress={props.onSignIn}
            tone="primary"
          />
        ) : null}
      </AnswerRow>
    </View>
  );
}

/**
 * What a task needs of a device, on the phone: answered here, or on that device when only it can.
 * The task goes on by itself once everything is.
 */
export function UnifiedRequestBody(props: UnifiedRequestBodyProps): ReactNode {
  const { machines, pendingId, settlement } = props;

  const deviceId = settlement.deviceId ?? null;
  const machine = deviceId ? machines.find((entry) => entry.id === deviceId) : undefined;
  const removedDevice =
    !machine && deviceId ? removedDeviceForId(deviceId, props.removedDevices) : null;
  const deviceName = removedDevice
    ? removedDeviceLabel(removedDevice.name)
    : (settlement.deviceName ?? "your device");
  const evalState = machine ? evaluationStateForMachine(machine) : null;
  const needs = settlement.needs ?? [];

  const unmet = needs.filter((need) => !evalState || !isDeviceNeedMet(need, evalState));
  const update = unmet.find((need) => need.kind === "update");
  const here = deviceId !== null && deviceId === props.hereId;
  const note = unmet.some((need) => need.kind === "awake")
    ? goesOnWhenAwake
    : update
      ? `Update Opensteer on ${update.deviceName}.`
      : unmet.length > 0 && !here
        ? finishOn(deviceName)
        : null;

  return (
    <View style={styles.container}>
      {note ? (
        <AppText role="secondary" tone="soft">
          {note}
        </AppText>
      ) : null}

      <AnswerRow delay={props.delay}>
        <AnswerPill
          busy={pendingId === "unified-decline"}
          disabled={pendingId !== null}
          label={agentAskAnswers.notNow}
          onPress={props.onDecline}
          tone="secondary"
        />
        {here ? unmet.map((need, index) => <TurnOnHere key={index} need={need} />) : null}
      </AnswerRow>
    </View>
  );
}

/** iOS asked, or opened at its Settings, about what this phone keeps from the task. */
function TurnOnHere({ need }: { readonly need: DeviceNeed }): ReactNode {
  const { snapshot } = useIphoneAppsState(useIphoneApps());
  const { failure, remedy } = usePhoneRemedy();
  const permission = need.kind === "os-permission" ? need.permission : null;
  const feature = deviceFeatures.find(
    (kind) => permission !== null && deviceFeaturePermission[kind] === permission,
  );
  const act =
    feature && permission ? phoneRemedy(feature, snapshot.permissions[permission] ?? null) : null;
  if (!feature || !act) return null;
  return (
    <>
      <AnswerPill label={act.label} onPress={() => remedy(feature, act)} tone="primary" />
      {failure ? (
        <AppText role="secondary" tone="danger">
          {failure}
        </AppText>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: space[12],
  },
});
