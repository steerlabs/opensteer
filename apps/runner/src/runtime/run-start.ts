import type { HarnessDurableEvent } from "@opensteer/harness";

/**
 * Puts what an engine reports around its start in the order the Host records it.
 *
 * Engines differ in what they say first, and the Host takes no work of a Run that has not
 * started. Anything that shows the engine at work therefore starts the Run here, so no driver
 * has to keep that order and none can break it. Two things do not show that: an end, because a
 * Run that never started can be sent again, and the context size, which describes the engine's
 * session and waits for the start.
 */
export class RunStart {
  #started = false;
  #measured: HarnessDurableEvent | undefined;

  /** What to record now, in order, for one event the engine reported. */
  admit(event: HarnessDurableEvent): readonly HarnessDurableEvent[] {
    if (this.#started) return event.type === "run.started" ? [] : [event];
    if (event.type === "run.failed" || event.type === "run.interrupted") return [event];
    if (event.type === "run.context-measured") {
      this.#measured = event;
      return [];
    }
    this.#started = true;
    return [
      { data: { status: "running" }, type: "run.started" },
      ...(this.#measured ? [this.#measured] : []),
      ...(event.type === "run.started" ? [] : [event]),
    ];
  }
}
