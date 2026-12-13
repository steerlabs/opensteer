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
/** Whether plugin code may run on in this process outside any invocation (`headers.lingering`). */
let lingering = false;
/** An isolate was given up on with code that may still run: one whose invocation passed its
 * deadline, or one unloaded by a drain. workerd cannot stop that code; only the process can. */
export function leaveCode() {
  lingering = true;
}
export const codeLingers = () => lingering;

export class Eviction extends WorkerEntrypoint<Env> {
  async retire(name: string) {
    const loader = this.env.LOADER;
    const loaded = loader.get(name, () => {
      throw new Error("Plugin already unloaded");
    });
    const entry = loaded.getEntrypoint("Retire") as unknown as { retire(): Promise<void> };
    // abortIsolate fails the RPC that asks for it.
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
  if (unbind.length) leaveCode();
  return Promise.all(unbind);
}

export function discard(plugin: string, build: string, name: string) {
  const key = plugin + ":" + build;
  if (workers.get(key)?.name === name) workers.delete(key);
}

/**
 * Unloads one isolate now: no call reaches it again and the next loads a fresh one. Its calls end,
 * but code it already scheduled (timers, `waitUntil` work) runs on until the workerd process exits,
 * without the database, capabilities or credentials of any invocation, which end with the
 * invocation. The Home stops the process as soon as nothing is in flight after such an end.
 */
export function retire(
  eviction: Pick<Eviction, "retire">,
  plugin: string,
  build: string,
  name: string,
) {
  discard(plugin, build, name);
  leaveCode();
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
