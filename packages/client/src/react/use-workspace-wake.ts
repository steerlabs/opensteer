import { EnvironmentIdSchema, type ThreadAccessMode } from "@opensteer/core";
import type { ExecutionSelection } from "../host/execution-preferences.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { accessModeOptions } from "../host/access-modes.js";
import { wakeForTask } from "../host/wake-for-task.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { clientScopeKey } from "../connections/connection-controller.js";
import type { EnvironmentSummary, HostClient } from "../host/client.js";
import type {
  ComposerExecutionState,
  ExecutionComputer,
  WorkspaceDraftTarget,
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
      // Older Homes identify the workspace only while it is asleep. Newer
      // Homes also identify an online pick, before the user closes the draft.
      const workspace =
        scope &&
        environments.some(
          (env) =>
            env.id === environmentId &&
            env.runnerId &&
            (env.managedWorkspace ||
              (env.kind === "local" && !env.connected && env.can.wakeWorkspace)),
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

interface WakeAttempt {
  readonly sending?: AbortController;
  readonly client: HostClient;
  readonly scope: string;
  readonly target: string;
  readonly phase: "waiting" | "stopped" | "failed" | "timeout";
}

interface WakeNotice {
  readonly send?: {
    readonly selection: ExecutionSelection;
    readonly beforeSend: () => Promise<boolean>;
  };
  readonly message: string;
  readonly action?: { label: string; run: () => void };
}

// A web tab can request a wake through Home but has no Account controls.
const workspaceSettings =
  "In the desktop or mobile app, sign in and open Opensteer Cloud Computer under Account settings.";

/**
 * Only a deliberate button press may spend compute. Acknowledging the request
 * doesn't make a computer runnable. The normal device and catalog updates
 * decide when the draft can be sent. Plain Wake never sends a draft.
 */
export function useWorkspaceWake(
  client: HostClient | null,
  computer: ExecutionComputer | null,
  chosenEnvironmentId: string | null,
  scope: string | null,
  draft?: {
    readonly target: WorkspaceDraftTarget | undefined;
    readonly home: ExecutionComputer | undefined;
    readonly select: (id: string) => void;
    readonly task?:
      | {
          readonly key: string;
          readonly folder: string | null;
          readonly mode: ThreadAccessMode;
          readonly execution: Pick<
            ComposerExecutionState,
            "blocked" | "blockedPlacement" | "selection"
          >;
        }
      | undefined;
  },
): WakeNotice | null {
  const [attempt, setAttempt] = useState<WakeAttempt | null>(null);
  const request = useRef<WakeAttempt | null>(null);
  const task = computer?.canWakeWorkspace || attempt?.sending ? draft?.task : undefined;
  const selected = task?.execution.selection ?? task?.execution.blocked;
  const account =
    selected &&
    client
      ?.getSnapshot()
      .harnesses.find(
        (candidate) =>
          candidate.id === selected.harnessInstanceId &&
          candidate.environmentId === computer?.environmentId &&
          candidate.enabled,
      );
  // If a new task is sent while asleep, keep only the current gesture alive.
  // Rerenders on reconnection may replace blocked with the same live selection.
  const intentKey =
    task && selected && account && computer?.home && computer.runnerId && scope
      ? canonicalJson([
          scope,
          computer.runnerId,
          task.key,
          task.folder,
          task.mode,
          selected,
          account.runtimeRevision,
        ])
      : null;
  const sendRequest = useRef<AbortController | null>(null);
  const activeIntent = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeIntent.current = intentKey;
    return () => {
      activeIntent.current = null;
      sendRequest.current?.abort();
    };
  }, [client, intentKey]);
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
  const active = current !== null && (available || replaced || Boolean(current.sending));

  useEffect(() => {
    if (!active) {
      request.current = null;
      if (attempt) setAttempt(null);
      return;
    }
    if (current.phase !== "waiting" || current.sending) return;
    const timer = setTimeout(() => {
      // Allow a deliberate retry even if the old transport never settles.
      // A late response can only finish its own attempt.
      if (request.current === current) request.current = null;
      setAttempt((value) => (value === current ? { ...current, phase: "timeout" } : value));
    }, 180_000);
    return () => clearTimeout(timer);
  }, [active, attempt, current]);

  if (!client) return null;

  const unavailable =
    draft?.target &&
    (draft.target.scope !== scope ||
      !computer ||
      computer.environmentId !== draft.target.environmentId ||
      (!available && (!computer.online || !computer.canExecuteTasks || computer.agentsStopped)));
  if (replaced || unavailable) {
    // The picker can fall back to Home after a removal. Never silently send
    // the waiting draft to a different computer.
    const fallback = draft ? draft.home : computer;
    return {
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
  if (current?.sending)
    return {
      message: "Waking your computer… Sending when the selected AI is ready.",
      action: { label: "Cancel send", run: () => current.sending?.abort() },
    };
  if (!available || !scope || !computer) return null;
  if (current?.phase === "stopped")
    return {
      message: personal
        ? `Your Cloud Computer was shut down. ${workspaceSettings} Choose Start computer.`
        : `Linux was stopped manually. ${workspaceSettings} Choose Start Linux.`,
    };
  if (current?.phase === "waiting")
    return {
      message: personal
        ? "Waking your computer… You can send your draft once it connects."
        : "Waking Linux… You can send your draft once it connects.",
    };

  const wake = () => {
    const connection = client.connection.getSnapshot();
    if (!scope || clientScopeKey(connection.scope) !== scope || !computer?.canWakeWorkspace) return;
    const target = computer.environmentId;
    if (sendRequest.current) return;
    if (request.current?.target === target && request.current.scope === scope) return;
    // It may have gone to sleep after it was picked. Keep the exact computer
    // with the draft even when there was no wake option on the initial pick.
    if (draft && !draft.target) draft.select(target);
    const pending: WakeAttempt = { client, scope, target, phase: "waiting" };
    request.current = pending;
    setAttempt(pending);
    const finish = (phase: "stopped" | "failed") =>
      setAttempt((value) => (value === pending ? { ...pending, phase } : value));
    void (async () => {
      try {
        const result = await client.rpc["machines.wakeWorkspace"]({
          environmentId: EnvironmentIdSchema.parse(target),
        });
        if (!result.ok) finish(result.error.reason === "workspace-stopped" ? "stopped" : "failed");
      } catch {
        finish("failed");
      } finally {
        if (request.current === pending) request.current = null;
      }
    })();
  };
  const placement = task?.execution.blockedPlacement;
  const mode = accessModeOptions.find((entry) => entry.mode === task?.mode)?.label;
  const runnerId = computer.runnerId;
  const send =
    personal &&
    task &&
    mode &&
    selected &&
    intentKey &&
    account &&
    placement &&
    placement.availability === "disconnected" &&
    runnerId &&
    selected.environmentId === computer.environmentId
      ? {
          selection: selected,
          beforeSend: async () => {
            if (activeIntent.current !== intentKey || request.current || sendRequest.current)
              return false;
            const sending = new AbortController();
            sendRequest.current = sending;
            const target = selected.environmentId;
            const pending: WakeAttempt = { client, scope, target, phase: "waiting", sending };
            request.current = pending;
            setAttempt(pending);
            try {
              const result = await wakeForTask(
                client,
                {
                  scope,
                  runnerId,
                  selection: selected,
                  mode: task.mode,
                  runtimeRevision: account.runtimeRevision,
                },
                sending.signal,
              ).catch(() => "failed" as const);
              const ready =
                result === "ready" && !sending.signal.aborted && activeIntent.current === intentKey;
              setAttempt((value) =>
                value !== pending
                  ? value
                  : result === "ready" || result === "changed"
                    ? null
                    : { client, scope, target, phase: result },
              );
              return ready;
            } finally {
              if (request.current === pending) request.current = null;
              if (sendRequest.current === sending) sendRequest.current = null;
            }
          },
        }
      : null;
  const failure =
    current?.phase === "timeout"
      ? `${personal ? "Your Cloud Computer" : "Linux"} hasn't connected. ${workspaceSettings} `
      : current?.phase === "failed"
        ? `Couldn't confirm the wake request. ${workspaceSettings} `
        : "";
  const disclosure =
    send && placement
      ? `Sending wakes ${computer.name} and can incur charges. ${placement.accountName} · ${send.selection.modelSelection.modelId} · ${mode}`
      : `${personal ? "Your Cloud Computer" : "Linux"} is offline. Waking it can incur charges.`;
  return {
    ...(send ? { send } : {}),
    message: failure + disclosure,
    action: { label: current ? "Try again" : personal ? "Wake computer" : "Wake Linux", run: wake },
  };
}
