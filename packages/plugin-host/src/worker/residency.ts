import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env.ts";

// A named Worker Loader entry in standalone workerd lives until its isolate
// aborts. Active calls own their slots through streaming and report delivery.
const limit = 32;
interface Resident {
  plugin: string;
  name: string;
  active: number;
}
const workers = new Map<string, Resident>();

export class Eviction extends WorkerEntrypoint<Env> {
  async retire(name: string) {
    const loader = this.env.LOADER;
    const loaded = loader.get(name, () => {
      throw new Error("Plugin already unloaded");
    });
    const entry = loaded.getEntrypoint("Retire") as unknown as { retire(): Promise<void> };
    // abortIsolate stops the worker before the RPC can return.
    await entry.retire().catch(() => undefined);
  }
}

function trim(eviction: Pick<Eviction, "retire">, ctx: DurableObjectState) {
  for (const [key, worker] of workers) {
    if (workers.size <= limit) break;
    if (worker.active) continue;
    workers.delete(key);
    ctx.waitUntil(eviction.retire(worker.name));
  }
}

export function forget(eviction: Pick<Eviction, "retire">, plugin: string) {
  const unbind = [];
  for (const [key, worker] of workers) {
    if (worker.plugin !== plugin) continue;
    workers.delete(key);
    unbind.push(eviction.retire(worker.name));
  }
  return Promise.all(unbind);
}

export function discard(plugin: string, build: string, name: string) {
  const key = plugin + ":" + build;
  if (workers.get(key)?.name === name) workers.delete(key);
}

/** Ends one isolate now, whatever its code is doing; the next call loads a fresh one. */
export function retire(
  eviction: Pick<Eviction, "retire">,
  plugin: string,
  build: string,
  name: string,
) {
  discard(plugin, build, name);
  return eviction.retire(name);
}
export function acquire(
  eviction: Pick<Eviction, "retire">,
  ctx: DurableObjectState,
  plugin: string,
  build: string,
) {
  const key = plugin + ":" + build;
  // A new name prevents a race with retirement of the previous isolate.
  const slot = workers.get(key) ?? { plugin, name: key + ":" + crypto.randomUUID(), active: 0 };
  workers.delete(key);
  workers.set(key, slot);
  slot.active++;
  trim(eviction, ctx);
  return {
    name: slot.name,
    release() {
      slot.active--;
      trim(eviction, ctx);
    },
  };
}
