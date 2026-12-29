import { setTimeout as delay } from "node:timers/promises";
import {
  ChannelConnectionError,
  NormalizedChannelEventSchema,
  type ChannelAdapter,
  type ChannelConnectionIssueKind,
  type IntegrationConnectionId,
  type NormalizedChannelEvent,
} from "@opensteer/channel-core";
import {
  InspectChannelConnectionResponseSchema,
  RuntimeConnectionDescriptorSchema,
  type HostChannelRequest,
  type RuntimeConnectionDescriptor,
} from "@opensteer/channel-protocol";
import { quotedName } from "@opensteer/protocol/command-review";
import type { ChannelAdapterRegistry } from "./adapter-registry.js";
import type { ChannelHostClient, MessagingStreamContext } from "./host-client.js";

export class ChannelConnectionSupervisor {
  readonly #adapters: ChannelAdapterRegistry;
  readonly #connections = new Map<
    IntegrationConnectionId,
    { readonly descriptor: RuntimeConnectionDescriptor; readonly session: AdapterSession }
  >();
  readonly #host: ChannelHostClient;
  readonly #onAssignedConnectionsChanged: ((hasConnections: boolean) => void) | undefined;
  #streamGeneration = 0;

  constructor(
    host: ChannelHostClient,
    adapters: ChannelAdapterRegistry,
    options: { readonly onAssignedConnectionsChanged?: (hasConnections: boolean) => void } = {},
  ) {
    this.#host = host;
    this.#adapters = adapters;
    this.#onAssignedConnectionsChanged = options.onAssignedConnectionsChanged;
  }

  async opened(generation: number): Promise<void> {
    if (generation <= this.#streamGeneration) {
      throw new Error("Messaging stream generations must increase");
    }
    this.#onAssignedConnectionsChanged?.(false);
    await this.#closeSessions();
    this.#streamGeneration = generation;
  }

  async disconnected(generation: number): Promise<void> {
    if (generation !== this.#streamGeneration) return;
    this.#onAssignedConnectionsChanged?.(false);
    await this.#closeSessions();
  }

  async handle(request: HostChannelRequest, context: MessagingStreamContext): Promise<unknown> {
    context.signal.throwIfAborted();
    if (context.generation !== this.#streamGeneration) {
      throw new Error("Messaging request belongs to a superseded stream");
    }
    if (request.operation === "connection.inspect") {
      const adapter = this.#adapters.get(request.payload.provider, request.payload.transportKind);
      if (!adapter)
        throw new Error(`No ${request.payload.provider} adapter supports this transport`);
      return InspectChannelConnectionResponseSchema.parse(
        await adapter.connection.inspect(request.payload),
      );
    }
    await this.#sync(request.payload.connections, context);
    return { synchronized: true };
  }

  async close(): Promise<void> {
    await this.#closeSessions();
  }

  async #closeSessions(): Promise<void> {
    const sessions = [...this.#connections.values()].map(({ session }) => session);
    this.#connections.clear();
    await Promise.all(sessions.map((session) => session.close()));
  }

  async #sync(
    inputs: readonly RuntimeConnectionDescriptor[],
    context: MessagingStreamContext,
  ): Promise<void> {
    this.#assertCurrent(context);
    const desired = new Map(
      inputs.map((input) => {
        const descriptor = RuntimeConnectionDescriptorSchema.parse(input);
        return [descriptor.connectionId, descriptor] as const;
      }),
    );
    const closing: Promise<void>[] = [];
    for (const [connectionId, current] of this.#connections) {
      const next = desired.get(connectionId);
      if (next && sameDescriptor(current.descriptor, next) && !current.session.finished) {
        await current.session.reportSteadyState();
        continue;
      }
      this.#connections.delete(connectionId);
      closing.push(current.session.close());
    }
    await Promise.all(closing);
    this.#assertCurrent(context);
    for (const [connectionId, descriptor] of desired) {
      this.#assertCurrent(context);
      if (this.#connections.has(connectionId)) continue;
      const adapter = this.#adapters.get(descriptor.provider, descriptor.transportKind);
      if (!adapter) continue;
      const session = new AdapterSession({ adapter, descriptor, host: this.#host });
      this.#connections.set(connectionId, { descriptor, session });
      session.start();
    }
    this.#onAssignedConnectionsChanged?.(desired.size > 0);
  }

  #assertCurrent(context: MessagingStreamContext): void {
    context.signal.throwIfAborted();
    if (context.generation !== this.#streamGeneration) {
      throw new Error("Messaging synchronization belongs to a superseded stream");
    }
  }
}

/** Slack offers a message again within minutes, and iMessage within one. */
const waitForRepeatMs = 10 * 60_000;
const sentAt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

class AdapterSession {
  readonly #adapter: ChannelAdapter;
  readonly #descriptor: RuntimeConnectionDescriptor;
  readonly #host: ChannelHostClient;
  #closed = false;
  #finished = false;
  /** What to say once this session went on without a message: which was the last, where known. */
  #leftOut: string | null = null;
  #noteChanged = false;
  #ready = false;
  #reportRetry: ReturnType<typeof setTimeout> | undefined;
  #reportTail = Promise.resolve();
  #reportVersion = 0;
  #run: Promise<void> | undefined;
  #sayingNote = false;
  readonly #stop = new AbortController();
  /** The messages the Home has not taken in, by event, each until it is offered again. */
  readonly #waiting = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: {
    readonly adapter: ChannelAdapter;
    readonly descriptor: RuntimeConnectionDescriptor;
    readonly host: ChannelHostClient;
  }) {
    this.#adapter = options.adapter;
    this.#descriptor = options.descriptor;
    this.#host = options.host;
  }

  start(): void {
    this.#run ??= this.#loop().finally(() => {
      this.#finished = true;
    });
  }

  get finished(): boolean {
    return this.#finished;
  }

  /**
   * Re-report the health a proven session already has, so a Host that asks for
   * a sync it does not need still hears the truth about this connection.
   */
  async reportSteadyState(): Promise<void> {
    if (this.#ready) await this.#report("connected", this.#note(), null);
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#reportRetry);
    this.#stop.abort();
    for (const eventId of this.#waiting.keys()) this.#stopWaiting(eventId);
    await this.#run;
  }

  async #loop(): Promise<void> {
    let attempt = 0;
    await this.#report("connecting", "Checking messaging provider setup", null);
    while (!this.#closed) {
      try {
        const lease = await this.#host.resolveCredential(
          this.#descriptor.connectionId,
          this.#descriptor.provider,
          "transport",
        );
        await this.#adapter.connection.run({
          accountId: this.#descriptor.accountId,
          app: this.#descriptor.app,
          credentials: lease.secrets,
          expectedAccountExternalId: this.#descriptor.externalAccountId,
          initialCursor: this.#descriptor.initialCursor,
          onEvent: (event) => this.#commit(event),
          onPassedOver: (providerMessageId, why) => this.#passOver(providerMessageId, why),
          onReady: async () => {
            this.#ready = true;
            // A transport that proved itself owes nothing to the failures
            // before it, so the next disconnect starts from the short delay.
            attempt = 0;
            await this.#report("connected", this.#note(), null);
          },
          signal: this.#stop.signal,
          transportKind: this.#descriptor.transportKind,
        });
        attempt = 0;
      } catch (error) {
        if (this.#closed) return;
        this.#ready = false;
        // A refusal only a person can fix needs attention. `retryable` says
        // whether the transport keeps trying meanwhile: it does when the fix
        // needs nothing from Opensteer, such as a grant allowed on a Mac.
        if (
          error instanceof ChannelConnectionError &&
          (!error.retryable || error.issue.kind !== "transport")
        ) {
          await this.#report("needs-attention", error.message, error.issue.kind);
          if (!error.retryable) return;
        } else {
          const detail = error instanceof Error ? error.message : "Provider disconnected";
          await this.#report("connecting", detail, "transport");
        }
      }
      if (this.#closed) return;
      const reconnectDelay = reconnectDelayMs(attempt);
      attempt += 1;
      await delay(reconnectDelay, undefined, { signal: this.#stop.signal }).catch(() => undefined);
    }
  }

  /**
   * Whether a message can be read is settled here, where it was read, by the rule the Home has
   * too. So whatever the Home answers says nothing against the message: a Home of an earlier
   * version may refuse one that it takes in once it is updated, and until then the message waits.
   */
  async #commit(event: NormalizedChannelEvent): Promise<void> {
    const read = NormalizedChannelEventSchema.safeParse(event);
    if (!read.success) return this.#passOver(event.providerMessageId, read.error.message);
    try {
      await this.#host.commitIngress(this.#descriptor.connectionId, event);
    } catch (error) {
      this.#wait(event);
      throw error;
    }
    if (this.#stopWaiting(event.eventId)) void this.#sayNote();
  }

  /**
   * The provider offers a message again that was not taken in, but not for ever. It is said each
   * time: a Home that missed the last report takes no message in before it hears this one.
   */
  #wait(event: NormalizedChannelEvent): void {
    const { eventId } = event;
    this.#stopWaiting(eventId);
    if (this.#closed) return;
    const timer = setTimeout(() => {
      this.#waiting.delete(eventId);
      const from = quotedName(event.actor.displayName, 80);
      this.#passOver(
        event.providerMessageId,
        "It was not taken in, and not offered again",
        ` The last one was from ${from}, ${sentAt.format(new Date(event.occurredAt))}.`,
      );
    }, waitForRepeatMs);
    timer.unref();
    this.#waiting.set(eventId, timer);
    void this.#sayNote();
  }

  #stopWaiting(eventId: string): boolean {
    clearTimeout(this.#waiting.get(eventId));
    return this.#waiting.delete(eventId);
  }

  /** A message left out holds up none after it, and the connection says so beside its status. */
  #passOver(providerMessageId: string, why: string, which = ""): void {
    process.stderr.write(
      `${JSON.stringify({
        connectionId: this.#descriptor.connectionId,
        event: "channel-runtime.message-passed-over",
        message: why.slice(0, 500),
        providerMessageId,
      })}\n`,
    );
    this.#leftOut = which;
    void this.#sayNote();
  }

  /** What a working connection still has to say about its messages. */
  #note(): string | null {
    const { label } = this.#adapter.manifest;
    if (this.#waiting.size > 0)
      return `Opensteer could not take in a message from ${label} yet and will try again. If this stays, update Opensteer on your main computer.`;
    return this.#leftOut === null
      ? null
      : `Opensteer could not take in every message from ${label}.${this.#leftOut} Look in ${label} for what is missing.`;
  }

  /** One report at a time, the last for all that changed meanwhile. No message waits for it. */
  async #sayNote(): Promise<void> {
    this.#noteChanged = true;
    if (this.#sayingNote) return;
    this.#sayingNote = true;
    while (this.#noteChanged && this.#ready && !this.#closed) {
      this.#noteChanged = false;
      await this.#report("connected", this.#note(), null);
    }
    this.#sayingNote = false;
  }

  /** A quiet connection may have nothing else to tell the Home once it is ready. */
  #report(
    status: "connecting" | "connected" | "needs-attention",
    detail: string | null,
    reason: ChannelConnectionIssueKind | null,
    attempt = 0,
  ): Promise<void> {
    clearTimeout(this.#reportRetry);
    const version = ++this.#reportVersion;
    // Keep writes in order even when a retry is in flight as the status changes.
    this.#reportTail = this.#reportTail.then(async () => {
      if (this.#closed || version !== this.#reportVersion) return;
      try {
        await this.#host.reportConnectionHealth({
          connectionId: this.#descriptor.connectionId,
          detail: detail?.trim().slice(0, 500) || null,
          reason,
          status,
        });
      } catch (error) {
        if (this.#closed || version !== this.#reportVersion) return;
        if (
          error instanceof Error &&
          "code" in error &&
          typeof error.code === "string" &&
          ["not_found", "bad_request", "forbidden", "unauthorized"].includes(error.code)
        )
          return;
        this.#reportRetry = setTimeout(() => {
          void this.#report(status, detail, reason, attempt + 1);
        }, reconnectDelayMs(attempt));
        this.#reportRetry.unref();
      }
    });
    return this.#reportTail;
  }
}

/**
 * Exponential backoff with ±20% jitter, so a provider outage that drops every
 * connection at once does not bring them all back in the same instant.
 */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
  return Math.round(base * (0.8 + random() * 0.4));
}

function sameDescriptor(
  left: RuntimeConnectionDescriptor,
  right: RuntimeConnectionDescriptor,
): boolean {
  return (
    left.accountId === right.accountId &&
    left.app?.sha256 === right.app?.sha256 &&
    left.connectionId === right.connectionId &&
    left.credentialGeneration === right.credentialGeneration &&
    left.externalAccountId === right.externalAccountId &&
    left.provider === right.provider &&
    left.transportKind === right.transportKind
  );
}
