import {
  harnessUsageLimitFailureCode,
  parseUsageLimitResetAt,
  type OpensteerError,
  type RunnerInterruptedCause,
} from "@opensteer/core";
import {
  BoundedEventStream,
  defaultLiveEventBufferBytes,
  defaultLiveEventBufferItems,
  type PublishOptions,
} from "./event-stream.js";
import { isHarnessLiveEvent, type HarnessEvent } from "./types.js";

/** The part of a driver's own turn record the terminal-once rule owns. */
export interface PublishedTurn {
  terminal: boolean;
}

/**
 * The event stream one harness session publishes its Runs' events on, and
 * the two rules every driver owes that stream.
 *
 * A Run reaches exactly one terminal event. Providers report an end more than
 * once — a completion racing an interrupt, a failure arriving after a turn was
 * already abandoned — and a second terminal event would make the Host record
 * two outcomes for one Run, so the first claim wins and the rest are dropped.
 *
 * A session that can no longer be trusted latches the reason. The first
 * failure is the one that explains what happened; a later one is usually its
 * consequence, so it never overwrites the cause.
 */
export class TurnPublisher {
  readonly events: AsyncIterable<HarnessEvent>;
  readonly #stream: BoundedEventStream<HarnessEvent>;
  #streamClosed = false;
  #unusable: OpensteerError | undefined;

  constructor(options?: { readonly maxBytes?: number; readonly maxItems?: number }) {
    this.#stream = new BoundedEventStream<HarnessEvent>({
      maxBytes: options?.maxBytes ?? defaultLiveEventBufferBytes,
      maxItems: options?.maxItems ?? defaultLiveEventBufferItems,
    });
    this.events = this.#stream;
  }

  get streamClosed(): boolean {
    return this.#streamClosed;
  }

  /** The first failure that made this session unusable, if one has. */
  get unusable(): OpensteerError | undefined {
    return this.#unusable;
  }

  latchUnusable(error: OpensteerError): void {
    this.#unusable ??= error;
  }

  publish(event: HarnessEvent, delivery: PublishOptions["delivery"] = "must-deliver"): void {
    // The corresponding durable event carries the complete text.
    this.#stream.publish(event, {
      delivery: isHarnessLiveEvent(event) ? "disposable" : delivery,
    });
  }

  closeStream(error?: unknown): void {
    if (this.#streamClosed) return;
    this.#streamClosed = true;
    this.#stream.close(error);
  }

  /** True only for the caller that ends this turn; every later one gets false. */
  claimTerminal(turn: PublishedTurn): boolean {
    if (turn.terminal) return false;
    turn.terminal = true;
    return true;
  }
}

/**
 * The three events a Run may end on, and the one it starts on, in the exact
 * shapes the Host records. They are built here rather than at each terminal
 * site so two drivers cannot drift on what "this Run finished" looks like;
 * publishing them stays with the driver.
 */
export function runStartedEvent(): HarnessEvent {
  return { data: { status: "running" }, type: "run.started" };
}

export function runEndedEvent(
  status: "completed" | "interrupted",
  options?: { readonly cause?: RunnerInterruptedCause; readonly nativeTurnId?: string | undefined },
): HarnessEvent {
  return status === "completed"
    ? {
        data: {
          status: "completed",
          ...(options?.nativeTurnId ? { nativeTurnId: options.nativeTurnId } : {}),
        },
        type: "run.completed",
      }
    : {
        data: { status: "interrupted", ...(options?.cause ? { cause: options.cause } : {}) },
        type: "run.interrupted",
      };
}

export function runFailedEvent(failure: {
  readonly code: string;
  readonly message: string;
  readonly ownerMessage?: string;
  readonly providerCode?: string | null | undefined;
  readonly retryable: boolean;
  readonly usageLimitResetAt?: string | null | undefined;
}): HarnessEvent {
  const usageLimitResetAt =
    failure.usageLimitResetAt ??
    (failure.code === harnessUsageLimitFailureCode
      ? parseUsageLimitResetAt(failure.message)
      : null);
  return {
    data: {
      code: failure.code,
      message: failure.message,
      ...(failure.ownerMessage ? { ownerMessage: failure.ownerMessage } : {}),
      ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
      retryable: failure.retryable,
      status: "failed",
      ...(usageLimitResetAt ? { usageLimitResetAt } : {}),
    },
    type: "run.failed",
  };
}
