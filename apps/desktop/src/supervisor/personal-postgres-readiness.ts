import { delay } from "@opensteer/shared/delay";
import { throwIfAborted } from "@opensteer/shared/throwIfAborted";
import {
  PersonalProcessTimeoutError,
  type PersonalProcessPort,
  type PersonalProcessResult,
} from "./personal-process-port.js";

/** What pg_isready says of a server that refuses for now (1) or that does not answer (2). */
const notNowExitCodes: ReadonlySet<number | null> = new Set([1, 2]);
/** The longest the process port runs one command. Whoever waits for the database stops sooner. */
const longestCheckMs = 10 * 60_000;
/** One check that could not be started can be a virus scanner's hold; this many in a row are not. */
const maximumFailedChecks = 10;
/** How long a database that ran before may take to answer. */
const answerSeconds = 10;
/**
 * What a check may take beside that wait. Starting pg_isready takes about a tenth of a second, and
 * no less work than PostgreSQL has with an answer: where it takes seconds, the computer is late.
 */
const checkOverheadMs = 2_000;

interface PostgresCheck {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly pgIsReady: string;
  readonly port: number;
  readonly processes: Pick<PersonalProcessPort, "run">;
  readonly signal: AbortSignal;
}

/** Asks once. A check stopped at `limitMs` came to no answer: its code is null. */
async function checkPostgres(
  input: PostgresCheck,
  /** 0 waits without end; pg_isready's own default calls a server absent after three seconds. */
  timeoutSeconds: number,
  limitMs: number,
): Promise<Omit<PersonalProcessResult, "stdout">> {
  try {
    return await input.processes.run(
      {
        arguments: [
          "--host=127.0.0.1",
          `--port=${input.port}`,
          "--username=opensteer",
          "--dbname=postgres",
          "--quiet",
          `--timeout=${timeoutSeconds}`,
        ],
        component: "postgresql",
        cwd: input.cwd,
        environment: input.environment,
        executable: input.pgIsReady,
      },
      { signal: input.signal, timeoutMs: limitMs },
    );
  } catch (error) {
    if (error instanceof PersonalProcessTimeoutError)
      return { code: null, signal: null, stderr: "" };
    throw error;
  }
}

/**
 * Asks PostgreSQL whether it accepts connections until it does. A check has no limit of its own:
 * on a busy computer starting pg_isready alone can take seconds, and that says nothing about the
 * database. The wait ends when the check itself cannot run or with `signal`; whoever waits also
 * watches the server's process, whose end is the other way a database says it will not come.
 */
export async function waitForPostgresReady(input: PostgresCheck): Promise<void> {
  let pollMs = 25;
  let failedChecks = 0;
  for (;;) {
    throwIfAborted(input.signal, "Personal setup was cancelled.");
    const { code, signal, stderr } = await checkPostgres(input, 0, longestCheckMs);
    if (code === 0) return;
    failedChecks = code === null || notNowExitCodes.has(code) ? 0 : failedChecks + 1;
    if (failedChecks === maximumFailedChecks)
      throw new Error("Opensteer couldn't check your private database on this computer.", {
        cause: new Error(`pg_isready ended with ${signal ?? `exit ${code}`}: ${stderr.trim()}`),
      });
    await delay(pollMs, input.signal);
    pollMs = Math.min(200, pollMs * 2);
  }
}

/**
 * Whether a PostgreSQL that ran before still takes new connections. Undefined when the check came to
 * no answer, because the computer was too busy for it or it could not run: only pg_isready's own
 * word that the database refuses, or did not answer it, says something against the database.
 */
export async function postgresTakesConnections(input: PostgresCheck): Promise<boolean | undefined> {
  const { code } = await checkPostgres(
    input,
    answerSeconds,
    answerSeconds * 1_000 + checkOverheadMs,
  );
  if (code === 0) return true;
  return notNowExitCodes.has(code) ? false : undefined;
}
