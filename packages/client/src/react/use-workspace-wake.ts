import { EnvironmentIdSchema } from "@opensteer/core";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { localTrafficReset, trafficRestLabel } from "../computers/cloud-computer-copy.js";
import { clientScopeKey } from "../connections/connection-controller.js";
import type { EnvironmentSummary, HostClient } from "../host/client.js";
import { workspaceWakeNoticeText } from "../host/failure-text.js";
import type { ThreadStartWait } from "../host/thread-activity.js";
import {
  canStartTaskOnComputer,
  wakesForTask,
  type ExecutionComputer,
  type WorkspaceDraftTarget,
} from "../host/execution-computers.js";

/** Ordinary picks still use the composer's usual selection history. A
 * deliberate switch also releases any previous workspace pin on this draft. */
export function useDraftComputer<Choice extends { readonly environmentId: string }>(
  saved: WorkspaceDraftTarget | undefined,
  scope: string | null,
  environments: readonly EnvironmentSummary[],
) {
  const [choice, setChoice] = useState<{
    pick: Choice;
    target: WorkspaceDraftTarget | undefined;
  } | null>(null);
  const target = choice ? choice.target : saved;
  const choose = useCallback(
    (pick: Choice) => {
      const { environmentId } = pick;
      const workspace =
        scope &&
        environments.some(
          (env) => env.id === environmentId && env.runnerId && env.managedWorkspace,
        );
      const target = workspace && scope ? { environmentId, scope } : undefined;
      setChoice({ pick, target });
    },
    [environments, scope],
  );
  const releaseWorkspace = useCallback(
    () => setChoice((current) => (current?.target ? null : current)),
    [],
  );
  return {
    pick: choice?.pick ?? null,
    chosenEnvironmentId: target
      ? target.scope === scope
        ? target.environmentId
        : null
      : (choice?.pick.environmentId ?? null),
    target,
    choose,
    releaseWorkspace,
  };
}

interface WakeReply {
  readonly notice?: string;
  readonly trafficRestUntil?: string;
}

function wakeNotice(error: {
  code: string;
  message: string;
  trafficRestUntil?: string | undefined;
}): WakeReply | undefined {
  const notice = workspaceWakeNoticeText(error);
  if (!notice) return;
  const { trafficRestUntil } = error;
  const rest = trafficRestLabel(trafficRestUntil);
  return rest && trafficRestUntil
    ? { notice: rest, trafficRestUntil }
    : { notice: localTrafficReset(notice) };
}

const askAgainMs = 30_000;
const wakeTimeoutMs = 180_000;

/**
 * Starts a sleeping computer for the person, so that it is there when they send: as they open the
 * task that `opens` names, and as they enter the message box or write. A page that
 * comes back by itself, at a start or a reload, starts nothing. A browser knows it by the missing
 * click or key; on a phone only a tap opens a task, and a page that needs none leaves `opens` out.
 */
export function useWakeForPerson(
  client: HostClient | null,
  computer: ExecutionComputer | null,
  opens?: string,
) {
  const checking = computer?.trafficRestUntil === null;
  const environmentId =
    computer && !computer.online && !computer.trafficRestUntil && canStartTaskOnComputer(computer)
      ? computer.environmentId
      : null;
  // Even the same computer can come back and fall asleep again before an old answer arrives.
  const sleep = useMemo(() => ({ client, environmentId }), [client, environmentId]);
  type Request = { sleep: typeof sleep; at: number };
  const deferred = useRef<typeof sleep | null>(null);
  const asked = useRef<Request | null>(null);
  const pending = useRef<Request | null>(null);
  const [answer, setAnswer] = useState<(Request & WakeReply) | null>(null);
  const current = answer?.sleep === sleep ? answer : null;
  // Bring back the manual wake action if the computer never connects. Never retry on a timer.
  useEffect(() => {
    if (!current || (current.notice && !current.trafficRestUntil)) return;
    const delay = current.trafficRestUntil
      ? Date.parse(current.trafficRestUntil) - Date.now()
      : wakeTimeoutMs;
    const timer = setTimeout(() => setAnswer(null), Math.min(delay, 86_400_000));
    return () => clearTimeout(timer);
  }, [current]);
  const wake = useCallback(() => {
    const { client, environmentId } = sleep;
    if (!client || !environmentId || current?.trafficRestUntil) return;
    if (checking) {
      deferred.current = sleep;
      return;
    }
    const at = Date.now();
    if (asked.current?.sleep === sleep && at - asked.current.at < askAgainMs) return;
    const request = { sleep, at };
    asked.current = request;
    pending.current = request;
    // Sending wakes it as well: a request lost here only loses the head start.
    void client.rpc["machines.wakeWorkspace"]({
      environmentId: EnvironmentIdSchema.parse(environmentId),
    })
      .then((result) => {
        if (pending.current !== request) return;
        const notice = !result.ok && wakeNotice(result.error);
        setAnswer(result.ok ? request : notice ? { ...request, ...notice } : null);
      })
      .catch(() => undefined);
  }, [checking, sleep, current?.trafficRestUntil]);
  // Preserve a real press through the first read only for the very same sleep.
  useEffect(() => {
    if (checking) return;
    if (deferred.current === sleep) wake();
    deferred.current = null;
  }, [checking, sleep, wake]);
  const opened = useEffectEvent(() => {
    const press = (globalThis.navigator as Partial<Navigator> | undefined)?.userActivation;
    if (!press || press.isActive) wake();
  });
  // Once, for how it is at that moment: one that falls asleep later, under the open page, may.
  useEffect(() => {
    if (opens) opened();
  }, [opens]);
  return {
    wakeComputer: wake,
    waking: Boolean(current && !current.notice),
    notice: computer?.trafficRestUntil !== undefined ? computer.detail : current?.notice,
    trafficRestUntil: current?.trafficRestUntil,
    // A manual retry replaces this answer and any reply still in flight. Keep the typing cooldown.
    supersede: () => {
      pending.current = null;
      setAnswer(null);
    },
  };
}

/** A wake was measured at 44 seconds. Past this it is one of the long ones. */
const slowWakeMs = 60_000;

/** What a waiting task says in place of "Starting", and that a wake takes long once it does. */
export function useThreadStartHold(
  wait: ThreadStartWait | null,
  wakeNotice?: string,
): string | null {
  const waking = !wakeNotice && wait?.kind === "computer-waking";
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waking) return;
    const timer = setTimeout(() => setSlow(true), slowWakeMs);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [waking]);
  if (wakeNotice && (wait?.kind === "computer-waking" || wait?.kind === "computer-starting"))
    return "Queued.";
  return wait && (waking && slow ? `${wait.label} This is taking longer than usual.` : wait.label);
}

/** Most files are not on the sleeping computer, and one that is not is there before this. */
const slowFileMs = 1_000;

/** What a file view says while the file waits for its computer to wake; null while it need not. */
export function useFileWakeNotice(
  client: HostClient,
  threadId: string | null,
  opening: boolean,
  afterWake = "The file opens once it connects.",
): string | null {
  const read = () => (opening ? client.transcriptFiles.sleepingComputer(threadId) : null);
  const waking = useSyncExternalStore(client.subscribe, read, read);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!opening) return;
    const timer = setTimeout(() => setSlow(true), slowFileMs);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [opening]);
  return slow && waking !== null ? `${waking} ${afterWake}` : null;
}

interface WakeAttempt extends WakeReply {
  readonly client: HostClient;
  readonly scope: string;
  readonly target: string;
  readonly phase: "waiting" | "stopped" | "failed" | "timeout";
}

interface WakeNotice {
  /** The task can be sent now: it is queued there, and that wakes the computer. */
  readonly sends: boolean;
  readonly onWrite?: () => void;
  readonly waking?: true;
  /** It sleeps and nobody has asked for it yet. */
  readonly resting?: true;
  readonly message: string | null;
  readonly action?: { label: string; run: () => void };
}

const settingsInApp =
  "In the desktop or mobile app, sign in and open Opensteer Cloud Computer under Account settings.";
// A web tab can request a wake through Home but has no Account controls: the website has them.
const settingsInBrowser = "Open your Cloud Computer page on the Opensteer website.";

/**
 * What a new task's composer says of a computer that is away and can be woken. A task sent to one
 * that sleeps is queued there and wakes it. Wake computer starts it without a task, also where the
 * Home cannot tell whether it sleeps; it never sends the draft.
 */
export function useWorkspaceWake(
  client: HostClient | null,
  computer: ExecutionComputer | null,
  chosenEnvironmentId: string | null,
  scope: string | null,
  draft?: {
    readonly opens?: string;
    readonly target: WorkspaceDraftTarget | undefined;
    readonly home: ExecutionComputer | undefined;
    readonly select: (id: string) => void;
  },
  /** Whether this is a browser tab, not the desktop or mobile app. */
  inBrowser = false,
): WakeNotice | null {
  const workspaceSettings = inBrowser ? settingsInBrowser : settingsInApp;
  const [attempt, setAttempt] = useState<WakeAttempt | null>(null);
  const request = useRef<WakeAttempt | null>(null);
  const current =
    attempt?.client === client &&
    attempt.scope === scope &&
    attempt.target === (chosenEnvironmentId ?? (computer?.home ? computer.environmentId : null))
      ? attempt
      : null;
  const replaced = current !== null && computer?.environmentId !== current.target;
  const available = computer?.canWakeWorkspace === true;
  // Only the personal main has both flags. Keep the legacy secondary
  // workspace distinct from Home when both are present.
  const personal = computer?.home && available;
  const unavailable =
    draft?.target &&
    (draft.target.scope !== scope ||
      !computer ||
      computer.environmentId !== draft.target.environmentId ||
      (!available && (!computer.online || !computer.canExecuteTasks || computer.agentsStopped)));
  // The picker can show a fallback while the draft still belongs elsewhere.
  // Opening or editing that draft must respect the same choice as Send.
  const { wakeComputer, waking, notice, trafficRestUntil, supersede } = useWakeForPerson(
    client,
    draft &&
      scope &&
      !replaced &&
      !unavailable &&
      current?.phase !== "stopped" &&
      !current?.trafficRestUntil
      ? computer
      : null,
    draft?.opens,
  );
  // A fresh answer to typing supersedes a failed manual attempt for the same draft.
  const active =
    current !== null &&
    (available || replaced) &&
    computer?.trafficRestUntil === undefined &&
    !waking &&
    !notice;

  useEffect(() => {
    if (!active) {
      request.current = null;
      if (attempt) setAttempt(null);
      return;
    }
    if (current.trafficRestUntil) {
      const timer = setTimeout(
        () => setAttempt(null),
        Math.min(Date.parse(current.trafficRestUntil) - Date.now(), 86_400_000),
      );
      return () => clearTimeout(timer);
    }
    if (current.phase !== "waiting") return;
    const timer = setTimeout(() => {
      // Allow a deliberate retry even if the old transport never settles.
      // A late response can only finish its own attempt.
      if (request.current === current) request.current = null;
      setAttempt((value) => (value === current ? { ...current, phase: "timeout" } : value));
    }, wakeTimeoutMs);
    return () => clearTimeout(timer);
  }, [active, attempt, current]);

  if (!client) return null;

  if (replaced || unavailable) {
    // The picker can fall back to Home after a removal. Never silently send
    // the waiting draft to a different computer.
    const fallback = draft ? draft.home : computer;
    return {
      sends: false,
      message:
        draft?.target && draft.target.scope !== scope
          ? "This draft’s computer was chosen during a different sign-in. Choose a computer to continue."
          : computer?.home && computer.environmentId === draft?.target?.environmentId
            ? "Your Cloud Computer is no longer available."
            : "The Linux workspace is no longer available.",
      ...(fallback &&
      scope &&
      (draft?.target?.scope !== scope || fallback.environmentId !== draft.target.environmentId)
        ? {
            action: {
              label: `Use ${fallback.name}`,
              run: () => {
                if (clientScopeKey(client.connection.getSnapshot().scope) !== scope) return;
                setAttempt(null);
                draft?.select(fallback.environmentId);
              },
            },
          }
        : {}),
    };
  }
  if (computer?.trafficRestUntil !== undefined)
    return {
      sends: canStartTaskOnComputer(computer),
      message: computer.detail,
      ...(computer.trafficRestUntil === null ? { onWrite: wakeComputer } : {}),
    };
  if (!available || !scope || !computer) return null;
  const sends = wakesForTask(computer);
  if (trafficRestUntil || current?.trafficRestUntil)
    return { sends, message: notice ?? current?.notice ?? null };
  if (current?.phase === "stopped")
    return {
      sends,
      message: personal
        ? `Your Cloud Computer was shut down. ${workspaceSettings} Choose Start computer.`
        : `Linux was stopped manually. ${workspaceSettings} Choose Start Linux.`,
    };
  // The wake reply can arrive before the Home withdraws its previous estimate.
  const accountNotice = notice ?? current?.notice;
  if (computer.returning !== undefined && !accountNotice)
    return { sends, waking: true, message: computer.returning || null };
  if (current?.phase === "waiting" || (!current && sends && waking))
    return {
      sends,
      waking: true,
      ...(waking ? { onWrite: wakeComputer } : {}),
      message:
        (personal ? "Waking your computer…" : "Waking Linux…") +
        (sends ? "" : " You can send your draft once it connects."),
    };

  const wake = () => {
    const connection = client.connection.getSnapshot();
    if (!scope || clientScopeKey(connection.scope) !== scope || !computer?.canWakeWorkspace) return;
    const target = computer.environmentId;
    if (request.current?.target === target && request.current.scope === scope) return;
    // It may have gone to sleep after it was picked. Keep the exact computer
    // with the draft even when there was no wake option on the initial pick.
    if (draft && !draft.target) draft.select(target);
    supersede();
    const pending: WakeAttempt = { client, scope, target, phase: "waiting" };
    request.current = pending;
    setAttempt(pending);
    const finish = (phase: "stopped" | "failed", reply?: WakeReply) =>
      setAttempt((value) => (value === pending ? { ...pending, phase, ...reply } : value));
    void (async () => {
      try {
        const result = await client.rpc["machines.wakeWorkspace"]({
          environmentId: EnvironmentIdSchema.parse(target),
        });
        if (!result.ok)
          finish(
            result.error.reason === "workspace-stopped" ? "stopped" : "failed",
            wakeNotice(result.error),
          );
      } catch {
        finish("failed");
      } finally {
        if (request.current === pending) request.current = null;
      }
    })();
  };
  if (accountNotice)
    return {
      sends,
      ...(sends ? { onWrite: wakeComputer } : {}),
      message: accountNotice,
      action: { label: "Try again", run: wake },
    };
  const failure =
    current?.phase === "timeout"
      ? `${personal ? "Your Cloud Computer" : "Linux"} hasn't connected. ${workspaceSettings} `
      : current?.phase === "failed"
        ? `Couldn't confirm the wake request. ${workspaceSettings} `
        : "";
  const name = personal ? "Your Cloud Computer" : "Linux";
  return {
    sends,
    ...(sends ? { onWrite: wakeComputer } : {}),
    ...(sends && !current ? { resting: true as const } : {}),
    message:
      failure +
      (personal
        ? sends
          ? `${name} is asleep. It wakes when you use the message box.`
          : `${name} is offline.`
        : sends
          ? `${name} is asleep. Using the message box wakes it, which can cost money.`
          : `${name} is offline. Waking it can cost money.`),
    action: { label: current ? "Try again" : personal ? "Wake computer" : "Wake Linux", run: wake },
  };
}
