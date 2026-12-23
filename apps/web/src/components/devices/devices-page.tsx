import { useAccessRead } from "../access/editor.js";
import { accessCopy, deviceAccessRows } from "@opensteer/client/access";
import { useUnreadableResources } from "@opensteer/client/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { OtherDevice } from "@opensteer/protocol";
import {
  deviceWords,
  devicesScreen,
  hostsDeployment,
  type DeviceScreenRow,
  type SignedInDeviceRow,
} from "@opensteer/client/computers";
import { otherDeviceLine } from "@opensteer/client/settings";
import { unwrapRpcResult } from "@opensteer/client/host";
import { act, failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { DeviceRowContents } from "./device-row-contents.js";
import { useHereId } from "../computers/here.js";
import { Icon, type IconName } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import {
  SectionHeader,
  SettingsError,
  SettingsSignOut,
  SettingsUnreadable,
} from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { useThreadPath } from "../start-task.js";
import { usePopUps } from "../pop-up.js";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import { AddDeviceDialog } from "./add-device-dialog.js";
import { DeviceDataSetup } from "./device-data-setup.js";
import {
  MainComputerCard,
  MainComputerHoldStatus,
  MainComputerMovedNotice,
  useMainComputerHold,
} from "./main-computer-card.js";
import { useHomeKind } from "./home-facts.js";
import { deviceRoute, otherDeviceRoute } from "./device-routes.js";
import { rememberSignedOutHere } from "../../account/signed-out-here.js";
import { useSignOutRequest } from "../places/place-account.js";

export const otherDeviceIcon: Record<OtherDevice["kind"], IconName> = {
  camera: "camera",
  light: "lightbulb",
  other: "plug",
  speaker: "speaker",
  tv: "tv",
};

const deviceKinds = ["machine"] as const;

export function DevicesSection() {
  const { desktopBridge, hostClient, snapshot } = useShell();
  // This browser window signs out the one way a browser does: the app's own sign-out.
  const requestSignOut = useSignOutRequest();
  const home = useHomeKind();
  const rules = hostClient.accessRulesAvailable?.();
  const access = useAccessRead(hostClient);
  const summaries = new Map(
    access.data
      ? deviceAccessRows(access.data).map((r) => [String(r.device.deviceId), r.summary])
      : [],
  );
  const hold = useMainComputerHold();
  const popUps = usePopUps();
  const hereId = useHereId();
  const [adding, setAdding] = useState(false);
  const [signingOut, setSigningOut] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The device whose sign-out did not happen: its confirmation says so, not the page behind it. */
  const [failedSignOut, setFailedSignOut] = useState<string | null>(null);
  // One read each for the page's life, read again when the machines change: a re-read keeps the
  // rows it showed, so a row's open confirmation (Sign out this device?) is never taken away.
  const sessions = useSettingsRead(
    () => hostClient.rpc["sessions.list"]({}).then(unwrapRpcResult),
    "devices-sessions",
  );
  const overview = useSettingsRead(
    () => hostClient.rpc["devices.overview.get"]({}).then(unwrapRpcResult),
    "devices-overview",
  );
  const reread = useRef({ revision: snapshot.machineRevision, sessions, overview });
  reread.current.sessions = sessions;
  reread.current.overview = overview;
  useEffect(() => {
    if (reread.current.revision === snapshot.machineRevision) return;
    reread.current.revision = snapshot.machineRevision;
    void reread.current.sessions.reload();
    void reread.current.overview.reload();
  }, [snapshot.machineRevision]);
  const homeName =
    snapshot.machines.find(hostsDeployment)?.name ??
    snapshot.identityConfig?.deployment.name ??
    "Opensteer";
  const view = devicesScreen({
    machines: snapshot.machines,
    sessions: sessions.data?.sessions ?? [],
    hereId,
    home,
    deploymentName: homeName,
    devicesAvailable: snapshot.devicesAvailable === true,
  });
  // A move replaces the main computer summary, but the device remains reachable.
  const mainRow = view.computers.find((row) => row.main);
  const computers = hold ? view.computers : view.computers.filter((row) => !row.main);
  const others = [...computers, ...view.phones].sort(
    (a, b) => Number(summaries.has(b.machine.id)) - Number(summaries.has(a.machine.id)),
  );
  const otherDevices = overview.data?.otherDevices ?? [];
  const machinesRead = useUnreadableResources(hostClient, deviceKinds);

  function signOut(row: SignedInDeviceRow) {
    if (signingOut) return;
    setSigningOut(row.session.id);
    setError(null);
    setFailedSignOut(null);
    void act(
      hostClient,
      { label: "sign out this device", done: "signed out", happened: "this device was signed out" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`session:${row.session.id}`),
          sessionId: row.session.id,
          type: "session.revoke",
        }),
    )
      .then(() => {
        // Only an app window's own session gets here: a browser window signs out through the
        // app's sign-out, which also ends its website sign-in.
        if (row.session.current) {
          rememberSignedOutHere();
          window.location.assign("/");
          return;
        }
        sessions.reload();
        popUps.done(`${row.label} is signed out.`);
      })
      .catch((reason: unknown) => {
        // Only an action that did not happen, or whose answer was lost, is said; a confirmed
        // sign-out is never called a failure.
        const words = failureWords(reason);
        if (!words) return;
        setFailedSignOut(row.session.id);
        setError(words);
      })
      .finally(() => setSigningOut(null));
  }

  return (
    <>
      <SectionHeader
        action={
          <span className="devices__add">
            <button className="btn btn--primary" onClick={() => setAdding(true)} type="button">
              <Icon name="plus" />
              {deviceWords("devices.add")}
            </button>
          </span>
        }
        lead={rules ? accessCopy.devicesNote : deviceWords("devices.intro")}
        title={view.title}
      />
      {/* With devices held they stay, with their controls, under the error. */}
      {machinesRead.unreadable && machinesRead.held ? (
        <SettingsUnreadable held label="your devices" onRetry={machinesRead.retry} />
      ) : null}
      {machinesRead.unreadable && !machinesRead.held ? (
        <SettingsUnreadable label="your devices" onRetry={machinesRead.retry} />
      ) : (
        <>
          <MainComputerMovedNotice home={home} />
          {hold ? <MainComputerHoldStatus hold={hold} /> : null}
          {access.issue ? (
            <SettingsUnreadable
              held={!!access.data}
              label={accessCopy.read}
              onRetry={access.refresh}
            />
          ) : null}
          {rules && !access.data && !access.issue ? (
            <LoadingRows label="Loading devices" rows={3} />
          ) : rules ? (
            <>
              {!hold ? (
                <section className="settings-group">
                  <ul className="card devices-list">
                    <li className="devices-list__item">
                      <MainComputerCard
                        row={mainRow}
                        home={home}
                        main={view.main}
                        summary={summaries.get(mainRow?.machine.id ?? view.main.machineId ?? "")}
                      />
                    </li>
                  </ul>
                </section>
              ) : null}
              {others.length ? (
                <section className="settings-group">
                  <h2 className="settings-group__title">Other devices</h2>
                  <ul className="card devices-list">
                    {others.map((row) => (
                      <DeviceListRow
                        key={row.machine.id}
                        row={row}
                        summary={summaries.get(row.machine.id) ?? accessCopy.missing}
                      />
                    ))}
                  </ul>
                </section>
              ) : null}
            </>
          ) : (
            <>
              {!hold || computers.length > 0 ? (
                <section aria-labelledby="devices-computers-title" className="settings-group">
                  <h2 className="settings-group__title" id="devices-computers-title">
                    {deviceWords("devices.section.computers")}
                  </h2>
                  <ul className="card devices-list">
                    {!hold ? (
                      <li className="devices-list__item">
                        <MainComputerCard row={mainRow} home={home} main={view.main} />
                      </li>
                    ) : null}
                    {computers.map((row) => (
                      <DeviceListRow key={row.machine.id} row={row} />
                    ))}
                  </ul>
                </section>
              ) : null}
              {view.phones.length > 0 ? (
                <section aria-labelledby="devices-phones-title" className="settings-group">
                  <h2 className="settings-group__title" id="devices-phones-title">
                    {deviceWords("devices.section.phones")}
                  </h2>
                  <ul className="card devices-list">
                    {view.phones.map((row) => (
                      <DeviceListRow key={row.machine.id} row={row} />
                    ))}
                  </ul>
                </section>
              ) : (
                <p className="settings-footnote">{deviceWords("devices.phones.empty")}</p>
              )}
            </>
          )}
        </>
      )}
      {sessions.data === null && !sessions.error ? (
        <LoadingRows label="Loading devices" rows={1} />
      ) : view.alsoSignedIn.length > 0 ? (
        <section aria-labelledby="devices-also-title" className="settings-group">
          <h2 className="settings-group__title" id="devices-also-title">
            {deviceWords("devices.section.alsoSignedIn")}
          </h2>
          <p className="settings-group__caption">{view.alsoSignedInCaption}</p>
          <ul className="card devices-list">
            {view.alsoSignedIn.map((row) => {
              const browserWindow = row.session.current && desktopBridge === null;
              const title = browserWindow ? "This browser window" : row.label;
              return (
                <li className="card__row devices-row devices-row--signed-in" key={row.session.id}>
                  <span aria-hidden className="devices-row__glyph">
                    <Icon name={row.session.form === "mobile" ? "phone" : "globe"} />
                  </span>
                  <span className="card__row-body">
                    <span className="card__row-title">{title}</span>
                    <span className="card__row-detail">
                      {browserWindow ? `${row.label} · Runs nothing itself` : row.status}
                    </span>
                  </span>
                  <span className="card__row-actions">
                    {browserWindow ? (
                      requestSignOut ? (
                        <button
                          aria-label={`Sign out ${title}`}
                          className="settings-link"
                          onClick={requestSignOut}
                          type="button"
                        >
                          Sign out
                        </button>
                      ) : null
                    ) : (
                      <SettingsSignOut
                        error={failedSignOut === row.session.id ? error : null}
                        label={`Sign out ${title}`}
                        onConfirm={() => signOut(row)}
                        pending={signingOut !== null}
                        warning={`${title} loses access. Your agents, files and tasks stay in Opensteer.`}
                      />
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      <SettingsError
        message={(failedSignOut === null ? error : null) ?? sessions.error ?? overview.error}
      />
      {otherDevices.length > 0 ? <OtherDevices devices={otherDevices} /> : null}
      {rules ? null : <DeviceDataSetup />}
      {adding ? <AddDeviceDialog homeName={homeName} onClose={() => setAdding(false)} /> : null}
    </>
  );
}

function DeviceListRow({
  row,
  summary,
}: {
  readonly row: DeviceScreenRow;
  readonly summary?: string | undefined;
}) {
  return (
    <li className="devices-list__item">
      <Link
        className={`card__row devices-row devices-row--machine${row.tone === "offline" ? " devices-row--away" : ""}${row.thisDevice ? " devices-row--here" : ""}`}
        data-device-id={row.machine.id}
        to={deviceRoute(row.machine.id)}
      >
        <DeviceRowContents row={row} summary={summary} />
      </Link>
    </li>
  );
}

function OtherDevices({ devices }: { readonly devices: readonly OtherDevice[] }) {
  const { snapshot } = useShell();
  const threadPath = useThreadPath();
  return (
    <section aria-labelledby="other-devices-title" className="settings-group">
      <h2 className="settings-group__title" id="other-devices-title">
        Other devices
      </h2>
      <ul className="card devices-list">
        {devices.map((device) => {
          const task = snapshot.threads.find((thread) => thread.id === device.setupThreadId);
          const line = otherDeviceLine(device, (task?.pendingRequests ?? 0) > 0);
          return (
            <li className="devices-list__item" key={device.pluginId}>
              <Link
                className="card__row devices-row"
                to={
                  line.opens.kind === "task"
                    ? threadPath(line.opens.threadId)
                    : otherDeviceRoute(line.opens.pluginId)
                }
              >
                <span aria-hidden className="devices-row__glyph">
                  <Icon name={otherDeviceIcon[device.kind]} />
                </span>
                <span className="card__row-body">
                  <span className="card__row-title">{device.name}</span>
                  <span className="card__row-detail">{line.detail}</span>
                </span>
                <span
                  aria-hidden
                  className={`status-dot status-dot--${line.tone === "attention" ? "warn" : line.tone}`}
                />
                <Icon className="devices-row__chevron" name="chevron-right" />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
