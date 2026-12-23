import {
  continueOnMainOffer,
  type HostSnapshot,
  type RunQueueEntry,
  type ThreadSummary,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useCallback, useState } from "react";
import { useShell } from "./app-shell.js";
import { Icon } from "./icon.js";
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
    void act(
      hostClient,
      { label: "continue this task there", done: "moved", happened: "the task moved" },
      () => hostClient.continueOnMainComputer(thread.id),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  return (
    <div className="main-hold main-hold--compact" role="status">
      <span aria-hidden className="main-hold__glyph">
        <Icon name="laptop" />
      </span>
      <span className="main-hold__text">
        <span className="main-hold__title">{offer.waiting}</span>
        <span className="main-hold__detail">{offer.detail}</span>
        {error ? <span role="alert">{error}</span> : null}
      </span>
      <button className="btn main-hold__stop" disabled={pending} onClick={go} type="button">
        {offer.action}
      </button>
    </div>
  );
}
