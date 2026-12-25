import { EventEmitter } from "node:events";
import type { Serializable } from "node:child_process";
import { sendUtilityProcessMessage } from "./runner-utility-process-ipc.test-support.ts";

// Exercise the shipped Electron worker in a real Node child without a GUI.
// Only the parentPort transport is adapted; the Runner daemon is unchanged.
function sendToParent(value: Serializable): void {
  if (!process.send || !process.connected) return;
  sendUtilityProcessMessage(
    { send: (message, callback) => process.send!(message, undefined, undefined, callback) },
    value,
  );
}

const parent = Object.assign(new EventEmitter(), {
  postMessage(value: Serializable): void {
    // The supervisor terminates the worker after handling its final message.
    // Closing IPC here can race the Stop it sends while processing a revocation.
    sendToParent(value);
  },
});
process.parentPort = parent;
const queued: unknown[] = [];
let loaded = false;
process.on("message", (data) => {
  if (!loaded) queued.push(data);
  else deliver(data);
});
function deliver(data: unknown): void {
  parent.emit("message", { data });
  if (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    data.type === "runner.worker.secrets"
  ) {
    sendToParent({ type: "fixture.credentials-received" });
  }
}
const worker = process.argv[2];
if (!worker) throw new Error("Missing Runner worker entrypoint");
await import(worker);

loaded = true;
for (const data of queued) deliver(data);
