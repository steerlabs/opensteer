import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  attachmentMaxBytes,
  attachmentMessageMaxBytes,
  attachmentMessageMaxCount,
  DeploymentIdSchema,
  messageTextPartMaxLength,
  type PlaceContentPart,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { DesktopPointEvent } from "@opensteer/protocol/desktop";
import { namedAppPart, pointBody, pointPlaces, pointTasks } from "@opensteer/client/composer-shelf";
import { clientScopeKey, type ClientScope } from "@opensteer/client/connections";
import {
  accessModeConflict,
  executionComputers,
  findRoute,
  heldThread,
  resolveComposerExecution,
  sameTaskListSource,
  selectionForExecutionComputer,
  taskList,
  threadStartsRunForMessage,
  type ExecutionSelection,
  type HostSnapshot,
  type TaskRow,
} from "@opensteer/client/host";
import { useClientConnection, useHostSelector } from "@opensteer/client/react";
import { useDesktopPointSettings } from "../../desktop/point-store.js";
import { useShell } from "../app-shell.js";
import { ExecutionControls } from "../execution-controls.js";
import { FoldRow, FoldToFit } from "../fold-to-fit.js";
import { Icon, type IconName } from "../icon.js";
import { useNativeBrowserOverlay } from "../native-browser-overlays.js";
import { Popover, PopoverSheetHost } from "../popover.js";
import { useToast } from "../toast.js";
import { LayerDocument, WindowLayer } from "../window-layer.js";
import { taskAt } from "../workspace/navigation.js";
import { useWorkspace } from "../workspace/workspace-context.js";
import { hasImage, pointDraft, type Picked } from "./submit.js";
import "./point.css";

type OpenPoint = (pick: Picked) => void;
const PointContext = createContext<OpenPoint | null>(null);
/** Opens a pick in the composer; null where Point and ask is off or signed out. */
export const usePoint = () => useContext(PointContext);

/** A desktop panel window, once its copied styles can paint. */
interface PanelWindow {
  readonly window: Window;
  readonly stylesReady: Promise<void>;
}

interface Session {
  /** One composer per session: a new session never inherits another's state. */
  generation: string;
  picks: Picked[];
  panel: PanelWindow | null;
  showWorkspace?: () => void;
  fitPanel?: (height: number) => void;
  threadId: string | null;
  scope: ClientScope;
  full?: boolean;
}

/** A panel window that paints in the app's look from its first frame. */
function panelWindow(name: string): PanelWindow | null {
  const panel = window.open("about:blank", name);
  if (!panel) return null;
  const doc = panel.document;
  doc.title = "Point and ask";
  // Theme, platform and build marks, but never this window's own hidden state.
  for (const { name: attribute, value } of document.documentElement.attributes)
    if (attribute !== "data-page-hidden" && attribute !== "data-panel")
      doc.documentElement.setAttribute(attribute, value);
  // Nothing opaque before the styles arrive: the native glass shows through.
  doc.documentElement.style.background = "transparent";
  const loading: Promise<void>[] = [];
  for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) {
    const copy = sheet.cloneNode(true) as HTMLElement;
    if (sheet instanceof HTMLLinkElement) {
      const link = copy as HTMLLinkElement;
      link.setAttribute("href", sheet.href);
      loading.push(
        new Promise((resolve) => {
          link.addEventListener("load", () => resolve(), { once: true });
          link.addEventListener("error", () => resolve(), { once: true });
        }),
      );
    }
    doc.head.append(copy);
  }
  doc.body.className = "point-window";
  const linked = [...doc.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
  const stylesReady = linked.every((link) => link.sheet)
    ? Promise.resolve()
    : Promise.race([
        Promise.all(loading).then(() => undefined),
        // A stylesheet that never answers must not keep the panel hidden.
        new Promise<void>((resolve) => setTimeout(resolve, 120)),
      ]);
  return { window: panel, stylesReady };
}

/** A crop arrives as base64; decode it without a closure per byte. */
function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const native = (Uint8Array as { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> })
    .fromBase64;
  if (native) return native(value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** The workspace owns the login and task navigation. Every picker, including
 * the global Mac shortcut, hands it the same frozen, local selection. */
export function PointProvider({ children }: { children: ReactNode }) {
  const { desktopBridge, hostClient, snapshot } = useShell();
  const { scope } = useClientConnection(hostClient.connection);
  const settings = useDesktopPointSettings(desktopBridge?.point ?? null);
  // The Settings toggle controls the Mac desktop shortcut; outside macOS (`available: false`),
  // streamed viewer Point remains available.
  const enabled = !settings?.available || settings.enabled;
  const {
    localMachine,
    nav: { address },
    dock,
  } = useWorkspace();
  const [session, setSession] = useState<Session | null>(null);
  const heldSession = useRef<Session | null>(null);
  useLayoutEffect(() => {
    heldSession.current = session;
  }, [session]);
  const key = clientScopeKey(scope);
  const deploymentId = DeploymentIdSchema.safeParse(snapshot.deploymentId).data;
  const close = useCallback(() => setSession(null), []);
  // Turned off in Settings: whatever is open goes, and nothing new opens.
  useEffect(() => {
    if (!enabled) close();
  }, [enabled, close]);
  const panel = session?.panel?.window;
  useLayoutEffect(() => {
    if (!panel) return;
    panel.addEventListener("pagehide", close);
    return () => {
      panel.removeEventListener("pagehide", close);
      if (!panel.closed) panel.close();
    };
  }, [panel, close]);
  const open = useCallback(
    (
      pick: Picked,
      inWorkspace = true,
      name?: string,
      showWorkspace?: () => void,
      fitPanel?: (height: number) => void,
    ) => {
      if (!scope || key !== clientScopeKey(hostClient.connection.getSnapshot().scope)) return;
      // A second pick can arrive before the router paints the task just opened.
      // Hold the intended task while it loads instead of quietly starting another.
      const threadId = inWorkspace && dock.open ? taskAt(address().pathname) : null;
      const popup = name && !heldSession.current ? panelWindow(name) : null;
      if (name && !popup) showWorkspace?.();
      setSession((held) => {
        if (held && key === clientScopeKey(held.scope)) {
          if (held.picks.length >= attachmentMessageMaxCount) return { ...held, full: true };
          return { ...held, picks: [...held.picks, pick] };
        }
        return {
          generation: crypto.randomUUID(),
          picks: [pick],
          panel: popup,
          threadId,
          scope,
          ...(showWorkspace ? { showWorkspace } : {}),
          ...(popup && fitPanel ? { fitPanel } : {}),
        };
      });
    },
    [hostClient, key, address, scope, dock.open],
  );
  const receive = useEffectEvent(
    (event: DesktopPointEvent, show: () => void, fit?: (height: number) => void) => {
      const crop = event.crop;
      if (!crop) {
        close();
        return;
      }
      if (!enabled) return;
      const { label, bundleId } = crop;
      const place =
        bundleId && localMachine ? namedAppPart(localMachine.machineId, bundleId, label) : null;
      const base = { id: crypto.randomUUID(), label, ...(place ? { place } : {}) };
      const pick: Picked | null =
        crop.jpeg !== undefined
          ? { ...base, image: new Blob([decodeBase64(crop.jpeg)], { type: "image/jpeg" }) }
          : crop.selectedText !== undefined
            ? { ...base, text: crop.selectedText, ...(crop.trimmed ? { trimmed: true } : {}) }
            : null;
      if (pick) open(pick, event.inWorkspace, event.panel, show, fit);
    },
  );
  useEffect(() => {
    if (!key || !deploymentId || deploymentId !== scope?.deploymentId) return;
    const release = desktopBridge?.onPoint?.(deploymentId, (event, show, fit) => {
      if (key === clientScopeKey(hostClient.connection.getSnapshot().scope))
        receive(event, show, fit);
    });
    return () => {
      release?.();
      close();
    };
  }, [desktopBridge, deploymentId, key, close, hostClient, scope?.deploymentId]);
  const ready = useNativeBrowserOverlay(Boolean(enabled && session && !panel));
  const visible = enabled && session && key === clientScopeKey(session.scope) && (ready || panel);
  const layer = panel?.document ?? document;
  return (
    <PointContext value={scope && enabled ? open : null}>
      {children}
      {visible ? (
        // Drawn in the panel window's own body when there is one.
        <LayerDocument value={layer}>
          <WindowLayer>
            <PointComposer
              key={session.generation}
              session={session}
              close={close}
              settle={(sentIds) => {
                setSession((held) => {
                  if (!held || held.generation !== session.generation) return held;
                  const remaining = held.picks.filter((pick) => !sentIds.has(pick.id));
                  return remaining.length ? { ...held, picks: remaining, full: false } : null;
                });
              }}
              remove={(id) => {
                setSession((held) => {
                  if (!held) return null;
                  const picks = held.picks.filter((pick) => pick.id !== id);
                  return picks.length ? { ...held, picks, full: false } : null;
                });
              }}
            />
          </WindowLayer>
        </LayerDocument>
      ) : null}
    </PointContext>
  );
}

const source = (snapshot: HostSnapshot) => snapshot;
const ownTask = (row: TaskRow) => pointTasks({ working: [row], ready: [] }).length > 0;
const emptyTrimmedIds: ReadonlySet<string> = new Set();

/** The text a quote piece names itself by: its first line, briefly. */
function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/u)
      .find((candidate) => candidate.trim())
      ?.trim() ?? "";
  return line.length > 80 ? line.slice(0, 79).trimEnd() + "…" : line;
}

/** A place as a person names it: the page's host or the app's name. */
function placeName(place: PlaceContentPart): string {
  if (place.type === "browser-page") {
    try {
      return new URL(place.url).host || place.url;
    } catch {
      return place.url;
    }
  }
  return "name" in place && typeof place.name === "string" ? place.name : "Source";
}

/** One object URL per picture, alive while its view is. */
function useObjectUrl(blob: Blob | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useLayoutEffect(() => {
    if (!blob) return;
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl(undefined);
    };
  }, [blob]);
  return url;
}

const focusable = (value: unknown): value is HTMLElement =>
  typeof value === "object" &&
  value !== null &&
  (value as Node).nodeType === 1 &&
  typeof (value as HTMLElement).focus === "function";

function PointComposer({
  session,
  close,
  settle,
  remove,
}: {
  session: Session;
  close: () => void;
  settle: (sentIds: ReadonlySet<string>) => void;
  remove: (id: string) => void;
}) {
  const {
    hostClient,
    snapshot,
    placements,
    executionPreferences,
    localRunner = null,
    createThreadAndSend,
    openHarnessAuthentication,
    refreshHarnessCatalog,
    rememberExecution,
  } = useShell();
  const { nav, dock } = useWorkspace();
  const toast = useToast();
  const state = useHostSelector(hostClient, source, sameTaskListSource);
  const list = useMemo(() => taskList(state), [state]);
  const tasks = useMemo(() => pointTasks(list), [list]);
  const [threadId, setThreadId] = useState(session.threadId);
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const draft = useRef<ReturnType<typeof pointDraft> | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const panel = session.panel;
  const places = useMemo(() => pointPlaces(session.picks), [session.picks]);
  // Consent covers exactly the sources it was given for: a new pick asks again.
  const [included, setIncluded] = useState<readonly PlaceContentPart[] | null>(null);
  const includeSources = places.length > 0 && included === places;

  // ---- Sheets: one at a time, in place of the words ----
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const presented = useRef<{ readonly close: () => void } | null>(null);
  const sheetReturn = useRef<HTMLElement | null>(null);
  const focusFieldNext = useRef(false);
  const onPresent = useCallback((closeSheet: () => void) => {
    const entry = { close: closeSheet };
    const previous = presented.current;
    if (!previous) {
      const active = card.current?.ownerDocument.activeElement;
      sheetReturn.current = focusable(active) ? active : null;
    }
    presented.current = entry;
    previous?.close();
    setSheetOpen(true);
    return () => {
      if (presented.current !== entry) return;
      presented.current = null;
      setSheetOpen(false);
    };
  }, []);
  const sheetHost = useMemo(() => (slot ? { slot, onPresent } : null), [slot, onPresent]);
  // Back from a sheet: focus lands where the person was, or in the words.
  useEffect(() => {
    if (sheetOpen) return;
    const node = card.current;
    if (!node) return;
    const active = node.ownerDocument.activeElement;
    const back = sheetReturn.current;
    sheetReturn.current = null;
    if (focusFieldNext.current) {
      focusFieldNext.current = false;
      field.current?.focus();
      return;
    }
    if (focusable(active) && active !== node.ownerDocument.body && node.contains(active)) return;
    (back?.isConnected && node.contains(back) ? back : field.current)?.focus();
  }, [sheetOpen]);

  // ---- Where it runs: a new task's AI exactly as Home chooses it ----
  const [accessMode, setAccessMode] = useState<ThreadAccessMode>(executionPreferences.accessMode);
  const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState<string | null>(null);
  const execution = useMemo(
    () =>
      resolveComposerExecution({
        chosen,
        chosenEnvironmentId,
        environments: snapshot.environments,
        executionPreferences,
        harnesses: snapshot.harnesses,
        localRunner,
        machines: snapshot.machines,
        placements,
      }),
    [
      chosen,
      chosenEnvironmentId,
      executionPreferences,
      localRunner,
      placements,
      snapshot.environments,
      snapshot.harnesses,
      snapshot.machines,
    ],
  );
  const {
    blocked: blockedSelection,
    environmentId: activeEnvironmentId,
    placements: environmentPlacements,
    selectedPlacement,
    selection,
  } = execution;
  const computers = useMemo(
    () =>
      executionComputers({
        environments: snapshot.environments,
        localRunner,
        machines: snapshot.machines,
        selectedEnvironmentId: activeEnvironmentId,
      }),
    [activeEnvironmentId, localRunner, snapshot.environments, snapshot.machines],
  );
  const selectComputer = (environmentId: string) => {
    const next = selectionForExecutionComputer({
      environmentId,
      history: executionPreferences.history,
      placements,
    });
    setChosenEnvironmentId(environmentId);
    setChosen(next);
    if (next) rememberExecution({ selection: next });
  };

  const task = tasks.find((row) => row.threadId === threadId);
  const thread = threadId ? heldThread(state, threadId) : null;
  const queue = Boolean(thread && !threadStartsRunForMessage({ runQueue: state.runQueue, thread }));
  // A reply runs on the task's own AI; a new task on the one chosen here.
  const route = findRoute(placements, threadId ? thread : selection);
  // What the quotes will look like once sent: which of them have to give way,
  // and whether the question + quotes still exceed the message limit.
  const hasQuotes = session.picks.some((pick) => pick.text !== undefined);
  const composed = useMemo(
    () =>
      hasQuotes
        ? pointBody(session.picks, body.trim(), includeSources, messageTextPartMaxLength)
        : null,
    [hasQuotes, session.picks, body, includeSources],
  );
  const trimmedIds = composed?.trimmedIds ?? emptyTrimmedIds;
  const tooLong = composed?.exceedsMaxLength ?? false;

  const images = session.picks.filter(hasImage);
  const oversized =
    images.some(({ image }) => image.size > attachmentMaxBytes) ||
    images.reduce((total, pick) => total + pick.image.size, 0) > attachmentMessageMaxBytes;
  const required = !threadId && selection === null && blockedSelection === null;
  const blocked = oversized
    ? "These images are too large. Choose a smaller area or remove a selection."
    : tooLong
      ? "This message is too long. Shorten your question or remove a quote."
      : images.length > 0 && route?.model.acceptsImages === false
        ? "This model can’t see images. Choose another model or task."
        : threadId
          ? task && thread && thread.status !== "archived"
            ? null
            : "Choose an available task."
          : !snapshot.can?.createTasks || !selection || !selectedPlacement
            ? "Choose an available computer and engine."
            : accessModeConflict(accessMode, selectedPlacement);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    field.current?.focus();
    return () => {
      draft.current?.dispose();
      draft.current = null;
      node?.close();
    };
  }, []);

  // ---- The panel window fits its content, bottom-anchored ----
  const fitPanel = session.fitPanel;
  useEffect(() => {
    const node = card.current;
    if (!node || !panel || !fitPanel) return;
    const view = (node.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    const Observer = view.ResizeObserver ?? ResizeObserver;
    let ready = false;
    let live = true;
    let frame = 0;
    let last = -1;
    const measure = () => {
      frame = 0;
      if (!live || !ready) return;
      const height = Math.ceil(node.getBoundingClientRect().height);
      if (height === last) return;
      last = height;
      fitPanel(height);
    };
    const schedule = () => {
      if (frame === 0 && live) frame = view.requestAnimationFrame(measure);
    };
    const observer = new Observer(schedule);
    observer.observe(node);
    void panel.stylesReady.then(() => {
      ready = true;
      measure();
    });
    return () => {
      live = false;
      observer.disconnect();
      if (frame !== 0) view.cancelAnimationFrame(frame);
    };
  }, [panel, fitPanel]);

  // A browser without `field-sizing` still grows the words, one to six lines.
  useLayoutEffect(() => {
    const node = field.current;
    const view = node?.ownerDocument.defaultView;
    if (!node || view?.CSS?.supports?.("field-sizing", "content")) return;
    node.style.height = "auto";
    node.style.height = `${node.scrollHeight}px`;
  }, [body]);

  const submit = async () => {
    if (pending.current || !body.trim() || blocked || (!threadId && !selection)) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    const active = (draft.current ??= pointDraft(hostClient, session.scope));
    const picks = includeSources
      ? session.picks
      : session.picks.map(({ place: _place, ...pick }) => pick);
    const sentIds = new Set(picks.map((pick) => pick.id));
    try {
      const id = await active.send(
        picks,
        body.trim(),
        threadId ? { threadId } : { selection: selection!, accessMode },
        createThreadAndSend,
        includeSources,
      );
      if (
        draft.current !== active ||
        clientScopeKey(hostClient.connection.getSnapshot().scope) !== clientScopeKey(session.scope)
      )
        return;
      // Commit navigation and dismissal together, including when the task
      // view still has to load. Any selection added while Send waited stays open.
      startTransition(() => {
        nav.openConversation(nav.threadPath(id));
        dock.show();
        settle(sentIds);
        draft.current = null;
        pending.current = false;
        setBusy(false);
        setBody("");
      });
      session.showWorkspace?.();
    } catch {
      if (
        draft.current !== active ||
        clientScopeKey(hostClient.connection.getSnapshot().scope) !== clientScopeKey(session.scope)
      )
        return;
      if (active.savedDraftId) {
        nav.openConversation("/", { draftId: active.savedDraftId });
        dock.show();
        session.showWorkspace?.();
        toast.error("Couldn’t finish starting the task. Your selection is saved in Drafts.");
        settle(sentIds);
        draft.current = null;
        pending.current = false;
        setBusy(false);
        setBody("");
        return;
      }
      setError("Couldn’t send. Check your connection and try again.");
      pending.current = false;
      setBusy(false);
    }
  };

  const removePick = (id: string, landing: string | null) => {
    remove(id);
    // The next piece, or the words: focus never falls to the page.
    queueMicrotask(() => {
      const node = card.current;
      const next = landing
        ? node?.querySelector<HTMLElement>(
            `[data-shelf-piece="${CSS.escape(landing)}"] [data-shelf-focus]`,
          )
        : null;
      (next ?? field.current)?.focus();
    });
  };

  const textOnly = images.length === 0;
  const placeholder =
    session.picks.length > 1
      ? "Ask about these…"
      : textOnly
        ? "Ask about this text…"
        : "Ask about this…";
  const sendLabel = queue ? "Queue" : threadId ? "Reply" : "Ask";
  const canSend = !busy && body.trim().length > 0 && !blocked;
  const notice = error ? null : blocked && !(required && !threadId) ? blocked : null;

  const content = (
    <PopoverSheetHost value={sheetHost}>
      <div
        aria-label={panel ? "Point and ask" : undefined}
        className="point-card"
        data-sheet={sheetOpen ? "" : undefined}
        onKeyDown={(event) => {
          if (
            panel &&
            event.key === "Escape" &&
            !event.defaultPrevented &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            if (!pending.current) close();
          }
          // The app's own shortcuts never see what is typed here.
          event.stopPropagation();
        }}
        ref={card}
        role={panel ? "dialog" : undefined}
      >
        <button
          aria-label="Close"
          className="point-close"
          disabled={busy}
          onClick={close}
          title="Close"
          type="button"
        >
          <Icon name="close" />
        </button>
        <div className="point-compose" hidden={sheetOpen}>
          <PointShelf
            disabled={busy}
            fieldRef={field}
            includeSources={includeSources}
            onRemove={removePick}
            onToggleSources={() => setIncluded(includeSources ? null : places)}
            picks={session.picks}
            places={places}
            trimmedIds={trimmedIds}
          />
          {session.full ? (
            <p className="composer-shelf__status composer-shelf__status--caution" role="status">
              <Icon name="alert-circle" />
              <span>Remove a selection before adding another.</span>
            </p>
          ) : null}
          {notice ? (
            <p className="composer__notice" role="status">
              {notice}
            </p>
          ) : null}
          {error ? (
            <p aria-live="assertive" className="composer__error" role="alert">
              <Icon name="alert-circle" />
              <span>{error}</span>
            </p>
          ) : null}
          <textarea
            aria-label="Ask about the selection"
            className="composer__input point-input"
            disabled={busy}
            maxLength={messageTextPartMaxLength}
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submit();
                return;
              }
              const target = event.currentTarget;
              if (
                event.key === "Backspace" &&
                target.selectionStart === 0 &&
                target.selectionEnd === 0
              ) {
                const pieces = card.current?.querySelectorAll<HTMLElement>(
                  "[data-shelf-pick] [data-shelf-focus]",
                );
                const last = pieces?.[pieces.length - 1];
                if (last) {
                  event.preventDefault();
                  last.focus();
                }
              }
            }}
            placeholder={placeholder}
            ref={field}
            rows={1}
            value={body}
          />
        </div>
        <div className="point-sheet-slot" ref={setSlot} />
        <FoldToFit className="composer__footer point-footer">
          <PointDestination
            disabled={busy}
            list={list}
            onChoose={(id) => {
              focusFieldNext.current = true;
              setThreadId(id);
            }}
            queue={queue}
            task={task}
            threadId={threadId}
          />
          <FoldRow className="composer__settings">
            {threadId === null ? (
              <ExecutionControls
                access={{
                  engine: selectedPlacement,
                  mode: accessMode,
                  onApply: (mode) => {
                    setAccessMode(mode);
                    rememberExecution({ accessMode: mode });
                  },
                }}
                blocked={blockedSelection}
                computer={
                  computers.length > 1
                    ? {
                        computers,
                        kind: "picker",
                        onSelect: selectComputer,
                        selectedEnvironmentId: activeEnvironmentId,
                      }
                    : undefined
                }
                disabled={busy}
                onApply={(next) => {
                  setChosenEnvironmentId(next.environmentId);
                  setChosen(next);
                  rememberExecution({ selection: next });
                }}
                onAuthenticate={openHarnessAuthentication ?? undefined}
                onRefresh={refreshHarnessCatalog}
                placements={environmentPlacements}
                preferences={executionPreferences}
                required={required}
                returnFocusRef={field}
                selection={selection}
              />
            ) : queue ? (
              <span className="exec-summary point-queue">Queues after current work</span>
            ) : null}
          </FoldRow>
          <button
            aria-label={sendLabel}
            className="composer__send"
            disabled={!canSend}
            onClick={() => void submit()}
            title={blocked ?? sendLabel}
            type="button"
          >
            {busy ? <span aria-hidden className="spinner" /> : <Icon name="send" />}
          </button>
        </FoldToFit>
      </div>
    </PopoverSheetHost>
  );

  if (panel) return content;
  return (
    <dialog
      aria-label="Point and ask"
      className="point-composer"
      onCancel={(event) => {
        event.preventDefault();
        if (presented.current) presented.current.close();
        else if (!pending.current) close();
      }}
      ref={dialog}
    >
      {content}
    </dialog>
  );
}

/**
 * What the message carries: each picture and quote, then whether its sources
 * go with it. ←/→ move between pieces; Backspace or Delete takes one off.
 */
function PointShelf({
  disabled,
  fieldRef,
  includeSources,
  onRemove,
  onToggleSources,
  picks,
  places,
  trimmedIds,
}: {
  readonly disabled: boolean;
  readonly fieldRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly includeSources: boolean;
  readonly onRemove: (id: string, landing: string | null) => void;
  readonly onToggleSources: () => void;
  readonly picks: readonly Picked[];
  readonly places: readonly PlaceContentPart[];
  readonly trimmedIds: ReadonlySet<string>;
}) {
  const row = useRef<HTMLUListElement>(null);
  const [previewing, setPreviewing] = useState<{
    readonly id: string;
    readonly anchor: HTMLElement;
  } | null>(null);
  const neighbourOf = (id: string) => {
    const ids = picks.map((pick) => pick.id);
    const index = ids.indexOf(id);
    return ids[index - 1] ?? ids[index + 1] ?? null;
  };
  const take = (id: string) => {
    if (disabled) return;
    if (previewing?.id === id) setPreviewing(null);
    onRemove(id, neighbourOf(id));
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const list = row.current;
    if (!list || event.nativeEvent.isComposing) return;
    const element = (event.target as HTMLElement).closest<HTMLElement>("[data-shelf-piece]");
    if (!element) return;
    const all = [...list.querySelectorAll<HTMLElement>("[data-shelf-piece]")];
    const index = all.indexOf(element);
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const neighbour = all[index + (event.key === "ArrowLeft" ? -1 : 1)];
      const target = neighbour?.querySelector<HTMLElement>("[data-shelf-focus]");
      if (target) {
        event.preventDefault();
        target.focus();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        fieldRef.current?.focus();
      }
      return;
    }
    if (event.key !== "Backspace" && event.key !== "Delete") return;
    const id = element.dataset["shelfPick"];
    if (!id) return;
    event.preventDefault();
    take(id);
  };
  const shown = previewing ? picks.find((pick) => pick.id === previewing.id) : undefined;
  const sourceLabel =
    places.length === 1 && places[0] ? placeName(places[0]) : `${places.length} sources`;
  return (
    <div className="composer-shelf point-shelf">
      <div className="composer-shelf__pieces">
        <ul
          aria-label="Included with your question"
          className="composer-shelf__row"
          onKeyDown={handleKeyDown}
          ref={row}
        >
          {picks.map((pick) =>
            pick.image ? (
              <ImagePiece
                disabled={disabled}
                image={pick.image}
                key={pick.id}
                onPreview={(anchor) => setPreviewing({ id: pick.id, anchor })}
                onRemove={() => take(pick.id)}
                pick={pick}
              />
            ) : (
              <QuotePiece
                disabled={disabled}
                key={pick.id}
                onPreview={(anchor) => setPreviewing({ id: pick.id, anchor })}
                onRemove={() => take(pick.id)}
                pick={pick}
                trimmed={pick.trimmed === true || trimmedIds.has(pick.id)}
              />
            ),
          )}
          {places.length ? (
            <li
              className={`shelf-piece shelf-piece--line point-source${includeSources ? " is-on" : ""}`}
              data-shelf-piece="sources"
            >
              <button
                aria-label={`Include ${places.length === 1 ? "source" : "sources"}: ${places
                  .map(placeName)
                  .join(", ")}`}
                aria-pressed={includeSources}
                className="point-source__toggle"
                data-shelf-focus=""
                disabled={disabled}
                onClick={onToggleSources}
                title={
                  includeSources
                    ? "Sources go with your question"
                    : "Add where this came from to your question"
                }
                type="button"
              >
                <Icon name={includeSources ? "check" : "plus"} />
                <span className="shelf-piece__title">{sourceLabel}</span>
              </button>
            </li>
          ) : null}
        </ul>
      </div>
      {shown && previewing ? (
        <PickSheet
          anchor={previewing.anchor}
          disabled={disabled}
          onClose={() => setPreviewing(null)}
          onRemove={() => take(shown.id)}
          pick={shown}
        />
      ) : null}
    </div>
  );
}

function ImagePiece({
  disabled,
  image,
  onPreview,
  onRemove,
  pick,
}: {
  readonly disabled: boolean;
  readonly image: Blob;
  readonly onPreview: (anchor: HTMLElement) => void;
  readonly onRemove: () => void;
  readonly pick: Picked;
}) {
  const url = useObjectUrl(image);
  const [aspect, setAspect] = useState(1);
  return (
    <li
      className="shelf-piece shelf-piece--image point-image"
      data-shelf-pick={pick.id}
      data-shelf-piece={pick.id}
      style={{ "--aspect": aspect } as React.CSSProperties}
    >
      <button
        aria-label={`Preview ${pick.label} selection`}
        className="shelf-piece__frame"
        data-shelf-focus=""
        onClick={(event) => onPreview(event.currentTarget)}
        title={pick.label}
        type="button"
      >
        {url ? (
          <img
            alt={`${pick.label} selection`}
            draggable={false}
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth > 0 && naturalHeight > 0) setAspect(naturalWidth / naturalHeight);
            }}
            src={url}
          />
        ) : null}
      </button>
      <button
        aria-label={`Remove ${pick.label}`}
        className="shelf-piece__badge"
        disabled={disabled}
        onClick={onRemove}
        title="Remove"
        type="button"
      >
        <Icon name="close" />
      </button>
    </li>
  );
}

function QuotePiece({
  disabled,
  onPreview,
  onRemove,
  pick,
  trimmed,
}: {
  readonly disabled: boolean;
  readonly onPreview: (anchor: HTMLElement) => void;
  readonly onRemove: () => void;
  readonly pick: Picked;
  readonly trimmed: boolean;
}) {
  const text = pick.text ?? "";
  return (
    <li
      className="shelf-piece shelf-piece--card point-quote"
      data-shelf-pick={pick.id}
      data-shelf-piece={pick.id}
    >
      <button
        aria-label={`Preview text from ${pick.label}`}
        className="point-quote__open"
        data-shelf-focus=""
        onClick={(event) => onPreview(event.currentTarget)}
        title={text.length > 240 ? text.slice(0, 239) + "…" : text}
        type="button"
      >
        <span aria-hidden className="shelf-piece__well">
          <Icon name="quote" />
        </span>
        <span aria-hidden className="shelf-piece__text">
          <span className="shelf-piece__title">“{firstLine(text)}”</span>
          <span className="shelf-piece__subtitle">
            {trimmed
              ? "Trimmed to fit"
              : `${pick.label} · ${text.length.toLocaleString()} ${text.length === 1 ? "char" : "chars"}`}
          </span>
        </span>
      </button>
      <button
        aria-label={`Remove text from ${pick.label}`}
        className="shelf-piece__action"
        disabled={disabled}
        onClick={onRemove}
        title="Remove"
        type="button"
      >
        <Icon name="close" />
      </button>
    </li>
  );
}

/** A pick, larger: the picture whole, or the text in full; Escape returns. */
function PickSheet({
  anchor,
  disabled,
  onClose,
  onRemove,
  pick,
}: {
  readonly anchor: HTMLElement;
  readonly disabled: boolean;
  readonly onClose: () => void;
  readonly onRemove: () => void;
  readonly pick: Picked;
}) {
  const url = useObjectUrl(pick.image);
  return (
    <Popover
      anchor={anchor}
      className="point-preview"
      label={pick.image ? `${pick.label} selection` : `Text from ${pick.label}`}
      onClose={onClose}
      role="dialog"
    >
      {pick.image ? (
        <figure className="point-preview__figure">
          {url ? <img alt={`${pick.label} selection`} src={url} /> : null}
        </figure>
      ) : (
        <blockquote className="point-preview__quote" tabIndex={0}>
          {pick.text}
        </blockquote>
      )}
      <div className="point-preview__bar">
        <span className="point-preview__caption" title={pick.label}>
          {pick.image
            ? pick.label
            : `${pick.label} · ${(pick.text ?? "").length.toLocaleString()} chars`}
        </span>
        <button
          className="btn btn--ghost btn--small"
          disabled={disabled}
          onClick={onRemove}
          type="button"
        >
          <Icon name="trash" />
          Remove
        </button>
        <button className="btn btn--small" data-autofocus onClick={onClose} type="button">
          Done
        </button>
      </div>
    </Popover>
  );
}

/**
 * Where the question goes: a new task, or a reply to one of the person's own.
 * Its sheet searches them, working tasks first.
 */
function PointDestination({
  disabled,
  list,
  onChoose,
  queue,
  task,
  threadId,
}: {
  readonly disabled: boolean;
  readonly list: ReturnType<typeof taskList>;
  readonly onChoose: (threadId: string | null) => void;
  readonly queue: boolean;
  readonly task: TaskRow | undefined;
  readonly threadId: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const anchor = useRef<HTMLButtonElement>(null);
  const unavailable = threadId !== null && !task;
  const label = threadId === null ? "New task" : (task?.title ?? "Unavailable task");
  const icon: IconName = threadId === null ? "plus" : queue ? "queue" : "reply";
  const needle = query.trim().toLocaleLowerCase();
  const matches = (row: TaskRow) =>
    !needle ||
    row.title.toLocaleLowerCase().includes(needle) ||
    row.line.toLocaleLowerCase().includes(needle);
  const working = list.working.filter((row) => ownTask(row) && matches(row));
  const ready = list.ready.filter((row) => ownTask(row) && matches(row));
  const dismiss = () => {
    setOpen(false);
    setQuery("");
  };
  const choose = (id: string | null) => {
    dismiss();
    onChoose(id);
  };
  const row = (item: TaskRow, glyph: IconName) => {
    const checked = item.threadId === threadId;
    return (
      <button
        aria-checked={checked}
        className="picker__row"
        key={item.threadId}
        onClick={() => choose(item.threadId)}
        role="menuitemradio"
        title={item.title}
        type="button"
      >
        <span className="picker__check">{checked ? <Icon name="check" /> : null}</span>
        <span className="picker__glyph">
          <Icon name={glyph} />
        </span>
        <span className="picker__label-stack">
          <span className="picker__label">{item.title}</span>
          {item.line ? <span className="picker__detail">{item.line}</span> : null}
        </span>
      </button>
    );
  };
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Send to: ${label}`}
        className={`exec-pill point-destination${unavailable ? " is-unavailable" : ""}`}
        disabled={disabled}
        onClick={() => (open ? dismiss() : setOpen(true))}
        ref={anchor}
        title={label}
        type="button"
      >
        <Icon name={icon} />
        <span className="exec-pill__label">{label}</span>
        <Icon className="exec-pill__chevron" name="chevron-down" />
      </button>
      {open && anchor.current ? (
        <Popover
          anchor={anchor.current}
          className="point-destinations"
          label="Send to"
          onClose={dismiss}
          role="dialog"
        >
          <label className="picker__search">
            <Icon name="search" />
            <input
              aria-label="Search tasks"
              data-autofocus=""
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search tasks"
              type="search"
              value={query}
            />
          </label>
          <div className="picker__list">
            {needle ? null : (
              <button
                aria-checked={threadId === null}
                className="picker__row"
                onClick={() => choose(null)}
                role="menuitemradio"
                type="button"
              >
                <span className="picker__check">
                  {threadId === null ? <Icon name="check" /> : null}
                </span>
                <span className="picker__glyph">
                  <Icon name="plus" />
                </span>
                <span className="picker__label-stack">
                  <span className="picker__label">New task</span>
                  <span className="picker__detail">Start a conversation with your question</span>
                </span>
              </button>
            )}
            {working.length ? (
              <div aria-label="Working" className="picker__section" role="group">
                <span className="picker__heading">Working</span>
                {working.map((item) => row(item, "activity"))}
              </div>
            ) : null}
            {ready.length ? (
              <div aria-label="Ready" className="picker__section" role="group">
                <span className="picker__heading">Ready</span>
                {ready.map((item) => row(item, "reply"))}
              </div>
            ) : null}
            {needle && !working.length && !ready.length ? (
              <p className="picker__empty">No tasks match “{query.trim()}”.</p>
            ) : null}
          </div>
        </Popover>
      ) : null}
    </>
  );
}
