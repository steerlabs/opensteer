import { createId } from "@opensteer/core";
import type { PendingCommandRow } from "@opensteer/database";
import type { HarnessWait } from "@opensteer/orchestration";
import { runExecuteRequiredCapabilities } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { HostCommandDispatcher } from "./dispatcher.js";

describe("HostCommandDispatcher Runs whose AI account waits", () => {
  const environmentId = createId("environment");
  function waiting() {
    const waits = new Map<string, HarnessWait>();
    const stopped = { agents: false };
    const askToSignIn = vi.fn(async (_runId: string, _account: string) => true);
    const dispatcher = new HostCommandDispatcher({
      ...({} as ConstructorParameters<typeof HostCommandDispatcher>[0]),
      askToSignIn,
      runners: {
        areAgentsStopped: () => stopped.agents,
        harnessWait: (_environmentId: string, account: string) => waits.get(account),
        identityForEnvironment: () => ({ capabilities: runExecuteRequiredCapabilities }),
        takesNewRuns: () => true,
      } as never,
    });
    const run = (account: string, more: object = {}) =>
      ({
        environmentId,
        id: createId("command"),
        runHarnessInstanceId: account,
        runId: createId("run"),
        type: "run.execute",
        ...more,
      }) as unknown as PendingCommandRow;
    return {
      askToSignIn,
      available: (row: PendingCommandRow) => dispatcher.isAvailable(row),
      run,
      stopped,
      waits,
    };
  }
  const signedOut = (): HarnessWait => ({ status: "authentication-required" });
  const [work, home] = [createId("harnessInstance"), createId("harnessInstance")];

  it("asks once for each Run, and each account waits for its own sign-in", () => {
    const { askToSignIn, available, run, waits } = waiting();
    const [first, second, other] = [run(work), run(work), run(home)];
    waits.set(work, signedOut()).set(home, signedOut());
    for (let look = 0; look < 3; look += 1)
      expect([first, second, other].map(available)).toEqual([false, false, false]);
    expect(askToSignIn.mock.calls).toEqual([
      [first.runId, work],
      [second.runId, work],
      [other.runId, home],
    ]);
    waits.delete(home);
    expect([first, second, other].map(available)).toEqual([false, false, true]);
    waits.delete(work);
    expect([first, second].map(available)).toEqual([true, true]);
    // Signed out again before it went out: that is news.
    waits.set(work, signedOut());
    expect(available(first)).toBe(false);
    expect(askToSignIn).toHaveBeenCalledTimes(4);
  });
  it("asks again for a sign-in that came and went while agents were stopped", () => {
    const { askToSignIn, available, run, stopped, waits } = waiting();
    const row = run(work);
    waits.set(work, signedOut());
    expect(available(row)).toBe(false);
    stopped.agents = true;
    waits.delete(work);
    expect(available(row)).toBe(false);
    waits.set(work, signedOut());
    stopped.agents = false;
    expect(available(row)).toBe(false);
    expect(askToSignIn).toHaveBeenCalledTimes(2);
  });
  it("asks nothing while the account is only getting ready", () => {
    const { askToSignIn, available, run, waits } = waiting();
    waits.set(work, { status: "preparing" });
    expect(available(run(work))).toBe(false);
    expect(askToSignIn).not.toHaveBeenCalled();
  });
  it.each([
    ["could not be written", () => Promise.reject(new Error("The database is away"))],
    ["came before the sign-out was on record", () => Promise.resolve(false)],
  ])("asks again when the question %s", async (_why, answer) => {
    const { askToSignIn, available, run, waits } = waiting();
    waits.set(work, signedOut());
    askToSignIn.mockImplementationOnce(answer);
    const row = run(work);
    await vi.waitFor(() => {
      expect(available(row)).toBe(false);
      expect(askToSignIn).toHaveBeenCalledTimes(2);
    });
  });
  it("lets a call or a compaction fail at once", () => {
    const { askToSignIn, available, run, waits } = waiting();
    waits.set(work, signedOut());
    expect(available(run(work, { runCannotWait: true }))).toBe(true);
    expect(askToSignIn).not.toHaveBeenCalled();
  });
});
