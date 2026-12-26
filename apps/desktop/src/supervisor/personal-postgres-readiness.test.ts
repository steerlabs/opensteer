import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { postgresTakesConnections, waitForPostgresReady } from "./personal-postgres-readiness.js";
import {
  PersonalProcessTimeoutError,
  type PersonalOneShotProcessOptions,
  type PersonalProcessResult,
  type PersonalProcessSpec,
} from "./personal-process-port.js";

describe("waitForPostgresReady", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  /** A computer that takes `tookMs` over each check, with the check's own limits kept as the process port keeps them. */
  function checks(
    answers: ReadonlyArray<{ readonly code: number | null; readonly tookMs?: number }>,
  ) {
    const specs: PersonalProcessSpec[] = [];
    const run = vi.fn(
      (spec: PersonalProcessSpec, options: PersonalOneShotProcessOptions) =>
        new Promise<PersonalProcessResult>((resolve, reject) => {
          const answer = answers[Math.min(specs.length, answers.length - 1)]!;
          specs.push(spec);
          const tookMs = answer.tookMs ?? 1;
          options.signal.addEventListener("abort", () => reject(options.signal.reason), {
            once: true,
          });
          if (tookMs > options.timeoutMs)
            setTimeout(
              () => reject(new PersonalProcessTimeoutError(options.timeoutMs)),
              options.timeoutMs,
            );
          else
            setTimeout(
              () => resolve({ code: answer.code, signal: null, stderr: "cannot run", stdout: "" }),
              tookMs,
            );
        }),
    );
    return { run, specs };
  }

  function wait(processes: ReturnType<typeof checks>, signal = new AbortController().signal) {
    return waitForPostgresReady({
      cwd: "/data",
      environment: {},
      pgIsReady: "/release/pg_isready",
      port: 4_311,
      processes: { run: processes.run },
      signal,
    });
  }

  it("waits for a check a busy computer takes long over", async () => {
    // As seen on a Windows laptop: the check alone took 2,253 ms, and the start ended there.
    const processes = checks([
      { code: 1, tookMs: 2_253 },
      { code: 0, tookMs: 9_000 },
    ]);
    const ready = expect(wait(processes)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);
    await ready;
    expect(processes.run).toHaveBeenCalledTimes(2);
    // pg_isready gives up on its own after three seconds unless it is told not to.
    expect(processes.specs[0]?.arguments).toContain("--timeout=0");
  });

  it("asks again while the database starts, does not answer, or its check was killed", async () => {
    const processes = checks([{ code: 2 }, { code: 1 }, { code: null }, { code: 0 }]);
    const ready = expect(wait(processes)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await ready;
    expect(processes.run).toHaveBeenCalledTimes(4);
  });

  it("says soon that the check cannot run, but not after one failure to start it", async () => {
    const recovers = checks([{ code: 71 }, { code: 0 }]);
    const ready = expect(wait(recovers)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await ready;

    const never = checks([{ code: 71 }]);
    const failed = expect(wait(never)).rejects.toMatchObject({
      cause: { message: "pg_isready ended with exit 71: cannot run" },
      message: "Opensteer couldn't check your private database on this computer.",
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await failed;
  });

  it("ends with the start it belongs to", async () => {
    const start = new AbortController();
    const processes = checks([{ code: 1 }]);
    const ended = expect(wait(processes, start.signal)).rejects.toThrow("The start ended.");
    await vi.advanceTimersByTimeAsync(1_000);
    start.abort(new Error("The start ended."));
    await ended;
    const asked = processes.run.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(processes.run).toHaveBeenCalledTimes(asked);
  });

  describe("postgresTakesConnections", () => {
    const ask = async (answer: { readonly code: number | null; readonly tookMs?: number }) => {
      const processes = checks([answer]);
      const asked = postgresTakesConnections({
        cwd: "/data",
        environment: {},
        pgIsReady: "/release/pg_isready",
        port: 4_311,
        processes: { run: processes.run },
        signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      return { answer: await asked, arguments: processes.specs[0]!.arguments };
    };

    it("says what pg_isready says, which itself waits ten seconds for an answer", async () => {
      expect(await ask({ code: 0, tookMs: 9_000 })).toMatchObject({
        answer: true,
        arguments: expect.arrayContaining(["--timeout=10"]),
      });
      // Refused, as after a stray SIGTERM; and no answer, as from a server that hangs.
      expect(await ask({ code: 1 })).toMatchObject({ answer: false });
      expect(await ask({ code: 2, tookMs: 10_100 })).toMatchObject({ answer: false });
    });

    it("says nothing of the database when the check was late itself or could not run", async () => {
      expect(await ask({ code: 0, tookMs: 30_000 })).toMatchObject({ answer: undefined });
      expect(await ask({ code: 71 })).toMatchObject({ answer: undefined });
      expect(await ask({ code: null })).toMatchObject({ answer: undefined });
    });
  });
});
