import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { Home, fixture } from "./home.ts";

// Every test here drives a real workerd child: the unit default assumes in-process work.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const plugin = "cron-guard";
const home = new Home();
// The worker runs one wake at a time and refuses the others outright.
const wake = async () => {
  const build = home.builds.get(plugin)!;
  const body = JSON.stringify({ build });
  const response = await home.request("/__host/wake", { method: "POST", body }, { plugin });
  if (response.status === 409)
    expect(await response.json()).toEqual({ ok: false, error: "A wake is running." });
  else expect(await home.decode(response)).toEqual({ ok: true });
};
const burst = () =>
  Promise.all([
    ...Array.from({ length: 5 }, wake),
    ...Array.from({ length: 20 }, async () =>
      home.decode(await home.request("/runs", {}, { plugin, user: "u1" })),
    ),
  ]);
const ended = (job: string, minimum: number) =>
  vi.waitFor(
    async () => {
      const rows = await home.rows(
        plugin,
        `SELECT count(*) FROM cron_runs WHERE job = '${job}' AND ended IS NOT NULL`,
      );
      expect(rows[0]?.[0]).toBeGreaterThanOrEqual(minimum);
    },
    { interval: 200, timeout: 20_000 },
  );

// Each default run lasts 2.5 seconds, longer than the two-second cron interval.
// Collect four real slots with traffic on either side of the second completion.
beforeAll(async () => {
  await home.worker.start();
  await home.stage(plugin, await fixture(plugin));
  await home.install(plugin);
  await burst();
  await ended("default", 2);
  await burst();
  await Promise.all([ended("default", 4), ended("serial", 4)]);
}, 45_000);
afterAll(() => home.worker.stop());

test("concurrent wakes and requests neither duplicate slots nor overlap a job with itself", async () => {
  const rows = await home.rows(
    plugin,
    "SELECT job, slot, started, ended FROM cron_runs ORDER BY started",
  );
  for (const job of ["default", "serial"]) {
    const runs = rows.filter(([name]) => name === job);
    const slots = runs.map(([, slot]) => slot);
    expect(new Set(slots).size).toBe(slots.length);
    for (let i = 1; i < runs.length; i++) {
      const end = runs[i - 1]![3];
      expect(end).not.toBeNull();
      expect(runs[i]![2]).toBeGreaterThanOrEqual(Number(end));
    }
  }
  const pending = await home.rows(
    plugin,
    "SELECT count(*) FROM cluster_messages WHERE entity_type = 'ClusterCron/default' AND tag = 'run' AND processed = 0",
  );
  expect(pending[0]?.[0]).toBeLessThanOrEqual(1);
});
