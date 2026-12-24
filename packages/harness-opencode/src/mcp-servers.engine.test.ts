import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId, ModelSelectionSchema } from "@opensteer/core";
import type { HarnessInspectionContext, HarnessSessionContext } from "@opensteer/harness";
import { startOauthMcpServer } from "@opensteer/harness/test-support/oauth-mcp-server";
import { afterEach, expect, it, vi } from "vitest";
import { packagedOpencodeExecutable } from "./executable.js";
import { OpencodeHarnessDriver } from "./opencode-driver.js";
import { opencodeLocalSourceId } from "./sources.js";

/**
 * The shipped OpenCode, in a temporary home, against a service's MCP server and a model on this
 * computer: no account or configuration of the person's is read or written.
 */
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An MCP server with one tool, as a program. */
const notes = `
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === "initialize"
      ? { capabilities: { tools: {} }, protocolVersion: params.protocolVersion, serverInfo: { name: "notes", version: "1" } }
      : method === "tools/list" ? { tools: [{ inputSchema: { type: "object" }, name: "find_note" }] } : {};
    process.stdout.write(JSON.stringify({ id, jsonrpc: "2.0", result }) + "\\n");
  });`;

/** A model that looks up which tools it has, and what it found. */
async function startModel() {
  const found: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      const { messages, tools = [] } = JSON.parse(body) as {
        messages: { content: unknown; role: string }[];
        tools?: { function: { name: string } }[];
      };
      const last = messages.at(-1)!;
      if (last.role === "tool") found.push(JSON.stringify(last.content));
      // OpenCode offers the tools of MCP servers to the programs its model writes.
      const looks = last.role !== "tool" && tools.some((tool) => tool.function.name === "execute");
      const code = "return Object.keys(tools).join(' ')";
      const call = { arguments: JSON.stringify({ code }), name: "execute" };
      const choice = {
        delta: looks
          ? {
              role: "assistant",
              tool_calls: [{ function: call, id: "1", index: 0, type: "function" }],
            }
          : { content: "ok", role: "assistant" },
        finish_reason: looks ? "tool_calls" : "stop",
        index: 0,
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ choices: [choice], created: 1, id: "1", model: "m", object: "chat.completion.chunk" })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  return { found, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

async function setup() {
  const service = await startOauthMcpServer();
  cleanups.push(() => service.close());
  const model = await startModel();
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-opencode-servers-")));
  cleanups.push(() => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  const program = (script: string) => ({
    command: [process.execPath, "-e", script],
    type: "local",
  });
  await mkdir(join(root, ".config", "opencode"), { recursive: true });
  await writeFile(
    join(root, ".config", "opencode", "opencode.json"),
    JSON.stringify({
      mcp: {
        servers: {
          broken: program("process.exit(1)"),
          "my notes.v2": program(notes),
          "my notes.v2 archive": program(notes),
          "off-in-opencode": { ...program(notes), disabled: true },
          service: { type: "remote", url: service.url },
        },
      },
      providers: {
        stub: {
          models: {
            m: {
              capabilities: { input: ["text"], output: ["text"], tools: true },
              limit: { context: 200_000, output: 4_000 },
              name: "M",
            },
          },
          name: "Stub",
          package: "@ai-sdk/openai-compatible",
          settings: { apiKey: "local", baseURL: model.url },
        },
      },
    }),
  );
  const driver = new OpencodeHarnessDriver({
    executable: process.env.OPENSTEER_OPENCODE_EXECUTABLE || packagedOpencodeExecutable(),
  });
  cleanups.push(() => driver.close());
  const context = (): HarnessInspectionContext => ({
    config: {},
    environment: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: root },
    providerState: {
      continuationKey: root,
      kind: "ambient",
      privateStateRoot: join(root, "opensteer"),
      providerHomeDirectory: undefined,
      store: { directory: join(root, "opensteer"), id: "mcp-servers" },
    },
    signal: AbortSignal.timeout(120_000),
    sourceId: opencodeLocalSourceId,
    workingDirectory: root,
  });
  const list = async (off: readonly string[] = []) =>
    Object.fromEntries(
      (await driver.mcpServers.list(context(), off)).map(({ name, status }) => [name, status]),
    );
  return { context, driver, list, model, root, service };
}

const signIn = async (
  { context, driver, service }: Awaited<ReturnType<typeof setup>>,
  way: "pasted" | "refused" | "visited",
) => {
  const started = await driver.mcpServers.signIn(context(), "service");
  if (started.status !== "pending" || started.challenge.kind !== "browser-code")
    throw new Error("OpenCode did not ask for a browser");
  const { callbackUrl } = await service.approve(started.challenge.authorizationUrl);
  if (way === "visited") expect(await service.visit(callbackUrl)).toBe(200);
  else
    await started.submit!(
      way === "pasted" ? callbackUrl : callbackUrl.replace(/code=[^&]+/u, "error=access_denied"),
    );
  return started.result;
};

it("lists every server with what it needs, but none OpenCode itself turns off", async () => {
  const { list } = await setup();
  expect(await list(["my notes.v2", "gone-from-the-configuration"])).toEqual({
    broken: "failed",
    "my notes.v2": "off",
    "my notes.v2 archive": "on",
    service: "sign-in",
  });
}, 240_000);

it.for(["visited", "pasted"] as const)(
  "signs in with the address %s, once and for every later start",
  { timeout: 240_000 },
  async (way) => {
    const test = await setup();
    expect(await signIn(test, "refused")).toMatchObject({ status: "failed" });
    expect(await signIn(test, way)).toEqual({ status: "ready" });
    expect(await test.list()).toMatchObject({ "my notes.v2": "on", service: "on" });
    expect(await test.driver.mcpServers.signIn(test.context(), "service")).toEqual({
      status: "ready",
    });
  },
);

it("gives a task's next message the servers chosen and signed in to since, on the OpenCode that goes on running", async () => {
  const test = await setup();
  const { environment, providerState } = test.context();
  const adapter = await test.driver.create({
    config: {},
    instanceId: createId("harnessInstance"),
    sourceId: opencodeLocalSourceId,
  } as Parameters<OpencodeHarnessDriver["create"]>[0]);
  const threadId = createId("thread");
  const ask = async (mcpServersOff?: readonly string[]) => {
    const before = test.model.found.length;
    const session = await adapter.startSession({
      accessMode: "full-access",
      agentTools: {
        instructions: "",
        skills: [],
        token: "token",
        tools: [],
        toolsRevision: "1",
        url: "http://127.0.0.1:9/mcp",
      },
      commandEnvironment: {},
      environment,
      environmentId: createId("environment"),
      harnessInstanceId: createId("harnessInstance"),
      history: [],
      historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
      instructions: "",
      machineAccessNotice: "",
      ...(mcpServersOff ? { mcpServersOff } : {}),
      modelSelection: ModelSelectionSchema.parse({
        modelId: "stub/m",
        nativeModelId: "stub/m",
        options: {},
        providerId: "stub",
      }),
      personalContext: true,
      personLineage: true,
      platformGuide: "",
      providerState,
      sharedEngine: {
        environment,
        workingDirectory: test.root,
        wrapProcessLaunch: (launch) => launch,
      },
      signal: AbortSignal.timeout(120_000),
      skills: undefined,
      threadId,
      threadStateDirectory: join(test.root, "thread"),
      workspacePath: test.root,
      wrapProcessLaunch: (launch) => launch,
      writableRoots: [test.root],
    } as HarnessSessionContext);
    const observed = (async () => {
      for await (const _event of session.events);
    })().catch(() => undefined);
    await session.execute({
      context: {
        assignment: null,
        startedAt: new Date().toISOString(),
        threadState: { previousAssignment: null, previousRun: null },
      },
      environment,
      inputs: [
        {
          author: { displayName: "Person", kind: "human", principalId: "person" },
          content: [{ text: "Say ok", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      ],
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: AbortSignal.timeout(120_000),
    } as Parameters<typeof session.execute>[0]);
    await vi.waitFor(() => expect(test.model.found.length).toBeGreaterThan(before), 20_000);
    await session.stop();
    await observed;
    const tools = test.model.found.at(-1)!;
    // Its name goes on from the other's, and it stays whatever becomes of that one.
    expect(tools).toMatch(/\bmy_notes_v2_archive\b/u);
    return { notes: /\bmy_notes_v2\b/u.test(tools), service: tools.includes("service") };
  };
  // OpenCode takes a first message while it still connects to the servers.
  await vi.waitFor(async () => expect(await ask()).toEqual({ notes: true, service: false }), {
    interval: 250,
    timeout: 60_000,
  });
  expect(await ask(["my notes.v2"])).toEqual({ notes: false, service: false });
  expect(await signIn(test, "visited")).toEqual({ status: "ready" });
  expect(await ask(["my notes.v2"])).toEqual({ notes: false, service: true });
  expect(await ask()).toEqual({ notes: true, service: true });
}, 240_000);
