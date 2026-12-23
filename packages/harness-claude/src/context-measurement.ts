import type { ProviderContextMeasurement } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";

export class ClaudeContextMeasurement {
  #usage: Record<string, unknown> = {};
  #snapshot: ProviderContextMeasurement | null = null;
  #taken = false;
  #window: number | undefined;

  constructor(windowTokens?: number) {
    this.#window = windowTokens;
  }

  /** The most the model holds, which Claude Code says only as a turn ends. */
  holds(windowTokens: number): void {
    if (windowTokens === this.#window) return;
    this.#window = windowTokens;
    if (!this.#snapshot) return;
    this.#snapshot = { ...this.#snapshot, windowTokens };
    this.#taken = false;
  }

  /** Reads one frame; true once a whole response has said how large the conversation is. */
  accept(frame: unknown, nowMs: number): boolean {
    if (!isRecord(frame) || frame.parent_tool_use_id) return false;
    const event = isRecord(frame.event) ? frame.event : null;
    if (frame.type !== "stream_event" || !event) return false;
    const start = event.type === "message_start";
    const message = isRecord(event.message) ? event.message : {};
    const usage = start ? message.usage : event.type === "message_delta" ? event.usage : null;
    if (!isRecord(usage)) return false;
    if (start) this.#usage = {};
    for (const [key, value] of Object.entries(usage)) if (value != null) this.#usage[key] = value;
    const count = (key: string) => {
      const value = this.#usage[key];
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    };
    const input =
      count("input_tokens") +
      count("cache_read_input_tokens") +
      count("cache_creation_input_tokens");
    if (input <= 0) return false;
    const creation = isRecord(this.#usage.cache_creation) ? this.#usage.cache_creation : {};
    const promptCacheTtlMs =
      typeof creation.ephemeral_5m_input_tokens === "number" &&
      creation.ephemeral_5m_input_tokens > 0
        ? 300_000
        : typeof creation.ephemeral_1h_input_tokens === "number" &&
            creation.ephemeral_1h_input_tokens > 0
          ? 3_600_000
          : null;
    const sent = frame.request_sent_wall_ms;
    const ttft = frame.ttft_ms;
    const requestStartedAt = start
      ? typeof sent === "number" && Number.isSafeInteger(sent) && sent >= 0
        ? sent
        : typeof ttft === "number" && Number.isFinite(ttft) && ttft >= 0
          ? Math.max(0, Math.floor(nowMs - ttft))
          : null
      : (this.#snapshot?.requestStartedAt ?? null);
    this.#snapshot = {
      usedTokens: input + count("output_tokens"),
      ...(this.#window ? { windowTokens: this.#window } : {}),
      measuredAt: nowMs,
      requestStartedAt,
      promptCacheTtlMs,
    };
    this.#taken = false;
    return !start;
  }

  /** The conversation was replaced by a summary of this size, or of one not stated. */
  compacted(usedTokens: number, nowMs: number): void {
    this.#usage = {};
    this.#taken = false;
    this.#snapshot =
      usedTokens > 0
        ? {
            usedTokens,
            ...(this.#window ? { windowTokens: this.#window } : {}),
            measuredAt: nowMs,
            requestStartedAt: null,
            promptCacheTtlMs: null,
          }
        : null;
  }

  /** The newest measurement nobody has taken yet. */
  take(): ProviderContextMeasurement | null {
    if (this.#taken) return null;
    this.#taken = true;
    return this.#snapshot;
  }
}
