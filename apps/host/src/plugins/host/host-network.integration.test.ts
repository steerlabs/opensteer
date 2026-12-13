/**
 * The plugin host's network refuses what is not public by the address it connects to, so a name
 * that resolves to the Home's own network is refused too. The URL check before it sees only
 * literal addresses. workerd's own test runner sends each request through `publicNetwork`.
 */
import { spawnSupervised } from "@opensteer/harness/process-supervisor";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { publicNetwork } from "./host-config.js";

const binary = (createRequire(import.meta.url)("workerd") as { default: string }).default;
const refused = [
  // Carrier-grade NAT, where Tailscale and some ISPs put their machines.
  "100.64.0.1",
  "100.127.255.254",
  "10.0.0.1",
  "192.168.1.1",
  "169.254.169.254",
  "127.0.0.1",
];

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "host-network-"));
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("the host's network refuses carrier-grade NAT, private and loopback addresses by policy", async () => {
  await writeFile(
    join(directory, "worker.js"),
    `export default { async test() {
      for (const host of ${JSON.stringify(refused)}) {
        const answer = await fetch("http://" + host + ":9/").then(() => "answered", (error) => error.message);
        console.log("REFUSED " + host + " " + answer);
      }
    } };`,
  );
  await writeFile(
    join(directory, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (compatibilityDate = "2026-07-30", modules = [(name = "worker.js", esModule = embed "worker.js")], globalOutbound = "internet")),
    (name = "internet", ${publicNetwork})
  ]
);`,
  );
  const run = spawnSupervised({
    executable: binary,
    args: ["test", join(directory, "config.capnp")],
    cwd: directory,
    environment: {},
    privateEnvironment: true,
    stdin: "closed",
    output: "raw",
  });
  let log = "";
  run.child.stdout.on("data", (chunk: Buffer) => (log += chunk.toString()));
  run.child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
  expect((await run.exited).code).toBe(0);
  // Each fetch failed with the reference of workerd's own refusal of the connection.
  const blocked = new Set(
    [...log.matchAll(/blocked by restrictPeers\(\)\n.*wdErrId = (\w+)/gu)].map((match) => match[1]),
  );
  for (const host of refused) {
    const reference = new RegExp(
      `REFUSED ${host.replaceAll(".", "\\.")} internal error; reference = (\\w+)`,
      "u",
    ).exec(log)?.[1];
    expect(reference, host).toBeDefined();
    expect(blocked.has(reference!), host).toBe(true);
  }
});
