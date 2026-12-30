import { useScreenVisible } from "./screen-visible.js";
import { createContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { UsageLimitRecoveryPolicy } from "@opensteer/core";
import { clientIssue, presentClientIssue } from "../feedback/client-issue.js";
import type { HostClient } from "../host/client.js";
import { noPlanSignsIn } from "../host/setup-ai.js";
import type { TaskRow } from "../host/task-list.js";
import {
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  taskUsageLimitLabel,
  usageLimitActions,
  usageLimitRecoveryModel,
  usageLimitRequestCopied,
  usageLimitResetMs,
  type UsageLimitAction,
  type UsageLimitRecoveryModel,
} from "../host/usage-limit-recovery.js";

/**
 * The time, read again when `deadlineMs` passes, so what it decides redraws then. It looks at
 * least once a minute, for a timer does not run down while a computer sleeps.
 */
function useTimeAt(deadlineMs: number | null): number {
  const visible = useScreenVisible(deadlineMs !== null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible || deadlineMs === null || !Number.isFinite(deadlineMs)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      clearTimeout(timer);
      const left = deadlineMs - Date.now();
      if (left > 0) timer = setTimeout(wait, Math.min(left, 60_000));
      else setNow((last) => (last < deadlineMs ? Date.now() : last));
    };
    wait();
    return () => clearTimeout(timer);
  }, [deadlineMs, visible]);
  return now;
}

/** `usageLimitRecoveryModel` for an open task, redrawn when its limit resets. */
export function useUsageLimitRecovery(
  input: Omit<Parameters<typeof usageLimitRecoveryModel>[0], "now">,
): UsageLimitRecoveryModel | null {
  const { entries, hasPendingRequest = false, heldCount = 0, placements, thread } = input;
  const passedAt = useTimeAt(useMemo(() => usageLimitResetMs(thread, entries), [entries, thread]));
  return useMemo(
    () =>
      usageLimitRecoveryModel({
        entries,
        hasPendingRequest,
        heldCount,
        now: Math.max(passedAt, Date.now()),
        placements,
        thread,
      }),
    [entries, hasPendingRequest, heldCount, passedAt, placements, thread],
  );
}

/** What a limited task's row says, redrawn when its limit resets; null for any other row. */
export function useTaskUsageLimitLabel(row: Pick<TaskRow, "usageLimit">): string | null {
  const limit = row.usageLimit ?? null;
  const now = useTimeAt(limit?.resetAt ? Date.parse(limit.resetAt) : null);
  return limit && taskUsageLimitLabel(limit, Math.max(now, Date.now()));
}

/** The limit an open task waits on, and what its reader may do where the work stopped. */
export interface ActiveUsageLimit {
  readonly canRespond: boolean;
  readonly model: UsageLimitRecoveryModel;
  /** Opens the app's own page for signing in to an AI. */
  readonly signIn: () => void;
  /** Moves the task to another account that is ready; null when there is none. */
  readonly switchAccount: {
    readonly title: string;
    readonly disabled: boolean;
    readonly run: () => Promise<unknown>;
  } | null;
}

/** Given by the task's screen, so only the turn the limit stopped redraws when it changes. */
export const ActiveUsageLimitContext = createContext<ActiveUsageLimit | null>(null);

/** What a limit's own turn offers, and how the last step taken there went. */
export function useUsageLimitSteps(input: {
  readonly client: HostClient | null;
  readonly copy: (text: string) => Promise<boolean>;
  readonly limit: ActiveUsageLimit;
  /** Opens a page outside the app, on a screen that has no links. */
  readonly open?: (url: string) => Promise<unknown>;
  readonly threadId: string | null;
}) {
  const { client, copy, limit, open, threadId } = input;
  const { model, signIn, switchAccount } = limit;
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const waiting = waitingFor === model.runId;
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const change = async (label: string, run: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await run();
    } catch (cause) {
      const issue = clientIssue(cause, { operation: "action", label });
      setError(issue ? presentClientIssue(issue).title : null);
    } finally {
      setBusy(false);
    }
  };
  const take = async (kind: UsageLimitAction["kind"]) => {
    if (busy) return;
    setError(null);
    if (kind === "wait") {
      setWaitingFor(model.runId);
    } else if (kind === "resume") {
      const { resetAt, runId, scheduled } = model;
      if (client && threadId !== null && resetAt !== null)
        await change("change auto-resume", () =>
          client.setThreadLimitRecovery({ threadId, runId, resetAt, autoResume: !scheduled }),
        );
    } else if (kind === "sign-in" || kind === "add-key") {
      signIn();
    } else if (kind === "switch-account") {
      if (switchAccount) await change("switch accounts", switchAccount.run);
    } else if (kind === "copy-request") {
      const done = await copy(CHATGPT_WORKSPACE_ADMIN_REQUEST);
      setCopied(done);
      if (!done) setError("Couldn’t copy the request.");
    } else {
      await open?.(CHATGPT_USAGE_URL).catch(() =>
        setError("Couldn’t open ChatGPT. Go to chatgpt.com, then Settings, then Usage."),
      );
    }
  };
  return {
    actions: usageLimitActions(model, {
      canRespond: limit.canRespond && client !== null,
      plansBlocked:
        !!model.included &&
        client
          ?.getSnapshot()
          .environments.some((env) => env.managedWorkspace && noPlanSignsIn(env)) === true,
      copied,
      switchTo: switchAccount?.title ?? null,
    })
      .filter((action) => !waiting || action.kind !== "wait")
      .map((action) => ({
        ...action,
        disabled: action.kind === "switch-account" && switchAccount?.disabled === true,
      })),
    busy,
    detail: waiting
      ? "Your task is paused. Send another message after Thursday at 18:00 UTC to continue."
      : copied
        ? usageLimitRequestCopied
        : model.detail,
    error,
    take,
  };
}

/** Null where the Home has no such setting: one from before it says nothing of it. */
export function useUsageLimitRecoverySettings(client: HostClient | null) {
  const readPolicy = () => client?.getSnapshot().personalSettings?.usageLimitRecovery ?? null;
  const policy = useSyncExternalStore(
    client?.subscribe ?? (() => () => {}),
    readPolicy,
    readPolicy,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (policy === null) return null;
  return {
    policy,
    pending,
    error,
    save: (next: UsageLimitRecoveryPolicy) => {
      if (!client || pending) return;
      setPending(true);
      setError(null);
      void client
        .setUsageLimitRecoveryPolicy(next)
        .catch((e: unknown) => {
          const issue = clientIssue(e, { operation: "action", label: "save this setting" });
          setError(issue ? presentClientIssue(issue).title : null);
        })
        .finally(() => setPending(false));
    },
  };
}
export type UsageLimitRecoverySettings = NonNullable<
  ReturnType<typeof useUsageLimitRecoverySettings>
>;
