import { allowsApps } from "../access/access-panel-model.js";
import { AlreadyOn, applySetupRules } from "../access/setup.js";
import type { AccessView } from "@opensteer/client/access";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { deviceAccess, type DeviceInitialAccess, type MachineSummary } from "@opensteer/protocol";
import type {
  DesktopDeploymentSummary,
  DesktopDeviceMembership,
  DesktopLocalExecutionStatus,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import {
  applyDeviceAccess,
  deviceMembership,
  hostsDeployment,
  type DeviceMembership,
} from "@opensteer/client/computers";
import {
  mutationIdempotencyKey,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { setUpThisDevice, type DeviceStatusCause, type FinishSetupCause } from "./device-setup.js";
import {
  clearLegacyBindDeferredSetup,
  deferredSetup,
  rememberDeferredSetup,
  rememberSetupStep,
  rememberedSetupStep,
  deviceNotificationsOn,
  type DeviceSetupStep,
} from "./device-preferences.js";
import { missingMacosGrant, readMacosGrants } from "./macos-permission-rows.js";

/** What another computer offers when it joins; the Host fixes the exact ceiling. */
export const localEnrollmentModules = [
  "agents",
  "browser",
  "integrations",
  "messaging",
  "shell",
] as const;

/** What a Home without access rules allows on a computer that joins; the person changes it later. */
export const homeDefaults: DeviceInitialAccess = { browser: true, apps: true, files: true };

/** What such a Home lets agents use on a computer now; null until it lists the computer. */
export function homeAllows(machine: MachineSummary | null | undefined): DeviceInitialAccess | null {
  if (!machine) return null;
  return machine.access ? deviceAccess(machine.access.policy) : homeDefaults;
}

export interface DeviceSetupChoice {
  readonly name: string;
  readonly access: DeviceInitialAccess;
  /** What agents may use here, as chosen; absent where the Home has no rules to set yet. */
  readonly rules?: AccessView;
}

export interface ThisDevice {
  readonly deploymentId: string;
  readonly hosting: boolean;
  readonly rulesAvailable?: boolean;
  readonly membership: DeviceMembership;
  /** This Mac's own device row, once the Host lists it. */
  readonly machine: MachineSummary | null;
  readonly machineId: string | null;
  readonly computerName: string;
  /** This computer's system, while desktop main has said it. */
  readonly platform: DesktopLocalExecutionStatus["platform"] | null;
  readonly homeName: string;
  readonly opensteerName: string;
  readonly devicesAvailable: boolean;
  /** The full-window setup step on screen, or null while the workspace shows. */
  readonly step: DeviceSetupStep | null;
  /** Setup is saving, from the person's click until it lands on its next screen. */
  readonly settingUp: boolean;
  /** Why setup changed nothing here though it finished: the computer was already on. */
  readonly notice: string | null;
  readonly cause: DeviceStatusCause | null;
  readonly choice: DeviceSetupChoice | null;
  readonly openSetup: () => void;
  readonly goTo: (step: DeviceSetupStep | null) => void;
  readonly setUp: (choice: DeviceSetupChoice) => Promise<void>;
  readonly retryConnection: () => Promise<void>;
  /** Sign out and remove this Mac: the one leave, which desktop main delivers. */
  readonly leave: () => Promise<void>;
}

const ThisDeviceContext = createContext<ThisDevice | null>(null);
export const ThisDeviceProvider = ThisDeviceContext.Provider;

/** This Mac as a device of the Opensteer on screen; null in a browser. */
export function useThisDevice(): ThisDevice | null {
  return useContext(ThisDeviceContext);
}

/** The membership record desktop main reports, or what an older desktop's slot implies. */
export function membershipRecord(
  status: DesktopLocalExecutionStatus | null,
): DesktopDeviceMembership | null {
  if (!status) return null;
  if (status.membership) return { ...status.membership, enrolled: status.runner.enrolled };
  return {
    enrolled: status.runner.enrolled,
    generation: 0,
    runnerId: status.runner.runnerId,
    state: status.runner.enrolled ? "active" : "none",
  };
}

export function useThisDeviceLifecycle(input: {
  readonly bridge: OpensteerDesktopBridge | null;
  readonly deployment: DesktopDeploymentSummary | null;
  readonly hostClient: HostClient;
  readonly hostingRunnerId: string | null;
  readonly localStatus: DesktopLocalExecutionStatus | null;
  readonly onLocalStatus: (status: DesktopLocalExecutionStatus) => void;
  readonly snapshot: HostSnapshot;
}): ThisDevice | null {
  const { bridge, deployment, hostClient, localStatus, onLocalStatus, snapshot } = input;
  const deploymentId = deployment?.id ?? null;
  const hosting = deployment?.onThisComputer === true;
  // Every desktop platform joins as a device: Windows and Linux run the same Runner and shell.
  const applicable = bridge !== null && deployment !== null && (hosting || localStatus !== null);
  const devicesAvailable = snapshot.devicesAvailable === true || hostClient.accessRulesAvailable();
  const record = membershipRecord(localStatus);
  const enrolledRunnerId =
    !hosting && record?.state === "active" && record.enrolled === true
      ? (record.runnerId ?? localStatus?.runner.runnerId ?? null)
      : null;
  const machineId = hosting
    ? input.hostingRunnerId
    : (record?.runnerId ?? localStatus?.runner.runnerId ?? null);
  const machine = snapshot.machines.find((entry) => entry.id === machineId) ?? null;
  const home = snapshot.machines.find(hostsDeployment) ?? null;
  const opensteerName = snapshot.identityConfig?.deployment.name ?? deployment?.name ?? "Opensteer";
  const homeName = home?.name ?? opensteerName;

  const [step, setStep] = useState<DeviceSetupStep | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [cause, setCause] = useState<FinishSetupCause | null>(null);
  const [choice, setChoice] = useState<DeviceSetupChoice | null>(null);
  const opened = useRef<string | null>(null);

  const mainBindFailure: FinishSetupCause | null =
    !hosting && record?.state === "active" && record.sessionState === "bind-failed"
      ? { kind: "bind", detail: record.sessionDetail ?? "" }
      : null;
  const effectiveSetupCause = mainBindFailure ?? cause;

  const membership = deviceMembership({
    applicable,
    hosting,
    authenticated: snapshot.session === "authenticated",
    membership: record,
    settingUp,
    finishSetupReason: effectiveSetupCause ? effectiveSetupCause.kind : null,
  });

  const goTo = useCallback(
    (next: DeviceSetupStep | null) => {
      setStep(next);
      if (deploymentId) rememberSetupStep(deploymentId, next);
    },
    [deploymentId],
  );

  // Opens setup once per Deployment: on a Mac that isn't a device yet, or
  // where an unfinished setup was left. A setup that couldn't finish opens
  // the workspace with its bar instead.
  useEffect(() => {
    if (deploymentId !== null) clearLegacyBindDeferredSetup(deploymentId);
    if (!applicable || hosting || deploymentId === null || opened.current === deploymentId) return;
    if (record === null) return;
    opened.current = deploymentId;
    const storedDeferred = deferredSetup(deploymentId);
    // Desktop main owns enrollment: a Mac that is already active and enrolled cannot be stuck in
    // a stale "not connected yet" or "sign in on the main computer" bar from an earlier window.
    const deferred =
      enrolledRunnerId !== null &&
      (storedDeferred === "failed" || storedDeferred === "use-from-anywhere")
        ? null
        : storedDeferred;
    if (deferred !== storedDeferred) rememberDeferredSetup(deploymentId, null);
    if (deferred === "use-from-anywhere") setCause({ kind: "use-from-anywhere", homeName });
    else if (deferred) setCause({ kind: deferred, detail: "" });
    const remembered = rememberedSetupStep(deploymentId);
    if (membership.state === "needs-setup" && !deferred) setStep("choose");
    else if (membership.state === "ready" && remembered && remembered !== "choose")
      setStep(remembered);
  }, [applicable, deploymentId, enrolledRunnerId, homeName, hosting, membership.state, record]);

  const setUp = useCallback(
    async (next: DeviceSetupChoice) => {
      if (!bridge || !deploymentId) return;
      setChoice(next);
      setCause(null);
      setNotice(null);
      // Held until setup lands on its next screen, so nothing on this one changes meanwhile.
      setSettingUp(true);
      let alreadyOn = false;
      try {
        const result = await setUpThisDevice(
          {
            remoteAccessMode: async () =>
              unwrapRpcResult(await hostClient.rpc["personal.remoteAccess.get"]({})).access.mode,
            prepare: (name) => bridge.prepareDeviceSetup({ deploymentId, runnerName: name }),
            mint: async ({ name, access, preparedIdentity }) => {
              const enrollment = await hostClient.dispatch({
                allowedModules: [...localEnrollmentModules],
                idempotencyKey: mutationIdempotencyKey("local-runner"),
                name,
                ...(access ? { access } : {}),
                ...(preparedIdentity ? { preparedIdentity } : {}),
                type: "runner.enrollment.createLocal",
              });
              if (enrollment.type !== "runner.enrollment.createLocal")
                throw new Error("This computer didn’t finish joining.");
              return { token: enrollment.token };
            },
            setUp: async ({ token, name }) => {
              const status = await bridge.setUpDevice({
                deploymentId,
                enrollmentToken: token,
                runnerName: name,
              });
              onLocalStatus(status);
              if (!devicesAvailable) await hostClient.refresh({ resources: ["machine"] });
              return {
                runnerId: status.membership?.runnerId ?? status.runner.runnerId,
                sessionState: status.membership?.sessionState,
                sessionDetail: status.membership?.sessionDetail,
              };
            },
            applyAccess: async (runnerId, access) => {
              if (!next.rules) {
                await applyDeviceAccess(hostClient, runnerId, access);
                return;
              }
              await applySetupRules(hostClient, next.rules, runnerId).catch((error: unknown) => {
                if (!(error instanceof AlreadyOn)) throw error;
                alreadyOn = true;
                setNotice(error.words);
              });
            },
          },
          { name: next.name, access: next.access, devicesAvailable, homeName, enrolledRunnerId },
        );
        if (!result.ok) {
          if (result.cause.kind !== "bind") rememberDeferredSetup(deploymentId, result.cause.kind);
          setCause(result.cause.kind === "bind" ? null : result.cause);
          goTo(next.rules && result.cause.kind === "failed" ? "choose" : null);
          return;
        }
        rememberDeferredSetup(deploymentId, null);
        // Notifications start on; the first one is what asks the system to allow them.
        if (deviceNotificationsOn(deploymentId))
          void bridge.testNotification().catch(() => undefined);
        // Nothing chosen here was applied, so nothing here asks macOS for it.
        if (alreadyOn) {
          goTo("ready");
          return;
        }
        // macOS's own permissions follow only where they are still missing for what was allowed.
        const target = next.rules?.devices[0];
        const allowed = homeAllows(
          hostClient.getSnapshot().machines.find((entry) => entry.id === result.runnerId),
        );
        const apps = target ? allowsApps(target) : allowed?.apps === true;
        const files = !target && allowed?.files === true;
        const grants =
          localStatus?.platform === "macos" && (apps || files)
            ? await readMacosGrants(bridge)
            : null;
        const macos =
          (apps && missingMacosGrant(grants, "apps")) ||
          (files && missingMacosGrant(grants, "files"));
        goTo(macos ? "macos" : "ready");
      } finally {
        setSettingUp(false);
      }
    },
    [
      bridge,
      deploymentId,
      devicesAvailable,
      enrolledRunnerId,
      goTo,
      homeName,
      hostClient,
      localStatus?.platform,
      onLocalStatus,
    ],
  );

  const retryConnection = useCallback(async () => {
    if (!bridge || !deploymentId) return;
    await bridge.retryDeviceConnection({ deploymentId });
    onLocalStatus(await bridge.getLocalExecutionStatus({ deploymentId }));
  }, [bridge, deploymentId, onLocalStatus]);

  const leave = useCallback(async () => {
    if (!bridge || !deploymentId) return;
    rememberSetupStep(deploymentId, null);
    rememberDeferredSetup(deploymentId, null);
    await bridge.leaveDeployment({ deploymentId });
  }, [bridge, deploymentId]);

  const openSetup = useCallback(() => {
    if (!deploymentId) return;
    rememberDeferredSetup(deploymentId, null);
    setCause(null);
    goTo("choose");
  }, [deploymentId, goTo]);

  if (!applicable || deploymentId === null) return null;
  return {
    deploymentId,
    hosting,
    rulesAvailable: hostClient.accessRulesAvailable(),
    membership,
    machine,
    machineId,
    computerName: localStatus?.computerName ?? machine?.name ?? "This computer",
    platform: localStatus?.platform ?? null,
    homeName,
    opensteerName,
    devicesAvailable,
    step,
    settingUp,
    notice,
    cause:
      mainBindFailure ??
      (record?.state === "active" &&
      record.enrolled === false &&
      !cause &&
      membership.state === "finish-setup"
        ? { kind: "failed", detail: membership.reason }
        : !hosting &&
            enrolledRunnerId !== null &&
            localStatus?.runner.state === "failed" &&
            !cause &&
            membership.state === "ready"
          ? { kind: "runner-offline", detail: localStatus.runner.detail }
          : cause),
    choice,
    openSetup,
    goTo,
    setUp,
    retryConnection,
    leave,
  };
}
