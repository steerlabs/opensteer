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
import { removedDeviceForId, removedDeviceLabel } from "@opensteer/client/host";
import { deviceAccess, type MachineSummary, type RemovedDeviceSummary } from "@opensteer/protocol";
import type { ReactNode } from "react";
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
  readonly onOpenAiAccounts?: () => void;
  readonly onSwitchEngine?: (harnessInstanceId: string, label: string) => void;
}

/**
 * Unified Mobile Request sheet body driven by `request.settlement` (`device-needs` and
 * `home-auth`). Renders live checklist progress, inline switch toggles for `any-client`
 * needs, engine switching for AI auth/limit pauses, and crisp "Waiting for <Mac>" /
 * "Finish on <Mac>" status for Mac-bound steps.
 */
export function UnifiedRequestBody(props: UnifiedRequestBodyProps): ReactNode {
  const { canRespond, machines, pendingId, settlement } = props;

  if (settlement.subjectKind === "home-auth") {
    const isLimit = settlement.authReason === "usage-limit";
    const fallbacks = settlement.fallbackHarnesses ?? [];
    return (
      <View style={styles.container}>
        <Notice
          title={
            isLimit ? "Usage limit reached" : (settlement.externalAction?.label ?? "Sign in needed")
          }
          detail={
            isLimit
              ? "Your task paused until you sign in with another account or switch AI engines."
              : "Sign back in to your AI account and this task will resume automatically."
          }
          tone="neutral"
        />
        <AnswerRow>
          {props.onOpenAiAccounts ? (
            <AnswerPill
              disabled={!canRespond || pendingId !== null}
              label={settlement.externalAction?.label ?? "Open AI accounts"}
              onPress={props.onOpenAiAccounts}
              tone="primary"
            />
          ) : null}
          {props.onSwitchEngine
            ? fallbacks.map((fallback) => (
                <AnswerPill
                  busy={pendingId === `engine:${fallback.harnessInstanceId}`}
                  disabled={!canRespond || pendingId !== null}
                  key={fallback.harnessInstanceId}
                  label={`Use ${fallback.label}`}
                  onPress={() => props.onSwitchEngine?.(fallback.harnessInstanceId, fallback.label)}
                  tone="secondary"
                />
              ))
            : null}
          <AnswerPill
            busy={pendingId === "unified-decline"}
            disabled={pendingId !== null}
            label="Dismiss"
            onPress={props.onDecline}
            tone="secondary"
          />
        </AnswerRow>
      </View>
    );
  }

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
