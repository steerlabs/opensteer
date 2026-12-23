import type { DisplayClientDiagnostic } from "@opensteer/protocol";
import { NativeBrowserOverlay } from "./native-browser-overlays.js";
import { WindowLayer } from "./window-layer.js";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { displayPictureWords, mediaPictureRetry, type HostClient } from "@opensteer/client/host";
import {
  canStreamComputerDisplay,
  canWatchComputer,
  computerUseStop,
  computerUseStops,
  computerReadiness,
  computerWatchStatus,
  type ComputerWatchStatus,
  type WatchableComputerSession,
} from "@opensteer/client/integrations";
import { useComputerUseStop } from "@opensteer/client/react";
import type { DesktopAppIdentity } from "@opensteer/integration-core/computer-app";
import {
  computerUseSessionAppKey,
  computerUseSessionApps,
  type ComputerUseSessionSummary,
  type MachineSummary,
} from "@opensteer/protocol";
import { AppMark } from "./computer-apps/app-icons.js";
import { handleModalKeyDown } from "./dialog.js";
import { Icon } from "./icon.js";
import { PhoneControlBar, ComputerDisplayScreen, useComputerDisplay } from "./phone-display.js";
import { SurfaceMenu, type SurfaceMenuItem } from "./surface-menu.js";
import { usePopUpToolbar } from "./pop-up.js";
import { InlineFailure } from "./notice.js";

/** Stops the task holding a computer, wherever a person is looking at it. */
export function ComputerStopButton({
  hostClient,
  hostConnected,
  label,
  machineName,
  runId,
  sessionId,
}: {
  readonly hostClient: HostClient;
  readonly hostConnected: boolean;
  readonly label: string;
  readonly machineName: string;
  readonly runId: ComputerUseSessionSummary["runId"];
  readonly sessionId: ComputerUseSessionSummary["sessionId"];
}) {
  const stop = useComputerUseStop(hostClient, sessionId);
  if (!hostConnected || stop?.phase === "stopped") return null;
  const stopping = stop?.phase === "stopping";
  return (
    <button
      aria-label={label}
      className="btn btn--small computer-watch__stop"
      disabled={stopping}
      onClick={() => computerUseStops(hostClient).stop({ machineName, runId, sessionId })}
      type="button"
    >
      {stopping ? computerUseStop.busyLabel : "Stop"}
    </button>
  );
}

export function ComputerWatchView({
  app = null,
  appKey,
  compact = false,
  marks = null,
  hostClient,
  hostConnected,
  leading = null,
  machineId,
  machines,
  sessionId,
  stop: taskStop,
  trailing = null,
  visible,
  hiddenReason,
}: {
  app?: DesktopAppIdentity | null | undefined;
  /** The app's bounded session key (`computerUseSessionAppKey`), or null for a phone's display. */
  appKey: string | null;
  /** A tile: the picture and what it is waiting for, with nothing to press. */
  compact?: boolean;
  /** Who is working in it, after its name. */
  marks?: ReactNode;
  hostClient: HostClient;
  hostConnected: boolean;
  /** Placed first in the row, before the app: the way back to every page and app. */
  leading?: ReactNode;
  /** The Mac the address names, when it names one. */
  machineId: string | null;
  machines: readonly MachineSummary[];
  sessionId: string;
  /**
   * The Stop in the row, in place of this session's own: in a task's pane, the task's Stop, so
   * the person sees one Stop with one meaning.
   */
  stop?: ReactNode;
  /** Last in the row: the conversation's button while it is put away. */
  trailing?: ReactNode;
  /**
   * The view is open: the stage shows it, or its tile is in view. Hiding the
   * page pauses the picture in the client, which keeps the last one.
   */
  visible: boolean;
  hiddenReason?: DisplayClientDiagnostic["reason"] | undefined;
}) {
  const toolbarRef = usePopUpToolbar();
  const live = useMemo(
    () => watchableSession(machines, { appKey, machineId, sessionId }),
    [appKey, machineId, machines, sessionId],
  );
  const known = useRef<WatchableComputerSession | null>(null);
  if (live) known.current = live;
  const source = live ?? (known.current?.session.sessionId === sessionId ? known.current : null);
  const machine =
    machines.find((candidate) => candidate.id === (source?.machine.id ?? machineId)) ??
    source?.machine ??
    null;
  const phone = appKey === null;
  const machineName = machine?.name ?? (phone ? "your phone" : "the computer");
  const shownApp =
    (source
      ? computerUseSessionApps(source.session).find(
          (candidate) => computerUseSessionAppKey(candidate) === appKey,
        )
      : undefined) ?? app;
  const windowTitle = source?.session.windows?.find((window) => window.appKey === appKey)?.title;
  const shownName = shownApp
    ? [shownApp.displayName, windowTitle].filter(Boolean).join(" — ")
    : null;
  const readiness = machine
    ? computerReadiness({ machine, phone, supported: canStreamComputerDisplay(machine) })
    : null;
  const stop = useComputerUseStop(hostClient, sessionId);
  const stopping = stop?.phase === "stopping" || stop?.phase === "stopped";
  const reading = visible && readiness === null && live !== null && !stopping;
  const display = useComputerDisplay({
    macWindow: !phone,
    enabled: reading,
    disabledReason: !visible
      ? (hiddenReason ?? "not-in-view")
      : stopping
        ? "stopping"
        : "unavailable",
    hostClient,
    machineId,
    source: live
      ? {
          kind: "task-session",
          sessionId,
          ...(appKey === null ? {} : { appKey }),
        }
      : null,
    streamable: machine !== null && canStreamComputerDisplay(machine),
  });
  const watchStatus = computerWatchStatus({
    appName: shownApp?.displayName ?? null,
    displayed: display.picture !== null,
    live: live !== null,
    machineName,
    phone,
    readiness,
    reason: display.reason,
    retrying: display.retrying,
    startingWords: display.startingWords,
    stop,
  });
  // A Mac window's picture says why it withholds or lost its picture, in the computer's words.
  const pictureWords = displayPictureWords(display.pictureStatus, {
    machine: machineName,
    phone,
    target: shownApp?.displayName ?? "This app",
  });
  const status =
    watchStatus?.clear !== true && pictureWords !== null
      ? { busy: false, clear: true, words: pictureWords }
      : watchStatus;
  const showing = display.picture !== null && reading && status?.clear !== true;
  const label = phone ? machineName : `${shownName ?? "App"} on ${machineName}`;
  const [enlarged, setEnlarged] = useState(false);
  useEffect(() => {
    if (!visible) setEnlarged(false);
  }, [visible]);
  const idle = phone ? { ...idleStatus, words: "Not using a phone right now" } : idleStatus;
  const inputAvailable = phone && !compact && display.snapshot.input === "available";
  const screen = (onEnlarge: (() => void) | null) =>
    display.media || display.window ? (
      <ComputerDisplayScreen
        dim={status !== null}
        display={display}
        interactive={inputAvailable && (!enlarged || onEnlarge === null)}
        label={label}
        onEnlarge={onEnlarge}
        shown={showing}
      />
    ) : null;
  const reopen =
    !phone &&
    live !== null &&
    (display.snapshot.connection === "closed" || mediaPictureRetry(display.pictureStatus));
  const stage = (
    <div className="computer-watch__stage">
      {screen(compact ? null : () => setEnlarged(true))}
      <WatchStatusLine
        mark={
          compact && !showing ? (
            phone ? (
              <Icon name="phone" />
            ) : shownApp ? (
              <AppMark identity={shownApp} machineId={machineId} />
            ) : null
          ) : null
        }
        over={showing}
        status={source ? status : idle}
      />
      {reopen ? (
        <button className="btn btn--small" onClick={() => display.reopen()} type="button">
          Open again
        </button>
      ) : null}
    </div>
  );
  if (compact) return <section className="computer-watch computer-watch--compact">{stage}</section>;
  const menu: SurfaceMenuItem[] = showing
    ? [{ icon: "expand", label: "Enlarge", onSelect: () => setEnlarged(true) }]
    : [];
  const failure =
    stop?.phase === "failed" && live ? (
      <InlineFailure>{`Couldn’t stop. ${stop.message}`}</InlineFailure>
    ) : null;
  const names = (
    <WatchNames
      title={shownName}
      app={shownApp}
      machineId={machineId}
      machineName={machineName}
      phone={phone}
    />
  );
  const control = phone ? (
    <PhoneControlBar display={display} phone={machine ? (machine.phoneDisplay ?? null) : null} />
  ) : null;
  return (
    <section aria-label={label} className="computer-watch">
      <header className="computer-watch__bar surface-row" ref={toolbarRef}>
        {leading}
        {names}
        {marks}
        {source && status !== null && showing ? (
          <span className="computer-watch__state">{status.words}</span>
        ) : null}
        <span className="computer-watch__spacer" />
        {taskStop !== undefined ? (
          live ? (
            taskStop
          ) : null
        ) : live ? (
          <ComputerStopButton
            hostClient={hostClient}
            hostConnected={hostConnected}
            label={`Stop the agent using ${phone ? machineName : (shownApp?.displayName ?? "this app")}`}
            machineName={machineName}
            runId={live.session.runId}
            sessionId={live.session.sessionId}
          />
        ) : null}
        {menu.length ? (
          <SurfaceMenu items={menu} label={phone ? "Phone options" : "App options"} />
        ) : null}
        {trailing}
      </header>
      {failure}
      {stage}
      {control}
      {enlarged ? (
        <WatchTheater
          header={<header className="computer-watch__bar surface-row">{names}</header>}
          failure={failure}
          footer={control}
          onClose={() => setEnlarged(false)}
          title={label}
        >
          {screen(null)}
          <WatchStatusLine over={showing} status={source ? status : idle} />
        </WatchTheater>
      ) : null}
    </section>
  );
}

/**
 * The exact session and app named, while its computer can show it. An app is named by the
 * session's bounded key, so a Windows or Linux app (in `desktopApps`, its stored key possibly
 * longer than the wire allows) is found exactly as a Mac app is.
 */
export function watchableSession(
  machines: readonly MachineSummary[],
  target: {
    readonly appKey: string | null;
    readonly machineId: string | null;
    readonly sessionId: string;
  },
): WatchableComputerSession | null {
  for (const machine of machines) {
    if (target.machineId && machine.id !== target.machineId) continue;
    if (target.appKey === null ? machine.status !== "online" : !canWatchComputer(machine)) continue;
    const session = machine.computerUse?.sessions.find(
      (candidate) =>
        candidate.sessionId === target.sessionId &&
        (target.appKey === null
          ? candidate.display
          : // Any OS: a Windows or Linux app rides in `desktopApps`, named by its bounded key.
            !candidate.display &&
            computerUseSessionApps(candidate).some(
              (candidateApp) => computerUseSessionAppKey(candidateApp) === target.appKey,
            )),
    );
    if (session) return { machine, session };
  }
  return null;
}

/** Nothing this Thread has done on a Mac is left to show. */
const idleStatus: ComputerWatchStatus = {
  busy: false,
  clear: true,
  words: "Not using a Mac right now",
};

/** The app, then the Mac it is on, muted. Who is working there is the marks beside it. */
function WatchNames({
  title,
  app,
  machineId,
  machineName,
  phone,
}: {
  phone: boolean;
  title?: string | null;
  app: DesktopAppIdentity | null;
  machineId: string | null;
  machineName: string;
}) {
  return (
    <span className="computer-watch__source">
      {app ? (
        <AppMark identity={app} machineId={machineId} />
      ) : (
        <span aria-hidden className="computer-watch__glyph">
          <Icon name={phone ? "phone" : "laptop"} />
        </span>
      )}
      <span className="computer-watch__app">{title ?? app?.displayName ?? machineName}</span>
      {app ? <span className="computer-watch__place">{machineName}</span> : null}
    </span>
  );
}

function WatchStatusLine({
  mark = null,
  over,
  status,
}: {
  mark?: ReactNode;
  over: boolean;
  status: ComputerWatchStatus | null;
}) {
  return (
    <div
      aria-atomic="true"
      className={
        status === null
          ? "visually-hidden"
          : over
            ? "computer-watch__status computer-watch__status--over"
            : "computer-watch__status"
      }
      role="status"
    >
      {status ? (
        <>
          {mark ? (
            <span aria-hidden className="computer-watch__mark">
              {mark}
            </span>
          ) : null}
          {status.busy ? <span aria-hidden className="spinner" /> : null}
          <span className="computer-watch__words">{status.words}</span>
        </>
      ) : null}
    </div>
  );
}

/**
 * The picture at the size of the window, for reading what the agent reads:
 * the same header and picture as the panel, over everything else. Escape or
 * the scrim puts it away, and focus returns to where it was.
 */
interface WatchTheaterProps {
  children: ReactNode;
  /** Why a Stop pressed here or in the panel did not happen. */
  failure: ReactNode;
  /** Under the picture: who controls a phone, and its navigation. */
  footer: ReactNode;
  header: ReactNode;
  onClose: () => void;
  title: string;
}
function WatchTheater(props: WatchTheaterProps) {
  return (
    <NativeBrowserOverlay source="computer-watch">
      <WindowLayer>
        <WatchTheaterContent {...props} />
      </WindowLayer>
    </NativeBrowserOverlay>
  );
}
function WatchTheaterContent({
  children,
  failure,
  footer,
  header,
  onClose,
  title,
}: WatchTheaterProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  useEffect(() => {
    const opener = openerRef.current;
    closeRef.current?.focus();
    return () => opener?.focus();
  }, []);
  return (
    <div
      className="watch-theater"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => handleModalKeyDown(event, panelRef.current, onClose)}
      role="presentation"
    >
      <div
        aria-label={title}
        aria-modal="true"
        className="watch-theater__panel"
        ref={panelRef}
        role="dialog"
      >
        <div className="watch-theater__head">
          {header}
          <button
            aria-label="Close enlarged picture"
            className="icon-btn"
            onClick={onClose}
            ref={closeRef}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>
        {failure}
        <div className="watch-theater__stage">{children}</div>
        {footer}
      </div>
    </div>
  );
}
