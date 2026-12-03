/** Round E, E2: a host tool takes the signal of the step it runs for. */
import { describe, expect, it } from "vitest";
import { withStepSignal } from "../step-signal.js";
import { run, runUntil, spawnHelper } from "./exec.js";

describe("a host tool under a step's signal", () => {
  it("is ended when its step is given up on", async () => {
    const step = new AbortController();
    const started = Date.now();
    const sleeping = withStepSignal(step.signal, () => run("sleep", ["5"]));
    setTimeout(() => step.abort(), 50);
    await expect(sleeping).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // Round F, found while preparing E2 on a host: a tool that does not end at once when its
  // step is given up on (one that ignores SIGTERM, standing for a request PID 1 already took)
  // must still be waited for, or the drained step ends while the tool still acts.
  it("is waited for until it has exited, even after its step was given up on", async () => {
    const step = new AbortController();
    const started = Date.now();
    const stubborn = withStepSignal(step.signal, () =>
      run("bash", ["-c", "trap '' TERM; sleep 1"]),
    ).catch(() => "given up");
    setTimeout(() => step.abort(), 50);
    expect(await stubborn).toBe("given up");
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("is not started at all once its step was given up on", async () => {
    const step = new AbortController();
    step.abort();
    await expect(withStepSignal(step.signal, () => run("true", []))).rejects.toThrow(
      /not started/u,
    );
  });

  it("terminates and awaits a runUntil child when its timeout expires or its step aborts", async () => {
    const started = Date.now();
    await expect(runUntil("sleep", ["5"], async () => false, 80)).rejects.toThrow(
      /did not start within 80 ms/u,
    );
    expect(Date.now() - started).toBeLessThan(2_000);

    const step = new AbortController();
    const abortedStart = Date.now();
    const pending = runUntil("sleep", ["5"], async () => false, 5_000, step.signal);
    setTimeout(() => step.abort(), 50);
    await expect(pending).rejects.toThrow(/aborted before it started/u);
    expect(Date.now() - abortedStart).toBeLessThan(2_000);
  });
});

describe("a host helper that answers when it is ready (the restore helper's protocol)", () => {
  const script = (body: string) => ["-c", body];
  it("is ready on its first line, goes on when told, and gives its last line when it ends", async () => {
    const helper = await spawnHelper(
      "/bin/bash",
      script(
        'echo \'{"listening":true}\'; read word; [ "$word" = go ] && echo \'{"copiedBytes":7}\'',
      ),
      new AbortController().signal,
    );
    helper.go();
    await expect(helper.done).resolves.toEqual({ copiedBytes: 7 });
  });

  it("fails the restore when it ends badly, with its error output", async () => {
    const helper = await spawnHelper(
      "/bin/bash",
      script(
        "echo '{\"listening\":true}'; read word; echo 'restore-memory: UFFDIO_COPY: boom' >&2; exit 1",
      ),
      new AbortController().signal,
    );
    helper.go();
    await expect(helper.done).rejects.toThrow(/exited with 1: restore-memory: UFFDIO_COPY: boom/u);
  });

  it("fails the restore, and nothing else, when it ends well without its result line", async () => {
    for (const body of [
      'echo \'{"listening":true}\'; read word; echo "not json"',
      "echo '{\"listening\":true}'; read word",
    ]) {
      const helper = await spawnHelper("/bin/bash", script(body), new AbortController().signal);
      helper.go();
      await expect(helper.done).rejects.toThrow(/without its result/u);
    }
  });

  it("is refused when it ends before it is ready", async () => {
    await expect(
      spawnHelper(
        "/bin/bash",
        script("echo 'restore-memory: open memory file' >&2; exit 1"),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/open memory file/u);
  });

  it("is killed when its step is given up on, or when it runs past its limit", async () => {
    const step = new AbortController();
    const helper = await spawnHelper(
      "/bin/bash",
      script("echo '{\"listening\":true}'; sleep 30"),
      step.signal,
    );
    step.abort();
    await expect(helper.done).rejects.toThrow(/SIGKILL/u);
    const slow = await spawnHelper(
      "/bin/bash",
      script("echo '{\"listening\":true}'; sleep 30"),
      new AbortController().signal,
      100,
    );
    await expect(slow.done).rejects.toThrow(/SIGKILL/u);
  });
});
