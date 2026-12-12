/**
 * A Home that starts the plugin host and then waits to be killed: run as its own Node process,
 * so killing it leaves its workerd behind exactly as a crashed Home does. Prints the workerd's
 * pid once the host answers.
 */
import { HostInvocations } from "./host-capabilities.js";
import { memoryCapabilities } from "./host-capabilities.test-support.js";
import { PluginHostProcess } from "./host-process.js";

const [dataDirectory, artifact] = process.argv.slice(2);
if (!dataDirectory || !artifact) throw new Error("Usage: DATA_DIRECTORY ARTIFACT_DIRECTORY");
const host = new PluginHostProcess({
  dataDirectory,
  artifact,
  credentialKey: new Uint8Array(32).fill(3),
  selfOrigin: "https://home.example.com",
  invocations: new HostInvocations(),
  handlers: memoryCapabilities().handlers,
});
const lease = await host.lease();
lease.release();
process.stdout.write(`${JSON.stringify({ pid: host.state().pid })}\n`);
setInterval(() => {}, 60_000);
