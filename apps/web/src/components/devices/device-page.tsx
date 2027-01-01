import { AccessEditor } from "../access/editor.js";
import { DeviceRules } from "../access/device.js";
import { DeviceExitSwitch } from "../settings/browser-exit.js";
import type { DesktopLockedUseStatus, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import type { MachineSummary, PhoneScreenDriverSummary } from "@opensteer/protocol";
import {
  computerGlyph,
  computerVersionLine,
  deviceAsleepDetail,
  deviceTrafficNotice,
  computerRemovalCopy,
  phoneRemovalWithProfiles,
  deviceTemporaryDetail,
  deviceWords,
  homeKeptWords,
  isPhoneMachine,
  hostsDeployment,
  mainDeviceStatus,
  setKeepAwake,
  shouldOfferDeviceApps,
} from "@opensteer/client/computers";
import {
  canRespondToRequests,
  mutationIdempotencyKey,
  removeOtherDevice,
} from "@opensteer/client/host";
import {
  phoneHasApp,
  phonePlatform,
  phoneScreenAttachedMacs,
  phoneScreenDisconnectCopy,
  phoneScreenMac,
  phoneScreenMacStatusLabel,
  phoneScreenMaxGeneration,
  phoneScreenStatus,
  phoneScreenTurnsOff,
  phoneScreenTurnOffCopy,
  screenControlAttached,
} from "@opensteer/client/integrations";
import { DeploymentIdSchema, DeviceIdSchema } from "@opensteer/core";
import { act, failureWords } from "../use-action.js";
import { useReturn } from "../use-return.js";
import { useShell } from "../app-shell.js";
import { AndroidScreenSetup } from "../computers/android-screen-setup.js";
import { DeviceArt } from "../computers/device-art.js";
import { HerePin } from "../computers/here-pin.js";
import { useHereId } from "../computers/here.js";
import { PhoneSection } from "../computers/phone-section.js";
import { AddIphoneDialog, type ExistingIphoneTarget } from "./add-iphone-dialog.js";
import { useDeploymentName } from "../deployment-name.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { PageHeader } from "../page-header.js";
import { SettingsError } from "../settings/primitives.js";
import { cancelDeviceSetup, deviceStatusLine, pendingEnrollmentId } from "./device-access.js";
import { OnThisMacSection } from "./on-this-mac-section.js";
import { deviceNotificationsOn, setDeviceNotifications } from "./device-preferences.js";
import { IphoneWifiRow } from "./iphone-wifi-row.js";
import { devicesRoute } from "./device-routes.js";
import { useThisDevice } from "./this-device.js";
import { HomeCloudComputerRow } from "../settings/sections/cloud-computer.js";
import { HomeFacts, useMainComputerFacts } from "./home-facts.js";
import { toneDots } from "./device-row-contents.js";
import { RunAgentsHere } from "./main-computer-card.js";
import { ThisMacAppsNote } from "../plugins/mac-apps-note.js";
import { useIsHere } from "./device-permissions.js";
import { useOpenPhoneScreen } from "./phone-screen-finish.js";

export function DevicePage() {
  const { deviceId = null } = useParams();
  const navigate = useNavigate();
  const onGone = useReturn(deviceId, () => void navigate(devicesRoute));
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
    return (
      <PendingDeviceDetail
        enrollmentId={enrollmentId}
        key={machine.id}
        machine={machine}
        onGone={onGone}
      />
    );
  return <DeviceDetail key={machine.id} machine={machine} onGone={onGone} />;
}

/** Nothing has redeemed its setup token yet, so only the token can be retired. */
function PendingDeviceDetail({
  enrollmentId,
  machine,
  onGone,
}: {
  readonly enrollmentId: string;
  readonly machine: MachineSummary;
  readonly onGone: () => void;
}) {
  const { hostClient } = useShell();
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
      onGone();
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
        {machine.refused ? null : (
          <p className="settings-footnote">
            It joins once its setup finishes there. You can rename it and choose what your agent can
            use after that.
          </p>
        )}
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

export { computerRemovalCopy as deviceRemovalCopy };

/** Open from the start where something was changed. A Reset never folds it under the person. */
function RulesFold({ open, children }: { readonly open: boolean; readonly children: ReactNode }) {
  const [initially] = useState(open);
  return (
    <details className="agent-options" open={initially}>
      <summary>Device rules for all agents</summary>
      {children}
    </details>
  );
}

function DeviceDetail({
  machine,
  onGone,
}: {
  readonly machine: MachineSummary;
  readonly onGone: () => void;
}) {
  const facts = useMainComputerFacts();
  const homeKind = facts.home;
  const { desktopBridge, desktopDeployment, hostClient, snapshot } = useShell();
  const navigate = useNavigate();
  const deploymentName = useDeploymentName();
  const device = useThisDevice();
  const hereId = useHereId();
  const here = hereId !== null && machine.id === hereId;
  const home = hostsDeployment(machine);
  const version = home && homeKind.kind === "server" ? null : computerVersionLine(machine);
  const phone = isPhoneMachine(machine);
  const platform = phonePlatform(machine);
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
  const leavesHere = here && !home && device !== null;
  const homeName = snapshot.machines.find(hostsDeployment)?.name ?? deploymentName;
  const location = useLocation();
  const [name, setName] = useState(machine.name);
  const composingName = useRef(false);
  const [renaming, setRenaming] = useState(false);
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<
    | { readonly kind: "remove" }
    | { readonly kind: "turn-off" }
    | { readonly kind: "disconnect"; readonly driver: PhoneScreenDriverSummary }
    | null
  >(null);
  const [removing, setRemoving] = useState(false);
  const [pluggingIn, setPluggingIn] = useState(false);
  const [settingUpAgain, setSettingUpAgain] = useState<{
    readonly target: ExistingIphoneTarget;
    readonly addingMac: boolean;
  } | null>(null);
  const removalTitleId = useId();
  useEffect(() => setName(machine.name), [machine.name]);

  const onThisMac = useIsHere()(machine.id);
  const otherMacNamesFor = (runnerId: string) =>
    attachedMacs
      .filter((driver) => driver.runnerId !== runnerId)
      .map((driver) => driver.runnerName);
  const removal = phone
    ? phoneRemovalWithProfiles(machine, snapshot.browserProfiles, deploymentName)
    : computerRemovalCopy({
        machine,
        thisDevice: leavesHere,
        profiles: snapshot.browserProfiles,
        environments: snapshot.environments,
      });
  const turnOff = phoneScreenTurnsOff(machine) ? phoneScreenTurnOffCopy(machine.name) : null;
  const confirmation =
    confirming?.kind === "disconnect"
      ? phoneScreenDisconnectCopy(
          machine.name,
          confirming.driver.runnerName,
          otherMacNamesFor(confirming.driver.runnerId),
        )
      : confirming?.kind === "turn-off"
        ? turnOff
        : confirming?.kind === "remove"
          ? removal
          : null;
  const main = home ? mainDeviceStatus(machine, facts) : null;
  const cloud = main && homeKind.kind === "cloud";
  const traffic = deviceTrafficNotice(machine, facts);
  const asleepDetail =
    traffic ??
    (cloud
      ? main.tone === "asleep"
        ? deviceWords("devices.asleep.wakes")
        : null
      : machine.refused
        ? null
        : deviceAsleepDetail(machine));
  const temporaryDetail = deviceTemporaryDetail(machine);
  // As its status line: a phone with the Opensteer app is as the phone is, whatever its screen.
  const statusTone =
    main?.tone ??
    (machine.refused
      ? "offline"
      : ((phoneHasApp(machine) ? null : screen?.tone) ??
        (asleepDetail !== null
          ? "waiting"
          : machine.status === "online"
            ? "online"
            : machine.status === "offline"
              ? "offline"
              : "waiting")));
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

  const openScreen = useOpenPhoneScreen(hostClient, machine, setError);

  /** Turns screen control off on a phone that keeps the Opensteer app. */
  async function turnOffScreen() {
    setRemoving(true);
    setError(null);
    try {
      await act(
        hostClient,
        {
          label: "turn off screen control",
          done: "turned off",
          happened: "screen control was turned off",
        },
        () =>
          hostClient.dispatch({
            deviceId: DeviceIdSchema.parse(machine.id),
            idempotencyKey: mutationIdempotencyKey(`phone-screen-detach:${machine.id}`),
            type: "phone.screen.detach",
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
    if (!next || next === machine.name || savingName) return;
    setSavingName(true);
    setNameError(null);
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
        setNameError("The rename didn’t finish.");
        return;
      }
      await hostClient.refresh();
      setRenaming(false);
    } catch (reason) {
      setNameError(failureWords(reason));
    } finally {
      setSavingName(false);
    }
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
      await hostClient.refresh().catch(() => undefined);
      onGone();
    } catch (reason) {
      setError(failureWords(reason));
      setConfirming(null);
    } finally {
      setRemoving(false);
    }
  }

  // A paired screen keeps its controls. A phone without one would only offer app setup.
  const showScreen = phone && (screenControlAttached(machine) || shouldOfferDeviceApps(snapshot));
  const screenSection = showScreen ? (
    <PhoneSection
      hostClient={hostClient}
      hostConnected={canRespondToRequests(snapshot)}
      machine={machine}
      onFixSetup={fixSetup}
      onOpenScreen={openScreen}
      onSetUp={
        // An iPhone's screen is set up from Opensteer on the Mac it plugs into.
        platform === "ios"
          ? hostClient.iphoneSetup && deploymentId.success
            ? () =>
                setSettingUpAgain({
                  target: { kind: "phone", deviceId: DeviceIdSchema.parse(machine.id) },
                  addingMac: false,
                })
            : null
          : platform === "android"
            ? () => setPluggingIn(true)
            : null
      }
      onUpdate={() => setPluggingIn(true)}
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
  ) : null;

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
                  onCompositionStart={() => {
                    composingName.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingName.current = false;
                  }}
                  onKeyDown={(event) => {
                    // Escape belongs to the IME or the name editor. Keep Settings open either way.
                    if (event.key === "Escape") event.stopPropagation();
                    if (
                      composingName.current ||
                      event.nativeEvent.isComposing ||
                      event.keyCode === 229
                    )
                      return;
                    if (event.key === "Enter") void saveName();
                    if (event.key === "Escape") {
                      if (savingName) return;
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
                  onClick={() => {
                    setNameError(null);
                    composingName.current = false;
                    setRenaming(true);
                  }}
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
                  className={
                    main
                      ? `status-dot status-dot--${toneDots[main.tone]}`
                      : `computer-status__dot computer-status__dot--${statusTone}`
                  }
                />
                {traffic && !home ? "Offline" : deviceStatusLine(machine)}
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
        {renaming ? <SettingsError message={nameError} /> : null}

        {onThisMac && machine.device?.platform === "macos" ? (
          <ThisMacAppsNote deviceId={DeviceIdSchema.parse(machine.id)} />
        ) : null}
        <RunAgentsHere machineId={machine.id} />
        <AccessEditor client={hostClient}>
          {(editor) => {
            const target = editor.view.devices.find((d) => d.deviceId === machine.id);
            return target ? (
              <>
                <Link className="settings-link" to="/settings/external-agents">
                  Agents{" "}
                  {target.agents.length
                    ? "· " + target.agents.map((agent) => agent.name).join(", ")
                    : null}
                </Link>
                <RulesFold key={machine.id} open={!!target.changed || target.access === "none"}>
                  <DeviceRules editor={editor} device={target} />
                </RulesFold>
              </>
            ) : null;
          }}
        </AccessEditor>
        {screenSection}
        {screenMac ? (
          <>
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
        {machine.capabilities?.some((c) => c.id === "browser-exit") ? (
          <DeviceExitSwitch client={hostClient} machine={machine} />
        ) : null}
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
            <HomeCloudComputerRow status={homeKind.personalComputer ? main?.status : undefined} />
            {snapshot.personalSettings ? (
              <section aria-labelledby="device-home-folder" className="settings-group">
                <h2 className="settings-group__title" id="device-home-folder">
                  Agent home folder
                </h2>
                <div className="card card__row">
                  <Icon name="folder" />
                  <span className="card__row-body">
                    <span className="card__row-title device-page__path">
                      {snapshot.personalSettings.agentHome.path}
                    </span>
                  </span>
                </div>
              </section>
            ) : null}
            <p className="settings-footnote">{homeKeptWords(homeKind.kind)}</p>
          </>
        ) : machine.revocable || leavesHere ? (
          <section aria-label="Remove" className="device-remove">
            {turnOff ? (
              <button
                className="btn"
                disabled={removing}
                onClick={() => setConfirming({ kind: "turn-off" })}
                type="button"
              >
                {turnOff.label}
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
                    : confirming.kind === "turn-off"
                      ? turnOffScreen()
                      : remove())
                }
                type="button"
              >
                {removing
                  ? confirming.kind === "disconnect"
                    ? "Disconnecting…"
                    : confirming.kind === "turn-off"
                      ? "Turning off…"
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
      {showScreen && settingUpAgain && hostClient.iphoneSetup && deploymentId.success ? (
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
      {showScreen && pluggingIn ? (
        <AndroidScreenSetup
          client={hostClient}
          deploymentName={deploymentName}
          desktopBridge={desktopBridge}
          homeName={homeName}
          onClose={() => setPluggingIn(false)}
          phone={machine}
        />
      ) : null}
    </div>
  );
}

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
      await act(hostClient, { label: "change power setting", done: "changed" }, () =>
        setKeepAwake(hostClient, machine.id, next),
      );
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
