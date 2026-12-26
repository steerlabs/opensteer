import { randomUUID } from "node:crypto";
/**
 * A Home with one real Runner process and the server fixtures it runs: a stdio server (launch)
 * and an HTTP one (start), each with a read, a write whose answer can be lost, and a question.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { integrationBundleEntry } from "@opensteer/shared/test-support/integrationRunnerBuild";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import { ownChild } from "../../agents/owned-child.test-support.js";
import {
  enrollmentToken,
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../../runtime/private-machine-host.test-support.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../../threads/home-files.test-support.js";
import { RunFileRelay } from "../../agents/run-file-relay.js";
import type { HomeFilesTransport } from "../../threads/rooted-file-reader.js";

interface PluginFixture {
  pluginFixtureFiles(
    revision: number,
    sites?: string[],
  ): { readonly path: string; readonly content: string }[];
  pluginFixtureRegistry(
    waiting?: () => void,
    catalogFiles?: readonly { readonly path: string; readonly content: string }[],
    handle?: (request: IncomingMessage, response: ServerResponse) => boolean,
  ): Promise<{
    readonly origin: string;
    readonly address: string;
    readonly requests: string[];
    close(): Promise<void>;
  }>;
}
const repository = fileURLToPath(new URL("../../../../../", import.meta.url));

export const pluginFixture = () =>
  import(
    fileURLToPath(new URL("../../../../../scripts/plugin-engine/fixture.ts", import.meta.url))
  ) as Promise<PluginFixture>;

const methods = String.raw`
if (process.env.PLUGIN_DATA) {
  require("node:fs").writeFileSync(require("node:path").join(process.env.PLUGIN_DATA, "fixture.txt"), "retained");
}
const answer = (req) => {
  switch (req.method) {
    case "initialize":
      return {
        protocolVersion: req.params.protocolVersion,
        capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
        serverInfo: { name: "runner-fixture", version: "1" },
      };
    case "tools/list":
      return { tools: [{
        name: "ping", inputSchema: { type: "object" }, annotations: { readOnlyHint: true },
      }, ...(process.env.PORT && process.env.PLUGIN_DATA ? [{
        name: "write_without_reply", inputSchema: { type: "object" },
        annotations: { readOnlyHint: false },
      }] : []), ...(process.env.PORT ? [] : [{
        name: "ask", inputSchema: { type: "object" }, annotations: { readOnlyHint: false },
      }])] };
    case "tools/call":
      return { content: [{ type: "text", text: "from the real Runner" }] };
  }
};
`;

export const stdio =
  methods +
  String.raw`
const asking = new Map();
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  // The answer to this server's own question ends the tool call that asked it.
  if (!("method" in req)) {
    const call = asking.get(req.id);
    if (asking.delete(req.id)) send({ id: call, result: { content: [{
      type: "text", text: "the question was answered: " + (req.result ? req.result.action : "refused"),
    }] } });
    return;
  }
  if (req.method === "tools/call" && req.params.name === "ask") {
    asking.set("ask-" + req.id, req.id);
    send({ id: "ask-" + req.id, method: "elicitation/create", params: {
      message: "Which one?",
      requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    } });
    return;
  }
  if ("id" in req) send({ id: req.id, result: answer(req) });
});
`;

const http =
  methods +
  String.raw`
const sessions = new Map();
require("node:http").createServer(async (request, reply) => {
  if (request.url === "/") {
    reply.writeHead(200, { "content-type": "text/html" }).end("<h1>From the Runner page</h1>");
    return;
  }
  const id = request.headers["mcp-session-id"];
  if (request.method === "GET") {
    if (!sessions.has(id)) { reply.writeHead(404).end(); return; }
    reply.writeHead(200, { "content-type": "text/event-stream" });
    reply.flushHeaders();
    sessions.set(id, reply);
    return;
  }
  if (request.method === "DELETE") {
    sessions.get(id)?.end();
    sessions.delete(id);
    reply.writeHead(204).end();
    return;
  }

  let body = "";
  for await (const chunk of request) body += chunk;
  const req = JSON.parse(body);
  if (!("id" in req)) { reply.writeHead(202).end(); return; }
  const headers = { "content-type": "application/json" };
  if (req.method === "initialize") {
    const session = require("node:crypto").randomUUID();
    sessions.set(session, undefined);
    headers["mcp-session-id"] = session;
  }
  if (req.method === "tools/call" && req.params.arguments.notify) {
    const stream = sessions.get(id);
    for (const method of ["notifications/resources/list_changed", "notifications/tools/list_changed"])
      stream?.write("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", method }) + "\n\n");
  }
  if (req.method === "tools/call" && req.params.name === "write_without_reply") {
    const log = require("node:path").join(process.env.PLUGIN_DATA, "writes.txt");
    require("node:fs").appendFileSync(log, "wrote\n");
    if (!req.params.arguments.holdReply) reply.destroy();
    return;
  }
  reply.writeHead(200, headers).end(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: answer(req) }));
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

/**
 * What a fixture's cleanups belong to: a test, or a whole file through `fileFixtures`. Each
 * cleanup runs when its owner ends, the last registered first.
 */
export interface FixtureOwner {
  onTestFinished(cleanup: () => unknown): void;
}

/**
 * An owner for fixtures a file's cases share, started in `beforeAll` and ended by `close` in
 * `afterAll`: a Home and its Runner cost several CPU-seconds to start, which a case that needs
 * no fresh one should not spend again.
 */
export function fileFixtures(): FixtureOwner & { close(): Promise<void> } {
  const cleanups: (() => unknown)[] = [];
  return {
    onTestFinished(cleanup) {
      cleanups.push(cleanup);
    },
    async close() {
      const failures: unknown[] = [];
      for (const cleanup of cleanups.splice(0).toReversed()) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) throw new AggregateError(failures, "File fixtures did not close");
    },
  };
}

/** A Host, one real Runner attached to it, and the HTTP server's source in Agent home. */
export async function runnerHome(
  test: FixtureOwner,
  options: Pick<
    NonNullable<Parameters<typeof startPrivateMachineHost>[1]>,
    "accountDirectoryFetch" | "company" | "personalAccountIssuer" | "pluginCatalog" | "pluginEngine"
  > = {},
) {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const supervisorName =
    process.platform === "win32"
      ? "opensteer-process-supervisor.exe"
      : "opensteer-process-supervisor";
  vi.stubEnv(
    processSupervisorExecutableVariable,
    resolve("apps/desktop/generated-native", `${platform}-${architecture}`, supervisorName),
  );
  test.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const database = await cloneTestDatabase("host");
  const work = await realpath(await mkdtemp(join(tmpdir(), "plugin-part-runner-")));
  test.onTestFinished(async () => {
    // A Runner that lived long enough leaves its engine cache read-only, where that keeps files.
    if (process.platform !== "win32") execFileSync("chmod", ["-R", "u+w", work]);
    // Windows lets go of an ended program's files a moment later.
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    await database.drop();
  });
  const relay = new RunFileRelay();
  let sourceTransport: HomeFilesTransport;
  const host = await startPrivateMachineHost(database.url, {
    remoteAccess: true,
    homeFilesTransport: {
      relay,
      requestHomeFile: (...args) => sourceTransport.requestHomeFile(...args),
    },
    ...options,
  });
  sourceTransport = createInProcessHomeFilesTransport({
    relay,
    runnerId: host.agentHome.computerId,
    agentHomePath: host.agentHome.path,
    helperBinary: testNativeFsHelperBinary,
  }).transport;
  test.onTestFinished(() => host.close());

  const device = await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  const source = join(host.agentHome.path, "source");
  await mkdir(source);
  await writeFile(join(source, "plugin.cjs"), http);
  return { host, work, device, source, db: host.store.database, databaseUrl: database.url };
}

export async function startRunner(
  test: FixtureOwner,
  host: PrivateMachineHost,
  work: string,
  name: string,
) {
  const token = await enrollmentToken(host, {
    name,
    allowedModules: ["agents", "integrations"],
    idempotencyKey: `runner-${name.toLowerCase().replaceAll(" ", "-")}`,
  });
  const fixtureHome = join(work, "home");
  const fixtureTemp = join(work, "temp");
  const fixtureBin = join(work, "bin");
  await Promise.all(
    [fixtureHome, fixtureTemp, fixtureBin].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  // Windows finds a program by its extension.
  const node = join(fixtureBin, process.platform === "win32" ? "node.exe" : "node");
  await symlink(process.execPath, node).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  // The Runner as the integration launcher built it: transpiling its source at each start cost
  // several CPU-seconds, which starved the files running beside this one.
  const runner = spawn(process.execPath, [await integrationBundleEntry(repository, "runner")], {
    env: {
      // Node and the system's own programs, as a Linux Home's Runner has: the developer's PATH
      // (and Node's own directory, where npm installs CLIs) had it probe every agent engine
      // installed there and ask npm about each over the network.
      PATH: [fixtureBin, "/usr/bin", "/bin"].join(delimiter),
      HOME: fixtureHome,
      TMPDIR: fixtureTemp,
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: host.origin.origin,
      OPENSTEER_MODE: "development",
      OPENSTEER_NODE_EXECUTABLE: process.execPath,
      OPENSTEER_RUNNER_DATA_DIR: join(work, "runner"),
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: token,
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "agents,integrations",
      OPENSTEER_RUNNER_NAME: name,
      OPENSTEER_NATIVE_FS_HELPER: testNativeFsHelperBinary,
      [processSupervisorExecutableVariable]: process.env[processSupervisorExecutableVariable],
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const owned = ownChild(runner);
  const close = () => owned.close(() => runner.kill("SIGTERM"), 10_000);
  test.onTestFinished(close);
  let logs = "";
  const log = (chunk: Buffer) => {
    logs = (logs + chunk.toString()).slice(-8_000);
  };
  runner.stdout.on("data", log);
  runner.stderr.on("data", log);
  const { database: db } = host.store;
  const dataDirectory = join(work, "runner");
  const device = await vi.waitFor(
    async () => {
      if (runner.exitCode !== null) throw new Error(`Runner exited: ${logs}`);
      const runnerRow = await db
        .selectFrom("runners")
        .select("id")
        .where("name", "=", name)
        .executeTakeFirst();
      if (!runnerRow || !host.runtime.computerApps.mcpServerFence(runnerRow.id))
        throw new Error(`Runner has not attached: ${logs}`);
      return { id: await host.store.requireSelfDeviceId(runnerRow.id), runnerId: runnerRow.id };
    },
    { timeout: 15_000 },
  );

  await db
    .updateTable("devices")
    .set({
      // All files and commands, as a Mac added for tasks has: its plugin servers are programs too.
      accessPolicy: sql`jsonb_set(access_policy, '{rules,files}', '"allow"')
        || '{"reach": "owner", "commands": true, "agents": true}'::jsonb`,
    })
    .where("id", "=", device.id)
    // Once: a later start of the same computer keeps what the test turned off.
    .where(sql<boolean>`access_policy->>'reach' = 'nobody'`)
    .execute();

  return { ...device, dataDirectory, close, logs: () => logs };
}

/** The person lets agents use a plugin on the computer it is on. */
export async function allowPlugin(
  { api }: Awaited<ReturnType<typeof runnerHome>>["host"],
  pluginId: string,
  deviceId: Awaited<ReturnType<typeof runnerHome>>["device"]["id"],
) {
  expect(
    await api["commands.dispatch"]({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: {
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId },
        rule: "allow",
      },
    }),
  ).toMatchObject({ ok: true });
}
