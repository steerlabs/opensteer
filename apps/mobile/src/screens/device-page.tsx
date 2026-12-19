import { deviceSections } from "./device-access-sections.js";
import { missingAccess, useAccessSettings, useOpenAccess } from "./access-settings.js";
import { personalHomeShape } from "@opensteer/client/computers";
import {
  cancelDeviceSetup,
  revokeDeviceCapability,
  withDeviceSwitch,
  type DeviceAllowedRow,
} from "@opensteer/client/computers";
import {
  computerUseSessionTitle,
  computerUseView,
  isIphone,
  phoneHasApp,
  phoneScreenAttachedMacs,
  phoneScreenDisconnectCopy,
  phoneScreenMac,
  phoneScreenMacStatusLabel,
  phoneScreenRemovalCopy,
  phoneScreenSetupLine,
  phoneScreenChoices,
  phoneScreenStatus,
  phoneScreenTurnOff,
  phoneScreenTurnOffCopy,
  phoneUseView,
  screenControlAttached,
  setPhoneScreenAccess,
} from "@opensteer/client/integrations";
import { TabTargetSchema } from "@opensteer/core";
import {
  computerStatus,
  deviceBrowser,
  deviceBrowserDetail,
  deviceLendsApps,
  deviceStoppedLabel,
  deviceSwitchOn,
} from "@opensteer/client/computers";
import {
  canRespondToRequests,
  computerTargetId,
  devicePermissionsOf,
  mutationIdempotencyKey,
  removeOtherDevice,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { exitSwitch, selectBrowserExit } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { tabRoute } from "../browser/surface-route.js";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Linking, Platform, StyleSheet, View } from "react-native";
import { ComputerSetupApprovals } from "../computers/computer-app-approval.js";
import {
  ComputerUseBlock,
  ComputerUseSessionRow,
  computerSessionOwnerTitle,
  useComputerSessionOwners,
} from "../computers/computer-use-block.js";
import {
  selectHomeDeploymentId,
  selectHomeExposure,
  selectHomeKind,
  usePhoneHome,
} from "../computers/home-kind.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { useComputerUseData } from "../computers/use-computer-use-data.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { IphoneAppsBlock } from "../iphone-apps/iphone-apps-block.js";
import { iphoneStatusLine, opensteerOn } from "../iphone-apps/model.js";
import { RemoteIphoneAppsBlock } from "../iphone-apps/remote-iphone-apps-block.js";
import { resetToDeployments } from "../navigation-ref.js";
import { notDone, readLine, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import { space } from "../theme.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import { wantsAlerts } from "../notifications/push-registration.js";
import { useMobileNotifications, usePushRegistration } from "../ui/notifications-context.js";
import { confirmDestructive } from "./confirm.js";
import { confirmRemoveOtherDevice, isThisPhoneDevice } from "./device-removal.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import {
  deviceAsleepDetail,
  deviceReachChoices,
  deviceRemoval,
  deviceAgents,
  deviceTemporaryDetail,
  isHome,
} from "./device-page-model.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import { useOpenTask } from "./open-task.js";
import { screenControlView } from "./phone-screen-model.js";
import {
  confirmPhoneLeaves,
  phoneLeavesWords,
  thisPhoneThere,
  type PhoneAgents,
} from "./phone-sign-out.js";
import { SettingsDeviceCapabilities } from "./settings-device-capabilities.js";
import { homeCloudComputerSection } from "./cloud-computer-entry.js";
import {
  cloudComputerDetail,
  cloudWords,
  deviceWords,
  serverHomeFacts,
} from "@opensteer/client/computers";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

type Props = StaticScreenProps<{ readonly deploymentId: string; readonly machineId: string }>;

/**
 * One device, its one page, the same shape for every device and wherever it is opened from: what
 * it is and whether it is there; what is using it now, each with its Stop and the way to its task;
 * what agents may use on it (its switches, browser profiles, apps and approvals, Run commands and
 * folders, an iPhone's data apps, a phone's screen); how it is reached and told; then Remove,
 * once, last. A tab it opens, such as a phone's screen, is pushed over it.
 */
export function DevicePageScreen({ route }: Props): ReactNode {
  const hostClient = useAttachedHost(route.params.deploymentId);
  return hostClient === null ? (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  ) : (
    <DevicePage
      deploymentId={route.params.deploymentId}
      hostClient={hostClient}
      machineId={route.params.machineId}
    />
  );
}

function DevicePage(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly machineId: string;
}): ReactNode {
  const navigation = useNavigation();
  const client = useMobileClient();
  const selectDeploymentName = useCallback(
    ({ rows }: MobileClientState) =>
      rows.find((row) => row.deploymentId === props.deploymentId)?.name ?? "Opensteer",
    [props.deploymentId],
  );
  const deploymentName = useMobileSelector(selectDeploymentName);
  const home = usePhoneHome({
    exposure: useHostSelector(props.hostClient, selectHomeExposure),
    homeKind: useHostSelector(props.hostClient, selectHomeKind),
    deploymentId: useHostSelector(props.hostClient, selectHomeDeploymentId),
  });
  const homeKind = home.kind.kind;
  const machines = useHostSelector(props.hostClient, selectMachines);
  const profiles = useHostSelector(props.hostClient, selectProfiles);
  const browserExit = useHostSelector(props.hostClient, selectBrowserExit);
  const machine = machines.find(({ id }) => id === props.machineId) ?? null;
  const iphoneController = useIphoneApps();
  const iphone = useIphoneAppsState(iphoneController);
  const enrollment = iphone.snapshot.enrollment;
  const thisDevice = machine !== null && isThisPhoneDevice(enrollment, props.deploymentId, machine);
  // Absent until this Home's capabilities are read: then what it keeps isn't known.
  const unifiedPhonesRead = useHostSelector(props.hostClient, selectUnifiedPhones);
  const unifiedPhones = unifiedPhonesRead === true;
  const screenMac = machine === null ? null : phoneScreenMac(machine);
  const canRespond = useHostSelector(props.hostClient, canRespondToRequests);
  const apps = useComputerUseData(props.hostClient);
  const rules = useAccessSettings(props.hostClient, "device:" + props.machineId);
  const openAccess = useOpenAccess(props.deploymentId);
  const tasks = useOpenTask(props.deploymentId, props.hostClient);
  const { registration } = useMobileNotifications();
  const push = usePushRegistration();
  const [name, setName] = useState<string | null>(null);
  /** A fact about the device an action found, such as a change made elsewhere. */
  const [note, setNote] = useState<string | null>(null);
  const [signOutFailed, setSignOutFailed] = useState(false);
  /** "Let agents use" while its change is saving, or the capability being revoked. */
  const [pendingSwitch, setPendingSwitch] = useState<
    | { readonly key: "use"; readonly on: boolean }
    | { readonly key: string; readonly on: null }
    | null
  >(null);
  const busy = useRef(false);
  const change = useScreenAction<DeviceChange, void>(
    props.hostClient,
    `device:${props.deploymentId}:${props.machineId}`,
    {
      label: "change this device",
      execute: async (input) => {
        await input.work();
        if (input.refresh) await props.hostClient.refresh().catch(() => undefined);
      },
      // The device as the Host now has it says whether a lost answer was a change.
      reconcile: async (input) => {
        await props.hostClient.refresh();
        const settled = input.settled?.();
        return settled === undefined
          ? null
          : settled
            ? { kind: "confirmed", value: undefined }
            : notDone();
      },
    },
  );
  const failure =
    change.line ?? (note === null ? null : { key: note, text: note, tone: "muted" as const });
  const footer = settingsFooter(
    failure ??
      (signOutFailed ? { key: "sign-out", text: "Couldn't sign out.", tone: "muted" } : null),
  );

  useLayoutEffect(() => {
    if (machine !== null) navigation.setOptions({ title: machine.name });
  }, [machine, navigation]);

  if (machine === null)
    return (
      <NativeSettingsPage
        sections={[
          {
            key: "gone",
            title: "",
            rows: [
              {
                key: "gone",
                kind: "text",
                label: note ?? "This device is no longer part of this Opensteer.",
              },
            ],
          },
        ]}
      />
    );

  const run = (
    work: () => Promise<unknown>,
    refresh = true,
    settled?: () => boolean,
    onDone?: () => void,
  ): void => {
    if (busy.current) return;
    busy.current = true;
    setNote(null);
    setSignOutFailed(false);
    void change.run({ work, refresh, ...(settled ? { settled } : {}) }).finally(() => {
      busy.current = false;
      onDone?.();
    });
  };
  if (machine.status === "pending") {
    const ownPending =
      enrollment?.state === "pending" &&
      enrollment.deploymentId === props.deploymentId &&
      enrollment.enrollmentId === machine.enrollmentId;
    const temporaryDetail = deviceTemporaryDetail(machine);
    const pendingFooter = footer ?? (temporaryDetail ? { text: temporaryDetail } : undefined);
    return (
      <NativeSettingsPage
        sections={[
          {
            key: "pending",
            title: machine.name,
            rows: [
              {
                key: "expiry",
                kind: "text",
                label: machine.expiresAt
                  ? `Setup expires ${machine.expiresAt}`
                  : "Setup has not finished",
                ...(temporaryDetail ? { detail: deviceWords("devices.temporary.badge") } : {}),
              },
              ...(ownPending
                ? [
                    {
                      key: "resume",
                      kind: "button" as const,
                      label: "Finish setup",
                      onPress: () =>
                        navigation.navigate("SetUpPhone", { deploymentId: props.deploymentId }),
                    },
                  ]
                : []),
              {
                key: "cancel",
                kind: "button",
                label: "Cancel setup",
                destructive: true,
                onPress: () =>
                  run(async () => {
                    if (ownPending) await iphoneController.remove({ hostClient: props.hostClient });
                    else if (
                      (await cancelDeviceSetup(
                        props.hostClient,
                        machine.enrollmentId ?? machine.id,
                      )) === "joined"
                    ) {
                      setNote("This device finished joining. Open it in Devices to remove it.");
                      return;
                    }
                    navigation.goBack();
                  }, ownPending),
              },
            ],
            ...(pendingFooter ? { footer: pendingFooter } : {}),
          },
        ]}
      />
    );
  }
  const machineNow = () =>
    props.hostClient.getSnapshot().machines.find(({ id }) => id === machine.id);
  const setUse = (on: boolean): void => {
    const access = machine.access;
    if (access === null || busy.current) return;
    setPendingSwitch({ key: "use", on });
    run(
      async () => {
        const result = await props.hostClient.updateMachineAccess({
          expectedRevision: access.revision,
          policy: withDeviceSwitch(access.policy, "use", on),
          deviceId: machine.id,
        });
        if (result.outcome === "conflict")
          setNote("It changed on another device. Look again and try once more.");
      },
      true,
      () => {
        const now = machineNow();
        return now !== undefined && deviceAgents(now).use?.value === on;
      },
      () => setPendingSwitch(null),
    );
  };
  const revoke = (row: DeviceAllowedRow): void => {
    const revoking = row.revoke;
    if (revoking === null || busy.current) return;
    setPendingSwitch({ key: row.id, on: null });
    run(
      () => revokeDeviceCapability(props.hostClient, machine.id, revoking),
      true,
      () => {
        const now = machineNow();
        return now !== undefined && !deviceAgents(now).allowed.some(({ id }) => id === row.id);
      },
      () => setPendingSwitch(null),
    );
  };

  const draft = name ?? machine.name;
  const rename = (): void => {
    const next = draft.trim();
    if (next === "" || next === machine.name) return;
    run(
      () =>
        props.hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey("device-rename"),
          machineId: machine.id,
          name: next,
          type: "machine.rename",
        }),
      true,
      () =>
        props.hostClient.getSnapshot().machines.find(({ id }) => id === machine.id)?.name === next,
    );
  };

  const agents = deviceAgents(machine, { homeKind });
  const opensteer = opensteerOn(deploymentName);
  const view =
    apps.data === null || thisDevice
      ? null
      : computerUseView({ ...apps.data, hostConnected: canRespond, machine });
  const phone =
    apps.data === null ? null : phoneUseView({ ...apps.data, hostConnected: canRespond, machine });
  const screen = screenControlView(machine, phone === null ? undefined : phone.access);
  const sessions = view?.sessions ?? (phone?.session ? [phone.session] : []);
  const sessionOwners = useComputerSessionOwners(props.hostClient, sessions);
  // Another device is removed; this phone signs itself out of this Opensteer instead, in the
  // words every place that does so uses.
  const removal = thisDevice ? null : deviceRemoval(machine, { profiles, deploymentName });
  const agentsOn: PhoneAgents = {
    computer: machines.find(isHome)?.name ?? deploymentName,
    cloud: homeKind === "cloud",
    running: canRespond,
  };
  const leaving =
    thisDevice && machine.kind !== "home" && machine.revocable
      ? {
          name: deploymentName,
          phone:
            thisPhoneThere(enrollment, props.deploymentId, {
              machines,
              unifiedPhonesAvailable: unifiedPhonesRead,
            }) ?? {},
          agents: agentsOn,
        }
      : null;
  const temporaryDetail = deviceTemporaryDetail(machine);
  const temporary = temporaryDetail ? deviceWords("devices.temporary.badge") : null;
  // A phone with the Opensteer app is as the phone is; its screen's state is its section's.
  const screenState = phoneHasApp(machine) ? null : phoneScreenStatus(machine)?.label;
  const state =
    deviceStoppedLabel(machine) ??
    (thisDevice
      ? iphoneStatusLine(iphone.snapshot, opensteer, deviceLendsApps(machine), thisPhoneNoun).text
      : isHome(machine)
        ? deviceWords("devices.tag.main")
        : [temporary, screenState ?? computerStatus(machine).label].filter(Boolean).join(" · "));
  const status = thisDevice ? `${deviceWords("devices.tag.thisDevice")} · ${state}` : state;
  const nameFooter = temporaryDetail ? `${status}\n${temporaryDetail}` : status;
  const notificationsOn = push.status === "registered" && wantsAlerts(push.preferences);
  const browser = deviceBrowser(machine, profiles);
  const exit = exitSwitch(machine, browserExit);
  const tab = TabTargetSchema.safeParse({ kind: "phone", computerId: machine.id });
  /** Why the device can't do what it should right now, and what brings it back. */
  function attention(): NativeSettingsRow | null {
    // A phone's own section says what stops its screen control, so the page says it once.
    if (machine === null || screen !== null || isHome(machine)) return null;
    const asleep = deviceAsleepDetail(machine);
    return asleep === null
      ? null
      : { key: "asleep", kind: "status", tone: "attention", label: "Asleep", detail: asleep };
  }

  /**
   * Every phone's screen control, on both platforms: where it stands or how to set it up, what
   * agents may do on its screen, Pause on the phone itself, and Open.
   */
  function screenSection(): NativeSettingsSection | null {
    if (machine === null || screen === null) return null;
    const setup = screenMac === null ? null : phoneScreenSetupLine(machine);
    // Where the Home keeps access rules they set it, as on the web; with agents off there is none.
    const access =
      screen.on && !rules.available && phone !== null && deviceSwitchOn(machine, "apps") !== false
        ? phone
        : null;
    const rows: NativeSettingsRow[] = [
      {
        key: "screen-status",
        kind: "status",
        tone: screen.status.tone,
        label: screen.status.label,
        ...(screen.status.detail ? { detail: screen.status.detail } : {}),
      },
      ...(access !== null
        ? [
            {
              key: "access",
              kind: "chips" as const,
              label: "Access",
              value: access.access ?? "none",
              choices: phoneScreenChoices,
              onChange: (value: string) => {
                const choice = phoneScreenChoices.find((option) => option.value === value);
                if (choice)
                  run(() =>
                    setPhoneScreenAccess(
                      props.hostClient,
                      machine,
                      access.connectionId,
                      choice.value,
                    ),
                  );
              },
            },
          ]
        : []),
      ...(access?.access && thisDevice
        ? [
            {
              key: "pause",
              kind: "button" as const,
              label: "Pause",
              detail: "Turns screen access off until it’s turned on again.",
              onPress: () =>
                run(() =>
                  setPhoneScreenAccess(props.hostClient, machine, access.connectionId, "none"),
                ),
            },
          ]
        : []),
      ...(phone?.canView && tab.success
        ? [
            {
              key: "open",
              kind: "button" as const,
              label: "Open screen",
              // Showing the phone's one tab is the person's Open, which may wake it.
              onPress: () =>
                run(async () => {
                  const opened = await props.hostClient.openTab(tab.data);
                  if (navigation.isFocused())
                    navigation.dispatch(
                      StackActions.push(
                        "WorkspaceBrowser",
                        tabRoute(props.deploymentId, opened.tabId),
                      ),
                    );
                }, false),
            },
          ]
        : []),
      ...(phoneScreenStatus(machine)?.needsSetup && setup
        ? [{ key: "setup", kind: "text" as const, label: setup.label, detail: setup.detail }]
        : []),
    ];
    return {
      key: "screen",
      title: "Screen control",
      ...(screen.footer ? { footer: { text: screen.footer } } : {}),
      rows,
    };
  }

  function disconnectScreenDriver(
    driver: ReturnType<typeof phoneScreenAttachedMacs>[number],
    attachedMacs: ReturnType<typeof phoneScreenAttachedMacs>,
  ): void {
    if (machine === null) return;
    const others = attachedMacs
      .filter((entry) => entry.runnerId !== driver.runnerId)
      .map((entry) => entry.runnerName);
    const copy = phoneScreenDisconnectCopy(machine.name, driver.runnerName, others);
    confirmDestructive({
      title: copy.title,
      message: copy.body,
      confirm: copy.confirm,
      onConfirm: () =>
        run(() =>
          props.hostClient.detachIphoneScreen({
            deviceId: machine.id,
            driverRunnerId: driver.runnerId,
            expectedGeneration: driver.generation,
          }),
        ),
    });
  }

  /** Paired Macs for a multi-Mac iPhone: shows active/standby status and lets you disconnect one Mac. */
  function pairedMacsSection(): NativeSettingsSection | null {
    if (machine === null || screenMac === null) return null;
    const attachedMacs = phoneScreenAttachedMacs(machine);
    if (attachedMacs.length <= 1) return null;
    return {
      key: "paired-macs",
      title: "Macs it connects through",
      footer: {
        text: `Automatically connects through whichever of these Macs is plugged in or on the same Wi‑Fi. To add another Mac, open this ${thisPhoneNoun}’s page in Opensteer on that Mac.`,
      },
      rows: attachedMacs.map((driver): NativeSettingsRow => {
        const macMachine = machines.find(
          (candidate) =>
            candidate.id === driver.runnerId ||
            candidate.drivers?.some(
              (entry) => entry.role === "self" && entry.runnerId === driver.runnerId,
            ),
        );
        return {
          key: `mac:${driver.runnerId}`,
          kind: "button",
          label: driver.runnerName,
          detail: phoneScreenMacStatusLabel(driver),
          ...(macMachine ? { opens: true } : {}),
          onPress: () => {
            if (!macMachine) return;
            navigation.dispatch(
              StackActions.push("SettingsDeviceDetail", {
                deploymentId: props.deploymentId,
                machineId: macMachine.id,
              }),
            );
          },
          actions: [
            {
              label: "Disconnect",
              destructive: true,
              onPress: () => disconnectScreenDriver(driver, attachedMacs),
            },
          ],
        };
      }),
    };
  }

  /**
   * The ways out, last: turning screen control off where the phone keeps its Opensteer app (every
   * Mac of an iPhone, Opensteer Screen Control on an Android phone), else letting an iPhone's one
   * Mac go; then this phone's Sign out or another device's Remove. Signing out never removes a
   * phone that keeps screen control.
   */
  function waysOut(): NativeSettingsSection | null {
    if (machine === null) return null;
    const attachedMacs = phoneScreenAttachedMacs(machine);
    const turnOff =
      phoneScreenTurnOff(machine, unifiedPhones) === "phone"
        ? phoneScreenTurnOffCopy(machine.name)
        : null;
    const singleMac =
      turnOff === null && screenMac !== null && attachedMacs.length === 1 ? attachedMacs[0]! : null;
    const disconnect = singleMac
      ? phoneScreenDisconnectCopy(machine.name, singleMac.runnerName)
      : null;
    const confirmed = (
      copy: { readonly title: string; readonly body: string; readonly confirm: string },
      act: () => Promise<unknown>,
      settled?: () => boolean,
    ) =>
      confirmDestructive({
        title: copy.title,
        message: copy.body,
        confirm: copy.confirm,
        onConfirm: () => run(act, true, settled),
      });
    // An iPhone only a Mac drives goes with the Macs named; any other device says what it has.
    const macRemoval =
      screenMac !== null && !thisDevice && !phoneHasApp(machine)
        ? phoneScreenRemovalCopy(
            machine.name,
            attachedMacs[0]?.runnerName ?? screenMac.name,
            attachedMacs.slice(1).map((driver) => driver.runnerName),
          )
        : null;
    const last: NativeSettingsRow | null = macRemoval
      ? {
          key: "remove",
          kind: "button",
          label: macRemoval.label,
          destructive: true,
          onPress: () =>
            confirmed(macRemoval, () =>
              removeOtherDevice(props.hostClient, machine.id).then(() => navigation.goBack()),
            ),
        }
      : leaving !== null
        ? {
            key: "remove",
            kind: "button",
            label: phoneLeavesWords(leaving).confirm,
            destructive: true,
            onPress: () =>
              confirmPhoneLeaves(leaving, () => {
                void client
                  .signOut(props.deploymentId)
                  .then(resetToDeployments)
                  .catch(() => setSignOutFailed(true));
              }),
          }
        : removal === null
          ? null
          : {
              key: "remove",
              kind: "button",
              label: removal.label,
              destructive: true,
              onPress: () =>
                confirmRemoveOtherDevice({
                  hostClient: props.hostClient,
                  machine,
                  profiles,
                  deploymentName,
                  run,
                  onRemoved: () => navigation.goBack(),
                }),
            };
    const rows: NativeSettingsRow[] = [
      ...(disconnect && singleMac
        ? [
            {
              key: "disconnect",
              kind: "button" as const,
              label: disconnect.label,
              onPress: () => disconnectScreenDriver(singleMac, attachedMacs),
            },
          ]
        : []),
      ...(turnOff
        ? [
            {
              key: "turn-off",
              kind: "button" as const,
              label: turnOff.label,
              detail: turnOff.detail,
              onPress: () =>
                confirmed(
                  turnOff,
                  () =>
                    props.hostClient.dispatch({
                      deviceId: machine.id,
                      idempotencyKey: mutationIdempotencyKey(`phone-screen-off:${machine.id}`),
                      type: "phone.screen.detach",
                    }),
                  () => {
                    const now = machineNow();
                    return now !== undefined && !screenControlAttached(now);
                  },
                ),
            },
          ]
        : []),
      ...(last === null ? [] : [last]),
    ];
    return rows.length === 0 ? null : { key: "remove", title: "", rows };
  }

  /** The apps agents use on it: a Mac's computer use, or an iPhone's data apps. */
  function appsSection(): NativeSettingsSection | null {
    if (machine === null) return null;
    if (apps.data === null) {
      const missing = settingsFooter(readLine(apps.read, apps.read.refresh));
      return {
        key: "apps",
        title: "",
        rows: missing ? [] : [{ key: "placeholder", kind: "placeholder", label: "Not loaded yet" }],
        ...(missing ? { footer: missing } : {}),
      };
    }
    const content = thisDevice ? (
      <IphoneAppsBlock
        canRespond={canRespond}
        controller={iphoneController}
        data={apps.data}
        hostClient={props.hostClient}
        machine={machine}
        onChanged={apps.reload}
        opensteer={opensteer}
      />
    ) : isIphone(machine) ? (
      <RemoteIphoneAppsBlock
        canRespond={canRespond}
        data={apps.data}
        hostClient={props.hostClient}
        machine={machine}
        onChanged={apps.reload}
      />
    ) : view !== null ? (
      <View style={styles.apps}>
        <ComputerSetupApprovals
          hostClient={props.hostClient}
          requests={apps.data.setupRequests.filter(
            (request) => computerTargetId(request) === machine.id && request.kind !== "app",
          )}
          onChanged={apps.reload}
        />
        <ComputerUseBlock
          canRespond={canRespond}
          hostClient={props.hostClient}
          machine={machine}
          onChanged={apps.reload}
          view={view}
        />
      </View>
    ) : null;
    return content === null
      ? null
      : {
          key: "apps",
          title: "",
          rows: [{ key: "apps", kind: "content", label: "Apps", content }],
        };
  }

  /** Who may use Run commands and shared folders on it, as chips, then what they reach. */
  const access = machine.access;
  const reachRows: NativeSettingsRow[] =
    rules.available || access === null || screenMac !== null || thisDevice
      ? []
      : [
          {
            key: "reach",
            kind: "chips",
            label: deviceWords("devices.reach.title"),
            value: access.policy.reach,
            choices: deviceReachChoices(access),
            onChange: (value: string) => {
              const next = deviceReachChoices(access).find((choice) => choice.value === value);
              if (next === undefined || next.value === access.policy.reach) return;
              Alert.alert(
                "Change device access?",
                "This changes which agents may use Run commands and shared folders on this computer.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Apply",
                    onPress: () =>
                      run(
                        async () => {
                          const result = await props.hostClient.updateMachineAccess({
                            expectedRevision: access.revision,
                            policy: { ...access.policy, reach: next.value },
                            deviceId: machine.id,
                          });
                          if (result.outcome === "conflict")
                            setNote("It changed on another device. Look again and try once more.");
                        },
                        true,
                        () =>
                          props.hostClient
                            .getSnapshot()
                            .machines.find(({ id }) => id === machine.id)?.access?.policy.reach ===
                          next.value,
                      ),
                  },
                ],
              );
            },
          },
          {
            key: "capabilities",
            kind: "content",
            label: "Run commands and folders",
            content: (
              <SettingsDeviceCapabilities
                deploymentId={props.deploymentId}
                host={props.hostClient}
                machine={machine}
              />
            ),
          },
        ];

  /** The Home's own page: a Mac's Remote access, a server's address, version and owner, a Cloud Computer's status. */
  function homeSections(): NativeSettingsSection[] {
    if (machine === null || !isHome(machine)) return [];
    if (homeKind === "mac")
      return [
        {
          key: "home-remote",
          title: "",
          rows: [
            {
              key: "remote-access",
              kind: "button",
              label: remoteAccessLabel,
              symbol: "globe",
              opens: true,
              onPress: () =>
                navigation.navigate("SettingsAccount", { deploymentId: props.deploymentId }),
            },
          ],
        },
      ];
    if (homeKind === "server") {
      const facts = serverHomeFacts({
        publicOrigin: props.hostClient.getSnapshot().identityConfig?.publicOrigin ?? null,
        homeMachine: machine,
        personal: personalHomeShape(props.hostClient.getSnapshot().deploymentShape),
        role: props.hostClient.getSnapshot().role,
      });
      const rows: NativeSettingsRow[] = [
        ...(facts.address
          ? [
              {
                key: "address",
                kind: "text" as const,
                label: facts.address.label,
                detail: facts.address.value,
              },
            ]
          : []),
        ...(facts.version
          ? [
              {
                key: "version",
                kind: "text" as const,
                label: facts.version.label,
                detail: facts.version.value,
              },
            ]
          : []),
        ...(facts.owner ? [{ key: "owner", kind: "text" as const, label: facts.owner }] : []),
      ];
      return rows.length === 0 ? [] : [{ key: "home-server", title: "", rows }];
    }
    if (homeKind === "cloud" && home.computer !== null) {
      const status = cloudComputerDetail(home.computer).status;
      return [
        {
          key: "home-cloud",
          title: cloudWords("cloud.status.title"),
          rows: [
            {
              key: "cloud-status",
              kind: "button",
              label: cloudWords("cloud.title"),
              detail: status.reason ? `${status.label} · ${status.reason}` : status.label,
              symbol: "cloud",
              opens: true,
              ...(status.tone === "attention" ? { tone: "attention" as const } : {}),
              onPress: () => navigation.navigate("CloudComputer"),
            },
          ],
        },
      ];
    }
    return [];
  }

  const flagged = attention();
  const screenCard = screenSection();
  const exits = waysOut();
  const pairedMacsCard = pairedMacsSection();
  const appsCard = rules.available ? null : appsSection();
  const current = rules.editor?.view.devices.find((d) => d.deviceId === machine.id);
  const accessSections = [...rules.status];
  if (rules.editor) {
    if (current)
      accessSections.push(
        ...deviceSections(rules.editor, current, openAccess, {
          here: thisDevice ? machine.id : null,
          browser: deviceSwitchOn(machine, "browser") !== false,
          permissions: devicePermissionsOf(machine),
        }),
      );
    else accessSections.push(missingAccess());
    if (browser && browser.kind !== "not-offered")
      accessSections.push({
        key: "profiles",
        title: "",
        rows: [
          {
            key: "profiles",
            kind: "button",
            label: "Browser profiles",
            detail: deviceBrowserDetail(browser),
            opens: true,
            onPress: () =>
              navigation.navigate("BrowserProfiles", { deploymentId: props.deploymentId }),
          },
        ],
      });
  }
  // Sessions and screen pairing still have their own live read. Its retry
  // used to be part of the app approvals section.
  if (rules.available && apps.read.issue) {
    const retry = settingsFooter(readLine(apps.read, apps.read.refresh));
    if (retry) accessSections.push({ key: "session-read", title: "", rows: [], footer: retry });
  }
  if (rules.available && footer)
    accessSections.push({ key: "answer", title: "", rows: [], footer });
  const cloud =
    homeKind === "mac"
      ? homeCloudComputerSection({
          home: isHome(machine),
          exposure: props.hostClient.getSnapshot().identityConfig?.exposure,
          onOpen: () => navigation.navigate("CloudComputer"),
        })
      : null;
  // What the device is and whether it is there; what is using it now; what agents may use on it;
  // how it is reached and told; then its one way out.
  const sections: NativeSettingsSection[] = [
    {
      key: "name",
      title: "",
      footer: { text: nameFooter },
      rows: [
        {
          key: "name",
          kind: "input",
          label: "Name",
          value: draft,
          onChange: setName,
          onSubmit: rename,
        },
        ...(Platform.OS === "android" && draft.trim() !== machine.name && draft.trim() !== ""
          ? [{ key: "save", kind: "button" as const, label: "Save name", onPress: rename }]
          : []),
      ],
    },
    ...(flagged === null ? [] : [{ key: "status", title: "", rows: [flagged] }]),
    ...(sessions.length === 0
      ? []
      : [
          {
            key: "live",
            title: "In use now",
            rows: sessions.map((session): NativeSettingsRow => ({
              key: session.sessionId,
              kind: "content",
              label: `${computerUseSessionTitle(session)}, ${computerSessionOwnerTitle(session, sessionOwners)}`,
              content: (
                <ComputerUseSessionRow
                  canRespond={canRespond}
                  hostClient={props.hostClient}
                  machineName={machine.name}
                  onOpenOwner={tasks.openOwner}
                  session={session}
                />
              ),
            })),
          },
        ]),
    ...(exit
      ? [
          {
            key: "browser-exit",
            title: "Browser exit",
            rows: [
              {
                key: "exit",
                kind: "toggle" as const,
                label: "Allow Cloud Browser traffic",
                detail: exit.detail,
                value: exit.enabled,
                disabled: exit.pending,
                onChange: (on: boolean) =>
                  void exit
                    .change(props.hostClient, on)
                    .catch(() => Alert.alert("Couldn’t change the browser exit")),
              },
            ],
          },
        ]
      : []),
    ...(rules.available
      ? accessSections
      : [
          {
            key: "agent",
            title: "Agents",
            ...(footer && screenMac === null
              ? { footer }
              : agents.footer !== null
                ? { footer: { text: agents.footer } }
                : {}),
            rows: [
              ...(agents.use === null
                ? []
                : [
                    {
                      key: "use",
                      kind: "toggle" as const,
                      label: agents.use.title,
                      detail: pendingSwitch?.key === "use" ? "Saving…" : agents.use.detail,
                      disabled: pendingSwitch !== null || machine.access === null,
                      value:
                        pendingSwitch?.key === "use" && pendingSwitch.on !== null
                          ? pendingSwitch.on
                          : agents.use.value,
                      onChange: setUse,
                    },
                  ]),
              ...agents.allowed.flatMap((row): NativeSettingsRow[] => [
                row.revoke === null
                  ? {
                      key: `allowed:${row.id}`,
                      kind: "text",
                      label: row.name,
                      ...(row.detail ? { detail: row.detail } : {}),
                    }
                  : {
                      key: `allowed:${row.id}`,
                      kind: "button",
                      label: row.name,
                      detail:
                        pendingSwitch?.key === row.id ? "Revoking…" : (row.detail ?? "Allowed"),
                      disabled: pendingSwitch !== null,
                      onPress: () => undefined,
                      actions: [{ label: "Revoke", destructive: true, onPress: () => revoke(row) }],
                    },
                ...(row.id === "browser" && browser !== null && browser.kind !== "not-offered"
                  ? [
                      {
                        key: "profiles",
                        kind: "button" as const,
                        label: "Browser profiles",
                        detail: deviceBrowserDetail(browser),
                        opens: true,
                        onPress: () =>
                          navigation.navigate("BrowserProfiles", {
                            deploymentId: props.deploymentId,
                          }),
                      },
                    ]
                  : []),
              ]),
              ...agents.setUp.map((row): NativeSettingsRow => ({
                key: `set-up:${row.id}`,
                kind: "text",
                label: row.name,
                detail: row.detail,
              })),
            ],
          } satisfies NativeSettingsSection,
        ]),
    ...(screenCard === null
      ? []
      : [
          !rules.available && screenMac !== null && footer ? { ...screenCard, footer } : screenCard,
        ]),
    ...(pairedMacsCard === null ? [] : [pairedMacsCard]),
    ...(appsCard === null ? [] : [appsCard]),
    ...(reachRows.length === 0 ? [] : [{ key: "reach", title: "", rows: reachRows }]),
    ...(machine.device?.platform === "macos" &&
    access !== null &&
    !thisDevice &&
    screenMac === null &&
    !(isHome(machine) && homeKind === "cloud")
      ? [
          {
            key: "power",
            title: "Power",
            rows: [
              {
                key: "keep-awake",
                kind: "toggle" as const,
                label: "Keep this Mac awake for agents while plugged in",
                detail: "Prevents idle sleep on power so agents can reach it",
                value: access.policy.keepAwakeWhilePluggedIn === true,
                onChange: (on: boolean) =>
                  run(
                    async () => {
                      const result = await props.hostClient.updateMachineAccess({
                        expectedRevision: access.revision,
                        policy: { ...access.policy, keepAwakeWhilePluggedIn: on },
                        deviceId: machine.id,
                      });
                      if (result.outcome === "conflict")
                        setNote("It changed on another device. Look again and try once more.");
                    },
                    true,
                    () =>
                      props.hostClient.getSnapshot().machines.find(({ id }) => id === machine.id)
                        ?.access?.policy.keepAwakeWhilePluggedIn === on,
                  ),
              },
            ],
          },
        ]
      : []),
    ...(thisDevice
      ? [
          {
            key: "here",
            title: `On this ${thisPhoneNoun}`,
            ...(push.status === "permission-denied"
              ? { footer: { text: "Notifications are off in Settings. Allow in Settings." } }
              : {}),
            rows: [
              {
                key: "notifications",
                kind: "toggle" as const,
                label: "Notifications",
                detail: "Tell you when your agent asks something or finishes",
                value: notificationsOn,
                onChange: (on: boolean) => {
                  if (on && push.status === "permission-denied") {
                    void Linking.openSettings();
                    return;
                  }
                  void registration.choose(on).catch(() => undefined);
                },
              },
            ],
          },
        ]
      : []),
    ...homeSections(),
    ...(cloud === null ? [] : [cloud]),
    ...(exits === null ? [] : [exits]),
  ];
  return <NativeSettingsPage sections={sections} />;
}

interface DeviceChange {
  readonly work: () => Promise<unknown>;
  readonly refresh: boolean;
  /** Whether the device as now read shows the change; absent where it can't tell. */
  readonly settled?: () => boolean;
}

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectUnifiedPhones = (snapshot: HostSnapshot) => snapshot.unifiedPhonesAvailable;

/** The Account page, where this Opensteer's sign-in lives, by the name the app uses for it. */
const remoteAccessLabel = deviceWords("home.account");

const styles = StyleSheet.create({ apps: { gap: space[20], width: "100%" } });
