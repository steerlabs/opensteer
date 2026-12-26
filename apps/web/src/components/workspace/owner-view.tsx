import { act, failureWords, refusalReason, runRead } from "../use-action.js";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { DeviceIdSchema, type BrowserSurfaceId } from "@opensteer/core";
import { ViewerPoint } from "../point/viewer-point.js";
import {
  displayPictureWords,
  mediaPictureRetry,
  openWindowTabAgain,
  opensWindowAgain,
  type HostClient,
  type HostSnapshot,
  type NativeViewerSource,
  type PlaceItem,
} from "@opensteer/client/host";
import {
  useHostSelector,
  useOwnerViewRemoval,
  type useOwnerViewReconnect,
} from "@opensteer/client/react";
import type { ComputerAppIdentity, ComputerView, OwnerWindowInfo } from "@opensteer/protocol";
import { usePageVisible } from "../../ui-utils.js";
import { AppMark } from "../computer-apps/app-icons.js";
import { ComputerStopButton } from "../computer-watch.js";
import { ComputerDisplayScreen, PhoneControlBar, useComputerDisplay } from "../phone-display.js";
import {
  canStreamComputerDisplay,
  computerReasonWords,
  ownerViewComputerReadiness,
} from "@opensteer/client/integrations";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { SurfaceMenu, type SurfaceMenuItem } from "../surface-menu.js";
import { usePopUps, usePopUpToolbar } from "../pop-up.js";
import { ownerViewReadiness, ownerViewRecovery } from "./owner-views.js";
import { useTabCloser } from "./tab-closer.js";
import { useWorkspace } from "./workspace-context.js";

const renewSoonMs = 90_000;

/**
 * The person's own view of a window or phone tab, as activating the tab
 * opened it. Visible retainers renew its authority independently of tasks and
 * transport recovery. A lapsed view leaves the tab asleep; Open activates the
 * tab again for a fresh view of the same window. Closing the tab quits nothing.
 */
export function OwnerView({
  machineId,
  marks,
  hostClient,
  hostConnected,
  leading,
  onReopen,
  opening = false,
  phone,
  place,
  reconnect,
  source,
  trailing,
}: {
  readonly machineId: string;
  readonly marks: ReactNode;
  readonly hostClient: HostClient;
  readonly hostConnected: boolean;
  readonly leading: ReactNode;
  /** Activates the tab again, for a fresh view. */
  readonly onReopen: () => Promise<void>;
  /** The tab is opening its view. */
  readonly opening?: boolean;
  readonly phone: boolean;
  readonly place: PlaceItem | null;
  readonly reconnect?: ReturnType<typeof useOwnerViewReconnect>;
  readonly source: Extract<NativeViewerSource, { kind: "owner-view" }> | null;
  readonly trailing: ReactNode;
}) {
  const visible = usePageVisible();
  const viewId = source?.viewId ?? "";
  const generation = source?.generation ?? 0;
  useOwnerViewRemoval(hostClient, viewId, generation, reconnect?.removed);
  const { localMachine, nav } = useWorkspace();
  const popUps = usePopUps();
  const toolbarRef = usePopUpToolbar();
  const stageRef = useRef<HTMLDivElement>(null);
  const requestClose = useTabCloser();
  const select = useCallback(
    (snapshot: HostSnapshot) => {
      const machine = snapshot.machines.find((candidate) => candidate.id === machineId);
      return {
        machine: machine ?? null,
        view: machine?.computerUse?.ownerViews?.find((view) => view.viewId === viewId) ?? null,
      };
    },
    [machineId, viewId],
  );
  const { machine, view } = useHostSelector(hostClient, select, sameOwnerView);
  const current = view && view.generation === generation ? view : null;
  const appIdentity =
    current?.target.kind === "app"
      ? current.target.app
      : place?.kind === "window"
        ? {
            bundleId: place.tab.bundleId ?? "",
            displayName: place.tab.appName ?? place.title,
            teamId: null,
          }
        : null;
  const machineName = machine?.name ?? (phone ? "Your phone" : "Your Mac");
  const targetName = phone
    ? machineName
    : [appIdentity?.displayName ?? "This app", current?.window?.title ?? view?.window?.title]
        .filter(Boolean)
        .join(" — ");
  const readiness = ownerViewReadiness(machine, current, phone);
  const restarting = reconnect?.state === "reconnecting";
  const timedOut = reconnect?.state === "timed-out";
  const live = readiness === null && machine !== null && canStreamComputerDisplay(machine);
  const display = useComputerDisplay({
    macWindow: !phone,
    // Hiding the page pauses the picture in the client, which keeps the last one.
    enabled: live && !timedOut,
    disabledReason: "unavailable",
    hostClient,
    ...(reconnect ? { ownerReconnect: reconnect } : {}),
    source,
    streamable: machine !== null && canStreamComputerDisplay(machine),
  });

  // Kept alive only while on screen here: a hidden or unmounted viewer stops
  // renewing and leaves the view to expire when nobody anywhere looks. Shown
  // again close to its expiry, it renews at once rather than lapse in sight.
  const alive = current !== null && current.state === "ready" && !timedOut;
  const owned = source !== null;
  // Read when shown, not followed: a renewal's later expiry starts no other retention.
  const expiresAt = useRef<string | null>(null);
  expiresAt.current = current?.expiresAt ?? null;
  useEffect(() => {
    if (!alive || !owned || !visible) return;
    const held = hostClient.retainComputerView(viewId, generation);
    const expiry = expiresAt.current;
    if (expiry !== null && Date.parse(expiry) - Date.now() < renewSoonMs)
      void hostClient.renewComputerView(viewId, generation).catch(() => undefined);
    return () => held.release();
  }, [alive, generation, hostClient, owned, viewId, visible]);

  const shown = live && !restarting && !timedOut ? display.picture : null;
  const inputAvailable = display.snapshot.input === "available";
  useEffect(() => {
    if (!visible) (display.editing ?? display.lease)?.resetInput();
  }, [visible, display.editing, display.lease]);

  const [zoomed, setZoomed] = useState(false);
  const [reopening, setReopening] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The person's own window tab whose window is gone opens its app afresh, in this tab's place,
  // as New tab would; every other view opens its tab again.
  const freshWindow = place !== null && opensWindowAgain(place.tab, readiness);
  const reopen = async () => {
    setReopening(true);
    try {
      await act(
        hostClient,
        { label: "reopen this", done: "reopened", happened: "this reopened" },
        freshWindow && place
          ? async () => {
              await openWindowTabAgain(hostClient, place.tab, (tabId) =>
                nav.beginPlaceOperation({ replace: true })({ kind: "tab", tabId }),
              );
            }
          : onReopen,
      );
    } catch (error) {
      const reason = refusalReason(error);
      const words = reason
        ? computerReasonWords(reason, { machine: machineName, phone, target: targetName })
        : failureWords(error);
      if (words) popUps.failed(words);
    } finally {
      if (mounted.current) setReopening(false);
    }
  };

  const local =
    !phone &&
    localMachine?.useApp != null &&
    localMachine.machineId === machineId &&
    readiness === null &&
    appIdentity !== null;
  const useHere = async () => {
    if (!local || !appIdentity || !localMachine?.useApp || !current) return;
    try {
      const result = await localMachine.useApp(
        { viewId: current.viewId, generation: current.generation },
        appIdentity,
      );
      if (!result.activated) {
        const words = {
          "deployment-changed": "Open the Opensteer this app belongs to and try again.",
          "not-local": "This app isn’t on this Mac.",
          "view-ended": "This view has ended. Open the app’s view again.",
          "app-changed": `${targetName} is no longer available on this Mac.`,
          "permission-required": "Allow computer use on this Mac and try again.",
          unavailable: `${targetName} couldn’t be brought forward. Try again.`,
        };
        popUps.failed(words[result.reason]);
      }
    } catch {
      popUps.failed(`${targetName} couldn’t be brought forward. Try again.`);
    }
  };

  const held = (place?.occupants.length ?? 0) > 0;
  // The task holding this exact window or phone now, which its Stop ends.
  const task =
    machine?.computerUse?.sessions.find((session) =>
      phone
        ? session.display
        : appIdentity !== null && session.apps.some((app) => app.bundleId === appIdentity.bundleId),
    ) ?? null;
  const menu: SurfaceMenuItem[] = [
    ...(shown
      ? [
          {
            icon: zoomed ? ("fit" as const) : ("expand" as const),
            label: zoomed ? "Fit to window" : "Actual size",
            onSelect: () => setZoomed((value) => !value),
          },
        ]
      : []),
    ...(place
      ? [
          {
            detail: held ? "The task keeps working" : `${targetName} stays open`,
            icon: "close" as const,
            label: "Close tab",
            onSelect: () => requestClose(place),
          },
        ]
      : []),
  ];

  const computer = ownerViewComputerReadiness(machine, phone);
  const chooseWindow =
    !freshWindow && appIdentity !== null && ownerViewRecovery(readiness, phone) === "choose-window";
  // A view whose own open ended (the Mac did not answer, its window closed) can be opened
  // again whatever the computer's readiness says; the Home answers that open with its reason.
  const reopenEligible =
    hostConnected && (computer === null || (readiness !== computer && current?.state !== "ready"));
  const resting = phone && source === null;
  // A Mac window's picture says why it withholds or lost its picture, in the computer's words.
  const pictureWords = displayPictureWords(display.pictureStatus, {
    machine: machineName,
    phone,
    target: targetName,
  });
  const ordinaryState: {
    readonly words: string;
    readonly busy: boolean;
    readonly reopen: boolean;
  } | null =
    readiness !== null
      ? {
          busy: opening || readiness === "opening" || readiness === "connecting",
          reopen:
            !opening &&
            reopenEligible &&
            (current === null || (current.state !== "ready" && current.state !== "opening")),
          words:
            current === null && view !== null
              ? "This view was replaced."
              : opening || readiness === "opening"
                ? `Opening ${targetName}…`
                : resting && computer === null
                  ? `Open ${machineName} to see it and use it.`
                  : computerReasonWords(resting && computer !== null ? computer : readiness, {
                      machine: machineName,
                      phone,
                      target: targetName,
                    }),
        }
      : display.reason
        ? {
            busy: display.retrying,
            reopen: display.snapshot.connection === "closed",
            words: computerReasonWords(display.reason, {
              machine: machineName,
              phone,
              target: targetName,
            }),
          }
        : pictureWords !== null
          ? { busy: false, reopen: mediaPictureRetry(display.pictureStatus), words: pictureWords }
          : shown
            ? null
            : {
                busy: true,
                reopen: false,
                words: phone ? `Connecting to ${machineName}…` : display.startingWords,
              };
  const state = restarting
    ? { busy: true, reopen: false, words: "Reconnecting…" }
    : timedOut
      ? {
          busy: false,
          reopen: hostConnected,
          words: computerReasonWords("ended", {
            machine: machineName,
            phone,
            target: targetName,
          }),
        }
      : ordinaryState;

  return (
    <section
      aria-label={`${targetName}${phone ? "" : ` on ${machineName}`}`}
      className="owner-view"
    >
      <header className="computer-watch__bar surface-row owner-view__bar" ref={toolbarRef}>
        {leading}
        <span className="computer-watch__source">
          {appIdentity ? (
            <AppMark identity={appIdentity} machineId={machineId} />
          ) : (
            <span aria-hidden className="computer-watch__glyph">
              <Icon name="phone" />
            </span>
          )}
          <span className="computer-watch__app">{targetName}</span>
          {phone ? null : <span className="computer-watch__place">{machineName}</span>}
        </span>
        {!inputAvailable && !resting ? (
          <span className="owner-view__view-only" title="You can watch it here, not use it">
            <Icon name="eye" />
            View only
          </span>
        ) : null}
        {marks}
        <span className="computer-watch__spacer" />
        {place && shown && !state ? (
          <ViewerPoint key={viewId} stage={stageRef} place={place} />
        ) : null}
        {task ? (
          <ComputerStopButton
            hostClient={hostClient}
            hostConnected={hostConnected}
            label={`Stop the agent using ${machineName}`}
            machineName={machineName}
            runId={task.runId}
            sessionId={task.sessionId}
          />
        ) : null}
        {local ? (
          <button className="btn owner-view__use" onClick={() => void useHere()} type="button">
            <Icon name="external-link" />
            Use on this Mac
          </button>
        ) : null}
        {menu.length > 0 ? (
          <SurfaceMenu items={menu} label={phone ? "Phone options" : "App options"} />
        ) : null}
        {trailing}
      </header>
      <div
        className={zoomed && shown ? "owner-view__stage is-zoomed" : "owner-view__stage"}
        ref={stageRef}
        onKeyDown={(event) => {
          if (event.key === "Escape" && zoomed) {
            event.preventDefault();
            setZoomed(false);
          }
        }}
      >
        {live ? (
          <ComputerDisplayScreen
            dim={false}
            display={display}
            interactive={inputAvailable && visible && !restarting && !timedOut}
            label={targetName}
            onEnlarge={() => setZoomed((value) => !value)}
            shown={shown !== null}
          />
        ) : null}
        {state ? (
          <div
            className={shown ? "owner-view__state owner-view__state--over" : "owner-view__state"}
            role="status"
          >
            {state.busy ? <span aria-hidden className="spinner" /> : null}
            <span>{state.words}</span>
            {state.reopen && chooseWindow ? (
              <ChooseWindowAgain
                app={appIdentity}
                hostClient={hostClient}
                machineId={machineId}
                onChosen={(tabId) =>
                  nav.beginPlaceOperation({ replace: true })({ kind: "tab", tabId })
                }
              />
            ) : state.reopen ? (
              <button
                className="btn btn--small"
                disabled={reopening}
                onClick={() => void reopen()}
                type="button"
              >
                {reopening ? "Opening…" : resting ? "Open" : "Open again"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {inputAvailable || phone ? (
        <PhoneControlBar
          display={display}
          phone={machine ? (machine.phoneDisplay ?? null) : null}
        />
      ) : null}
    </section>
  );
}

function sameOwnerView(
  left: { readonly machine: unknown; readonly view: ComputerView | null },
  right: { readonly machine: unknown; readonly view: ComputerView | null },
): boolean {
  return left.machine === right.machine && left.view === right.view;
}

/**
 * The app's windows on that Mac, as the start page lists them, for a tab whose window
 * the Mac no longer knows. The chosen one opens as a tab of its own, in this place.
 */
export function ChooseWindowAgain({
  app,
  hostClient,
  machineId,
  onChosen,
}: {
  readonly app: ComputerAppIdentity;
  readonly hostClient: HostClient;
  readonly machineId: string;
  readonly onChosen: (tabId: BrowserSurfaceId) => void;
}) {
  const [windows, setWindows] = useState<readonly OwnerWindowInfo[] | null>(null);
  const [opening, setOpening] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const popupId = useId();
  const popUps = usePopUps();
  const choose = async () => {
    const read = await runRead(hostClient, {
      resource: "its windows",
      read: () => hostClient.listComputerAppWindows(machineId, app),
    });
    if (read.ok) setWindows(read.value);
    else if (read.words) popUps.failed(read.words);
  };
  const open = async (windowId: OwnerWindowInfo["windowId"]) => {
    setOpening(true);
    try {
      const tab = await act(
        hostClient,
        { label: "open this window", done: "opened", happened: "this window opened" },
        () =>
          hostClient.openTab({
            kind: "window",
            computerId: DeviceIdSchema.parse(machineId),
            windowId,
          }),
      );
      onChosen(tab.tabId);
    } catch (error) {
      const words = failureWords(error);
      if (words) popUps.failed(words);
    } finally {
      setOpening(false);
      setWindows(null);
    }
  };
  return (
    <>
      <button
        ref={toggleRef}
        aria-controls={windows ? popupId : undefined}
        aria-expanded={windows !== null}
        aria-haspopup="dialog"
        className="btn btn--small"
        disabled={opening}
        onClick={() => void choose()}
        type="button"
      >
        {opening ? "Opening…" : "Choose the window again"}
      </button>
      {windows && toggleRef.current ? (
        <Popover
          anchor={toggleRef.current}
          className="start-app-windows"
          id={popupId}
          label={`Windows of ${app.displayName}`}
          onClose={() => setWindows(null)}
        >
          {windows.length === 0 ? (
            <p>{`${app.displayName} has no open window right now.`}</p>
          ) : (
            <ul>
              {windows.map((window) => (
                <li key={window.windowId}>
                  <button
                    aria-label={`${app.displayName} — ${window.title || "Untitled window"}`}
                    onClick={() => void open(window.windowId)}
                    type="button"
                  >
                    <span>{window.title || "Untitled window"}</span>
                    {window.minimized ? (
                      <small>Minimized</small>
                    ) : window.onScreen === false ? (
                      <small>Other Space</small>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Popover>
      ) : null}
    </>
  );
}
