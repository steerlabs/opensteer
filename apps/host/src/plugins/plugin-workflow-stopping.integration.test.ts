import { expect, it, vi, type TestContext } from "vitest";
import { builtPluginEngine } from "../runtime/machine-access-protocol.test-support.js";
import { installOwnMail, startCompanyHome } from "./company-plugins.test-support.js";
import { pluginComputerStoppedReason } from "./engine-protocol.js";
import { hasUnfinishedPluginWorkflows } from "./engine-storage.js";
import { PluginAuthority } from "./plugin-authority.js";

const within = { timeout: 60_000, interval: 200 };

/** A Home with a workflow, whose computer counts as stopped before the stop has reached the runs. */
async function stoppingHome(test: TestContext) {
  const previousEntry = builtPluginEngine.processEntry;
  builtPluginEngine.processEntry = new URL("./plugin-engine.ts", import.meta.url);
  test.onTestFinished(() => {
    builtPluginEngine.processEntry = previousEntry;
  });
  const home = await startCompanyHome(test);
  const { pluginId } = await installOwnMail(home);
  const state = { stopping: false, refused: 0 };
  const authorize = PluginAuthority.prototype.authorize;
  const asked = vi.spyOn(PluginAuthority.prototype, "authorize").mockImplementation(async function (
    this: PluginAuthority,
    input,
  ) {
    if (!state.stopping || input.workflowRun === undefined) return authorize.call(this, input);
    state.refused += 1;
    return { allowed: false, reason: pluginComputerStoppedReason };
  });
  test.onTestFinished(() => asked.mockRestore());
  return {
    state,
    start: () =>
      home.command({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} }),
    runs: () => home.runs(pluginId),
    database: home.parts().database,
  };
}

it("ends a workflow that is saved while agents are being stopped", async (test) => {
  const { state, start, runs, database } = await stoppingHome(test);
  state.stopping = true;
  await start();
  await vi.waitFor(async () => expect(await runs()).toEqual([["terminated", null]]), within);
  expect(state.refused).toBeGreaterThan(0);
  expect(await hasUnfinishedPluginWorkflows(database)).toBe(false);
}, 300_000);

it("lets a running workflow wait at its next step while agents are being stopped", async (test) => {
  const { state, start, runs } = await stoppingHome(test);
  // Its first step is done, and it sleeps before the second.
  expect(await start()).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await runs()).toEqual([["running", null]]), within);
  state.stopping = true;
  await vi.waitFor(async () => {
    expect(await runs()).toEqual([["running", null]]);
    expect(state.refused).toBeGreaterThanOrEqual(3);
  }, within);
  state.stopping = false;
  await vi.waitFor(async () => expect(await runs()).toEqual([["complete", null]]), within);
}, 300_000);
