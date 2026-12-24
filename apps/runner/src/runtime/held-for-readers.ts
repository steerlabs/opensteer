import type { HarnessDurableEvent } from "@opensteer/harness";
import { reportsWithOthers } from "@opensteer/protocol";

const contextSize = "context";

/**
 * What of a Run only its reader needs, kept on this computer while nobody reads it: that a tool is
 * about to start, whose real start follows with its arguments, and how full the conversation is,
 * which the next measurement replaces. Recording them would cost the Home two of every five writes
 * of a working agent.
 */
export class HeldForReaders {
  readonly #held = new Map<string, HarnessDurableEvent>();

  /** What to record now, in order, for one event of the Run. */
  admit(event: HarnessDurableEvent, read: boolean): readonly HarnessDurableEvent[] {
    if (event.type === "run.context-measured") return this.#newest(contextSize, event, read);
    if (event.type === "tool.started" || event.type === "tool.completed")
      return this.#newest(
        `tool:${event.data.callId}`,
        event,
        read || event.type === "tool.completed" || !event.data.provisional,
      );
    if (reportsWithOthers(event.type)) return [event];
    // What else happens to the Run, its end above all, comes after what was measured before it.
    const measured = this.#held.get(contextSize);
    this.#held.delete(contextSize);
    return measured ? [measured, event] : [event];
  }

  /** Somebody reads the Run now: what was held, in the order it happened. */
  release(): readonly HarnessDurableEvent[] {
    const held = [...this.#held.values()];
    this.#held.clear();
    return held;
  }

  #newest(key: string, event: HarnessDurableEvent, record: boolean) {
    this.#held.delete(key);
    if (record) return [event];
    this.#held.set(key, event);
    return [];
  }
}
