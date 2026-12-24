// A REPL worker entry on a slow machine, for services that start their own worker and take only
// its entry (the browser REPL's workerData says "browser"). `slowWorker` says how slow.
import { slowThisThread } from "./computer-repl-worker.test-support.js";

const [cpuScale, clockScale] = process.env.OPENSTEER_TEST_SLOW_WORKER!.split(",").map(Number);
slowThisThread(cpuScale!, clockScale!);
await import("./computer-repl-worker.js");
