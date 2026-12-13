/**
 * Two plugins on the same schedule: one whose background job blocks workerd, and one whose job
 * returns at once. The watchdog kills the host each time it blocks. Only a kill while one plugin's
 * wake was the host's only request counts against that plugin, so the Home stops waking the
 * blocking plugin and never the other, until the blocking plugin's version is activated again.
 */
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  backgroundKillLimit,
  killedMessage,
} from "../apps/host/src/plugins/host/host-background.js";
import type { PluginHostState } from "../apps/host/src/plugins/host/host-process.js";
import { hostBackgroundDetail } from "../apps/host/src/plugins/host/host-resources.js";
import { hostFixture } from "./plugin-host.test-support.js";

/** Four missed probes of this length kill the host. */
const probeMs = 4_000;

let f: Awaited<ReturnType<typeof hostFixture>>;
let spinner: string;
let steady: string;
const fixture = (path: string) =>
  readFile(
    new URL("../packages/plugin-host/test/fixtures/stateless/" + path, import.meta.url),
    "utf8",
  );

/** The stateless fixture with one cron job every two seconds that runs `execute`. */
async function every2s(execute: string) {
  const source = await fixture("index.ts");
  return {
    "index.ts": source.replace(
      "export const app = Layer.mergeAll(",
      `
      import {Cron} from "effect";
      import {ClusterCron} from "effect/cluster";
      const job = ClusterCron.make({ name:"job", cron:Cron.parseUnsafe("*/2 * * * * *","UTC"),
        execute: ${execute} });
      export const app = Layer.mergeAll(job,`,
    ),
    "migrations/0001_init.sql": await fixture("migrations/0001_init.sql"),
  };
}

beforeAll(async () => {
  f = await hostFixture({
    keepForMs: 0,
    probeMs,
    // Block workerd without yielding.
    files: await every2s("Effect.sync(() => { for (;;) {} })"),
  });
  steady = await f.publish("steady", undefined, await every2s("Effect.void"));
  spinner = await f.publish("spinner");
}, 120_000);
afterAll(async () => {
  await f?.close();
});

/** Settles once the Home has recorded that it stopped waking the plugin's background work. */
function backgroundStopped(plugin: string) {
  return new Promise<void>((resolve, reject) => {
    const check = (plugins: readonly string[]) => {
      if (!plugins.includes(plugin)) return;
      f.storage.state(plugin).then((state) => {
        if (!state?.backgroundStopped) return;
        f.events.off("pluginChanged", check);
        resolve();
      }, reject);
    };
    f.events.on("pluginChanged", check);
  });
}

/** Settles when the Home next sends the plugin a wake. */
function woken(plugin: string) {
  return new Promise<void>((resolve) => {
    const admitted = (id: string) => {
      if (id !== plugin) return;
      f.events.off("admitted", admitted);
      resolve();
    };
    f.events.on("admitted", admitted);
  });
}

test("a job that blocks workerd stops being woken after repeated watchdog kills, a plugin on the same schedule never does, and activating the current version resumes it", async () => {
  // The supervisor marks each watchdog kill on the state it reports.
  const stalls: NonNullable<PluginHostState["unresponsive"]>[] = [];
  const killed = (state: PluginHostState) =>
    void (state.unresponsive && stalls.push(state.unresponsive));
  f.events.on("hostState", killed);
  try {
    await backgroundStopped(spinner);
  } finally {
    f.events.off("hostState", killed);
  }
  expect(await f.storage.state(steady)).toMatchObject({ backgroundStopped: null });
  expect(await f.storage.state(spinner)).toMatchObject({ backgroundStopped: killedMessage });
  // Kills with another request in flight count against no one.
  expect(stalls.filter(({ requests }) => requests === 1).length).toBeGreaterThanOrEqual(
    backgroundKillLimit,
  );
  // An agent reading the plugin is told why its background work stopped and what to do.
  expect(await hostBackgroundDetail(f.home.tools, f.owner, spinner)).toMatchObject({
    backgroundUnavailable: killedMessage,
  });
  expect(killedMessage).toContain("activate its current version");
  const due = await f.storage.due(new Date(Date.now() + 60_000));
  expect(due.map((row) => row.pluginId)).not.toContain(spinner);
  expect(due.map((row) => row.pluginId)).toContain(steady);

  // A restarted Home keeps the stop, which is stored with the plugin, not held in memory: it goes
  // on waking the steady plugin on the same schedule, twice, and never the spinner.
  await f.restart();
  const admitted: string[] = [];
  const record = (id: string) => void admitted.push(id);
  f.events.on("admitted", record);
  try {
    await woken(steady);
    await woken(steady);
  } finally {
    f.events.off("admitted", record);
  }
  expect(admitted).not.toContain(spinner);
  expect(await f.storage.state(spinner)).toMatchObject({ backgroundStopped: killedMessage });

  // Activating the spinner's current version, as `plugins.version.activate` does, wakes it again.
  const resumed = woken(spinner);
  await f.home.part.resume(f.owner, spinner);
  expect(await f.storage.state(spinner)).toMatchObject({ backgroundStopped: null });
  await resumed;
  f.errors.splice(0);
}, 240_000);
