import {
  cloudComputerStarting,
  computerGlyph,
  hostsDeployment,
  mainComputerChangeCommand,
  mainComputerChangeConsequences,
  mainComputerChoiceName,
  mainComputerChoices,
  mainComputerHold,
  mainComputerMovedLine,
  mainComputerStayedLine,
  mainComputerWords,
  waitingCloudComputer,
  type DeviceScreenRow,
  type HomeKindFact,
  type MainComputerChoice,
  type MainComputerHoldView,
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
import { InlineFailure, Notice } from "../notice.js";
import { feedbackActions } from "@opensteer/client/feedback";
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

/** Opensteer moving or paused, from the Home's own word; null while it runs as usual. */
export function useMainComputerHold(): MainComputerHoldView | null {
  const { snapshot } = useShell();
  return mainComputerHold(snapshot.mainComputer);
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
  const changeable = snapshot.mainComputer !== undefined;
  const stayed = mainComputerStayedLine(snapshot.mainComputer);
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
      <CloudComputerReadyStatus />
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

/** Stopping a move that can still be stopped, after the person says so in a dialog. */
function useStopMove() {
  const { hostClient } = useShell();
  const name = useMainComputerName();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const stop = () => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "stop moving Opensteer", done: "stopped", happened: "the move stopped" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey("main-computer-change-cancel"),
          type: "mainComputer.change.cancel",
        }),
    )
      .then(() => setConfirming(false))
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  return {
    ask: () => setConfirming(true),
    dialog: confirming ? (
      <Dialog
        labelledBy={titleId}
        narrow
        onClose={() => {
          if (!pending) setConfirming(false);
        }}
        title={<span id={titleId}>{mainComputerWords("move.stopTitle")}</span>}
        footer={
          <>
            <button
              className="btn btn--ghost"
              disabled={pending}
              onClick={() => setConfirming(false)}
              type="button"
            >
              Cancel
            </button>
            <button className="btn btn--danger" disabled={pending} onClick={stop} type="button">
              {pending ? mainComputerWords("move.stopping") : mainComputerWords("move.stop")}
            </button>
          </>
        }
      >
        <p>{mainComputerWords("move.stopDetail", { name })}</p>
        <InlineFailure>{error}</InlineFailure>
      </Dialog>
    ) : null,
  };
}

/** Resuming a Home restored from a backup, which stays paused until its owner says so. */
function useResumeRestore(hold: MainComputerHoldView | null) {
  const { hostClient } = useShell();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const restoreId = hold?.kind === "paused" ? hold.restoreId : undefined;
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

/** Moving or paused, where the main computer's card was: the honest step, and Stop while it can. */
export function MainComputerHoldStatus({ hold }: { readonly hold: MainComputerHoldView }) {
  const stopMove = useStopMove();
  const resume = useResumeRestore(hold);
  const moving = hold.kind === "moving";
  return (
    <div className="main-hold" data-hold={hold.kind} role="status">
      <span aria-hidden className="main-hold__glyph">
        {moving ? <span className="spinner" /> : <Icon name="pause" />}
      </span>
      <span className="main-hold__text">
        <span className="main-hold__title">{hold.title}</span>
        <span className="main-hold__detail">{moving ? hold.step : hold.detail}</span>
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
      {moving && hold.canStop ? (
        <button className="btn main-hold__stop" onClick={stopMove.ask} type="button">
          {mainComputerWords("move.stop")}
        </button>
      ) : null}
      {stopMove.dialog}
    </div>
  );
}

/**
 * Above a message box while Opensteer moves or is paused: what is sent waits, and says so. Else,
 * until the person answered, that their Cloud Computer is ready.
 */
export function MainComputerHeldNotice() {
  const { snapshot } = useShell();
  const hold = useMainComputerHold();
  if (hold?.held) return <HeldNotice hold={hold} />;
  if (cloudComputerStarting(snapshot))
    return (
      <ComposerNotice
        about="computer"
        detail={mainComputerWords("starting.detail")}
        icon={<span className="spinner" />}
        title={mainComputerWords("starting.title")}
        tone="waiting"
      />
    );
  return <CloudComputerReadyNotice />;
}

function HeldNotice({ hold }: { readonly hold: MainComputerHoldView }) {
  const stopMove = useStopMove();
  const resume = useResumeRestore(hold);
  const moving = hold.kind === "moving";
  return (
    <>
      <ComposerNotice
        about="computer"
        action={
          moving && hold.canStop
            ? { label: mainComputerWords("move.stop"), run: stopMove.ask }
            : resume
              ? { label: "Resume", run: resume.run }
              : null
        }
        detail={
          moving
            ? `${hold.step} · ${mainComputerWords("move.heldDetail")}`
            : (resume?.error ?? hold.detail)
        }
        icon={moving ? <span className="spinner" /> : "pause"}
        title={hold.title}
        tone="waiting"
      />
      {stopMove.dialog}
    </>
  );
}

/** Until the person answers it. Closing it is "Not now", kept by the Home for every app. */
function CloudComputerReadyNotice() {
  const { snapshot } = useShell();
  const notNow = useNotNow();
  const [open, setOpen] = useState(false);
  const waiting = waitingCloudComputer(snapshot.mainComputer);
  if (!waiting) return null;
  return (
    <>
      {waiting.notNow ? null : (
        <ComposerNotice
          about="computer"
          action={{ label: mainComputerWords("ready.move"), run: () => setOpen(true) }}
          detail={mainComputerWords("ready.detail")}
          icon="cloud"
          onClose={() => void notNow(waiting.computerId).catch(() => undefined)}
          title={mainComputerWords("ready.title")}
        />
      )}
      {open ? (
        <MoveToCloudComputerDialog computerId={waiting.computerId} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

/** On Devices for as long as the Cloud Computer waits, whatever they answered. */
function CloudComputerReadyStatus() {
  const { snapshot } = useShell();
  const waiting = waitingCloudComputer(snapshot.mainComputer);
  return waiting ? (
    <div className="main-hold" role="status">
      <span aria-hidden className="main-hold__glyph">
        <Icon name="cloud" />
      </span>
      <span className="main-hold__text">
        <span className="main-hold__title">{mainComputerWords("ready.title")}</span>
        <span className="main-hold__detail">{mainComputerWords("ready.detail")}</span>
      </span>
      <MoveToCloudComputer className="btn main-hold__stop" computerId={waiting.computerId} />
    </div>
  ) : null;
}

/** "Not now" to the Cloud Computer that is ready, kept by the Home for every app. */
function useNotNow() {
  const { hostClient } = useShell();
  return (computerId: string) =>
    act(hostClient, { label: "put this off", done: "put off" }, () =>
      hostClient.dispatch({
        idempotencyKey: mutationIdempotencyKey("main-computer-not-now"),
        computerId,
        type: "mainComputer.change.notNow",
      }),
    );
}

/** Opens the change of the main computer with the waiting Cloud Computer chosen. */
export function MoveToCloudComputer({
  className,
  computerId,
}: {
  readonly className: string;
  readonly computerId: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={className} onClick={() => setOpen(true)} type="button">
        {mainComputerWords("ready.move")}
      </button>
      {open ? (
        <MoveToCloudComputerDialog computerId={computerId} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function MoveToCloudComputerDialog({
  computerId,
  onClose,
}: {
  readonly computerId: string;
  readonly onClose: () => void;
}) {
  const { snapshot } = useShell();
  return (
    <ChangeMainComputerDialog
      cloudComputerId={computerId}
      from={useMainComputerName()}
      mainMachineId={snapshot.machines.find(hostsDeployment)?.id ?? null}
      onCloudComputer={false}
      onClose={onClose}
    />
  );
}

/**
 * Change main computer: where Opensteer can live, what moving it does, and Move Opensteer, which
 * starts the move on the Home.
 */
export function ChangeMainComputerDialog({
  cloudComputerId,
  from,
  mainMachineId,
  onClose,
  onCloudComputer,
}: {
  /** The waiting Cloud Computer it is opened for: chosen at once, and it asks for an answer. */
  readonly cloudComputerId?: string;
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
  const notNow = useNotNow();
  const [chosen, setChosen] = useState<string | null>(cloudComputerId ?? null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices = mainComputerChoices({
    devices: work?.devices,
    machines: snapshot.machines,
    mainMachineId,
    onCloudComputer,
    cloudComputers: cloud.views?.computers ?? null,
    deploymentId: snapshot.deploymentId,
    waitingCloudComputerId: waitingCloudComputer(snapshot.mainComputer)?.computerId ?? null,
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
          <button
            className="btn btn--ghost"
            disabled={pending}
            onClick={() => {
              if (cloudComputerId) void notNow(cloudComputerId).catch(() => undefined);
              onClose();
            }}
            type="button"
          >
            {cloudComputerId ? mainComputerWords("ready.later") : "Cancel"}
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

const movedSeenKey = "opensteer.main-computer-moved.v1";

/**
 * Said once on the Mac Opensteer moved away from: where it runs now, and that this Mac is a
 * device. Gone for good once closed.
 */
export function MainComputerMovedNotice({ home }: { readonly home: HomeKindFact }) {
  const { snapshot } = useShell();
  const line = home.kind === "this-mac" ? mainComputerMovedLine(snapshot.mainComputer) : null;
  const key = `${movedSeenKey}:${snapshot.deploymentId ?? ""}`;
  const [seen, setSeen] = useState(() => {
    try {
      return window.localStorage.getItem(key) === "seen";
    } catch {
      return false;
    }
  });
  if (!line || seen) return null;
  const dismiss = () => {
    setSeen(true);
    try {
      window.localStorage.setItem(key, "seen");
    } catch {
      // Not remembered: it says so once more next time, nothing else.
    }
  };
  return (
    <Notice live>
      <div>{line}</div>
      <button className="btn btn--ghost" onClick={dismiss} type="button">
        {feedbackActions.close}
      </button>
    </Notice>
  );
}
