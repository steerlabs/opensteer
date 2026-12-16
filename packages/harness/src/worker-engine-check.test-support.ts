import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  WorkerEngine,
  WorkerEngineFinding,
  WorkerEngineNotes,
} from "./worker-engine-check.js";

/** One examination as the Runner makes it, without its schedule, record or containment. */
export async function examineWorkerEngine(
  engine: WorkerEngine,
  options: { readonly signal?: AbortSignal; readonly during?: (directory: string) => void } = {},
): Promise<{
  readonly finding: WorkerEngineFinding | undefined;
  /** Why it could not be finished. */
  readonly unfinished: string | undefined;
  readonly notes: WorkerEngineNotes;
}> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-engine-test-"));
  const notes: WorkerEngineNotes = { stage: "starting", otherHosts: new Set() };
  options.during?.(directory);
  try {
    const finding = await engine.examine({
      directory,
      notes,
      signal: options.signal ?? AbortSignal.timeout(25_000),
      wrapProcessLaunch: (launch) => launch,
    });
    return { finding, unfinished: undefined, notes };
  } catch (error) {
    return { finding: undefined, unfinished: (error as Error).message, notes };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
