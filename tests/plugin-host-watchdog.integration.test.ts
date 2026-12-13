/**
 * A plugin whose background job blocks workerd: the watchdog kills the host each time, and the
 * Home stops waking that plugin's background work after a few kills in a row, until its next
 * publish or activation.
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
let plugin: string;
const fixture = (path: string) =>
  readFile(
    new URL("../packages/plugin-host/test/fixtures/stateless/" + path, import.meta.url),
    "utf8",
  );

beforeAll(async () => {
  const source = await fixture("index.ts");
  f = await hostFixture({
    keepForMs: 0,
    probeMs,
    files: {
      "index.ts": source.replace(
        "export const app = Layer.mergeAll(",
        `
      import {Cron} from "effect";
      import {ClusterCron} from "effect/cluster";
      const spin = ClusterCron.make({ name:"spin", cron:Cron.parseUnsafe("*/2 * * * * *","UTC"),
        execute: Effect.sync(() => { for (;;) { /* Block workerd without yielding. */ } }) });
      export const app = Layer.mergeAll(spin,`,
      ),
      "migrations/0001_init.sql": await fixture("migrations/0001_init.sql"),
    },
  });
  plugin = await f.publish("spinner");
}, 120_000);
afterAll(async () => {
  await f?.close();
});

/** Settles once the Home has recorded that it stopped waking the plugin's background work. */
function backgroundStopped() {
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

test("a job that blocks workerd is no longer woken after repeated watchdog kills, until the plugin is published again", async () => {
  // The supervisor marks each watchdog kill on the state it reports.
  let kills = 0;
  const killed = (state: PluginHostState) => void (state.unresponsive && kills++);
  f.events.on("hostState", killed);
  try {
    await backgroundStopped();
  } finally {
    f.events.off("hostState", killed);
  }
  expect(kills).toBe(backgroundKillLimit);
  expect(await f.storage.state(plugin)).toMatchObject({ backgroundStopped: killedMessage });
  expect(await hostBackgroundDetail(f.home.tools, f.owner, plugin)).toMatchObject({
    backgroundUnavailable: killedMessage,
  });
  expect(
    (await f.storage.due(new Date(Date.now() + 60_000))).map((row) => row.pluginId),
  ).not.toContain(plugin);

  // A restarted Home does not wake it either.
  await f.restart();
  expect(f.home.background.nextWakeAt()).toBeNull();
  expect(f.home.process.state()).toMatchObject({ status: "idle" });

  // Its next publish starts its background work again.
  const woken = new Promise<void>((resolve) => {
    const admitted = (id: string) => {
      if (id !== plugin) return;
      f.events.off("admitted", admitted);
      resolve();
    };
    f.events.on("admitted", admitted);
  });
  await f.publish("spinner", plugin);
  expect(await f.storage.state(plugin)).toMatchObject({ backgroundStopped: null });
  await woken;
  f.errors.splice(0);
}, 180_000);
