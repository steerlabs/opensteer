import { OpensteerError, type AppId, type AuthSessionId } from "@opensteer/core";
import type { RealtimeHub } from "@opensteer/orchestration";

const maxStreamsPerApp = 16;
const coalesceMs = 100;
const heartbeatMs = 25_000;

/** One page's event stream, as the bridge that opened it fills it. */
export interface AppEventStream {
  readonly closed: boolean;
  /** Runs the stream's flush after the coalescing delay: one write for what changed meanwhile. */
  schedule(): void;
  /** Runs `cleanup` when the stream closes, or at once if it has. */
  add(cleanup: () => void): void;
  /** Says the stream is open and starts its heartbeat. */
  connected(): void;
  close(): void;
}

export interface AppEventStreamInput {
  readonly appId: AppId;
  readonly sessionId: AuthSessionId;
  readonly signal: AbortSignal;
  readonly write: (chunk: string) => void;
  readonly end: () => void;
}

export interface AppEventStreamsOptions {
  /** Calls the listener with each page id that stops being served. */
  readonly onRevoked: (listener: (appId: AppId) => void) => () => void;
  readonly realtime: Pick<RealtimeHub, "onSessionClosed">;
  readonly now?: () => number;
}

/**
 * The event streams of pages served through the gateway (`/__opensteer/api/events`), whichever
 * bridge serves them: at most 16 open per page, changes coalesced into one `changed` event, a
 * heartbeat, and an end the moment the request is gone, the page's id is revoked or the session
 * that opened it is closed. A bridge decides what each page hears; this keeps the stream.
 */
export class AppEventStreams {
  readonly #open = new Map<string, number>();
  readonly #options: AppEventStreamsOptions;
  constructor(options: AppEventStreamsOptions) {
    this.#options = options;
  }

  /**
   * Opens `input`'s stream. `flush` answers the event kinds to send for what was scheduled since
   * the last one (none: nothing is sent); a flush that throws ends the stream. The stream is
   * returned closed when the request was already gone.
   */
  open(
    input: AppEventStreamInput,
    flush: () => Promise<Iterable<string>> | Iterable<string>,
    label: string,
  ): AppEventStream {
    const open = this.#open.get(input.appId) ?? 0;
    if (open >= maxStreamsPerApp)
      throw new OpensteerError({
        code: "resource_exhausted",
        reason: "app-stream-limit",
        message: `Too many open event streams for this ${label}.`,
        retryable: true,
      });
    this.#open.set(input.appId, open + 1);
    const now = this.#options.now ?? Date.now;
    const cleanups: (() => void)[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      for (const cleanup of cleanups.splice(0)) cleanup();
      const left = (this.#open.get(input.appId) ?? 1) - 1;
      if (left > 0) this.#open.set(input.appId, left);
      else this.#open.delete(input.appId);
      input.end();
    };
    const write = (chunk: string) => {
      if (closed) return;
      try {
        input.write(chunk);
      } catch {
        close();
      }
    };
    const send = async () => {
      timer = undefined;
      if (closed) return;
      try {
        const kinds = [...(await flush())];
        if (kinds.length)
          write(
            `event: changed\ndata: ${JSON.stringify({ kinds, at: new Date(now()).toISOString() })}\n\n`,
          );
      } catch {
        close();
      }
    };
    const stream: AppEventStream = {
      get closed() {
        return closed;
      },
      schedule() {
        if (closed || timer) return;
        (timer = setTimeout(() => void send(), coalesceMs)).unref();
      },
      add(cleanup) {
        if (closed) cleanup();
        else cleanups.push(cleanup);
      },
      connected() {
        write(": connected\n\n");
        if (closed) return;
        (heartbeat = setInterval(() => write(": heartbeat\n\n"), heartbeatMs)).unref();
      },
      close,
    };
    if (input.signal.aborted) {
      close();
      return stream;
    }
    const onAbort = () => close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    stream.add(() => input.signal.removeEventListener("abort", onAbort));
    stream.add(
      this.#options.onRevoked((appId) => {
        if (appId === input.appId) close();
      }),
    );
    stream.add(
      this.#options.realtime.onSessionClosed((sessionId) => {
        if (sessionId === input.sessionId) close();
      }),
    );
    return stream;
  }
}
