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
  type DeviceScreenRow,
  type HomeKindFact,
  type HomeSymbol,
  type MainComputerChoice,
  type MainComputerHoldView,
  type MainComputerView,
} from "@opensteer/client/computers";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import { useCloudComputer } from "@opensteer/client/react";
import { useEffect, useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useShell } from "../app-shell.js";
import { computerIcon } from "../computers/device-art.js";
import { Dialog } from "../dialog.js";
import { Icon, type IconName } from "../icon.js";
import { OptionRow } from "../option-row.js";
import { cloudComputerPath, useCloudComputerAccount } from "../settings/sections/cloud-computer.js";
import { act, failureWords } from "../use-action.js";
import { deviceRoute } from "./device-routes.js";

const homeIcons: Readonly<Record<HomeSymbol, IconName>> = {
  laptop: "laptop",
  server: "server",
  cloud: "cloud",
};

const toneDots = {
  online: "ok",
  asleep: "warn",
  attention: "warn",
  waiting: "busy",
  offline: "muted",
} as const;

/** The main computer's own name, as its row under Computers says it. */
export function useMainComputerName(): string {
  const { snapshot } = useShell();
  return (
    snapshot.machines.find(hostsDeployment)?.name ??
    snapshot.identityConfig?.deployment.name ??
    "your main computer"
  );
}

/** Opensteer moving or paused, from the Home's own word; null while it runs as usual. */
export function useMainComputerHold(): MainComputerHoldView | null {
  const { snapshot } = useShell();
  return mainComputerHold(snapshot.mainComputer);
}

/**
 * The top of Devices: which computer Opensteer lives on, when it was last backed up, and Change….
 * While Opensteer moves or is paused, that status stands here instead.
 */
export function MainComputerCard({
  glyph,
  home,
  main,
}: {
  /** Its machine, when listed: the card then draws the same picture as its row. */
  readonly glyph: DeviceScreenRow["machine"] | null;
  readonly home: HomeKindFact;
  readonly main: MainComputerView;
}) {
  const { snapshot } = useShell();
  const [changing, setChanging] = useState(false);
  const hold = useMainComputerHold();
  if (hold)
    return (
      <section aria-label={mainComputerWords("label")} className="devices-main">
        <MainComputerHoldStatus hold={hold} />
      </section>
    );
  // Only a main computer the Opensteer account manages can be changed: the Home says so by
  // publishing its status.
  const changeable = snapshot.mainComputer !== undefined;
  const body = (
    <>
      <span aria-hidden className="devices-main__glyph">
        <Icon
          name={
            glyph && main.symbol === "laptop"
              ? computerIcon(computerGlyph(glyph))
              : homeIcons[main.symbol]
          }
        />
      </span>
      <span className="devices-main__text">
        <span className="devices-main__heading" id="devices-main-title">
          <span className="devices-main__label">{mainComputerWords("label")} ·</span>{" "}
          <span className="devices-main__name">{main.name}</span>
        </span>
        <span className="devices-main__status">
          <span aria-hidden className={`status-dot status-dot--${toneDots[main.tone]}`} />
          {main.summary}
        </span>
      </span>
    </>
  );
  return (
    <section aria-labelledby="devices-main-title" className="devices-main">
      <div className="devices-main__inner">
        {main.machineId ? (
          <Link className="devices-main__open" to={deviceRoute(main.machineId)}>
            {body}
          </Link>
        ) : (
          <div className="devices-main__open">{body}</div>
        )}
        {changeable ? (
          <button
            className="btn devices-main__change"
            onClick={() => setChanging(true)}
            type="button"
          >
            {mainComputerWords("change")}
          </button>
        ) : null}
      </div>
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

/** Above a composer while Opensteer moves or is paused: what is sent waits, and says so. */
export function MainComputerHeldNotice() {
  const hold = useMainComputerHold();
  return hold ? <MainComputerHoldStatus compact hold={hold} /> : null;
}

/**
 * Change main computer: where Opensteer can live, what moving it does, and Move Opensteer, which
 * asks for Touch ID or Face ID before the Home starts the move.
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
  const navigate = useNavigate();
  const titleId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices = mainComputerChoices({
    machines: snapshot.machines,
    mainMachineId,
    onCloudComputer,
    cloudComputers: cloud.views?.computers ?? null,
    deploymentId: snapshot.deploymentId,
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
