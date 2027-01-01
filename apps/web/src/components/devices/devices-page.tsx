import { DeviceList } from "../access/device-list.js";
import { useConnectedAgentRoster, useUnreadableResources } from "@opensteer/client/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  besideSwitch,
  cloudWords,
  mainComputerStayedLine,
  deviceWords,
  devicesScreen,
  hostsDeployment,
  mainComputerPaused,
  shouldOfferDeviceApps,
  type SignedInDeviceRow,
} from "@opensteer/client/computers";
import { agentBrowserOptions, removeHostSession, unwrapRpcResult } from "@opensteer/client/host";
import { act, failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { useHereId } from "../computers/here.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import {
  SectionHeader,
  SettingsError,
  SettingsSignOut,
  SettingsUnreadable,
} from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { usePopUps } from "../pop-up.js";
import { AddButton } from "../add-button.js";
import { AddDeviceDialog } from "./add-device-dialog.js";
import {
  MainComputerCard,
  MainComputerPausedStatus,
  MainComputerSwitchRow,
} from "./main-computer-card.js";
import { useMainComputerFacts } from "./home-facts.js";
import { KeptServices } from "./kept-services.js";
import { rememberSignedOutHere } from "../../account/signed-out-here.js";
import { unsentSignOutLines } from "@opensteer/client/host";
import {
  clearLocalDraftsAndSetup,
  useSignOutRequest,
  useUnsentCounts,
} from "../places/place-account.js";

const deviceKinds = ["machine"] as const;

export function DevicesSection() {
  const { desktopBridge, hostClient, snapshot } = useShell();
  // This browser window signs out the one way a browser does: the app's own sign-out.
  const requestSignOut = useSignOutRequest();
  const unsent = useUnsentCounts(hostClient);
  const unsentLine = unsentSignOutLines("in this app", unsent.messages, unsent.drafts, unsent).join(
    " ",
  );
  const facts = useMainComputerFacts();
  const offerApps = shouldOfferDeviceApps(snapshot);
  const deviceGuidance =
    desktopBridge === null
      ? "You can use your Cloud Computer in this browser. You can’t add devices here right now."
      : cloudWords("cloud.web.guest");
  const paused = mainComputerPaused(snapshot.mainComputer);
  const popUps = usePopUps();
  const hereId = useHereId();
  const [adding, setAdding] = useState(false);
  if (adding && !offerApps) setAdding(false);
  const [signingOut, setSigningOut] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The device whose sign-out did not happen: its confirmation says so, not the page behind it. */
  const [failedSignOut, setFailedSignOut] = useState<string | null>(null);
  // One read for the page's life, read again when the machines change: a re-read keeps the rows it
  // showed, so a row's open confirmation (Sign out this device?) is never taken away.
  const sessions = useSettingsRead(
    () => hostClient.rpc["sessions.list"]({}).then(unwrapRpcResult),
    "devices-sessions",
  );
  const reread = useRef({ revision: snapshot.machineRevision, sessions });
  reread.current.sessions = sessions;
  useEffect(() => {
    if (reread.current.revision === snapshot.machineRevision) return;
    reread.current.revision = snapshot.machineRevision;
    void reread.current.sessions.reload();
  }, [snapshot.machineRevision]);
  const homeName =
    snapshot.machines.find(hostsDeployment)?.name ??
    snapshot.identityConfig?.deployment.name ??
    "Opensteer";
  const view = devicesScreen({
    machines: snapshot.machines,
    sessions: sessions.data?.sessions ?? [],
    hereId,
    ...facts,
    deploymentName: homeName,
  });
  const roster = useConnectedAgentRoster(hostClient);
  const browser = agentBrowserOptions(snapshot);
  const machines = paused
    ? snapshot.machines
    : besideSwitch(snapshot.mainComputer, snapshot.machines, (m) => m.name);
  const stayed =
    !paused && view.main.machineId && !snapshot.mainComputer?.waitingCloudComputer
      ? mainComputerStayedLine(snapshot.mainComputer, view.main.name)
      : null;
  // The Home's name can come before its devices. Its row opens nothing until they are read, and a
  // press begun on it then would be lost when they come.
  const waiting = view.main.machineId === null && !snapshot.loadedResources.includes("machine");
  const machinesRead = useUnreadableResources(hostClient, deviceKinds);

  function signOut(row: SignedInDeviceRow) {
    if (signingOut) return;
    setSigningOut(row.session.id);
    setError(null);
    setFailedSignOut(null);
    void act(
      hostClient,
      { label: "sign out this device", done: "signed out", happened: "this device was signed out" },
      () => removeHostSession(hostClient, row.session.id),
    )
      .then(async () => {
        // A desktop signed in by address can have no account dialog.
        if (row.session.current) {
          rememberSignedOutHere();
          await clearLocalDraftsAndSetup(unsent.review);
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
        lead={offerApps === false ? deviceGuidance : null}
        action={
          !offerApps ? null : (
            <span className="devices__add">
              <AddButton
                className="btn btn--primary"
                // A Home that takes no computer may still take a phone, and the dialog says which.
                kind="phones"
                onClick={() => setAdding(true)}
              >
                <Icon name="plus" />
                Add
              </AddButton>
            </span>
          )
        }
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
          {paused ? <MainComputerPausedStatus paused={paused} /> : null}
          {waiting ? <LoadingRows label="Loading devices" rows={1} /> : null}
          {!waiting && (
            <DeviceList
              client={hostClient}
              browser={browser}
              roster={roster}
              machines={machines}
              cloud={facts.home.kind === "cloud"}
              main={view.main}
            />
          )}
          {view.computers.map(({ machine, title, trafficNotice }) =>
            trafficNotice ? (
              <p className="settings-footnote" role="status" key={machine.id}>
                {title} · {trafficNotice}
              </p>
            ) : null,
          )}
          {stayed ? (
            <p className="settings-footnote" role="status">
              {stayed}
            </p>
          ) : null}
          {!paused && !waiting && (
            <ul className="devices-list devices-extra">
              {!view.main.machineId && (
                <li>
                  <MainComputerCard row={undefined} main={view.main} />
                </li>
              )}
              <MainComputerSwitchRow />
            </ul>
          )}
          <Link className="settings-link connected-agent__back" to="/settings/sign-ins/browsers">
            Manage browsers
          </Link>
        </>
      )}
      <KeptServices />
      {sessions.data === null && !sessions.error ? (
        <LoadingRows label="Loading devices" rows={1} />
      ) : view.alsoSignedIn.length > 0 ? (
        <details className="agent-options">
          <summary>{deviceWords("devices.section.alsoSignedIn")}</summary>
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
                    {browserWindow || (row.session.current && requestSignOut) ? (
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
                        warning={`${title} loses access. Your agents, files and tasks stay in Opensteer.${row.session.current && unsentLine ? ` ${unsentLine}` : ""}`}
                      />
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
      <SettingsError message={(failedSignOut === null ? error : null) ?? sessions.error} />
      {adding && offerApps ? (
        <AddDeviceDialog homeName={homeName} onClose={() => setAdding(false)} />
      ) : null}
    </>
  );
}
