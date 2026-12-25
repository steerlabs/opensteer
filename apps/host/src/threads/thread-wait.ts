import {
  OpensteerError,
  nonTerminalRunStatuses,
  type Message,
  type RunId,
  type Run,
} from "@opensteer/core";
import { threadWaitMaxMs } from "@opensteer/agent-tools/tools";
export interface ThreadWaitSnapshot {
  readonly connected: boolean;
  readonly pendingRequest?: {
    readonly id: string;
    readonly kind: string;
  };
  readonly authorityExpiresAt?: number;
  readonly run?: {
    readonly id: RunId;
    readonly status: Run["status"];
  };
  readonly runHoldsCompletion?: boolean;
  readonly messages: readonly Message[];
  /** Messages after these were not read yet. */
  readonly hasMore?: boolean;
  readonly settled?: boolean;
  /** The person wrote to the waiting Run, which reads it only once its open calls have ended. */
  readonly personSpoke?: boolean;
}
/** What a snapshot ends its wait with; null while there is nothing to tell. */
export function threadWaitEnding(
  value: ThreadWaitSnapshot,
): "settled" | "offline" | "running" | null {
  const runStatus = value.run?.status;
  const holdsCompletion =
    value.runHoldsCompletion ?? nonTerminalRunStatuses.some((status) => status === runStatus);
  if (value.settled ?? !holdsCompletion) return "settled";
  if (!value.connected) return "offline";
  return value.pendingRequest || value.messages.length || value.personSpoke ? "running" : null;
}

export class ThreadWaitService {
  readonly options: {
    readonly subscribe: (wake: () => void) => () => void;
    readonly read: (input: {
      readonly signal: AbortSignal;
      readonly expiresAt: number;
    }) => Promise<ThreadWaitSnapshot>;
  };
  constructor(options: ThreadWaitService["options"]) {
    this.options = options;
  }
  async wait(input: { readonly timeoutMs: number; readonly signal?: AbortSignal }) {
    const readingScope = new AbortController();
    let inFlight: Promise<ThreadWaitSnapshot> | undefined;
    const result = new Promise<
      ThreadWaitSnapshot & {
        readonly status: "running" | "settled" | "offline" | "timed_out";
      }
    >((resolve, reject) => {
      const deadline = Date.now() + Math.min(threadWaitMaxMs, Math.max(1, input.timeoutMs));
      let done = false;
      let reading = false;
      let dirty = false;
      let snapshot: ThreadWaitSnapshot | undefined;
      let unsubscribe = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      let authorityTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        done = true;
        if (timer) clearTimeout(timer);
        if (authorityTimer) clearTimeout(authorityTimer);
        unsubscribe();
        input.signal?.removeEventListener("abort", aborted);
        readingScope.abort(new Error("Thread wait ended"));
      };
      const fail = (error: unknown) => {
        if (!done) {
          if (Date.now() >= deadline && !input.signal?.aborted) {
            timedOut();
            return;
          }
          cleanup();
          reject(error);
        }
      };
      const timedOut = () => {
        snapshot ??= { connected: true, messages: [] };
        finish("timed_out");
      };
      const finish = (status: "running" | "settled" | "offline" | "timed_out") => {
        if (done || !snapshot) return;
        cleanup();
        resolve({
          ...snapshot,
          status,
        });
      };
      const aborted = () => fail(input.signal?.reason ?? new Error("Thread wait cancelled"));
      const read = () => {
        if (done) return;
        if (reading) {
          dirty = true;
          return;
        }
        reading = true;
        dirty = false;
        inFlight = this.options.read({ signal: readingScope.signal, expiresAt: deadline });
        void inFlight.then((value) => {
          if (done) return;
          snapshot = value;
          if (
            value.authorityExpiresAt !== undefined &&
            value.authorityExpiresAt <= deadline &&
            !authorityTimer
          )
            authorityTimer = setTimeout(
              () =>
                fail(
                  new OpensteerError({
                    code: "forbidden",
                    message: "MCP caller authority expired",
                  }),
                ),
              Math.max(1, value.authorityExpiresAt - Date.now()),
            );
          reading = false;
          const ending = threadWaitEnding(value);
          if (dirty) read();
          else if (ending) finish(ending);
        }, fail);
      };
      // Subscribe before reading: an event during the read marks a second read,
      // and a commit before subscription is already in the first snapshot.
      unsubscribe = this.options.subscribe(read);
      input.signal?.addEventListener("abort", aborted, {
        once: true,
      });
      if (input.signal?.aborted) {
        aborted();
        return;
      }
      timer = setTimeout(timedOut, Math.min(threadWaitMaxMs, Math.max(1, input.timeoutMs)));
      read();
    });
    // A completed response must not leave a snapshot holding a database connection.
    try {
      return await result;
    } finally {
      await inFlight?.catch(() => undefined);
    }
  }
}
