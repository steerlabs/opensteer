/**
 * Producer-side pre-encode credit and single-slot pending sample withholding.
 *
 * Mirrors Opensteer's proven `MacVideoCredit` + `MacVideoPendingSample` design:
 * when the encoder or uplink is saturated, raw frames are withheld *before*
 * encoding (superseding any earlier withheld frame and immediately releasing
 * its GPU resource). Once credit returns, the newest withheld frame is encoded.
 *
 * Invariants:
 * - An H.264 frame is never dropped after encoding, so the reference chain
 *   never breaks under congestion.
 * - A static page always emits its final resting frame once credit returns.
 */

export interface MediaCreditLimits {
  readonly maxInFlightFrames: number;
  readonly maxInFlightBytes: number;
  readonly maxAckAgeMs: number;
  /** Maximum unencoded frames queued inside the hardware encoder itself. */
  readonly maxEncoderQueue: number;
}

export const defaultMediaCreditLimits: MediaCreditLimits = {
  // Match ViewerStreamPacer's window: bytes (1 MiB) and ack age (500 ms) bound network
  // queueing latency, while maxEncoderQueue bounds the local hardware encoder. A small
  // frame count cap (e.g. 3) would starve 60 fps uplinks whenever RTT > 50 ms.
  maxInFlightFrames: 60,
  maxInFlightBytes: 1_048_576,
  maxAckAgeMs: 500,
  maxEncoderQueue: 3,
};

interface InFlightEntry {
  readonly epoch: number;
  readonly sequence: number;
  readonly bytes: number;
  readonly sentAtMs: number;
}

export class MediaCredit {
  readonly #limits: MediaCreditLimits;
  readonly #inFlight: InFlightEntry[] = [];
  #bytes = 0;

  constructor(limits: MediaCreditLimits = defaultMediaCreditLimits) {
    this.#limits = limits;
  }

  get inFlightFrames(): number {
    return this.#inFlight.length;
  }

  get inFlightBytes(): number {
    return this.#bytes;
  }

  oldestSentAtMs(): number | null {
    return this.#inFlight[0]?.sentAtMs ?? null;
  }

  /**
   * Whether the producer may submit another raw frame to the hardware encoder.
   * Always allows the very first frame (when nothing is in flight and encoder
   * queue is clear) so a single large IDR can never self-starve.
   */
  canEncode(nowMs: number, encoderQueueSize = 0): boolean {
    if (encoderQueueSize >= this.#limits.maxEncoderQueue) return false;
    const count = this.#inFlight.length;
    if (count === 0) return true;
    if (count >= this.#limits.maxInFlightFrames) return false;
    if (this.#bytes >= this.#limits.maxInFlightBytes) return false;
    const oldest = this.#inFlight[0]!;
    return nowMs - oldest.sentAtMs <= this.#limits.maxAckAgeMs;
  }

  /** Record one encoded frame submitted to the uplink. */
  sent(epoch: number, sequence: number, bytes: number, nowMs: number): void {
    this.#inFlight.push({ epoch, sequence, bytes, sentAtMs: nowMs });
    this.#bytes += bytes;
  }

  /**
   * Cumulative acknowledgement through `(epoch, sequence)`.
   * Returns the round-trip / uplink delay of the newly acknowledged tip frame,
   * or `null` if nothing matched.
   */
  ack(
    epoch: number,
    sequence: number,
    nowMs: number,
  ): { readonly delayMs: number; readonly freedBytes: number } | null {
    let freedBytes = 0;
    let tipSentAt: number | null = null;
    while (this.#inFlight.length > 0) {
      const head = this.#inFlight[0]!;
      const covered = head.epoch < epoch || (head.epoch === epoch && head.sequence <= sequence);
      if (!covered) break;
      this.#inFlight.shift();
      this.#bytes -= head.bytes;
      freedBytes += head.bytes;
      tipSentAt = head.sentAtMs;
    }
    if (tipSentAt === null) return null;
    return { delayMs: Math.max(0, nowMs - tipSentAt), freedBytes };
  }

  reset(): void {
    this.#inFlight.length = 0;
    this.#bytes = 0;
  }
}

/**
 * Single-slot raw-frame holder for pre-encode withholding.
 * Always keeps the latest raw frame and deterministically disposes any
 * superseded frame (critical for WebCodecs `VideoFrame.close()`).
 */
export class PendingSample<T> {
  readonly #dispose: (sample: T) => void;
  #current: T | null = null;
  #dropped = 0;

  constructor(dispose: (sample: T) => void) {
    this.#dispose = dispose;
  }

  get hasPending(): boolean {
    return this.#current !== null;
  }

  get supersededCount(): number {
    return this.#dropped;
  }

  replace(next: T): void {
    if (this.#current !== null) {
      const previous = this.#current;
      this.#current = null;
      this.#dropped += 1;
      this.#dispose(previous);
    }
    this.#current = next;
  }

  take(): T | null {
    const sample = this.#current;
    this.#current = null;
    return sample;
  }

  clear(): void {
    if (this.#current !== null) {
      const previous = this.#current;
      this.#current = null;
      this.#dispose(previous);
    }
  }
}
