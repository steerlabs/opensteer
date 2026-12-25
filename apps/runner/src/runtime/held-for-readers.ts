import type { HarnessDurableEvent } from "@opensteer/harness";
import { reportsWithOthers } from "@opensteer/protocol";

const contextSize = "context";
const thought = "thought";
/** A finished thought that nothing follows is recorded by then. */
export const thoughtHoldMs = 5_000;

/** An event to record, and when it happened if that was before now. */
export interface RecordedEvent {
  readonly event: HarnessDurableEvent;
  readonly at: Date;
}

/**
 * What of a Run only its reader needs, kept on this computer while nobody reads it: that a tool is
 * about to start, whose real start follows with its arguments, and how full the conversation is,
 * which the next measurement replaces. A finished thought waits as well, but only for what follows
 * it, mostly the tool it was about: the two go to the Home as one write. Recording all of it at
 * once would cost the Home three of every five writes of a working agent.
 */
export class HeldForReaders {
  readonly #held = new Map<string, RecordedEvent>();
  #thoughts = 0;

  /** What to record now, in order, for one event of the Run. */
  admit(event: HarnessDurableEvent, read: boolean, at = new Date()): readonly RecordedEvent[] {
    const now = { event, at };
    if (event.type === "run.context-measured") return this.#newest(contextSize, now, read);
    if (event.type === "reasoning.completed") {
      if (read) return [...this.releaseThoughts(), now];
      this.#held.set(`${thought}:${this.#thoughts++}`, now);
      return [];
    }
    if (event.type === "tool.started" || event.type === "tool.completed") {
      const record = read || event.type === "tool.completed" || !event.data.provisional;
      const before = record ? this.releaseThoughts() : [];
      return [...before, ...this.#newest(`tool:${event.data.callId}`, now, record)];
    }
    const before = this.releaseThoughts();
    if (reportsWithOthers(event.type)) return [...before, now];
    // What else happens to the Run, its end above all, comes after what was measured before it.
    const measured = this.#held.get(contextSize);
    this.#held.delete(contextSize);
    return [...before, ...(measured ? [measured] : []), now];
  }

  /** Whether a finished thought waits for what follows it. */
  get thinks(): boolean {
    return [...this.#held.keys()].some((key) => key.startsWith(thought));
  }

  /** The finished thoughts, whatever else is held. */
  releaseThoughts(): readonly RecordedEvent[] {
    const thoughts: RecordedEvent[] = [];
    for (const [key, held] of this.#held)
      if (key.startsWith(thought)) {
        thoughts.push(held);
        this.#held.delete(key);
      }
    return thoughts;
  }

  /** Somebody reads the Run now: what was held, in the order it happened. */
  release(): readonly RecordedEvent[] {
    const held = [...this.#held.values()];
    this.#held.clear();
    return held;
  }

  #newest(key: string, now: RecordedEvent, record: boolean): readonly RecordedEvent[] {
    this.#held.delete(key);
    if (record) return [now];
    this.#held.set(key, now);
    return [];
  }
}
