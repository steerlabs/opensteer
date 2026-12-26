import { companyOf, homeWorkWaiting } from "@opensteer/database";
import { expect, it, vi } from "vitest";
import { installOwnMail, startCompanyHome } from "./company-plugins.test-support.js";
import { PluginAuthority } from "./plugin-authority.js";

/** Every Home on a person's computer holds a lease of its own, which can run out. */
it("lets a workflow wait while the main computer's lease is out, and do its step afterwards", async (test) => {
  const home = await startCompanyHome(test);
  const { done, parts, runs } = home;
  const { database } = parts();
  const { pluginId } = await installOwnMail(home);
  // Nobody's company is in this.
  expect(companyOf(database).current).toBeNull();
  const asked = vi.spyOn(PluginAuthority.prototype, "authorize");
  test.onTestFinished(() => asked.mockRestore());
  const toldToWait = () =>
    asked.mock.calls.filter(([{ workflowRun }], call) => {
      const answer = asked.mock.settledResults[call];
      return (
        workflowRun !== undefined &&
        answer?.type === "fulfilled" &&
        answer.value.reason === "home-held"
      );
    }).length;
  const lease = async (leaseUntil: Date | null) => {
    await database
      .insertInto("mainComputer")
      .values({ singletonKey: "primary", leaseUntil } as never)
      .onConflict((row) => row.column("singletonKey").doUpdateSet({ leaseUntil }))
      .execute();
  };
  const within = { timeout: 90_000, interval: 200 };

  // Its first step is done, and it sleeps before the second.
  await lease(new Date(Date.now() + 3_600_000));
  await done({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} });
  await vi.waitFor(async () => expect(await runs(pluginId)).toEqual([["running", null]]), within);
  await lease(null);
  expect((await homeWorkWaiting(database))?.standing).toBe("waiting-to-confirm");
  await vi.waitFor(() => expect(toldToWait()).toBeGreaterThanOrEqual(3), within);
  expect(await runs(pluginId)).toEqual([["running", null]]);

  await lease(new Date(Date.now() + 3_600_000));
  await vi.waitFor(async () => expect(await runs(pluginId)).toEqual([["complete", null]]), within);
}, 300_000);
