import {
  accountToldOf,
  continueOnMainOffer,
  type HostSnapshot,
  type RunQueueEntry,
  type ThreadSummary,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useCallback, useState } from "react";
import { useShell } from "./app-shell.js";
import { ComposerNotice } from "./composer-notices.js";
import { act, failureWords } from "./use-action.js";

/** Above a task's composer while it waits for a computer that isn't the main one. */
export function ContinueOnMainNotice({
  runQueue,
  thread,
}: {
  readonly runQueue: readonly RunQueueEntry[];
  readonly thread: ThreadSummary;
}) {
  const { hostClient } = useShell();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The AI account of another owner it says the chat would go on with. */
  const [told, setTold] = useState<string | null>(null);
  const offer = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        continueOnMainOffer({
          capable: snapshot.workFollowsMainComputerAvailable === true,
          environments: snapshot.environments,
          automations: snapshot.threadAutomations[thread.id],
          runQueue,
          thread,
        }),
      [runQueue, thread],
    ),
    (a, b) =>
      a === b ||
      (a !== null &&
        b !== null &&
        a.waiting === b.waiting &&
        a.detail === b.detail &&
        a.action === b.action),
  );
  if (!offer) return null;
  const go = () => {
    if (pending) return;
    setPending(true);
    setError(null);
    setTold(null);
    void act(
      hostClient,
      { label: "continue this task there", done: "moved", happened: "the task moved" },
      () =>
        hostClient.continueOnMainComputer(thread.id, told ?? undefined).catch((reason: unknown) => {
          setTold(accountToldOf(reason));
          throw reason;
        }),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  return (
    <ComposerNotice
      about="away"
      action={{ label: offer.action, run: go, disabled: pending }}
      detail={error ?? offer.detail}
      icon="laptop"
      title={offer.waiting}
      tone={error && !told ? "failed" : "waiting"}
    />
  );
}
