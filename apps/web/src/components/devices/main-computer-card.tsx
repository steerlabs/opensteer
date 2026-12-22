import { DeviceIdSchema } from "@opensteer/core";
import {
  computerGlyph,
  hostsDeployment,
  mainComputerChangeConsequences,
  mainComputerChoiceName,
  mainComputerChoices,
  mainComputerHold,
  mainComputerMovedLine,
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
  summary,
}: {
  readonly summary?: string | undefined;
  readonly row: DeviceScreenRow | undefined;
  readonly home: HomeKindFact;
  readonly main: MainComputerView;
}) {
  const { snapshot } = useShell();
  const [changing, setChanging] = useState(false);
  // Only a main computer the Opensteer account manages can be changed: the Home says so by
  // publishing its status.
  const changeable = snapshot.mainComputer !== undefined;
  const body = <DeviceRowContents row={row} main={main} summary={summary} />;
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
      <CloudComputerReadyNotice />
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

/**
 * Moving or paused, in one calm block: where the card was, and above the composer. A move says
 * its honest step, and offers Stop for as long as it can still be stopped.
 */
export function MainComputerHoldStatus({
  compact = false,
  hold,
}: {
  /** Above the composer: says what happens to what is sent meanwhile. */
  readonly compact?: boolean;
  readonly hold: MainComputerHoldView;
}) {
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
  const resume = (restoreId: string) => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "resume Opensteer", done: "resumed", happened: "Opensteer resumed" },
      () =>
        hostClient.dispatch({
          type: "mainComputer.restore.resume",
          restoreId,
          idempotencyKey: mutationIdempotencyKey("main-computer-restore-resume"),
        }),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  const restoreId = hold.kind === "paused" ? hold.restoreId : undefined;
  const moving = hold.kind === "moving";
  return (
    <div
      className={compact ? "main-hold main-hold--compact" : "main-hold"}
      data-hold={hold.kind}
      role="status"
    >
      <span aria-hidden className="main-hold__glyph">
        {moving ? <span className="spinner" /> : <Icon name="pause" />}
      </span>
      <span className="main-hold__text">
        <span className="main-hold__title">{hold.title}</span>
        <span className="main-hold__detail">
          {moving ? hold.step : hold.detail}
          {compact && moving ? ` · ${mainComputerWords("move.heldDetail")}` : null}
        </span>
      </span>
      {restoreId && error ? <span role="alert">{error}</span> : null}
      {restoreId ? (
        <button
          type="button"
          disabled={pending}
          className="btn main-hold__stop"
          onClick={() => resume(restoreId)}
        >
          Resume
        </button>
      ) : null}
      {moving && hold.canStop ? (
        <button className="btn main-hold__stop" onClick={() => setConfirming(true)} type="button">
          {mainComputerWords("move.stop")}
        </button>
      ) : null}
      {confirming ? (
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
          {error ? (
            <p className="settings-error" role="alert">
              {error}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </div>
  );
}

/**
 * Above a composer while Opensteer moves or is paused: what is sent waits, and says so. Else, until
 * the person answered, that their Cloud Computer is ready.
 */
export function MainComputerHeldNotice() {
  const hold = useMainComputerHold();
  return hold ? (
    <MainComputerHoldStatus compact hold={hold} />
  ) : (
    <CloudComputerReadyNotice compact />
  );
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
 * The Cloud Computer waits for Opensteer: above a composer until the person answers, on Devices
 * for as long as it waits.
 */
export function CloudComputerReadyNotice({ compact = false }: { readonly compact?: boolean }) {
  const { snapshot } = useShell();
  const notNow = useNotNow();
  const waiting = waitingCloudComputer(snapshot.mainComputer);
  if (!waiting || (compact && waiting.notNow)) return null;
  return (
    <div className={compact ? "main-hold main-hold--compact" : "main-hold"} role="status">
      <span aria-hidden className="main-hold__glyph">
        <Icon name="cloud" />
      </span>
      <span className="main-hold__text">
        <span className="main-hold__title">{mainComputerWords("ready.title")}</span>
        <span className="main-hold__detail">{mainComputerWords("ready.detail")}</span>
      </span>
      {compact ? (
        <button
          className="btn btn--ghost main-hold__stop"
          onClick={() => void notNow(waiting.computerId).catch(() => undefined)}
          type="button"
        >
          {mainComputerWords("ready.later")}
        </button>
      ) : null}
      <MoveToCloudComputer className="btn main-hold__stop" computerId={waiting.computerId} />
    </div>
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
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey("main-computer-change"),
          type: "mainComputer.change.start",
          target:
            sent.kind === "device"
              ? { kind: "device", deviceId: DeviceIdSchema.parse(sent.deviceId) }
              : sent,
        }),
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
        {error ? (
          <p className="settings-error" role="alert">
            {error}
          </p>
        ) : null}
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
    <div className="notice main-moved" role="status">
      <Icon name="check-circle" />
      <div>{line}</div>
      <button className="btn btn--ghost" onClick={dismiss} type="button">
        OK
      </button>
    </div>
  );
}
