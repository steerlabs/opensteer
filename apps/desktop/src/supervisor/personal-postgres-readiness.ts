import { delay } from "@opensteer/shared/delay";
import { throwIfAborted } from "@opensteer/shared/throwIfAborted";
import type { PersonalProcessPort } from "./personal-process-port.js";

/** What pg_isready answers for a server that is not there yet, or that says it is still starting. */
const notReadyExitCodes: ReadonlySet<number | null> = new Set([1, 2]);
/** The longest the process port runs one command. Whoever waits for the database stops sooner. */
const longestCheckMs = 10 * 60_000;
/** One check that could not be started can be a virus scanner's hold; this many in a row are not. */
const maximumFailedChecks = 10;

/**
 * Asks PostgreSQL whether it accepts connections until it does. A check has no limit of its own:
 * on a busy computer starting pg_isready alone can take seconds, and that says nothing about the
 * database. The wait ends when the check itself cannot run or with `signal`; whoever waits also
 * watches the server's process, whose end is the other way a database says it will not come.
 */
export async function waitForPostgresReady(input: {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly pgIsReady: string;
  readonly port: number;
  readonly processes: Pick<PersonalProcessPort, "run">;
  readonly signal: AbortSignal;
}): Promise<void> {
  let pollMs = 25;
  let failedChecks = 0;
  for (;;) {
    throwIfAborted(input.signal, "Personal setup was cancelled.");
    const { code, signal, stderr } = await input.processes.run(
      {
        arguments: [
          "--host=127.0.0.1",
          `--port=${input.port}`,
          "--username=opensteer",
          "--dbname=postgres",
          "--quiet",
          // Its default gives a connection three seconds and then calls the server absent.
          "--timeout=0",
        ],
        component: "postgresql",
        cwd: input.cwd,
        environment: input.environment,
        executable: input.pgIsReady,
      },
      { signal: input.signal, timeoutMs: longestCheckMs },
    );
    if (code === 0) return;
    failedChecks = code === null || notReadyExitCodes.has(code) ? 0 : failedChecks + 1;
    if (failedChecks === maximumFailedChecks)
      throw new Error("Opensteer couldn't check your private database on this computer.", {
        cause: new Error(`pg_isready ended with ${signal ?? `exit ${code}`}: ${stderr.trim()}`),
      });
    await delay(pollMs, input.signal);
    pollMs = Math.min(200, pollMs * 2);
  }
}
