import { readFileSync } from "node:fs";
import type { GroupMemory } from "./group-memory.js";

// These bytes belong to the whole computer. Only an isolated measurement
// can attribute the delta to one Run. Some kernels restrict the counter.
function nfsReadBytes() {
  try {
    const io = /^io (\d+) /mu.exec(readFileSync("/proc/net/rpc/nfsd", "utf8"));
    if (io) return Number(io[1]);
  } catch {
    // Missing telemetry must never affect a Run.
  }
  return undefined;
}

export class RunMeasurements {
  readonly #steps: Record<string, number>;
  constructor(dispatch = Date.now()) {
    this.#steps = { dispatch };
  }
  readonly #before = nfsReadBytes();
  #atFirstEvent: number | undefined;

  get worked() {
    return this.#steps.promptDispatched !== undefined || this.#steps.firstVisible !== undefined;
  }

  readonly mark = (step: string) => {
    if (this.#steps[step] !== undefined) return;
    this.#steps[step] = Date.now();
    if (step === "firstEvent") this.#atFirstEvent = nfsReadBytes();
  };

  finish(result?: { memory?: GroupMemory | undefined; peakBytes?: number | undefined }) {
    const delta = (end: number | undefined) =>
      end !== undefined && this.#before !== undefined && end >= this.#before
        ? end - this.#before
        : undefined;
    return {
      ...this.#steps,
      computerNfsReadBytesAtFirstEvent: delta(this.#atFirstEvent),
      computerNfsReadBytes: delta(nfsReadBytes()),
      memoryPeakBytes: result?.peakBytes,
      availableBefore: result?.memory?.availableBefore,
      availableAfter: result?.memory?.availableAfter,
      ...Object.fromEntries(
        (["peak", "exit"] as const).flatMap((phase) =>
          Object.entries(result?.memory?.[phase] ?? {}).map(([key, value]) => [
            phase + "_" + key,
            value,
          ]),
        ),
      ),
    };
  }
}
