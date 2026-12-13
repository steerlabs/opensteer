import type { EventLoopUtilization } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { OpensteerError } from "@opensteer/core";
import {
  defaultMcpLimits,
  defaultMcpRuntimeLimits,
  parseToolPath,
  programNamespaces,
} from "@opensteer/plugin-engine-mcp";
import { hostWorkerUrl } from "../../process-entries.js";
import {
  executionResultBytes,
  jsonBytes,
  pluginResultTooLarge,
  type PluginExecution,
} from "../engine-protocol.js";

export type ProgramResult = NonNullable<NonNullable<PluginExecution["result"]>["execution"]>;

export function hostRoute(
  namespaces: ReadonlySet<string>,
  input: { code: string } | { paths: readonly string[] },
) {
  if (!namespaces.size) return false;
  const reach = "code" in input ? programNamespaces(input.code) : undefined;
  const names =
    "paths" in input
      ? input.paths.map((path) => parseToolPath(path).namespace)
      : [...reach!.apps].filter((name) => name !== "search");
  const owned = names.filter((name) => name && namespaces.has(name));
  if (owned.length === 0) return false;
  if (owned.length !== names.length || reach?.reason === "dynamic")
    throw new OpensteerError({
      code: "bad_request",
      message:
        "code" in input
          ? "Split this program into separate programs for each plugin runtime and name each namespace explicitly."
          : "Split these tools into separate batches for each plugin runtime.",
    });
  return true;
}

type Message = { id: number; name: string; input: unknown } | { result: ProgramResult };

/** A thread per live continuation keeps even a program busy between tool calls
 * interruptible. Only the confined interpreter sees the program text. */
export class HostProgram {
  static #live = 0;
  readonly #worker: Worker;
  readonly #answer = Promise.withResolvers<ProgramResult>();
  readonly result: Promise<ProgramResult>;
  #timer: NodeJS.Timeout | undefined;
  #started = 0;
  #left: number;
  /** While parked: the thread's event loop when it parked. */
  #parked: EventLoopUtilization | undefined;
  #closed = false;

  constructor(
    code: string,
    names: readonly string[],
    invoke: (name: string, input: unknown) => Promise<unknown>,
    timeoutMs = defaultMcpLimits.timeoutMs,
  ) {
    if (code.length > defaultMcpRuntimeLimits.maxCodeChars)
      throw new OpensteerError({ code: "bad_request", message: "Plugin program is too long." });
    if (HostProgram.#live >= defaultMcpRuntimeLimits.maxExecutions)
      throw new OpensteerError({
        code: "resource_exhausted",
        message: "Too many live plugin programs.",
      });
    // From source, Node strips the worker's types itself: it and the interpreter it loads are
    // erasable TypeScript, and a loader would slow every one of the interpreter's modules.
    this.#worker = new Worker(hostWorkerUrl("host-program-worker", import.meta.url), {
      workerData: { code, names, maxToolCalls: defaultMcpLimits.maxToolCalls },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    HostProgram.#live++;
    this.#left = timeoutMs;
    this.resume();
    this.result = this.#finish();
    this.#worker.on("error", this.#answer.reject);
    this.#worker.on("exit", () => this.cancel());
    this.#worker.on("message", (message: Message) => {
      if (this.#closed) return;
      if ("result" in message) {
        if (jsonBytes(message.result) > executionResultBytes)
          this.cancel(new Error(pluginResultTooLarge));
        else this.#answer.resolve(message.result);
        return;
      }
      const { id, name, input } = message;
      void invoke(name, input).then(
        (value) => this.#worker.postMessage({ id, value }),
        (error: unknown) =>
          this.#worker.postMessage({
            id,
            error: error instanceof Error ? error.message : "Tool failed.",
          }),
      );
    });
  }

  async #finish() {
    try {
      return await this.#answer.promise;
    } finally {
      this.#closed = true;
      clearTimeout(this.#timer);
      await this.#worker.terminate();
      HostProgram.#live--;
    }
  }

  /**
   * Waiting for a person stops the deadline, not the thread. A parked thread is charged the time
   * its event loop is busy, so a program that computes instead of waiting still times out.
   */
  pause() {
    if (!this.#timer || this.#parked || this.#closed) return;
    clearTimeout(this.#timer);
    this.#left -= performance.now() - this.#started;
    this.#parked = this.#worker.performance.eventLoopUtilization();
    this.#arm(this.#left);
  }

  resume() {
    if ((this.#timer && !this.#parked) || this.#closed) return;
    clearTimeout(this.#timer);
    this.#left -= this.#busy();
    this.#parked = undefined;
    this.#started = performance.now();
    this.#arm(this.#left);
  }

  /** How long the parked thread's event loop has been busy since it parked. */
  #busy() {
    const parked = this.#parked;
    return parked ? this.#worker.performance.eventLoopUtilization(parked).active : 0;
  }

  #arm(ms: number) {
    this.#timer = setTimeout(() => {
      // Busy time never outruns the clock, so a parked check comes no later than the budget.
      const left = this.#left - this.#busy();
      if (this.#parked && left > 0) this.#arm(left);
      else this.cancel(new Error("Plugin program timed out."));
    }, ms);
  }

  cancel(error = new Error("Plugin program interrupted.")) {
    this.#answer.reject(error);
  }
}
