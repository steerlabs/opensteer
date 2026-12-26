import {
  computerGlyph,
  hostsDeployment,
  mainComputerChangeCommand,
  mainComputerChangeConsequences,
  mainComputerChoiceName,
  mainComputerChoices,
  mainComputerNotice,
  mainComputerStayedLine,
  mainComputerStopCommand,
  mainComputerSwitch,
  mainComputerWords,
  type DeviceScreenRow,
  type HomeKindFact,
  type MainComputerChoice,
  type MainComputerPausedView,
  type MainComputerView,
} from "@opensteer/client/computers";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import { useCloudComputer, useFollowingWork } from "@opensteer/client/react";
import { useEffect, useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useShell } from "../app-shell.js";
import { computerIcon } from "../computers/device-art.js";
import { DeviceRowContents } from "./device-row-contents.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { OptionRow } from "../option-row.js";
import { cloudComputerPath, useCloudComputerAccount } from "../settings/sections/cloud-computer.js";
import { act, failureWords } from "../use-action.js";
import { deviceRoute } from "./device-routes.js";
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
  home,
  main,
}: {
  readonly row: DeviceScreenRow | undefined;
  readonly home: HomeKindFact;
  readonly main: MainComputerView;
}) {
  const { snapshot } = useShell();
  const [changing, setChanging] = useState(false);
  // Only a main computer the Opensteer account manages can be changed: the Home says so by
  // publishing its status.
  const status = snapshot.mainComputer;
  const changeable = status?.state === "ok" && status.change === null;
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
        {changeable ? (
          <button
            className="btn btn--small devices-main__change"
            onClick={() => setChanging(true)}
            type="button"
          >
            {mainComputerWords("change")}
          </button>
        ) : null}
      </div>
      {stayed ? (
        <p className="settings-footnote" role="status">
          {stayed}
        </p>
      ) : null}
      {changing ? (
        <ChangeMainComputerDialog
          from={main.name}
          mainMachineId={main.machineId}
          onCloudComputer={home.kind === "cloud"}
          onClose={() => setChanging(false)}
        />
      ) : null}
    </section>
  );
}

/** Under the main computer: the one Opensteer can switch to, or is switching to. */
export function MainComputerSwitchRow() {
  const { hostClient, snapshot } = useShell();
  const computer = useMainComputerName();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const view = mainComputerSwitch(snapshot.mainComputer, computer);
  if (!view) return null;
  const { cloud, line, name, now, stops, target } = view;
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
          <InlineFailure>{error}</InlineFailure>
        </span>
        <span className="card__row-actions">
          {stops ? (
            <button
              aria-label={mainComputerWords("switch.stopHere", { computer })}
              className={target ? "btn btn--small btn--ghost" : "btn btn--small"}
              disabled={pending}
              onClick={() =>
                press(
                  { label: "stop", done: "stopped", happened: "it stopped" },
                  mainComputerStopCommand(stops),
                )
              }
              type="button"
            >
              {mainComputerWords("switch.stop")}
            </button>
          ) : null}
          {target ? (
            <button
              className="btn btn--small"
              disabled={pending}
              onClick={() =>
                press(
                  { label: "switch", done: "switched", happened: "Opensteer started switching" },
                  mainComputerChangeCommand(target),
                )
              }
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
  const { snapshot } = useShell();
  const notice = mainComputerNotice(snapshot);
  const resume = useResumeRestore(notice?.restoreId);
  return notice ? (
    <ComposerNotice
      about="computer"
      action={resume ? { label: "Resume", run: resume.run } : null}
      detail={resume?.error ?? notice.detail}
      icon={
        snapshot.mainComputer?.state === "waiting-to-confirm" ? (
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

/**
 * Change main computer: where Opensteer can live, what moving it does, and Move Opensteer, which
 * starts the move on the Home.
 */
export function ChangeMainComputerDialog({
  from,
  mainMachineId,
  onClose,
  onCloudComputer,
}: {
  readonly from: string;
  readonly mainMachineId: string | null;
  readonly onClose: () => void;
  readonly onCloudComputer: boolean;
}) {
  const { hostClient, snapshot } = useShell();
  const cloud = useCloudComputer(useCloudComputerAccount());
  const work = useFollowingWork(hostClient);
  const navigate = useNavigate();
  const titleId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices = mainComputerChoices({
    devices: work?.devices,
    machines: snapshot.machines,
    mainMachineId,
    onCloudComputer,
    cloudComputers: cloud.views?.computers ?? null,
    deploymentId: snapshot.deploymentId,
    waitingCloudComputerId: snapshot.mainComputer?.waitingCloudComputer?.computerId ?? null,
  });
  const choice = choices.find((candidate) => candidate.key === chosen && candidate.available);
  // A Mac that falls asleep while chosen can't be moved to any more.
  useEffect(() => {
    if (chosen !== null && !choice) setChosen(null);
  }, [chosen, choice]);
  const move = (target: MainComputerChoice) => {
    if (pending || !target.target) return;
    const sent = target.target;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "move Opensteer", done: "moved", happened: "Opensteer started moving" },
      () => hostClient.dispatch(mainComputerChangeCommand(sent)),
    )
      .then(() => onClose())
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  const hasMacs = choices.some((candidate) => candidate.kind === "mac");
  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={!choice || pending}
            onClick={() => choice && move(choice)}
            type="button"
          >
            {pending ? mainComputerWords("change.moving") : mainComputerWords("change.move")}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={() => {
        if (!pending) onClose();
      }}
      title={<span id={titleId}>{mainComputerWords("change.title")}</span>}
    >
      <div className="main-change">
        <p className="main-change__lead">{mainComputerWords("change.lead")}</p>
        <div className="main-change__choices" role="radiogroup" aria-labelledby={titleId}>
          {choices.map((candidate) => {
            const leading = (
              <span className="option-row__glyph option-row__glyph--outline">
                <Icon
                  name={
                    candidate.machine
                      ? computerIcon(computerGlyph(candidate.machine))
                      : ("cloud" as const)
                  }
                />
              </span>
            );
            if (candidate.kind === "get-cloud-computer")
              return (
                <OptionRow
                  as="button"
                  detail={candidate.detail}
                  framed
                  key={candidate.key}
                  leading={leading}
                  onClick={() => {
                    onClose();
                    void navigate(cloudComputerPath);
                  }}
                  title={candidate.title}
                  trailing={<Icon name="chevron-right" />}
                />
              );
            if (!candidate.available)
              return (
                <OptionRow
                  as="static"
                  detail={candidate.detail}
                  framed
                  key={candidate.key}
                  leading={leading}
                  title={candidate.title}
                />
              );
            return (
              <OptionRow
                as="radio"
                checked={chosen === candidate.key}
                detail={candidate.detail}
                disabled={pending}
                framed
                key={candidate.key}
                leading={leading}
                name="main-computer"
                onSelect={() => setChosen(candidate.key)}
                title={candidate.title}
                value={candidate.key}
              />
            );
          })}
        </div>
        {!hasMacs ? (
          <p className="settings-footnote">{mainComputerWords("change.noMacs")}</p>
        ) : null}
        {choice ? (
          <section aria-labelledby={`${titleId}-happens`} className="main-change__happens">
            <h3 className="main-change__happens-title" id={`${titleId}-happens`}>
              {mainComputerWords("change.whatHappens")}
            </h3>
            <ul>
              {mainComputerChangeConsequences({
                from,
                fromCloudComputer: onCloudComputer,
                to: mainComputerChoiceName(choice),
                work,
              }).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </section>
        ) : null}
        {error ? <InlineFailure>{error}</InlineFailure> : null}
      </div>
    </Dialog>
  );
}
