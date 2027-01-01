import { useSecondClock } from "../second-clock.js";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { HostToComeContext } from "../desktop/host-to-come.js";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
  use,
} from "react";
import { createPortal } from "react-dom";
import { VoiceContext, useHostSelector, useVoiceValue } from "@opensteer/client/react";
import type { DictationController } from "@opensteer/client/dictation";
import type { HostClient } from "@opensteer/client/host";
import type { AppScreen } from "@opensteer/client/screen";
import {
  VoiceController,
  callClock,
  earlierCallsLabel,
  heldWords,
  voiceBar,
  voiceRecovery,
  type voiceHistoryMode,
  type VoiceControls,
  type VoiceNotice,
  type VoiceSnapshot,
} from "@opensteer/client/voice";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { createBrowserVoiceMediaPort } from "../voice/media-port.js";
import { FoldRow, FoldToFit } from "./fold-to-fit.js";
import { Icon } from "./icon.js";
import { useSettingsOpen } from "./workspace/navigation.js";
import { useOptionalWorkspace, useWorkspace } from "./workspace/workspace-context.js";
import { useWorkspaceView } from "./workspace/workspace-view.js";
import { ComposerNotice } from "./composer-notices.js";
import { useStandingPopUp, type PopUpAction } from "./pop-up.js";

/**
 * The runtime's one voice controller for this Host and window. It outlives re-renders; starting
 * voice ends dictation, keeping its words, so only one thing holds the microphone.
 */
export function useVoiceRuntime(
  hostClient: HostClient,
  dictation: DictationController | null,
  screen: AppScreen | null,
): VoiceController | null {
  const dictating = useRef(dictation);
  useLayoutEffect(() => {
    dictating.current = dictation;
  });
  const [controller, setController] = useState<VoiceController | null>(null);
  useEffect(() => {
    if (!screen) return;
    const created = new VoiceController({
      hostClient,
      screen,
      media: createBrowserVoiceMediaPort(),
      createId: () => crypto.randomUUID(),
      inBrowser: desktopBridge() === null,
      onStart: async () => {
        const owner = dictating.current?.getSnapshot().owner;
        if (owner) await dictating.current?.stop(owner);
      },
    });
    setController(created);
    return () => {
      created.dispose();
      setController(null);
    };
  }, [hostClient, screen]);
  return controller;
}

export type { VoiceControls };

const selectPhase = ({ phase }: VoiceSnapshot) => phase;
const selectMuted = ({ muted }: VoiceSnapshot) => muted;
const selectActivity = ({ activity }: VoiceSnapshot) => activity;
const selectTasks = ({ tasks }: VoiceSnapshot) => tasks;
const selectNotice = ({ notice }: VoiceSnapshot) => notice;
const selectSince = ({ since }: VoiceSnapshot) => since;
const connectedSince = ({ phase, since }: VoiceSnapshot) =>
  phase === "idle" || phase === "connecting" ? null : since;
const selectAvailable = ({ available }: VoiceSnapshot) => available;
const selectWorkspaceHint = ({ workspaceHint, notice }: VoiceSnapshot) =>
  notice ? null : (workspaceHint ?? null);
const selectStatus = (snapshot: VoiceSnapshot) => voiceBar(snapshot).status;
const selectSpeaker = (snapshot: VoiceSnapshot) => voiceBar(snapshot).speaker;
const selectWords = (snapshot: VoiceSnapshot) => voiceBar(snapshot).words;
const selectTone = (snapshot: VoiceSnapshot) => voiceBar(snapshot).tone;

/** The same call toggle in the workspace and in a composer. */
export function VoiceButton({
  compact = false,
  onToggle,
}: {
  readonly compact?: boolean;
  readonly onToggle?: () => void;
}) {
  const controller = useContext(VoiceContext);
  const phase = useVoiceValue(selectPhase);
  const available = useVoiceValue(selectAvailable);
  const hostToCome = use(HostToComeContext);
  if (!controller || (!compact && !available && phase === "idle")) return null;
  const on = phase !== "idle";
  return (
    <button
      aria-label={on ? "End voice" : "Talk to Opensteer"}
      aria-pressed={on}
      className={
        compact
          ? "icon-btn workspace-voice"
          : `composer__attach composer__voice${on ? " composer__voice--on" : ""}`
      }
      disabled={hostToCome !== null}
      onClick={() => {
        onToggle?.();
        if (on) void controller.stop();
        else void controller.start();
      }}
      title={hostToCome ?? (on ? "End voice" : "Talk to Opensteer")}
      type="button"
    >
      {phase === "connecting" ? (
        <span className="spinner" aria-hidden="true" />
      ) : (
        <Icon name="waveform" />
      )}
    </button>
  );
}

/**
 * Where the voice bar sits while a composer is on screen: just above it, never
 * over it. With no dock mounted, the bar floats at the bottom of the main area.
 */
const docks: HTMLElement[] = [];
const dockListeners = new Set<() => void>();
const dockStore = {
  subscribe(listener: () => void) {
    dockListeners.add(listener);
    return () => dockListeners.delete(listener);
  },
  current: () => docks.at(-1) ?? null,
};
function changeDocks(change: () => void) {
  const previous = dockStore.current();
  change();
  if (previous === dockStore.current()) return;
  for (const listener of dockListeners) listener();
}

/** `hidden`: what is around this dock keeps it off screen, as a phone's closed sheet does. */
export function VoiceDock({
  hidden = false,
  settings = false,
}: {
  readonly hidden?: boolean;
  readonly settings?: boolean;
}) {
  const settingsOpen = useSettingsOpen();
  const workspace = useOptionalWorkspace();
  const element = useRef<HTMLElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    if (element.current) {
      const previous = element.current;
      changeDocks(() => docks.splice(docks.indexOf(previous), 1));
    }
    element.current = node;
    if (node) changeDocks(() => docks.push(node));
  }, []);
  // A conversation put away beside a place stays mounted, so its dock would hide the call.
  if (
    hidden ||
    (!settings && (settingsOpen || (workspace?.work && !workspace.phone && !workspace.dock.open)))
  )
    return null;
  return <div className="voice-dock" ref={attach} />;
}

/**
 * The live voice bar: on whenever a call is, wherever the person goes. What
 * needs them during the call rides on it, so it follows them too.
 */
export function VoiceIsland({ ask }: { readonly ask?: ReactNode }) {
  const controller = useContext(VoiceContext);
  const phase = useVoiceValue(selectPhase);
  const notice = useVoiceValue(selectNotice);
  const mute = useRef<HTMLButtonElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const focus = useRef<{ button: typeof mute; since: number; moving: boolean } | null>(null);
  // React can batch a restart into one render. Observe the boundary while the
  // control has focus, even when the next call gets the same start time.
  useLayoutEffect(() => {
    focus.current = null;
    return controller?.subscribe(() => {
      const saved = focus.current;
      if (!saved) return;
      if (saved.moving || connectedSince(controller.getSnapshot()) !== saved.since)
        focus.current = null;
    });
  }, [controller]);

  // The old dock detaches before its replacement mounts. Only carry the action
  // that still has focus then, and abandon the move on any Voice update.
  const subscribe = useCallback(
    (notify: () => void) =>
      dockStore.subscribe(() => {
        const saved = focus.current;
        if (saved?.button.current?.isConnected) {
          if (document.activeElement === saved.button.current) saved.moving = true;
          else focus.current = null;
        }
        notify();
      }),
    [],
  );
  const dock = useSyncExternalStore(subscribe, dockStore.current, () => null);
  useLayoutEffect(() => {
    const saved = focus.current;
    if (!saved?.moving) return;
    focus.current = null;
    if (document.activeElement === document.body)
      saved.button.current?.focus({ preventScroll: true });
  }, [dock]);
  if (!controller || (phase === "idle" && !notice)) return null;
  const onControlFocus = (button: typeof mute) => {
    const since = connectedSince(controller.getSnapshot());
    focus.current = since === null ? null : { button, since, moving: false };
  };
  const island = (
    <>
      {ask}
      {phase === "idle" && notice ? (
        <Notice controller={controller} docked={dock !== null} notice={notice} />
      ) : (
        <Pill
          controller={controller}
          docked={dock !== null}
          mute={mute}
          end={end}
          onControlFocus={onControlFocus}
          phase={phase}
        />
      )}
    </>
  );
  return dock ? createPortal(island, dock) : <VoiceFloat>{island}</VoiceFloat>;
}

/** The air around the floating pill, above and below; `.voice-float` holds half of it beneath. */
const floatAir = 20;

/**
 * The bar with no composer to dock above. A desktop tab is a native view drawn
 * over this page, so the bar claims real space and the tab shrinks to leave it.
 */
function VoiceFloat({ children }: { readonly children: ReactNode }) {
  const element = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const float = element.current;
    if (!float) return;
    const root = document.documentElement;
    const claim = () =>
      root.style.setProperty("--voice-reserve", `${Math.ceil(float.offsetHeight) + floatAir}px`);
    const stop = observeResize([float], claim);
    claim();
    return () => {
      stop();
      root.style.removeProperty("--voice-reserve");
    };
  }, []);
  return (
    <div className="voice-float" ref={element}>
      {children}
    </div>
  );
}

interface VoiceHistory {
  readonly hostClient: HostClient;
  readonly threadId: string;
  readonly mode: NonNullable<ReturnType<typeof voiceHistoryMode>>;
}

/** Where a composer would be on the Voice Thread: the way in, then the call itself. */
export function VoiceStart({
  controls,
  dockHidden,
  history,
}: {
  readonly controls: ReactNode;
  readonly dockHidden: boolean;
  readonly history?: VoiceHistory;
}) {
  const controller = useContext(VoiceContext);
  const idle = useVoiceValue(selectPhase) === "idle";
  const available = useVoiceValue(selectAvailable);
  const workspaceHint = useVoiceValue(selectWorkspaceHint);
  return (
    <div className="input-surface voice-slot">
      <VoiceDock hidden={dockHidden} />
      {history ? <VoiceHistoryPicker {...history} /> : null}
      {idle && history?.mode === "current" && workspaceHint ? (
        <div className="voice-history" role="status">
          {workspaceHint}
        </div>
      ) : null}
      {!idle || history?.mode === "previous" ? null : history?.mode === "removed" ? (
        <VoiceRecovery hostClient={history.hostClient} />
      ) : (
        <FoldToFit className="voice-start">
          <button
            className="voice-start__talk"
            disabled={!controller || !available}
            onClick={() => void controller?.start()}
            type="button"
          >
            <Icon name="waveform" />
            Talk to Opensteer
          </button>
          <FoldRow className="voice-start__settings">{controls}</FoldRow>
        </FoldToFit>
      )}
    </div>
  );
}

/** Keep earlier calls readable without offering to change their engine or start a call there. */
function VoiceHistoryPicker({ hostClient, threadId, mode }: VoiceHistory) {
  const { nav } = useWorkspace();
  const current = useHostSelector(hostClient, (snapshot) => snapshot.voiceThreadId);
  const histories = useHostSelector(
    hostClient,
    (snapshot) => snapshot.personalSettings?.voiceHistories,
  );
  const choices = useMemo(
    () =>
      histories?.map(({ id, createdAt }) => ({
        id,
        label: id === current ? "Current Voice history" : earlierCallsLabel(createdAt),
        open: () => nav.openConversation(id === current ? "/voice" : `/voice?history=${id}`),
      })),
    [current, histories, nav],
  );
  // The same local navigation a custom page can offer. The global Voice
  // history action already opens the current conversation.
  useWorkspaceView(
    choices && choices.length > 1
      ? {
          screen: "voice-history",
          viewKey: choices.map(({ id }) => id).join("/"),
          actions: Object.fromEntries(
            choices.flatMap(({ id, label, open }, index) =>
              id === current || id === threadId ? [] : [[`custom/calls-${index}`, { label, open }]],
            ),
          ),
        }
      : null,
  );
  if (!choices || choices.length < 2) return null;
  return (
    <label className="voice-history">
      <Icon name="history" />
      <select
        aria-label="Choose Voice history"
        value={threadId}
        onChange={(event) => choices.find(({ id }) => id === event.currentTarget.value)?.open()}
      >
        {choices.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
      {mode === "previous" ? "Read only" : null}
    </label>
  );
}

function VoiceRecovery({ hostClient }: { hostClient: HostClient }) {
  const controller = useContext(VoiceContext);
  const recovery = useHostSelector(hostClient, voiceRecovery);
  if (!recovery) return null;
  const { account, previousThreadId } = recovery;
  return (
    <div className="voice-start voice-recovery">
      <p>
        The computer used for Voice was removed. Earlier calls stay here.{" "}
        {account
          ? `Start a new conversation with ${account.label}. Opensteer will ask before commands and file changes.`
          : "Connect a computer with an AI account that supports Voice to start a new conversation."}
      </p>
      {account && controller?.startFresh ? (
        <button
          aria-label={`Start fresh with ${account.label}`}
          className="voice-start__talk"
          type="button"
          onClick={() => void controller.startFresh?.(previousThreadId, account)}
        >
          <Icon name="waveform" />
          Start fresh
        </button>
      ) : null}
    </div>
  );
}

/** The cursor's arrow: the call's mark on the pill and on the move. */
/** The call's length, owning its own tick so only these digits redraw each second. */
export function VoiceClock() {
  const since = useVoiceValue(selectSince);
  const now = useSecondClock(since !== null);
  if (since === null) return null;
  return <span className="voice-clock">{callClock(now - since)}</span>;
}

/**
 * Keeps the pill as wide as its words. The lane never changes size: `--voice-cut`
 * is how far the plate's left edge sits in from the lane's, and the stylesheet
 * turns it into transforms. An observer reads sizes after layout, so a token
 * never forces one. Within one person's turn the pill only grows.
 */
function usePillFit(turn: string | null) {
  const lane = useRef<HTMLElement | null>(null);
  const room = useRef<HTMLDivElement | null>(null);
  const words = useRef<HTMLDivElement | null>(null);
  const held = useRef(0);
  const fit = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    const [pill, lanes, line] = [lane.current, room.current, words.current];
    if (!pill || !lanes || !line) return;
    fit.current = () => {
      const width = line.offsetWidth;
      held.current = heldWords(width, held.current, false);
      const cut = Math.max(0, lanes.clientWidth - held.current);
      pill.style.setProperty("--voice-cut", `${cut}px`);
      lanes.dataset.overflow = String(width > lanes.clientWidth);
    };
    fit.current();
    const stop = observeResize([lanes, line], () => fit.current());
    // The first fit places the pill; only what follows it glides.
    const settle = requestAnimationFrame(() => (pill.dataset.fit = "true"));
    return () => {
      cancelAnimationFrame(settle);
      stop();
      fit.current = () => undefined;
    };
  }, []);
  useLayoutEffect(() => {
    held.current = 0;
    fit.current();
  }, [turn]);
  return { lane, room, words };
}

/** Why a call ended or never began: above the message box it is docked at, else a pop-up. */
function Notice({
  controller,
  docked,
  notice,
}: {
  controller: VoiceControls;
  docked: boolean;
  notice: VoiceNotice;
}) {
  const workspace = useOptionalWorkspace();
  const close = () => controller.dismissNotice();
  const action =
    notice.action === "open-settings" && controller.openMicrophoneSettings
      ? { label: "Open Settings", run: () => controller.openMicrophoneSettings?.() }
      : (notice.kind === "computer-removed" || notice.kind === "check-history") && workspace
        ? {
            label: "Voice history",
            run: () => {
              close();
              workspace.dock.show();
              workspace.nav.openConversation("/voice");
            },
          }
        : null;
  return docked ? (
    <ComposerNotice
      about="voice"
      action={action}
      onClose={close}
      title={notice.message}
      tone="failed"
    />
  ) : (
    <VoicePopUp action={action} message={notice.message} onClose={close} />
  );
}

function VoicePopUp({
  action,
  message,
  onClose,
}: {
  readonly action: PopUpAction | null;
  readonly message: string;
  readonly onClose: () => void;
}) {
  useStandingPopUp("voice", { action, onClose, title: message, tone: "failed" });
  return null;
}

/**
 * The pill. Each fact is read alone, so a caption's tokens redraw only `Words`.
 * Nothing in it scales: the plate slides out from under the controls, and the
 * words are wiped into view by a window that moves with the plate's edge.
 */
function Pill({
  controller,
  docked,
  mute,
  end,
  onControlFocus,
  phase,
}: {
  controller: VoiceControls;
  docked: boolean;
  mute: RefObject<HTMLButtonElement | null>;
  end: RefObject<HTMLButtonElement | null>;
  onControlFocus: (button: RefObject<HTMLButtonElement | null>) => void;
  phase: VoiceSnapshot["phase"];
}) {
  const muted = useVoiceValue(selectMuted);
  const tasks = useVoiceValue(selectTasks);
  const status = useVoiceValue(selectStatus);
  const speaker = useVoiceValue(selectSpeaker);
  const { lane, room, words } = usePillFit(speaker);
  return (
    <section
      aria-label="Voice"
      className={`voice-island${docked ? " voice-island--docked" : ""}`}
      data-muted={muted}
      data-phase={phase}
      data-speaker={speaker ?? "none"}
      ref={lane}
    >
      <span className="voice-island__plate" aria-hidden="true">
        <span className="voice-island__fill">
          <Glow controller={controller} />
        </span>
      </span>
      <span className="visually-hidden" role="status" aria-live="polite">
        {status}
      </span>
      <Mark controller={controller} />
      <div className="voice-island__room" aria-hidden="true" ref={room}>
        <div className="voice-island__window">
          <Words line={words} />
        </div>
      </div>
      <div className="voice-island__rest">
        <VoiceClock />
        {tasks > 0 ? (
          <span className="voice-island__tasks">
            <span aria-hidden="true" className="spinner" />
            {tasks === 1 ? "1 task" : `${tasks} tasks`}
          </span>
        ) : null}
        <button
          aria-label={muted ? "Unmute microphone" : "Mute microphone"}
          aria-pressed={muted}
          className={`voice-island__button${muted ? " voice-island__button--on" : ""}`}
          disabled={phase === "connecting"}
          onClick={() => controller.setMuted(!muted)}
          onFocus={() => onControlFocus(mute)}
          ref={mute}
          title={muted ? "Unmute" : "Mute"}
          type="button"
        >
          <Icon name={muted ? "microphone-off" : "microphone"} />
        </button>
        <button
          aria-label="End"
          className="voice-island__button voice-island__end"
          onClick={() => void controller.stop()}
          onFocus={() => onControlFocus(end)}
          ref={end}
          title="End"
          type="button"
        >
          <Icon name="close" />
        </button>
      </div>
    </section>
  );
}

const reducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * When the agent opens something, the screen changing is the answer; the
 * pill only glints once to say it was the call. Web Animations run on the
 * compositor and never re-render React.
 */
function Glow({ controller }: { controller: VoiceControls }) {
  const glow = useRef<HTMLSpanElement | null>(null);
  useEffect(
    () =>
      controller.subscribeShown?.(() => {
        const element = glow.current;
        if (typeof element?.animate !== "function") return;
        const still = reducedMotion();
        // Easing per keyframe: a quick rise to the peak, then a long settle.
        element.animate(
          [
            { opacity: 0, easing: "cubic-bezier(0.3, 0, 0.2, 1)" },
            { opacity: still ? 0.8 : 1, offset: 0.25, easing: "cubic-bezier(0.4, 0, 0.6, 1)" },
            { opacity: 0 },
          ],
          { duration: still ? 500 : 900 },
        );
        if (still) return;
        element
          .closest(".voice-island")
          ?.querySelector(".voice-face")
          ?.animate(
            [
              { scale: 1, easing: "cubic-bezier(0.3, 0, 0.2, 1)" },
              { scale: 1.22, offset: 0.3, easing: "cubic-bezier(0.34, 1.3, 0.5, 1)" },
              { scale: 1 },
            ],
            { duration: 460 },
          );
      }),
    [controller],
  );
  return <span className="voice-island__glow" ref={glow} />;
}

/**
 * The cursor is the call's face: its color says who is talking, and loudness
 * moves it without re-rendering. Each level writes one CSS variable, and the
 * stylesheet turns it into scale. The three colors are stacked and cross-fade,
 * since opacity stays on the compositor and color does not.
 */
function Mark({ controller }: { controller: VoiceControls }) {
  const phase = useVoiceValue(selectPhase);
  const muted = useVoiceValue(selectMuted);
  const face = useRef<HTMLSpanElement | null>(null);
  const listening = useRef({ phase, muted });
  listening.current = { phase, muted };
  useEffect(
    () =>
      controller.subscribeLevel(({ input, output }) => {
        const { phase: now, muted: silent } = listening.current;
        const level = now === "speaking" ? output : silent || now === "thinking" ? 0 : input;
        face.current?.style.setProperty("--level", Math.min(1, Math.max(0, level)).toFixed(3));
      }),
    [controller],
  );
  return (
    <span className="voice-island__mark" aria-hidden="true">
      <span className="voice-face" ref={face}>
        <Icon className="voice-mark voice-face__quiet" name="waveform" />
        <Icon className="voice-mark voice-face__person" name="waveform" />
        <Icon className="voice-mark voice-face__opensteer" name="waveform" />
      </span>
    </span>
  );
}

/**
 * The one line that changes with every token. It hangs from its right edge, so
 * the newest words stay in view with nothing to scroll. The last words stay
 * through their fade, out of the flow so the plate can close over them.
 */
function Words({ line }: { readonly line: React.RefObject<HTMLDivElement | null> }) {
  const words = useVoiceValue(selectWords);
  const tone = useVoiceValue(selectTone);
  const activity = useVoiceValue(selectActivity);
  const last = useRef(words);
  if (words !== null) last.current = words;
  return (
    <div className="voice-island__words" ref={line}>
      {activity ? (
        <span className="voice-island__activity" key={activity}>
          <Icon name={activity} />
        </span>
      ) : null}
      {last.current === null ? null : (
        <span className="voice-island__caption" data-gone={words === null} data-tone={tone}>
          {last.current}
        </span>
      )}
    </div>
  );
}
