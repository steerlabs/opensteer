import {
  currentCloudComputer,
  hostsDeployment,
  mainComputerChangeCommand,
  mainComputerNotice,
  mainComputerStayedLine,
  mainComputerStopCommand,
  mainComputerStopLabel,
  mainComputerSwitch,
  mainComputerWords,
  runAgentsHere,
  type DeviceScreenRow,
  type MainComputerPausedView,
  type MainComputerView,
} from "@opensteer/client/computers";
import {
  canRespondToRequests,
  mutationIdempotencyKey,
  signInsAfterSwitch,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useCloudComputer, useHostSelector, useMinuteClock } from "@opensteer/client/react";
import { useCallback, useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useShell } from "../app-shell.js";
import { DeviceRowContents } from "./device-row-contents.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { useSwitchHere } from "../places/switch-here.js";
import { SettingsGroup, SettingsRow } from "../settings/primitives.js";
import { useCloudComputerAccount } from "../settings/sections/cloud-computer.js";
import { act, failureWords } from "../use-action.js";
import { deviceRoute, devicesRoute } from "./device-routes.js";
import { InlineFailure } from "../notice.js";
import { ComposerNotice } from "../composer-notices.js";

/** The own name of the computer the agents run on, as its row under Computers says it. */
export function useMainComputerName(): string {
  const { snapshot } = useShell();
  return (
    snapshot.machines.find(hostsDeployment)?.name ??
    snapshot.identityConfig?.deployment.name ??
    "the computer your agents run on"
  );
}

/** One main computer row, even when the host has no corresponding device yet. */
export function MainComputerCard({
  row,
  main,
}: {
  readonly row: DeviceScreenRow | undefined;
  readonly main: MainComputerView;
}) {
  const { snapshot } = useShell();
  const status = snapshot.mainComputer;
  // A Cloud Computer that waits says it on its own row.
  const stayed = status?.waitingCloudComputer ? null : mainComputerStayedLine(status, main.name);
  const body = <DeviceRowContents row={row} main={main} />;
  return (
    <section aria-labelledby="devices-main-lead devices-main-title" className="devices-main">
      <div className="devices-main__inner card__row devices-row">
        {main.machineId ? (
          <Link className="devices-main__open" to={deviceRoute(main.machineId)}>
            {body}
          </Link>
        ) : (
          <div className="devices-main__open">{body}</div>
        )}
      </div>
      {stayed ? (
        <p className="settings-footnote" role="status">
          {stayed}
        </p>
      ) : null}
    </section>
  );
}

const switchWords = {
  label: "switch",
  done: "switched",
  happened: "Opensteer started switching",
};

/** Under the main computer: the one Opensteer can switch to, or is switching to. */
export function MainComputerSwitchRow() {
  const { deploymentAccess, desktopBridge, hostClient, snapshot } = useShell();
  const computer = useMainComputerName();
  // On the computer it switches to: what that one waits for, with the button that helps.
  const here = useSwitchHere(desktopBridge, deploymentAccess);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIns = useSignInsAfterSwitch(null);
  const views = useCloudComputer(useCloudComputerAccount()).views;
  const view = mainComputerSwitch(snapshot.mainComputer, computer, signIns, {
    deploymentId: snapshot.deploymentId,
    computers: views?.computers,
    machines: snapshot.machines,
  });
  if (!view) return null;
  const { cloud, name, now, stops, target } = view;
  const line = here?.line ?? view.line;
  const press = (
    words: { readonly label: string; readonly done: string; readonly happened: string },
    command: Parameters<typeof hostClient.dispatch>[0],
  ) => {
    setPending(true);
    setError(null);
    void act(hostClient, words, () => hostClient.dispatch(command))
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  return (
    <li className="devices-list__item">
      <div className="card__row devices-row">
        <span aria-hidden className="devices-row__glyph">
          <Icon name={cloud ? "cloud" : "laptop"} />
        </span>
        <span className="card__row-body">
          <span className="card__row-title devices-row__name">{name}</span>
          {line ? (
            <span className="card__row-detail devices-row__status" role="status">
              {now ? <span aria-hidden className="spinner spinner--tiny" /> : null}
              {line}
            </span>
          ) : null}
          <InlineFailure>{error ?? here?.error}</InlineFailure>
        </span>
        <span className="card__row-actions">
          {stops ? (
            <button
              aria-label={mainComputerWords("switch.stopHere", {
                computer,
                stop: mainComputerStopLabel(stops),
              })}
              className={target || here?.action ? "btn btn--small btn--ghost" : "btn btn--small"}
              disabled={pending}
              onClick={() =>
                press(
                  { label: "stop", done: "stopped", happened: "it stopped" },
                  mainComputerStopCommand(stops),
                )
              }
              type="button"
            >
              {mainComputerStopLabel(stops)}
            </button>
          ) : null}
          {here?.action ? (
            <button
              className="btn btn--small"
              disabled={here.action.disabled}
              onClick={here.action.run}
              type="button"
            >
              {here.action.label}
            </button>
          ) : null}
          {view.blocked && view.line && !here?.action ? (
            <button className="btn btn--small" disabled title={view.line} type="button">
              {mainComputerWords("switch.action")}
            </button>
          ) : null}
          {target ? (
            <button
              className="btn btn--small"
              disabled={pending}
              onClick={() => press(switchWords, mainComputerChangeCommand(target))}
              type="button"
            >
              {mainComputerWords("switch.action")}
            </button>
          ) : null}
        </span>
      </div>
    </li>
  );
}

/** Resuming a Home restored from a backup, which stays paused until its owner says so. */
function useResumeRestore(restoreId: string | undefined) {
  const { hostClient } = useShell();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (restoreId === undefined) return null;
  const run = () => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "resume Opensteer", done: "resumed", happened: "Opensteer resumed" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey("main-computer-restore-resume"),
          restoreId,
          type: "mainComputer.restore.resume",
        }),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  return { error, pending, run };
}

/** Opensteer paused, where the main computer's card was. */
export function MainComputerPausedStatus({ paused }: { readonly paused: MainComputerPausedView }) {
  const resume = useResumeRestore(paused.restoreId);
  return (
    <div className="main-hold" role="status">
      <span aria-hidden className="main-hold__glyph">
        <Icon name="pause" />
      </span>
      <span className="main-hold__text">
        <span className="main-hold__title">{paused.title}</span>
        <span className="main-hold__detail">{paused.detail}</span>
        <InlineFailure>{resume?.error}</InlineFailure>
      </span>
      {resume ? (
        <button
          className="btn main-hold__stop"
          disabled={resume.pending}
          onClick={resume.run}
          type="button"
        >
          Resume
        </button>
      ) : null}
    </div>
  );
}

/** Above a message box while agents can't work, and for no other time. */
export function MainComputerHeldNotice() {
  const { deploymentAccess, desktopBridge, snapshot } = useShell();
  const live = canRespondToRequests(snapshot);
  const timing =
    live &&
    snapshot.mainComputer?.state === "moving" &&
    snapshot.mainComputer.change?.step !== "stopping" &&
    snapshot.mainComputer.pausedForMs !== undefined &&
    snapshot.mainComputerPauseStart !== undefined;
  const tick = useMinuteClock(timing);
  void tick;
  const notice = mainComputerNotice(snapshot, performance.now());
  const resume = useResumeRestore(notice?.restoreId);
  const here = useSwitchHere(desktopBridge, deploymentAccess);
  // Only the person can end what the switch waits for, so it comes first and can't be closed.
  if (here)
    return (
      <ComposerNotice
        about="computer"
        action={here.action}
        detail={here.error}
        icon="laptop"
        title={here.line}
        tone="waiting"
      />
    );
  return notice ? (
    <ComposerNotice
      about="computer"
      action={resume ? { label: "Resume", run: resume.run } : null}
      detail={resume?.error ?? notice.detail}
      icon={
        snapshot.mainComputer?.state === "waiting-to-confirm" ||
        (snapshot.mainComputer?.state === "moving" && !live) ? (
          "pause"
        ) : (
          <span className="spinner" />
        )
      }
      title={notice.title}
      tone="waiting"
    />
  ) : null;
}

/** The shell's own snapshot leaves the task list out, and what tasks use is the question here. */
function useSignInsAfterSwitch(machineId: string | null): string | null {
  const { hostClient } = useShell();
  const read = useCallback(
    (snapshot: HostSnapshot) => signInsAfterSwitch(snapshot, machineId),
    [machineId],
  );
  return useHostSelector(hostClient, read);
}

/** On another computer's own page: the agents can run there, with a question only when leaving the cloud. */
export function RunAgentsHere({ machineId }: { readonly machineId: string }) {
  const { hostClient, snapshot } = useShell();
  const navigate = useNavigate();
  const titleId = useId();
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cloud = useCloudComputer(useCloudComputerAccount()).views;
  const leaves = cloud && currentCloudComputer(cloud.computers);
  const view = runAgentsHere(snapshot, machineId, leaves);
  const signIns = useSignInsAfterSwitch(machineId);
  if (!view) return null;
  const { line, question, target } = view;
  const detail = line ?? signIns;
  const start = () => {
    setPending(true);
    setError(null);
    void act(hostClient, switchWords, () => hostClient.dispatch(mainComputerChangeCommand(target)))
      // Its row in Devices goes on from here.
      .then(() => navigate(devicesRoute))
      .catch((reason: unknown) => {
        setAsking(false);
        setError(failureWords(reason));
        setPending(false);
      });
  };
  return (
    <>
      <SettingsGroup heading={null} headingId="device-run-agents-here">
        <SettingsRow
          action={
            line ? null : (
              <button
                className="btn btn--small"
                disabled={pending}
                onClick={() => (question ? setAsking(true) : start())}
                type="button"
              >
                {mainComputerWords("switch.action")}
              </button>
            )
          }
          detail={error ? <InlineFailure>{error}</InlineFailure> : detail}
          title={mainComputerWords("switch.here")}
        />
      </SettingsGroup>
      {asking && question ? (
        <Dialog
          footer={
            <>
              <button
                className="btn btn--ghost"
                disabled={pending}
                onClick={() => setAsking(false)}
                type="button"
              >
                Cancel
              </button>
              <button className="btn btn--primary" disabled={pending} onClick={start} type="button">
                {mainComputerWords("switch.action")}
              </button>
            </>
          }
          labelledBy={titleId}
          onClose={() => {
            if (!pending) setAsking(false);
          }}
          title={<span id={titleId}>{question.title}</span>}
        >
          <p>{question.detail}</p>
          {signIns ? <p>{signIns}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}
