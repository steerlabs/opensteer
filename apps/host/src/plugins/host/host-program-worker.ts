import { parentPort, workerData } from "node:worker_threads";
import { runProgram } from "@opensteer/plugin-engine-mcp/program";

const port = parentPort!;
const { names, code, maxToolCalls } = workerData as {
  names: string[];
  code: string;
  maxToolCalls: number;
};
const pending = new Map<number, PromiseWithResolvers<unknown>>();
let next = 0;

port.on("message", ({ id, value, error }: { id: number; value?: unknown; error?: string }) => {
  const call = pending.get(id);
  pending.delete(id);
  if (error !== undefined) call?.reject(new Error(error));
  else call?.resolve(value);
});

const result = await runProgram(
  code,
  names,
  (name, input) => {
    const id = ++next;
    const call = Promise.withResolvers<unknown>();
    pending.set(id, call);
    port.postMessage({ id, name, input });
    return call.promise;
  },
  maxToolCalls,
);
port.postMessage({ result });
