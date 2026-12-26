import { ChannelDeliveryError } from "@opensteer/channel-core";
import type {
  ClaimedChannelDelivery,
  FinishChannelDeliveryAttempt,
} from "@opensteer/channel-protocol";
import { CoalescedWake } from "@opensteer/shared/coalescedWake";
import type { ChannelAdapterRegistry } from "./adapter-registry.js";
import type { ChannelHostClient } from "./host-client.js";

/** How soon to ask again for work when nothing says it is there, or the last ask failed. */
const claimIntervalMs = 500;
/**
 * How often to ask while the Host says when there is work. Its frames arrive in order on a stream
 * whose loss is a reconnect, which claims by itself, so this only covers a wake the Host missed.
 */
const recoveryIntervalMs = 60_000;

export interface ChannelDeliveryWorkerOptions {
  readonly active?: boolean;
}

export class ChannelDeliveryWorker {
  readonly #adapters: ChannelAdapterRegistry;
  readonly #host: ChannelHostClient;
  #closed = false;
  #started = false;
  #connected = false;
  #active: boolean;
  #hostWakes = false;
  #claimFailed = false;
  readonly #drains = new CoalescedWake({
    run: () => this.#drain(),
    onSettled: () => this.#syncTimer(),
  });
  #streamStop: AbortController | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    host: ChannelHostClient,
    adapters: ChannelAdapterRegistry,
    options: ChannelDeliveryWorkerOptions = {},
  ) {
    this.#host = host;
    this.#adapters = adapters;
    this.#active = options.active ?? true;
  }

  start(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#syncTimer();
  }

  setActive(active: boolean): void {
    if (this.#closed || this.#active === active) return;
    this.#active = active;
    this.#syncTimer();
    if (active) this.wake();
  }

  wake(): void {
    if (this.#mayClaim()) this.#drains.wake();
  }

  /** `hostWakes`: this stream's Host says when a delivery may be claimed (`deliveryWake`). */
  resume({ hostWakes }: { readonly hostWakes: boolean }): void {
    if (this.#closed || this.#connected) return;
    this.#connected = true;
    this.#hostWakes = hostWakes;
    this.#streamStop = new AbortController();
    this.#syncTimer();
    this.wake();
  }

  async pause(): Promise<void> {
    this.#connected = false;
    this.#syncTimer();
    this.#streamStop?.abort(new Error("Messaging stream disconnected"));
    this.#streamStop = null;
    await this.#drains.stop();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#started = false;
    this.#connected = false;
    this.#streamStop?.abort(new Error("Messaging delivery worker stopping"));
    this.#syncTimer();
    await this.#drains.stop();
  }

  #mayClaim(): boolean {
    return !this.#closed && this.#connected && this.#active;
  }

  /** Arms the next ask from what the last one found: each pass ends here. */
  #syncTimer(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (!this.#started || !this.#mayClaim()) return;
    this.#timer = setTimeout(
      () => this.wake(),
      this.#hostWakes && !this.#claimFailed ? recoveryIntervalMs : claimIntervalMs,
    );
    this.#timer.unref();
  }

  /**
   * Looks before each claim whether it may still take work: the last connection can go during a
   * send, or while this pass waited behind another. A delivery already claimed is still sent and
   * finished, since its claim carries the destination and the secrets the send needs.
   */
  async #drain(): Promise<void> {
    while (this.#mayClaim()) {
      let claim;
      try {
        claim = await this.#host.claimDelivery();
        this.#claimFailed = false;
      } catch {
        this.#claimFailed = true;
        return;
      }
      if (!claim) return;
      await this.#deliver(claim).catch(() => undefined);
    }
  }

  async #deliver(claim: ClaimedChannelDelivery): Promise<void> {
    const streamSignal = this.#streamStop?.signal;
    if (!streamSignal) throw new Error("Messaging delivery is paused");
    await this.#host.startDelivery(claim.delivery.id, claim.claimToken);
    try {
      const adapter = this.#adapters.get(claim.provider);
      if (!adapter) {
        await this.#host.finishDelivery({
          claimToken: claim.claimToken,
          deliveryId: claim.delivery.id,
          error: `No ${claim.provider} adapter is installed in this messaging service`,
          outcome: "dead",
        });
        return;
      }
      const input = {
        delivery: claim.delivery,
        destination: claim.destination,
        lease: claim.lease,
        signal: AbortSignal.any([streamSignal, AbortSignal.timeout(15_000)]),
      };
      const result = await adapter.outbound.send(input);
      await this.#host.finishDelivery({
        claimToken: claim.claimToken,
        deliveryId: claim.delivery.id,
        outcome: "sent",
        receipt: result.receipt,
      });
    } catch (error) {
      await this.#host.finishDelivery(deliveryFailure(claim, error));
    }
  }
}

function deliveryFailure(
  claim: ClaimedChannelDelivery,
  error: unknown,
): FinishChannelDeliveryAttempt {
  const message =
    (error instanceof Error && error.message.slice(0, 2_000)) || "Channel delivery failed";
  if (error instanceof ChannelDeliveryError && error.kind === "retryable") {
    return {
      claimToken: claim.claimToken,
      deliveryId: claim.delivery.id,
      error: message,
      outcome: "retryable-failed",
      retryAfterSeconds: clampRetryAfterSeconds(error.retryAfterSeconds),
    };
  }
  if (error instanceof ChannelDeliveryError && error.kind === "dead") {
    return {
      claimToken: claim.claimToken,
      deliveryId: claim.delivery.id,
      error: message,
      outcome: "dead",
    };
  }
  return {
    claimToken: claim.claimToken,
    deliveryId: claim.delivery.id,
    error: message,
    outcome: "unknown",
  };
}

/**
 * A provider may name any delay it likes; the wire accepts one day at most, so
 * an unreasonable `Retry-After` becomes a long wait rather than a rejected
 * outcome report that would lose the attempt entirely.
 */
function clampRetryAfterSeconds(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.min(86_400, Math.max(1, Math.ceil(value)));
}
