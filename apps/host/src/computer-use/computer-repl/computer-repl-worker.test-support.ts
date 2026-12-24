import { parentPort, workerData } from "node:worker_threads";

// Preloaded into a computer REPL worker. `workerData.preempted` maps a context
// to `{afterPrints, ms}`: after that context's print number `afterPrints`,
// inside its slice, the thread sleeps off-CPU for `ms`, as a thread preempted
// on a busy machine does. No guest code runs meanwhile.
const data: unknown = workerData;
const plans =
  typeof data === "object" && data !== null && "preempted" in data ? data.preempted : undefined;
const port = parentPort;
if (port && typeof plans === "object" && plans !== null) {
  const post = port.postMessage.bind(port);
  const prints = new Map<string, number>();
  port.postMessage = (message: unknown) => {
    if (
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "text" &&
      "context" in message &&
      typeof message.context === "string"
    ) {
      const count = (prints.get(message.context) ?? 0) + 1;
      prints.set(message.context, count);
      const plan: unknown = (plans as Record<string, unknown>)[message.context];
      post(message);
      if (
        typeof plan === "object" &&
        plan !== null &&
        "afterPrints" in plan &&
        "ms" in plan &&
        plan.afterPrints === count &&
        typeof plan.ms === "number"
      )
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, plan.ms);
      return;
    }
    post(message);
  };
}

/**
 * The entry of a slow worker: its CPU counts `cpuScale` times, and its clock runs `clockScale`
 * times as fast, as where it gets that small a share of a processor. A worker copies the
 * environment as it starts, so ask for this entry just before the service's first script.
 */
export function slowWorker(cpuScale: number, clockScale: number): URL {
  process.env.OPENSTEER_TEST_SLOW_WORKER = `${cpuScale},${clockScale}`;
  return new URL("./computer-repl-worker.slow.test-support.ts", import.meta.url);
}

export function slowThisThread(cpuScale: number, clockScale: number): void {
  const realCpu = process.threadCpuUsage.bind(process);
  process.threadCpuUsage = (previous?: NodeJS.CpuUsage) => {
    const { user, system } = realCpu();
    return {
      user: user * cpuScale - (previous?.user ?? 0),
      system: system * cpuScale - (previous?.system ?? 0),
    };
  };
  const realNow = performance.now.bind(performance);
  performance.now = () => realNow() * clockScale;
}
