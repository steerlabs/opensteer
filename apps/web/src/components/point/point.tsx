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
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  attachmentMaxBytes,
  attachmentMessageMaxBytes,
  attachmentMessageMaxCount,
  DeploymentIdSchema,
  messageTextPartMaxLength,
} from "@opensteer/core";
import type { DesktopPointEvent } from "@opensteer/protocol/desktop";
import { namedAppPart, pointPlaces, pointTasks } from "@opensteer/client/composer-shelf";
import { clientScopeKey, type ClientScope } from "@opensteer/client/connections";
import {
  accessModeConflict,
  accessModeOptions,
  findRoute,
  heldThread,
  selectionForRoute,
  resolveComposerExecution,
  sameTaskListSource,
  taskList,
  threadStartsRunForMessage,
  type ExecutionRoute,
  type ExecutionSelection,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useClientConnection, useHostSelector } from "@opensteer/client/react";
import { useShell } from "../app-shell.js";
import { useToast } from "../toast.js";
import { useNativeBrowserOverlay } from "../native-browser-overlays.js";
import { taskAt } from "../workspace/navigation.js";
import { useWorkspace } from "../workspace/workspace-context.js";
import { WindowLayer } from "../window-layer.js";
import { pointDraft, type Picked } from "./submit.js";
import "./point.css";

type OpenPoint = (pick: Picked) => void;
const PointContext = createContext<OpenPoint | null>(null);
export const usePoint = () => useContext(PointContext);

interface Session {
  picks: Picked[];
  panel: Window | null;
  showWorkspace?: () => void;
  threadId: string | null;
  scope: ClientScope;
  full?: boolean;
  /** A fresh composer for picks that arrived while an earlier send was in flight. */
  round?: number;
}

function panelWindow(name: string) {
  const panel = window.open("about:blank", name);
  if (panel) {
    panel.document.title = "Point and ask";
    for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) {
      const copy = sheet.cloneNode(true) as HTMLElement;
      if (sheet instanceof HTMLLinkElement) copy.setAttribute("href", sheet.href);
      panel.document.head.append(copy);
    }
    panel.document.body.className = "point-window";
  }
  return panel;
}

/** The workspace owns the login and task navigation. Every picker, including
 * the global Mac shortcut, hands it the same frozen, local selection. */
export function PointProvider({ children }: { children: ReactNode }) {
  const { desktopBridge, hostClient, snapshot } = useShell();
  const { scope } = useClientConnection(hostClient.connection);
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
  const panel = session?.panel;
  useLayoutEffect(() => {
    if (!panel) return;
    panel.addEventListener("pagehide", close);
    return () => {
      panel.removeEventListener("pagehide", close);
      if (!panel.closed) panel.close();
    };
  }, [panel, close]);
  const open = useCallback(
    (pick: Picked, inWorkspace = true, name?: string, showWorkspace?: () => void) => {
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
          picks: [pick],
          panel: popup,
          threadId,
          scope,
          ...(showWorkspace ? { showWorkspace } : {}),
        };
      });
    },
    [hostClient, key, address, scope, dock.open],
  );
  const receive = useEffectEvent((event: DesktopPointEvent, show: () => void) => {
    if (!event.crop) {
      close();
      return;
    }
    const bytes = Uint8Array.from(atob(event.crop.jpeg), (c) => c.charCodeAt(0));
    const { label, bundleId } = event.crop;
    const place =
      bundleId && localMachine ? namedAppPart(localMachine.machineId, bundleId, label) : null;
    open(
      {
        image: new Blob([bytes], { type: "image/jpeg" }),
        id: crypto.randomUUID(),
        label,
        ...(place ? { place } : {}),
      },
      event.inWorkspace,
      event.panel,
      show,
    );
  });
  useEffect(() => {
    if (!key || !deploymentId || deploymentId !== scope?.deploymentId) return;
    const release = desktopBridge?.onPoint?.(deploymentId, (event, show) => {
      if (key === clientScopeKey(hostClient.connection.getSnapshot().scope)) receive(event, show);
    });
    return () => {
      release?.();
      close();
    };
  }, [desktopBridge, deploymentId, key, close, hostClient, scope?.deploymentId]);
  const ready = useNativeBrowserOverlay(Boolean(session && !panel));
  const visible = session && key === clientScopeKey(session.scope) && (ready || panel);
  return (
    <PointContext value={scope ? open : null}>
      {children}
      {visible
        ? (() => {
            const composer = (
              <PointComposer
                key={session.round ?? 0}
                session={session}
                close={close}
                settle={(sent, threadId) => {
                  // A pick can arrive while a send is in flight. Keep it, and
                  // let its follow-up default to the task that was just used.
                  setSession((held) => {
                    if (!held) return null;
                    const picks = held.picks.filter((pick) => !sent.has(pick.id));
                    return picks.length
                      ? { ...held, picks, threadId, full: false, round: (held.round ?? 0) + 1 }
                      : null;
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
            );
            // The bundled desktop panel is its own window; anywhere else the
            // composer is a layer over this one.
            const own = panel?.document.body;
            return own ? createPortal(composer, own) : <WindowLayer>{composer}</WindowLayer>;
          })()
        : null}
    </PointContext>
  );
}

function Preview({
  pick,
  remove,
  disabled,
}: {
  pick: Picked;
  remove: () => void;
  disabled: boolean;
}) {
  const image = useRef<HTMLImageElement>(null);
  const review = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const url = URL.createObjectURL(pick.image);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [pick]);
  return (
    <div className="point-pick">
      <button
        type="button"
        className="point-thumb"
        aria-label={"Review " + pick.label + " selection"}
        onClick={() => {
          const node = review.current!;
          node.querySelector("img")!.src = image.current!.src;
          node.showModal();
        }}
      >
        <img alt={pick.label + " selection"} ref={image} />
      </button>
      <dialog
        ref={review}
        className="point-review"
        aria-label="Selected image"
        onClick={() => review.current?.close()}
      >
        <button type="button" aria-label="Back to question">
          <img alt={pick.label + " selection"} />
        </button>
      </dialog>
      <span title={pick.label}>{pick.label}</span>
      <button
        type="button"
        aria-label={"Remove " + pick.label}
        onClick={remove}
        disabled={disabled}
      >
        ×
      </button>
    </div>
  );
}

const source = (snapshot: HostSnapshot) => snapshot;
const routeLabel = ({ placement, model }: ExecutionRoute) =>
  [placement.whereLabel, model.displayName, placement.accountName].filter(Boolean).join(" · ");
const routeKey = (choice: ExecutionSelection) =>
  JSON.stringify([
    choice.environmentId,
    choice.harnessInstanceId,
    choice.modelSelection.providerId,
    choice.modelSelection.modelId,
  ]);

function PointComposer({
  session,
  close,
  settle,
  remove,
}: {
  session: Session;
  close: () => void;
  settle: (sent: ReadonlySet<string>, threadId: string | null) => void;
  remove: (id: string) => void;
}) {
  const {
    hostClient,
    snapshot,
    placements,
    executionPreferences,
    localRunner,
    createThreadAndSend,
  } = useShell();
  const { nav, dock } = useWorkspace();
  const toast = useToast();
  const state = useHostSelector(hostClient, source, sameTaskListSource);
  const tasks = useMemo(() => pointTasks(taskList(state)), [state]);
  const [threadId, setThreadId] = useState(session.threadId);
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const draft = useRef<ReturnType<typeof pointDraft> | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const places = useMemo(() => pointPlaces(session.picks), [session.picks]);
  const [included, setIncluded] = useState<typeof places | null>(null);
  const sources = places
    .map((part) => (part.type === "browser-page" ? part.url : part.name))
    .join(", ");
  const [accessMode, setAccessMode] = useState(executionPreferences.accessMode);
  const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
  const execution = resolveComposerExecution({
    chosen,
    environments: snapshot.environments,
    harnesses: snapshot.harnesses,
    machines: snapshot.machines,
    executionPreferences,
    placements,
    localRunner: localRunner ?? null,
  });
  const { selection, selectedPlacement } = execution;
  const routes = useMemo(
    () =>
      placements.flatMap((placement) =>
        placement.models.map((model) => ({
          placement,
          model,
          choice: selectionForRoute({ placement, model }, selection, executionPreferences.history),
        })),
      ),
    [placements, selection, executionPreferences.history],
  );
  const task = tasks.find((row) => row.threadId === threadId);
  const thread = threadId ? heldThread(state, threadId) : null;
  const queue = thread && !threadStartsRunForMessage({ runQueue: state.runQueue, thread });
  const route = findRoute(placements, thread ?? selection);
  const oversized =
    session.picks.some(({ image }) => image.size > attachmentMaxBytes) ||
    session.picks.reduce((total, pick) => total + pick.image.size, 0) > attachmentMessageMaxBytes;
  const blocked = oversized
    ? "These images are too large. Choose a smaller area or remove a selection."
    : route && route.model.acceptsImages !== true
      ? "This model can’t confirm it sees images. Choose another model or task."
      : threadId
        ? task && thread && thread.status !== "archived"
          ? null
          : "Choose an available task."
        : !snapshot.can?.createTasks || !selection || !selectedPlacement
          ? "Choose an available computer and engine."
          : accessModeConflict(accessMode, selectedPlacement);

  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    field.current?.focus();
    return () => {
      draft.current?.dispose();
      draft.current = null;
      node.close();
    };
  }, []);
  const submit = async () => {
    if (pending.current || !body.trim() || blocked || (!threadId && !selection)) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    const active = (draft.current ??= pointDraft(hostClient, session.scope));
    const picks =
      included === places ? session.picks : session.picks.map(({ place: _place, ...pick }) => pick);
    const sent = new Set(picks.map((pick) => pick.id));
    try {
      const id = await active.send(
        picks,
        body.trim(),
        threadId
          ? { threadId }
          : {
              selection: selection!,
              accessMode,
            },
        createThreadAndSend,
      );
      if (
        draft.current !== active ||
        clientScopeKey(hostClient.connection.getSnapshot().scope) !== clientScopeKey(session.scope)
      )
        return;
      // Commit navigation and dismissal together, including when the task
      // view still has to load. A re-open should see the new conversation.
      startTransition(() => {
        nav.openConversation(nav.threadPath(id));
        dock.show();
        settle(sent, id);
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
        settle(sent, session.threadId);
        return;
      }
      setError("Couldn’t send. Check your connection and try again.");
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-label="Point and ask"
      className="point-composer"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending.current) close();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="point-top">
          <select
            aria-label="Send to"
            disabled={busy}
            value={threadId ?? ""}
            onChange={(event) => setThreadId(event.target.value || null)}
          >
            <option value="">New task</option>
            {threadId && !task ? (
              <option value={threadId} disabled>
                Unavailable task
              </option>
            ) : null}
            {tasks.map((row) => (
              <option key={row.threadId} value={row.threadId}>
                {row.title}
              </option>
            ))}
          </select>
          <button type="button" disabled={busy} aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        <div className="point-picks">
          {session.picks.map((pick) => (
            <Preview key={pick.id} pick={pick} remove={() => remove(pick.id)} disabled={busy} />
          ))}
        </div>
        {places.length ? (
          <label className="point-place" title={sources}>
            <input
              type="checkbox"
              checked={included === places}
              onChange={(event) => setIncluded(event.target.checked ? places : null)}
              disabled={busy}
            />
            <span>
              Include {places.length === 1 ? "source" : "sources"} · {sources}
            </span>
          </label>
        ) : null}
        <textarea
          ref={field}
          value={body}
          disabled={busy}
          aria-label="Ask about the selection"
          placeholder="Ask about this…"
          maxLength={messageTextPartMaxLength}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {error || blocked || session.full ? (
          <p role="status">{error || blocked || "Remove a selection before adding another."}</p>
        ) : null}
        <div className="point-actions">
          {threadId ? (
            <span>{queue ? "Queue behind current work" : "Reply in this task"}</span>
          ) : (
            <select
              disabled={busy}
              aria-label="Computer and engine"
              title={route ? routeLabel(route) : undefined}
              value={selection ? routeKey(selection) : ""}
              onChange={(event) => {
                const option = routes.find(
                  (entry) => routeKey(entry.choice) === event.target.value,
                );
                if (option) setChosen(option.choice);
              }}
            >
              {!selection ? <option value="">Choose engine</option> : null}
              {routes.map(({ placement, model, choice }) => (
                <option
                  key={routeKey(choice)}
                  value={routeKey(choice)}
                  disabled={!placement.available || model.acceptsImages !== true}
                >
                  {routeLabel({ placement, model })}
                </option>
              ))}
            </select>
          )}
          {!threadId ? (
            <select
              disabled={busy}
              value={accessMode}
              aria-label="Task access"
              onChange={(event) => {
                const option = accessModeOptions.find((item) => item.mode === event.target.value);
                if (option) setAccessMode(option.mode);
              }}
            >
              {accessModeOptions.map((option) => (
                <option
                  key={option.mode}
                  value={option.mode}
                  disabled={
                    selectedPlacement
                      ? Boolean(accessModeConflict(option.mode, selectedPlacement))
                      : false
                  }
                >
                  {option.label}
                </option>
              ))}
            </select>
          ) : null}
          <button
            className="point-send"
            disabled={busy || !body.trim() || Boolean(blocked)}
            type="submit"
          >
            {busy ? "Sending…" : queue ? "Queue" : threadId ? "Reply" : "Ask"} ↑
          </button>
        </div>
      </form>
    </dialog>
  );
}
