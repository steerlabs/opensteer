import {
  cancelDeviceSetup,
  cloudComputerDetail,
  cloudWords,
  computerStatus,
  deviceBrowser,
  deviceBrowserDetail,
  deviceStoppedLabel,
  deviceTrafficNotice,
  deviceWords,
  mainComputerChangeCommand,
  mainComputerWords,
  mainDeviceStatus,
  runAgentsHere,
  serverHomeFacts,
  setKeepAwake,
  shouldOfferDeviceApps,
} from "@opensteer/client/computers";
import {
  computerUseSessionTitle,
  phoneHasApp,
  phoneScreenAttachedMacs,
  phoneScreenDisconnectCopy,
  phoneScreenMac,
  phoneScreenMacStatusLabel,
  phoneScreenRemovalCopy,
  phoneScreenSetupLine,
  phoneScreenStatus,
  phoneScreenTurnOffCopy,
  phoneScreenTurnsOff,
  phoneScreenUse,
  screenControlAttached,
} from "@opensteer/client/integrations";
import {
  canRespondToRequests,
  devicePermissionsOf,
  exitSwitch,
  mutationIdempotencyKey,
  removeOtherDevice,
  selectBrowserExit,
  signInsAfterSwitch,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { TabTargetSchema, type DeviceFeature } from "@opensteer/core";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Linking, Platform } from "react-native";
import { tabRoute } from "../browser/surface-route.js";
import type { MobileClientState } from "../client/mobile-client.js";
import {
  selectHomeDeploymentId,
  selectHomeExposure,
  selectHomeKind,
  usePhoneHome,
} from "../computers/home-kind.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import {
  ComputerUseSessionRow,
  computerSessionOwnerTitle,
  useComputerSessionOwners,
} from "../computers/session-row.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { iphoneStatusLine, opensteerOn, phoneNeedsUpdate } from "../iphone-apps/model.js";
import { usePhoneRemedy, withPhonePermissions } from "../iphone-apps/phone-features.js";
import { resetToDeployments } from "../navigation-ref.js";
import { wantsAlerts } from "../notifications/push-registration.js";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import { useShowsLive } from "../ui/connection-live.js";
import { useMobileClient, useMobileSelector } from "../ui/mobile-client-context.js";
import { useUpdateAction } from "../updates/use-app-updates.js";
import { useMobileNotifications, usePushRegistration } from "../ui/notifications-context.js";
import {
  loadingAccess,
  missingAccess,
  note,
  useAccessSettings,
  useClearedTools,
  useOpenAccess,
} from "./access-settings.js";
import { homeCloudComputerSection } from "./cloud-computer-entry.js";
import { confirm, confirmDestructive } from "./confirm.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { deviceSections } from "./device-access-sections.js";
import {
  deviceAsleepDetail,
  deviceRemoval,
  deviceTemporaryDetail,
  isHome,
  selectMachinesLoaded,
} from "./device-page-model.js";
import { confirmRemoveOtherDevice, isThisPhoneDevice } from "./device-removal.js";
import { HostSettingsPage } from "./host-settings-page.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { runAgentsHereSection } from "./main-computer-model.js";
import { useOpenTask } from "./open-task.js";
import { screenControlView } from "./phone-screen-model.js";
import {
  confirmPhoneLeaves,
  phoneLeavesWords,
  thisPhoneThere,
  type PhoneAgents,
} from "./phone-sign-out.js";
import { notificationSettingsModel } from "./settings-model.js";

type Props = StaticScreenProps<{ readonly deploymentId: string; readonly machineId: string }>;

/**
 * One device, its one page, the same shape for every device and wherever it is opened from: what
 * it is and whether it is there; what is using it now, each with its Stop and the way to its task;
 * what agents may use on it, a phone's own features in place; how it is reached and told; then
 * Remove, once, last. A tab it opens, such as a phone's screen, is pushed over it.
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
  const offerApps = useHostSelector(props.hostClient, shouldOfferDeviceApps);
  const environments = useHostSelector(props.hostClient, selectEnvironments);
  useHostSelector(props.hostClient, selectMainComputer);
  const machinesLoaded = useHostSelector(props.hostClient, selectMachinesLoaded);
  const profiles = useHostSelector(props.hostClient, selectProfiles);
  const browserExit = useHostSelector(props.hostClient, selectBrowserExit);
  const machine = machines.find(({ id }) => id === props.machineId) ?? null;
  const iphoneController = useIphoneApps();
  const iphone = useIphoneAppsState(iphoneController);
  const enrollment = iphone.snapshot.enrollment;
  const thisDevice = machine !== null && isThisPhoneDevice(enrollment, props.deploymentId, machine);
  const screenMac = machine === null ? null : phoneScreenMac(machine);
  const canRespond = useHostSelector(props.hostClient, canRespondToRequests);
  const sessions = canRespond ? (machine?.computerUse?.sessions ?? []) : [];
  const sessionOwners = useComputerSessionOwners(props.hostClient, sessions);
  /** False while the Home can't be reached: how the device is now is then not known. */
  const live = useShowsLive(props.hostClient.connection);
  const signIns = useHostSelector(
    props.hostClient,
    useCallback(
      (snapshot: HostSnapshot) => signInsAfterSwitch(snapshot, props.machineId),
      [props.machineId],
    ),
  );
  const rules = useAccessSettings(props.hostClient, "device:" + props.machineId);
  const openAccess = useOpenAccess(props.deploymentId);
  const tasks = useOpenTask(props.deploymentId, props.hostClient);
  const { registration } = useMobileNotifications();
  const push = usePushRegistration();
  const [name, setName] = useState<string | null>(null);
  /** A fact about the device an action found, such as a change made elsewhere. */
  const [found, setFound] = useState<string | null>(null);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const [expanded, expand] = useState<DeviceFeature | null>(null);
  const cleared = useClearedTools();
  const { failure: iosFailure, remedy } = usePhoneRemedy();
  const update = useUpdateAction();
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
    change.line ?? (found === null ? null : { key: found, text: found, tone: "muted" as const });
  const footer = settingsFooter(
    failure ??
      (signOutFailed ? { key: "sign-out", text: "Couldn't sign out.", tone: "muted" } : null),
  );

  useLayoutEffect(() => {
    if (machine !== null) navigation.setOptions({ title: machine.name });
  }, [machine, navigation]);

  if (machine === null) {
    // Only the Home's own list says that a device is gone.
    const gone =
      found ?? (machinesLoaded ? "This device is no longer part of this Opensteer." : null);
    return (
      <HostSettingsPage
        deploymentId={props.deploymentId}
        host={props.hostClient}
        read={gone !== null}
        sections={[
          gone === null
            ? loadingAccess()
            : { key: "gone", title: "", rows: [{ key: "gone", kind: "text", label: gone }] },
        ]}
      />
    );
  }

  const run = (work: () => Promise<unknown>, refresh = true, settled?: () => boolean): void => {
    if (busy.current) return;
    busy.current = true;
    setFound(null);
    setSignOutFailed(false);
    void change.run({ work, refresh, ...(settled ? { settled } : {}) }).finally(() => {
      busy.current = false;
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
              ...(ownPending && offerApps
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
                    if (ownPending) await iphoneController.remove();
                    else if (
                      (await cancelDeviceSetup(
                        props.hostClient,
                        machine.enrollmentId ?? machine.id,
                      )) === "joined"
                    ) {
                      setFound("This device finished joining. Open it in Devices to remove it.");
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

  const opensteer = opensteerOn(deploymentName);
  const screenUse = phoneScreenUse(machine, canRespond);
  const screen = screenControlView(machine);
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
              browserProfiles: profiles,
            }) ?? {},
          agents: agentsOn,
        }
      : null;
  const temporaryDetail = deviceTemporaryDetail(machine);
  const temporary = temporaryDetail ? deviceWords("devices.temporary.badge") : null;
  // A phone with the Opensteer app is as the phone is; its screen's state is its section's.
  const screenState = phoneHasApp(machine) ? null : phoneScreenStatus(machine)?.label;
  const state =
    machine.refused ??
    (live ? deviceStoppedLabel(machine) : null) ??
    (thisDevice
      ? iphoneStatusLine(iphone.snapshot, opensteer, thisPhoneNoun, live).text
      : isHome(machine)
        ? deviceWords("devices.tag.main")
        : [temporary, live ? (screenState ?? computerStatus(machine).label) : null]
            .filter(Boolean)
            .join(" · "));
  const status = thisDevice ? `${deviceWords("devices.tag.thisDevice")} · ${state}` : state;
  const traffic = live ? deviceTrafficNotice(machine, { home: home.kind, environments }) : null;
  const nameFooter = [
    traffic && !isHome(machine) ? traffic : status,
    !home.kind.personalComputer && isHome(machine) && traffic,
    temporaryDetail,
  ]
    .filter(Boolean)
    .join("\n");
  const notificationsOn = push.status === "registered" && wantsAlerts(push.preferences);
  const notificationsFooter =
    push.status === "permission-denied"
      ? "Notifications are off in Settings. Allow in Settings."
      : push.status === "permission-undetermined"
        ? null
        : (notificationSettingsModel(push, false)?.detail ?? null);
  const browser = deviceBrowser(machine, profiles);
  const exit = exitSwitch(machine, browserExit);
  const tab = TabTargetSchema.safeParse({ kind: "phone", computerId: machine.id });
  /** Why the device can't do what it should right now, and what brings it back. */
  function attention(): NativeSettingsRow | null {
    // A phone's own section says what stops its screen control, so the page says it once.
    if (
      !live ||
      traffic ||
      machine === null ||
      machine.refused ||
      screen !== null ||
      isHome(machine)
    )
      return null;
    const asleep = deviceAsleepDetail(machine);
    return asleep === null
      ? null
      : { key: "asleep", kind: "status", tone: "attention", label: "Asleep", detail: asleep };
  }

  /**
   * Every phone's screen control, on both platforms: where it stands or how to set it up, and Open.
   */
  function screenSection(): NativeSettingsSection | null {
    if (!live || machine === null || screen === null || (!screen.on && !offerApps)) return null;
    const setup = screenMac === null ? null : phoneScreenSetupLine(machine);
    const rows: NativeSettingsRow[] = [
      {
        key: "screen-status",
        kind: "status",
        tone: screen.status.tone,
        label: screen.status.label,
        ...(screen.status.detail ? { detail: screen.status.detail } : {}),
      },
      ...(screenUse.canView && tab.success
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
    if (!live || machine === null || screenMac === null) return null;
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
    const turnOff = phoneScreenTurnsOff(machine) ? phoneScreenTurnOffCopy(machine.name) : null;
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
              confirmPhoneLeaves(
                { ...leaving, client, deploymentId: props.deploymentId },
                (...review) => {
                  void client
                    .signOut(props.deploymentId, ...review)
                    .then(resetToDeployments)
                    .catch(() => setSignOutFailed(true));
                },
              ),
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
      // Account notices remain available when the Home can no longer report presence.
      const accountOnly = !live && (home.computer.status !== "ready" || home.computer.silent);
      const main =
        home.kind.personalComputer && !accountOnly
          ? mainDeviceStatus(machine, { home: home.kind, environments })
          : null;
      const label = main?.status ?? status.label;
      const reason = label === status.label ? status.reason : null;
      const detail = reason ? `${label} · ${reason}` : label;
      const attention = main
        ? live && (main.tone === "attention" || main.tone === "asleep")
        : status.tone === "attention";
      return [
        {
          key: "home-cloud",
          title: cloudWords("cloud.status.title"),
          rows: [
            {
              key: "cloud-status",
              kind: "button",
              label: cloudWords("cloud.title"),
              detail: main && !live ? "" : detail,
              symbol: "cloud",
              opens: true,
              ...(attention ? { tone: "attention" as const } : {}),
              onPress: () => navigation.navigate("CloudComputer"),
            },
          ],
        },
      ];
    }
    return [];
  }

  const flagged = attention();
  const switching = runAgentsHere(props.hostClient.getSnapshot(), machine.id, home.computer);
  const agentsHere = runAgentsHereSection(switching, signIns, (target) => {
    const start = () => {
      // The native confirmation can outlive the row that opened it.
      const latest = runAgentsHere(props.hostClient.getSnapshot(), target.deviceId, home.computer);
      if (!latest || latest.line !== null) {
        Alert.alert("You can’t switch to this computer right now.");
        return;
      }
      run(() =>
        props.hostClient
          .dispatch(mainComputerChangeCommand(latest.target))
          // Its row in Devices goes on from here.
          .then(() => navigation.goBack()),
      );
    };
    const question = switching?.question;
    if (!question) start();
    else
      confirm({
        title: question.title,
        message: [question.detail, signIns].filter(Boolean).join("\n\n"),
        confirm: mainComputerWords("switch.action"),
        onConfirm: start,
      });
  });
  const outdated = thisDevice && phoneNeedsUpdate(iphone.snapshot);
  const screenCard = screenSection();
  const exits = waysOut();
  const pairedMacsCard = pairedMacsSection();
  const listed = rules.editor?.view.devices.find((d) => d.deviceId === machine.id);
  const current =
    listed && thisDevice ? withPhonePermissions(listed, iphone.snapshot.permissions) : listed;
  const accessSections = [...rules.status];
  if (rules.editor) {
    if (current)
      accessSections.push(
        ...deviceSections(
          rules.editor,
          current,
          openAccess,
          { cleared, expanded, expand, ...(thisDevice ? { remedy } : {}) },
          {
            here: thisDevice ? machine.id : null,
            browser: machine.access?.policy.browser !== false,
            permissions: devicePermissionsOf(machine),
          },
        ),
        ...(iosFailure ? [note("ios", iosFailure, true)] : []),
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
  if (footer) accessSections.push({ key: "answer", title: "", rows: [], footer });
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
      ...(nameFooter ? { footer: { text: nameFooter } } : {}),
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
    ...(agentsHere === null ? [] : [agentsHere]),
    ...(outdated
      ? [
          {
            key: "update",
            title: "",
            footer: { text: `Agents can’t use this ${thisPhoneNoun} until you do.` },
            rows: [
              {
                key: "update",
                kind: "primary" as const,
                label: update.label,
                disabled: update.busy,
                onPress: update.onPress,
              },
            ],
          },
        ]
      : []),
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
    ...accessSections,
    ...(screenCard === null ? [] : [screenCard]),
    ...(pairedMacsCard === null ? [] : [pairedMacsCard]),
    ...(machine.device?.platform === "macos" &&
    machine.access !== null &&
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
                value: machine.access.policy.keepAwakeWhilePluggedIn === true,
                onChange: (on: boolean) =>
                  run(
                    () => setKeepAwake(props.hostClient, machine.id, on),
                    false,
                    () => machineNow()?.access?.policy.keepAwakeWhilePluggedIn === on,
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
            ...(notificationsFooter ? { footer: { text: notificationsFooter } } : {}),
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
  return (
    <HostSettingsPage
      deploymentId={props.deploymentId}
      host={props.hostClient}
      read={rules.view !== null}
      sections={sections}
    />
  );
}

interface DeviceChange {
  readonly work: () => Promise<unknown>;
  readonly refresh: boolean;
  /** Whether the device as now read shows the change; absent where it can't tell. */
  readonly settled?: () => boolean;
}

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectEnvironments = (snapshot: HostSnapshot) => snapshot.environments;
const selectMainComputer = (snapshot: HostSnapshot) => snapshot.mainComputer;
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;

/** The Account page, where this Opensteer's sign-in lives, by the name the app uses for it. */
const remoteAccessLabel = deviceWords("home.account");
