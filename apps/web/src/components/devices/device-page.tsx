import { AccessEditor } from "../access/editor.js";
import { DeviceRules } from "../access/device.js";
import { LegacyApp } from "../access/plugins.js";
import { SettingsRow } from "../settings/primitives.js";
import { computerTargetId } from "@opensteer/client/host";
import type { DesktopLockedUseStatus, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useEffect, useId, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  ComputerUseDataAppIdSchema,
  ComputerUseDataGrantSchema,
  type MachineSummary,
  type PhoneScreenDriverSummary,
} from "@opensteer/protocol";
import {
  computerGlyph,
  computerVersionLine,
  deviceAsleepDetail,
  deviceRemovalImpact,
  deviceTemporaryDetail,
  deviceWords,
  homeKeptWords,
  mainComputerWords,
  hostsDeployment,
} from "@opensteer/client/computers";
import {
  canRespondToRequests,
  fullAccessOnThisMac,
  mutationIdempotencyKey,
  removeOtherDevice,
  type HostClient,
} from "@opensteer/client/host";
import {
  ownsComputerApps,
  phoneScreenAttachedMacs,
  phoneScreenDisconnectCopy,
  phoneScreenMac,
  phoneScreenMacStatusLabel,
  phoneScreenMaxGeneration,
  phoneScreenRemovalCopy,
  phoneScreenStatus,
} from "@opensteer/client/integrations";
import { DeploymentIdSchema, DeviceIdSchema, TabTargetSchema } from "@opensteer/core";
import type { ComputerAppSetupSummary as ComputerAppSetupRequest } from "@opensteer/client/integrations";
import { act, failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import {
  ComputerAppsSection,
  type ComputerAppApprovalInput,
  type ComputerAppRequestInput,
  useComputerAppData,
} from "../computer-apps/computer-apps-section.js";
import { useComputerAppApproval } from "../computer-apps/computer-app-approval.js";
import { AddPhoneDialog } from "../computers/add-phone-dialog.js";
import { DeviceArt } from "../computers/device-art.js";
import { HerePin } from "../computers/here-pin.js";
import { useHereId } from "../computers/here.js";
import { PhoneSection } from "../computers/phone-section.js";
import { AddIphoneDialog, type ExistingIphoneTarget } from "./add-iphone-dialog.js";
import { useDeploymentName } from "../deployment-name.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { MacOsPermissionReviewDialog } from "../macos-permission-review-dialog.js";
import { MachineAccessSection } from "../machine-access/machine-access-section.js";
import { PageHeader } from "../page-header.js";
import { useOptionalWorkspace } from "../workspace/workspace-context.js";
import { SettingsError } from "../settings/primitives.js";
import { cancelDeviceSetup, deviceStatusLine, pendingEnrollmentId } from "./device-access.js";
import { DeviceCapabilitiesSection, useAccessSwitch } from "./device-access-switches.js";
import { OnThisMacSection } from "./on-this-mac-section.js";
import { deviceNotificationsOn, setDeviceNotifications } from "./device-preferences.js";
import { IphoneWifiRow } from "./iphone-wifi-row.js";
import { computerAppIdFromHash, devicesRoute } from "./device-routes.js";
import { useThisDevice } from "./this-device.js";
import { HomeCloudComputerRow } from "../settings/sections/cloud-computer.js";
import { HomeFacts, useHomeKind } from "./home-facts.js";
import { openAppsPermissionsPanel } from "./macos-permission-rows.js";
import { useToast } from "../toast.js";

export function DevicePage() {
  const { deviceId } = useParams();
  const { snapshot } = useShell();
  const deploymentName = useDeploymentName();
  const machine = snapshot.machines.find((candidate) => candidate.id === deviceId);
  if (!machine) {
    return (
      <div className="device-page">
        <div className="device-page__content">
          <DevicesBackLink />
          <PageHeader title="Device not found" />
          <p className="card__empty">This device isn’t one of {deploymentName}’s any more.</p>
        </div>
      </div>
    );
  }
  const enrollmentId = pendingEnrollmentId(machine);
  if (enrollmentId)
    return <PendingDeviceDetail enrollmentId={enrollmentId} key={machine.id} machine={machine} />;
  return <DeviceDetail key={machine.id} machine={machine} />;
}

/** Nothing has redeemed its setup token yet, so only the token can be retired. */
function PendingDeviceDetail({
  enrollmentId,
  machine,
}: {
  readonly enrollmentId: string;
  readonly machine: MachineSummary;
}) {
  const { hostClient } = useShell();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const temporaryDetail = deviceTemporaryDetail(machine);

  async function cancel() {
    setCancelling(true);
    setError(null);
    try {
      const outcome = await act(
        hostClient,
        { label: "cancel this setup", done: "cancelled", happened: "this setup was cancelled" },
        () => cancelDeviceSetup(hostClient, enrollmentId),
      );
      if (outcome === "joined") {
        setConfirming(false);
        setError(`${machine.name} already joined. Remove it from Devices instead.`);
        return;
      }
      void navigate(devicesRoute);
    } catch (reason) {
      setConfirming(false);
      setError(failureWords(reason));
    } finally {
      setCancelling(false);
    }
  }

  return (
    <div className="device-page">
      <div className="device-page__content">
        <DevicesBackLink />
        <header className="computer-header">
          <DeviceArt art={computerGlyph(machine)} />
          <div className="computer-header__body">
            <h1 className="computer-header__name">
              <span className="device-page__name">{machine.name}</span>
            </h1>
            <p className="computer-header__facts">
              <span className="computer-status">
                <span aria-hidden className="computer-status__dot computer-status__dot--waiting" />
                {deviceStatusLine(machine)}
              </span>
              {temporaryDetail ? (
                <span className="chip">{deviceWords("devices.temporary.badge")}</span>
              ) : null}
            </p>
            {temporaryDetail ? <p className="settings-footnote">{temporaryDetail}</p> : null}
          </div>
        </header>
        <p className="settings-footnote">
          It joins once its setup finishes there. You can rename it and choose what your agent can
          use after that.
        </p>
        {machine.ownership === "mine" ? (
          <section aria-label="Cancel setup" className="device-remove">
            <button
              className="btn btn--danger"
              disabled={cancelling}
              onClick={() => setConfirming(true)}
              type="button"
            >
              Cancel setup
            </button>
          </section>
        ) : null}
        <SettingsError message={error} />
      </div>
      {confirming ? (
        <Dialog
          footer={
            <>
              <button
                className="btn btn--ghost"
                disabled={cancelling}
                onClick={() => setConfirming(false)}
                type="button"
              >
                Keep it
              </button>
              <button
                className="btn btn--danger"
                disabled={cancelling}
                onClick={() => void cancel()}
                type="button"
              >
                {cancelling ? "Cancelling…" : "Cancel setup"}
              </button>
            </>
          }
          labelledBy={titleId}
          onClose={() => setConfirming(false)}
          title={<span id={titleId}>{`Cancel setting up ${machine.name}?`}</span>}
        >
          <p>Its sign-in or connection command stops working. You can add it again any time.</p>
        </Dialog>
      ) : null}
    </div>
  );
}

export function deviceRemovalCopy(input: {
  readonly machine: Pick<
    MachineSummary,
    "id" | "name" | "status" | "selfRunnerId" | "capabilities"
  >;
  readonly thisDevice: boolean;
  readonly profiles: Parameters<typeof deviceRemovalImpact>[1];
  readonly environments?: Parameters<typeof deviceRemovalImpact>[2];
}): { readonly title: string; readonly body: string; readonly confirm: string } {
  if (input.thisDevice)
    return {
      title: "Sign out and remove this computer?",
      body: "Agents can no longer use this computer. Opensteer’s browser profiles and saved passwords here are deleted. Your files stay.",
      confirm: "Sign out and remove",
    };
  return {
    title: `Remove ${input.machine.name}?`,
    body: [
      "It is signed out and your agent can’t use it.",
      input.machine.status === "online" ? null : "It finishes the next time it connects.",
      deviceRemovalImpact(input.machine, input.profiles, input.environments),
    ]
      .filter((part): part is string => part !== null)
      .join(" "),
    confirm: "Remove",
  };
}

/** Shared remove confirmation dialog for removing another device from this Opensteer. */
export function DeviceRemoveDialog({
  hostClient,
  machine,
  profiles,
  onClose,
  onRemoved,
  onError,
}: {
  readonly hostClient: HostClient;
  readonly machine: Pick<
    MachineSummary,
    "id" | "name" | "status" | "selfRunnerId" | "capabilities"
  >;
  readonly profiles: Parameters<typeof deviceRemovalImpact>[1];
  readonly onClose: () => void;
  readonly onRemoved?: () => void;
  readonly onError?: (message: string) => void;
}) {
  const titleId = useId();
  const [removing, setRemoving] = useState(false);
  const copy = deviceRemovalCopy({
    machine,
    thisDevice: false,
    profiles,
    environments: hostClient.getSnapshot().environments,
  });

  const confirm = async () => {
    setRemoving(true);
    try {
      await act(
        hostClient,
        { label: "remove this device", done: "removed", happened: "this device was removed" },
        () => removeOtherDevice(hostClient, machine.id),
      );
      await hostClient.refresh();
      onClose();
      onRemoved?.();
    } catch (reason) {
      const message = failureWords(reason);
      if (message) onError?.(message);
      onClose();
    } finally {
      setRemoving(false);
    }
  };

  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={removing} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--danger"
            disabled={removing}
            onClick={() => void confirm()}
            type="button"
          >
            {removing ? "Removing…" : copy.confirm}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={onClose}
      title={<span id={titleId}>{copy.title}</span>}
    >
      <p>{copy.body}</p>
    </Dialog>
  );
}

function DeviceDetail({ machine }: { readonly machine: MachineSummary }) {
  const homeKind = useHomeKind();
  const { desktopBridge, desktopDeployment, hostClient, snapshot } = useShell();
  const toast = useToast();
  const navigate = useNavigate();
  const deploymentName = useDeploymentName();
  const device = useThisDevice();
  const hereId = useHereId();
  const here = hereId !== null && machine.id === hereId;
  const home = hostsDeployment(machine);
  const version = home && homeKind.kind === "server" ? null : computerVersionLine(machine);
  const phone = Boolean(machine.phoneDisplay);
  const screenMac = phoneScreenMac(machine);
  const attachedMacs = phoneScreenAttachedMacs(machine);
  const hereDriver =
    desktopBridge !== null && hereId !== null
      ? (attachedMacs.find((driver) => driver.runnerId === hereId) ?? null)
      : null;
  const screen = phoneScreenStatus(machine);
  const screenMacHere = hereDriver !== null;
  const thisMac = hereId
    ? (snapshot.machines.find((candidate) => (candidate.selfRunnerId ?? candidate.id) === hereId) ??
      null)
    : null;
  const deploymentId = DeploymentIdSchema.safeParse(snapshot.deploymentId);
  const canAddThisMac =
    snapshot.multiMacScreenDriversAvailable === true &&
    screenMac !== null &&
    attachedMacs.length > 0 &&
    hereDriver === null &&
    desktopBridge !== null &&
    hostClient.iphoneSetup !== undefined &&
    deploymentId.success &&
    thisMac !== null &&
    thisMac.device?.platform === "macos" &&
    thisMac.allowedModules.includes("integrations") &&
    (thisMac.ownership === "mine" || thisMac.kind === "home");
  const showPairedMacs = screenMac !== null && (attachedMacs.length > 1 || canAddThisMac);
  const workspace = useOptionalWorkspace();
  const leavesHere = here && !home && device !== null;
  const homeName = snapshot.machines.find(hostsDeployment)?.name ?? deploymentName;
  const rules = hostClient.accessRulesAvailable?.();
  const apps = useComputerAppData(hostClient, snapshot.machineRevision, !rules || phone);
  const approval = useComputerAppApproval(hostClient);
  const access = useAccessSwitch(hostClient, machine);
  const location = useLocation();
  const focusDefinitionId = computerAppIdFromHash(location.hash);
  const [name, setName] = useState(machine.name);
  const [renaming, setRenaming] = useState(false);
  const [savingName, setSavingName] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<
    | { readonly kind: "remove" }
    | { readonly kind: "disconnect"; readonly driver: PhoneScreenDriverSummary }
    | null
  >(null);
  const [removing, setRemoving] = useState(false);
  const [permissionReview, setPermissionReview] = useState(false);
  const [pluggingIn, setPluggingIn] = useState(false);
  const [settingUpAgain, setSettingUpAgain] = useState<{
    readonly target: ExistingIphoneTarget;
    readonly addingMac: boolean;
  } | null>(null);
  const removalTitleId = useId();
  useEffect(() => setName(machine.name), [machine.name]);

  const onThisMac = fullAccessOnThisMac({
    hostsDeployment: home,
    hostsDeploymentOnThisComputer: desktopDeployment?.onThisComputer === true,
    inDesktopApp: desktopBridge !== null,
    lentByThisDesktop: here && !home,
  });
  const otherMacNamesFor = (runnerId: string) =>
    attachedMacs
      .filter((driver) => driver.runnerId !== runnerId)
      .map((driver) => driver.runnerName);
  const removal = screenMac
    ? phoneScreenRemovalCopy(
        machine.name,
        attachedMacs[0]?.runnerName ?? screenMac.name,
        attachedMacs.slice(1).map((driver) => driver.runnerName),
      )
    : {
        label: leavesHere ? "Sign out and remove this computer" : "Remove",
        ...deviceRemovalCopy({
          machine,
          thisDevice: leavesHere,
          profiles: snapshot.browserProfiles,
          environments: snapshot.environments,
        }),
      };
  const singleAttachedMac = attachedMacs.length === 1 ? attachedMacs[0]! : null;
  const disconnect = singleAttachedMac
    ? phoneScreenDisconnectCopy(machine.name, singleAttachedMac.runnerName)
    : null;
  const confirmation =
    confirming?.kind === "disconnect"
      ? phoneScreenDisconnectCopy(
          machine.name,
          confirming.driver.runnerName,
          otherMacNamesFor(confirming.driver.runnerId),
        )
      : confirming?.kind === "remove"
        ? removal
        : null;
  const asleepDetail = deviceAsleepDetail(machine);
  const temporaryDetail = deviceTemporaryDetail(machine);
  const statusTone =
    screen?.tone ??
    (asleepDetail !== null
      ? "waiting"
      : machine.status === "online"
        ? "online"
        : machine.status === "offline"
          ? "offline"
          : "waiting");
  const maxDriverGeneration = phoneScreenMaxGeneration(machine);
  const driverGeneration =
    maxDriverGeneration > 0 ? maxDriverGeneration : machine.phoneDisplay?.driver?.generation;
  function addThisMac() {
    if (!canAddThisMac || driverGeneration === undefined) {
      setError(
        screenMacHere
          ? "This iPhone is already set up on this Mac."
          : "This Mac can’t be added right now. Check the paired Macs and try again from Devices.",
      );
      return;
    }
    setSettingUpAgain({
      target: {
        kind: "existing",
        deviceId: DeviceIdSchema.parse(machine.id),
        expectedGeneration: driverGeneration,
      },
      addingMac: true,
    });
  }
  // One click on the Request travels with this navigation only. Consume it even
  // if the Mac has since been paired. The device page owns the dialog through
  // local completion, including after the request disappears.
  useEffect(() => {
    const intent = location.state?.addIphoneMac;
    if (!intent) return;
    void navigate(location.pathname, { replace: true, state: null });
    if (
      intent.deviceId === machine.id &&
      intent.driverRunnerId === hereId &&
      intent.deploymentId === snapshot.deploymentId
    )
      addThisMac();
    else
      setError("Open this request on the selected Mac, signed in to the same Opensteer account.");
  }, [location.key]);

  // A disconnected iPhone can be set up again on any of the person's Macs; one
  // that needs setup is fixed on the Mac that drives it, without detaching it.
  const fixSetup =
    screenMac &&
    screen?.needsSetup &&
    (attachedMacs.length === 0 || (desktopBridge !== null && screenMac.runnerId === hereId)) &&
    driverGeneration !== undefined &&
    hostClient.iphoneSetup &&
    deploymentId.success
      ? () =>
          setSettingUpAgain({
            target: {
              kind: "existing",
              deviceId: DeviceIdSchema.parse(machine.id),
              expectedGeneration: driverGeneration,
            },
            addingMac: false,
          })
      : null;

  const screenTab = TabTargetSchema.safeParse({ kind: "phone", computerId: machine.id });
  function openScreen() {
    if (!workspace || !screenTab.success) return;
    const show = workspace.nav.beginPlaceOperation();
    void act(
      hostClient,
      { label: "open this screen", done: "opened", happened: "this screen opened" },
      () => hostClient.openTab(screenTab.data),
    )
      .then((tab) => show({ kind: "tab", tabId: tab.tabId }))
      .catch((reason: unknown) => setError(failureWords(reason)));
  }

  async function disconnectScreen(target: PhoneScreenDriverSummary) {
    setRemoving(true);
    setError(null);
    try {
      await act(
        hostClient,
        { label: "remove this screen", done: "removed", happened: "this screen was removed" },
        () =>
          hostClient.detachIphoneScreen({
            deviceId: machine.id,
            driverRunnerId: target.runnerId,
            expectedGeneration: target.generation,
          }),
      );
      await hostClient.refresh();
      setConfirming(null);
    } catch (reason) {
      setError(failureWords(reason));
      setConfirming(null);
    } finally {
      setRemoving(false);
    }
  }

  async function saveName() {
    const next = name.trim();
    if (!next || next === machine.name) return;
    setSavingName(true);
    setError(null);
    try {
      const result = await act(
        hostClient,
        { label: "rename this device", done: "renamed", happened: "this device was renamed" },
        () =>
          hostClient.dispatch({
            idempotencyKey: mutationIdempotencyKey("device-rename"),
            machineId: machine.id,
            name: next,
            type: "machine.rename",
          }),
      );
      if (result.type !== "machine.rename") {
        setError("The rename didn’t finish.");
        return;
      }
      await hostClient.refresh();
      setRenaming(false);
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setSavingName(false);
    }
  }

  async function requestComputerAppSetup(input: ComputerAppRequestInput): Promise<void> {
    const result = await hostClient.dispatch({
      idempotencyKey: mutationIdempotencyKey(`computer-app-setup:${input.definitionId}`),
      input: {
        access: input.access,
        app: null,
        definitionId: input.definitionId,
        kind: "app",
        runnerId: input.runnerId,
      },
      type: "integration.computer.setup.request",
    });
    if (result.type !== "integration.computer.setup.request")
      throw new Error("The setup request did not complete.");
  }

  async function cancelComputerAppSetup(request: ComputerAppSetupRequest): Promise<void> {
    const result = await hostClient.dispatch({
      idempotencyKey: mutationIdempotencyKey(`computer-app-setup-cancel:${request.definitionId}`),
      requestId: request.id,
      type: "integration.computer.setup.cancel",
    });
    if (result.type !== "integration.computer.setup.cancel")
      throw new Error("The setup request was not canceled.");
  }

  async function approveComputerAppAccess(input: ComputerAppApprovalInput): Promise<boolean> {
    const current = await hostClient.dispatch({
      idempotencyKey: mutationIdempotencyKey(`computer-app-setup:${input.definitionId}`),
      input: {
        access: input.access,
        app: null,
        definitionId: input.definitionId,
        kind: "app",
        runnerId: input.runnerId,
      },
      type: "integration.computer.setup.request",
    });
    if (current.type !== "integration.computer.setup.request")
      throw new Error("The setup request did not complete.");
    return approval.ask(current.request.id);
  }

  async function remove() {
    setRemoving(true);
    setError(null);
    try {
      if (leavesHere) {
        // Desktop main fences this Mac and delivers the signed leave; the
        // window then shows it signed out.
        await act(
          null,
          { label: "leave on this computer", done: "left", happened: "this computer left" },
          () => device?.leave(),
        );
        return;
      }
      await act(
        hostClient,
        { label: "remove this device", done: "removed", happened: "this device was removed" },
        () => removeOtherDevice(hostClient, machine.id),
      );
      await hostClient.refresh();
      void navigate(devicesRoute);
    } catch (reason) {
      setError(failureWords(reason));
      setConfirming(null);
    } finally {
      setRemoving(false);
    }
  }

  const appsEditor = apps.data ? (
    phone ? (
      <PhoneSection
        appsSwitch={null}
        connections={apps.data.connections}
        definitions={apps.data.definitions}
        hostClient={hostClient}
        hostConnected={canRespondToRequests(snapshot)}
        machine={machine}
        onChanged={async () => {
          await apps.reload();
          await hostClient.refresh();
        }}
        onOpenScreen={workspace && screenTab.success ? openScreen : null}
        onPlugIn={() => setPluggingIn(true)}
        onFixSetup={fixSetup}
        wifiRow={
          screenMacHere && hereDriver && hostClient.iphoneSetup && deploymentId.success ? (
            <IphoneWifiRow
              deploymentId={deploymentId.data}
              deploymentName={deploymentName}
              deviceId={machine.id}
              macName={hereDriver.runnerName}
              port={hostClient.iphoneSetup}
              revision={snapshot.machineRevision}
            />
          ) : null
        }
      />
    ) : (
      <ComputerAppsSection
        computerUseLocal={
          onThisMac && desktopBridge
            ? { openPermissions: () => desktopBridge.openComputerUsePermissionsPanel() }
            : null
        }
        connections={apps.data.connections}
        definitions={apps.data.definitions}
        focusDefinitionId={focusDefinitionId}
        hostClient={hostClient}
        hostConnected={canRespondToRequests(snapshot)}
        localApproval={{
          approveAccess: approveComputerAppAccess,
          ...(onThisMac && desktopBridge
            ? {
                reviewPermission: async ({ access: wanted, definitionId, remedy }) => {
                  const app = ComputerUseDataAppIdSchema.safeParse(definitionId);
                  const grant = ComputerUseDataGrantSchema.safeParse(remedy);
                  if (!app.success || !grant.success) return;
                  await desktopBridge.openComputerAppSetup({
                    access: wanted,
                    definitionId: app.data,
                  });
                  await apps.reload();
                },
              }
            : {}),
        }}
        machine={machine}
        onCancelSetupRequest={cancelComputerAppSetup}
        onChanged={async () => {
          await apps.reload();
        }}
        onRequestSetup={requestComputerAppSetup}
        owned={ownsComputerApps({
          connections: apps.data.connections,
          hostsDeployment: home,
          machine,
        })}
        platform={apps.data.platform}
        setupRequests={apps.data.setupRequests.filter(
          (request) => computerTargetId(request) === machine.id,
        )}
      />
    )
  ) : null;

  const editors: Readonly<Record<string, React.ReactNode>> = {
    browser: (
      <Link className="device-uses__link" to="/settings/sign-ins/browsers">
        <Icon name="browser" />
        <span>Browser profiles and sign-ins</span>
        <Icon name="chevron-right" />
      </Link>
    ),
    ...(screenMac ? {} : { apps: appsEditor }),
    files:
      machine.access && !home ? (
        <MachineAccessSection
          access={machine.access}
          client={hostClient}
          deploymentName={deploymentName}
          desktopBridge={here ? desktopBridge : null}
          embedded
          activityOnly={!!rules}
          machineId={machine.id}
          machineName={machine.name}
          machineRevision={snapshot.machineRevision}
          ownership={machine.ownership}
        />
      ) : null,
  };
  const elsewhere = (
    <p className="device-uses__hint">Allow it in System Settings on {machine.name}.</p>
  );
  const remedy: Readonly<Record<string, React.ReactNode>> = {
    apps:
      onThisMac && desktopBridge ? (
        <button
          className="btn btn--small"
          onClick={() => void openAppsPermissionsPanel(desktopBridge, toast.error)}
          type="button"
        >
          Open System Settings
        </button>
      ) : (
        elsewhere
      ),
    files:
      onThisMac && desktopBridge ? (
        <button className="btn btn--small" onClick={() => setPermissionReview(true)} type="button">
          Open System Settings
        </button>
      ) : (
        elsewhere
      ),
  };

  return (
    <div className="device-page">
      <div className="device-page__content">
        <DevicesBackLink />
        <header className="computer-header">
          <DeviceArt art={computerGlyph(machine)} />
          <div className="computer-header__body">
            {renaming ? (
              <span className="device-rename">
                <input
                  aria-label="Device name"
                  autoFocus
                  className="text-input"
                  maxLength={120}
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void saveName();
                    if (event.key === "Escape") {
                      setName(machine.name);
                      setRenaming(false);
                    }
                  }}
                  value={name}
                />
                <button
                  className="btn btn--small btn--primary"
                  disabled={savingName || !name.trim() || name.trim() === machine.name}
                  onClick={() => void saveName()}
                  type="button"
                >
                  {savingName ? "Saving…" : "Save"}
                </button>
                <button
                  className="btn btn--small"
                  disabled={savingName}
                  onClick={() => {
                    setName(machine.name);
                    setRenaming(false);
                  }}
                  type="button"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <h1 className="computer-header__name">
                <span className="device-page__name">{machine.name}</span>
                <button
                  aria-label={`Rename ${machine.name}`}
                  className="icon-btn computer-header__rename"
                  onClick={() => setRenaming(true)}
                  type="button"
                >
                  <Icon name="pencil" />
                </button>
              </h1>
            )}
            <p className="computer-header__facts">
              <span
                className={`computer-status${statusTone === "offline" ? " device-page__away" : ""}`}
              >
                <span
                  aria-hidden
                  className={`computer-status__dot computer-status__dot--${statusTone}`}
                />
                {deviceStatusLine(machine)}
              </span>
              {version ? <span className="computer-header__owner">{version}</span> : null}
              {here ? <HerePin /> : null}
              {temporaryDetail ? (
                <span className="chip">{deviceWords("devices.temporary.badge")}</span>
              ) : null}
            </p>
            {asleepDetail ? <p className="settings-footnote">{asleepDetail}</p> : null}
            {temporaryDetail ? <p className="settings-footnote">{temporaryDetail}</p> : null}
          </div>
        </header>

        {rules ? (
          <>
            <AccessEditor client={hostClient}>
              {(editor) => {
                const target = editor.view.devices.find((d) => d.deviceId === machine.id);
                if (!target)
                  return (
                    <p className="settings-footnote">
                      Access settings aren’t available on this device.
                    </p>
                  );
                if (focusDefinitionId)
                  return (
                    <LegacyApp
                      view={editor.view}
                      deviceId={machine.id}
                      definitionId={focusDefinitionId}
                    />
                  );
                return (
                  <DeviceRules
                    editor={editor}
                    device={target}
                    remedy={onThisMac ? remedy.apps : null}
                  />
                );
              }}
            </AccessEditor>
            {!phone ? (
              <>
                <div className="card">
                  {editors.browser}
                  {onThisMac && machine.device?.platform === "macos" ? (
                    <SettingsRow title="Full Disk Access" action={remedy.files} />
                  ) : null}
                </div>
                {editors.files}
              </>
            ) : null}
            {phone && !screenMac ? (
              <>
                {appsEditor}
                {desktopBridge && hostClient.iphoneSetup && deploymentId.success ? (
                  <SettingsRow
                    title="iPhone screen"
                    action={
                      <button
                        className="btn btn--small"
                        type="button"
                        onClick={() =>
                          setSettingUpAgain({
                            target: { kind: "phone", deviceId: DeviceIdSchema.parse(machine.id) },
                            addingMac: false,
                          })
                        }
                      >
                        Set up
                      </button>
                    }
                  />
                ) : null}
              </>
            ) : null}
          </>
        ) : (
          <DeviceCapabilitiesSection
            editors={editors}
            machine={machine}
            notice={access.notice}
            onRevoke={(row) => void access.revoke(row)}
            onSetUse={(on) => void access.set("use", on)}
            pending={access.pending}
            remedy={remedy}
            setUp={
              // An iPhone's first screen is set up from Opensteer on the Mac it is plugged into.
              desktopBridge !== null && hostClient.iphoneSetup && deploymentId.success
                ? {
                    "iphone-screen": (
                      <button
                        className="btn btn--small"
                        onClick={() =>
                          setSettingUpAgain({
                            target: { kind: "phone", deviceId: DeviceIdSchema.parse(machine.id) },
                            addingMac: false,
                          })
                        }
                        type="button"
                      >
                        Set up
                      </button>
                    ),
                  }
                : {}
            }
          />
        )}
        {screenMac ? (
          <>
            {appsEditor}
            {showPairedMacs ? (
              <section aria-labelledby="device-paired-macs-title" className="settings-group">
                <h2 className="settings-group__title" id="device-paired-macs-title">
                  Macs it connects through
                </h2>
                <div className="card">
                  {attachedMacs.map((driver) => (
                    <div className="card__row" key={driver.runnerId}>
                      <span className="card__row-glyph">
                        <Icon name="laptop" />
                      </span>
                      <span className="card__row-body">
                        <span className="card__row-title">
                          {driver.runnerName}
                          {hereId === driver.runnerId ? (
                            <>
                              {" "}
                              <HerePin />
                            </>
                          ) : null}
                        </span>
                        <span className="card__row-detail">
                          {phoneScreenMacStatusLabel(driver)}
                        </span>
                      </span>
                      {attachedMacs.length > 1 ? (
                        <span className="card__row-actions">
                          <button
                            aria-label={`Disconnect ${driver.runnerName}`}
                            className="btn btn--small"
                            disabled={removing}
                            onClick={() => setConfirming({ kind: "disconnect", driver })}
                            type="button"
                          >
                            Disconnect
                          </button>
                        </span>
                      ) : null}
                    </div>
                  ))}
                  {canAddThisMac && driverGeneration !== undefined ? (
                    <div className="card__row">
                      <span className="card__row-glyph">
                        <Icon name="plus" />
                      </span>
                      <span className="card__row-body">
                        <span className="card__row-title">Add this Mac</span>
                        <span className="card__row-detail card__row-detail--wrap">
                          Plug {machine.name} into this Mac once so it automatically connects when
                          plugged in or on this Mac’s Wi‑Fi.
                        </span>
                      </span>
                      <span className="card__row-actions">
                        <button
                          className="btn btn--small btn--primary"
                          onClick={addThisMac}
                          type="button"
                        >
                          Add this Mac
                        </button>
                      </span>
                    </div>
                  ) : null}
                </div>
                {attachedMacs.length > 1 ? (
                  <p className="settings-footnote">
                    Automatically connects through whichever of these Macs is plugged in or on the
                    same Wi‑Fi.
                  </p>
                ) : null}
              </section>
            ) : null}
          </>
        ) : null}
        {!phone ? (
          <OnThisMacSection here={here && desktopBridge !== null} machine={machine} />
        ) : null}
        {apps.error && (!rules || phone) ? <SettingsError message={apps.error} /> : null}

        {keepAwakeComputers[machine.device?.platform ?? ""] &&
        !phone &&
        !(home && homeKind.kind === "cloud") &&
        machine.access ? (
          <KeepAwakeSection hostClient={hostClient} machine={machine} />
        ) : null}

        {onThisMac &&
        machine.device?.platform === "macos" &&
        !phone &&
        typeof desktopBridge?.computerUseLockedUseStatus === "function" &&
        typeof desktopBridge.computerUseLockedUseSet === "function" ? (
          <LockedUseSection
            readStatus={desktopBridge.computerUseLockedUseStatus}
            setEnabled={desktopBridge.computerUseLockedUseSet}
          />
        ) : null}

        {here && desktopDeployment ? (
          <NotificationsHere deploymentId={desktopDeployment.id} />
        ) : null}

        {home ? (
          <>
            <HomeFacts machine={machine} />
            <HomeCloudComputerRow />
            {snapshot.personalSettings ? (
              <section aria-labelledby="device-home-folder" className="settings-group">
                <h2 className="settings-group__title" id="device-home-folder">
                  Agent home folder
                </h2>
                <Link className="card card__row device-uses__link" to="/settings/general">
                  <Icon name="folder" />
                  <span className="card__row-body">
                    <span className="card__row-title device-page__path">
                      {snapshot.personalSettings.agentHome.path}
                    </span>
                  </span>
                  <Icon name="chevron-right" />
                </Link>
              </section>
            ) : null}
            <p className="settings-footnote">{mainComputerWords("here.agents")}</p>
            <p className="settings-footnote">{homeKeptWords(homeKind.kind)}</p>
          </>
        ) : machine.revocable || leavesHere ? (
          <section aria-label="Remove" className="device-remove">
            {disconnect && singleAttachedMac ? (
              <button
                className="btn"
                disabled={removing}
                onClick={() => setConfirming({ kind: "disconnect", driver: singleAttachedMac })}
                type="button"
              >
                {disconnect.label}
              </button>
            ) : null}
            <button
              className="btn btn--danger"
              disabled={removing}
              onClick={() => setConfirming({ kind: "remove" })}
              type="button"
            >
              {removal.label}
            </button>
          </section>
        ) : null}
        <SettingsError message={error} />
      </div>
      {confirmation && confirming ? (
        <Dialog
          footer={
            <>
              <button
                className="btn btn--ghost"
                disabled={removing}
                onClick={() => setConfirming(null)}
                type="button"
              >
                Cancel
              </button>
              <button
                className="btn btn--danger"
                disabled={removing}
                onClick={() =>
                  void (confirming.kind === "disconnect"
                    ? disconnectScreen(confirming.driver)
                    : remove())
                }
                type="button"
              >
                {removing
                  ? confirming.kind === "disconnect"
                    ? "Disconnecting…"
                    : "Removing…"
                  : confirmation.confirm}
              </button>
            </>
          }
          labelledBy={removalTitleId}
          onClose={() => setConfirming(null)}
          title={<span id={removalTitleId}>{confirmation.title}</span>}
        >
          <p>{confirmation.body}</p>
        </Dialog>
      ) : null}
      {settingUpAgain && hostClient.iphoneSetup && deploymentId.success ? (
        <AddIphoneDialog
          addingMac={settingUpAgain.addingMac}
          client={hostClient}
          deploymentId={deploymentId.data}
          deploymentName={deploymentName}
          existing={settingUpAgain.target}
          onClose={() => setSettingUpAgain(null)}
          port={hostClient.iphoneSetup}
        />
      ) : null}
      {pluggingIn ? (
        <AddPhoneDialog
          client={hostClient}
          deploymentName={deploymentName}
          desktopBridge={desktopBridge}
          homeName={homeName}
          onClose={() => setPluggingIn(false)}
          phoneName={machine.name}
        />
      ) : null}
      {approval.dialog}
      {permissionReview && desktopBridge ? (
        <MacOsPermissionReviewDialog
          bridge={desktopBridge}
          onClose={() => setPermissionReview(false)}
          onError={setError}
        />
      ) : null}
    </div>
  );
}

/** Lets the person prevent idle Mac sleep while plugged into AC power so agents can reach it. */
/** The computers the app keeps awake while plugged in, by what this page calls each. */
const keepAwakeComputers: Readonly<Partial<Record<string, string>>> = {
  macos: "Mac",
  windows: "PC",
  linux: "computer",
};

function KeepAwakeSection({
  hostClient,
  machine,
}: {
  readonly hostClient: ReturnType<typeof useShell>["hostClient"];
  readonly machine: MachineSummary;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const access = machine.access;
  if (!access) return null;
  const checked = access.policy.keepAwakeWhilePluggedIn === true;
  const computer = keepAwakeComputers[machine.device?.platform ?? ""] ?? "computer";

  async function toggle(next: boolean) {
    if (!access || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await act(hostClient, { label: "change power setting", done: "changed" }, () =>
        hostClient.updateMachineAccess({
          expectedRevision: access.revision,
          deviceId: machine.id,
          policy: { ...access.policy, keepAwakeWhilePluggedIn: next },
        }),
      );
      if (result.outcome === "conflict") {
        await hostClient.refresh();
        setError("This changed on another device. Try again.");
      }
    } catch (reason) {
      setError(failureWords(reason) ?? "That didn’t work. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="device-power-title" className="settings-group">
      <h2 className="settings-group__title" id="device-power-title">
        Power
      </h2>
      <div className="card">
        <div className="card__row">
          <span className="card__row-body">
            <span className="card__row-title" id="device-keep-awake">
              Keep this {computer} awake for agents while plugged in
            </span>
            <span className="card__row-detail">
              Prevents idle sleep while connected to power so agents can reach this {computer}.
            </span>
          </span>
          <span className="card__row-actions">
            <input
              aria-labelledby="device-keep-awake"
              checked={checked}
              className="switch"
              disabled={saving}
              onChange={(event) => void toggle(event.currentTarget.checked)}
              role="switch"
              type="checkbox"
            />
          </span>
        </div>
      </div>
      <SettingsError message={error} />
    </section>
  );
}

/** A local-only opt in: no remote page may install an authorization mechanism on this Mac. */
function LockedUseSection({
  readStatus,
  setEnabled,
}: {
  readonly readStatus: NonNullable<OpensteerDesktopBridge["computerUseLockedUseStatus"]>;
  readonly setEnabled: NonNullable<OpensteerDesktopBridge["computerUseLockedUseSet"]>;
}) {
  const [status, setStatus] = useState<DesktopLockedUseStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void readStatus()
      .then((next) => {
        if (current) setStatus(next);
      })
      .catch((reason: unknown) => {
        if (current) setError(failureWords(reason) ?? "Locked Use status could not be read.");
      });
    return () => {
      current = false;
    };
  }, [readStatus]);

  async function toggle(enabled: boolean) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      setStatus(await setEnabled({ enabled }));
    } catch (reason) {
      setError(failureWords(reason) ?? "Locked Use could not be changed.");
    } finally {
      setSaving(false);
    }
  }

  const unavailable = status?.state === "unavailable";
  const repairRequired = status?.state === "repair-required";
  return (
    <section aria-labelledby="device-locked-use-title" className="settings-group">
      <h2 className="settings-group__title" id="device-locked-use-title">
        Locked Use
      </h2>
      <div className="card">
        <div className="card__row">
          <span className="card__row-body">
            <span className="card__row-title" id="device-locked-use">
              Let active agent runs use this Mac while it is locked
            </span>
            <span className="card__row-detail">
              Experimental. Enabling this changes the Mac’s unlock policy and may affect Touch ID.
              During a temporary unlock, Opensteer covers every display and relocks when the Run
              ends or you use the keyboard or pointer. You may still need to unlock this Mac
              yourself. Opensteer never stores your Mac password.
            </span>
          </span>
          <span className="card__row-actions">
            {repairRequired ? (
              <>
                <button
                  className="btn btn--small"
                  disabled={saving}
                  onClick={() => void toggle(true)}
                  type="button"
                >
                  Repair
                </button>
                <button
                  className="btn btn--small btn--ghost"
                  disabled={saving}
                  onClick={() => void toggle(false)}
                  type="button"
                >
                  Remove
                </button>
              </>
            ) : (
              <input
                aria-labelledby="device-locked-use"
                checked={status?.state === "enabled"}
                className="switch"
                disabled={status === null || saving || unavailable}
                onChange={(event) => void toggle(event.currentTarget.checked)}
                role="switch"
                type="checkbox"
              />
            )}
          </span>
        </div>
      </div>
      {status?.detail ? <p className="settings-footnote">{status.detail}</p> : null}
      <SettingsError message={error} />
    </section>
  );
}

/** Notifications belong to the device showing them, so only its own page has the switch. */
function NotificationsHere({ deploymentId }: { readonly deploymentId: string }) {
  const [on, setOn] = useState(() => deviceNotificationsOn(deploymentId));
  return (
    <section aria-labelledby="device-here-title" className="settings-group">
      <h2 className="settings-group__title" id="device-here-title">
        On this computer
      </h2>
      <div className="card">
        <div className="card__row">
          <span className="card__row-body">
            <span className="card__row-title" id="device-notifications">
              Notifications
            </span>
            <span className="card__row-detail">
              Tell you when your agent asks something or finishes
            </span>
          </span>
          <span className="card__row-actions">
            <input
              aria-labelledby="device-notifications"
              checked={on}
              className="switch"
              onChange={(event) => {
                const next = event.currentTarget.checked;
                setOn(next);
                setDeviceNotifications(deploymentId, next);
              }}
              role="switch"
              type="checkbox"
            />
          </span>
        </div>
      </div>
    </section>
  );
}

/** The quiet way back from one device to the list, as Plugins' pages have. */
export function DevicesBackLink() {
  return (
    <Link className="plugins-back" to={devicesRoute}>
      <Icon name="arrow-left" />
      Devices
    </Link>
  );
}
