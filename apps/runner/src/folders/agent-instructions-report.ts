import { unwatchFile, watch, watchFile, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { RunnerAgentInstructionsReport } from "@opensteer/protocol";
import { agentInstructionsErrorMessage, readAgentHomeInstructions } from "./agent-home.js";

type Result = RunnerAgentInstructionsReport["result"];

/** Reports the initial read and watches Agent home until the Host connection ends. */
export function watchAgentHomeInstructions(
  agentHomePath: string,
  signal: AbortSignal,
  report: (result: Result) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  let timer: NodeJS.Timeout | undefined;
  let homeWatcher: FSWatcher | undefined;
  let reports = Promise.resolve();
  const readAndReport = () => {
    reports = reports.then(async () => {
      if (signal.aborted) return;
      const result = await readAgentHomeInstructions(agentHomePath).then(
        (read): Result => (read ? { status: "present", text: read.text } : { status: "missing" }),
        (error: unknown): Result => ({
          status: "unusable",
          message: agentInstructionsErrorMessage(error),
        }),
      );
      if (!signal.aborted) await report(result).catch(() => undefined);
    });
    return reports;
  };
  const schedule = () => {
    if (signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => void readAndReport(), 200);
  };

  const path = join(agentHomePath, "AGENTS.md");
  // The directory watch sees editors replace the entry, including replacements of a symlink.
  try {
    homeWatcher = watch(agentHomePath, { persistent: false }, (_event, name) => {
      if (name === null || name === "AGENTS.md") schedule();
    });
    homeWatcher.on("error", () => homeWatcher?.close());
  } catch {
    // A missing directory can still be reported and the file watch detects its return.
  }
  // Polling this entry's metadata also detects writes through symlinks into nested directories.
  watchFile(path, { persistent: false, interval: 500 }, schedule);
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      homeWatcher?.close();
      unwatchFile(path, schedule);
    },
    { once: true },
  );
  return readAndReport();
}
