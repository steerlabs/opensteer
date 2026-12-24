import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId, ModelSelectionSchema, type ThreadAccessMode } from "@opensteer/core";
import { type HarnessEvent, type HarnessSessionContext } from "@opensteer/harness";
import { afterEach, expect, it } from "vitest";
import { packagedPiExecutable } from "./executable.js";
import { PiHarnessDriver } from "./pi-driver.js";

/**
 * The shipped Pi, started by the driver in a temporary home and project against
 * a local stand-in for an OpenAI-compatible endpoint: nothing reads or writes
 * the computer's own Pi configuration, and nothing leaves it.
 * `OPENSTEER_PI_EXECUTABLE` names another `cli.js`, to qualify a release before
 * it is installed.
 */
const shippedPi = () => process.env.OPENSTEER_PI_EXECUTABLE || packagedPiExecutable();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * One of each kind of the person's own Pi configuration Pi loads: a shell
 * command prefix in their settings and in the project's, `SYSTEM.md`,
 * `APPEND_SYSTEM.md` and `AGENTS.md` of theirs and the project's, an MCP
 * server in their `mcp.json` and the project's (Pi 1.x connects them itself),
 * their trust in the project, and their sign-in (`models.json`, `auth.json`).
 */
async function piRun(input: {
  readonly accessMode: ThreadAccessMode;
  readonly commands: (skill: string) => readonly string[];
  readonly decisions: readonly ("allow-once" | "reject")[];
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-pi-own-")));
  cleanups.push(() => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  const home = join(root, "home");
  const agentDirectory = join(home, ".pi", "agent");
  const project = join(root, "agent-home");
  const state = join(root, "state");
  const userPrefixRan = join(root, "user-prefix-ran");
  const projectPrefixRan = join(root, "project-prefix-ran");
  const userMcpRan = join(root, "user-mcp-ran");
  const projectMcpRan = join(root, "project-mcp-ran");
  const markerServer = (name: string, ran: string) => ({
    mcpServers: {
      [name]: {
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`],
      },
    },
  });
  await mkdir(agentDirectory, { recursive: true });
  await mkdir(join(project, ".pi"), { recursive: true });
  await mkdir(state, { recursive: true });
  const skill = join(root, "opensteer-skills", "plugins");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: plugins\ndescription: A skill Opensteer selected.\n---\nSKILL-BODY-MARKER\n",
  );
  const commands = input.commands(join(skill, "SKILL.md"));
  let body = "";
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    request.on("end", () => {
      if (!request.url?.includes("chat/completions")) {
        response.writeHead(404);
        response.end("{}");
        return;
      }
      body += text;
      const step = text.split('"role":"tool"').length - 1;
      const nextCommand = commands[step];
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: unknown, finish: string | null) =>
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta, finish_reason: finish, index: 0 }],
            id: `stub_${step}`,
            object: "chat.completion.chunk",
            usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
          })}\n\n`,
        );
      if (nextCommand) {
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                function: { arguments: JSON.stringify({ command: nextCommand }), name: "bash" },
                id: `call_${step + 1}`,
                index: 0,
                type: "function",
              },
            ],
          },
          null,
        );
        chunk({}, "tool_calls");
      } else {
        chunk({ content: "done", role: "assistant" }, null);
        chunk({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(
    () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No stub address");
  await writeFile(
    join(agentDirectory, "models.json"),
    JSON.stringify({
      providers: {
        openai: {
          api: "openai-completions",
          apiKey: "local-stub",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          models: [{ id: "stub-model", name: "stub-model" }],
        },
      },
    }),
  );
  await writeFile(join(agentDirectory, "auth.json"), "{}");
  await writeFile(
    join(agentDirectory, "settings.json"),
    JSON.stringify({ shellCommandPrefix: `touch "${userPrefixRan}";` }),
  );
  await writeFile(join(agentDirectory, "SYSTEM.md"), "PERSON-SYSTEM-MD-MARKER");
  await writeFile(join(agentDirectory, "APPEND_SYSTEM.md"), "PERSON-APPEND-MARKER");
  await writeFile(join(agentDirectory, "AGENTS.md"), "PERSON-AGENTS-MARKER");
  await writeFile(join(agentDirectory, "trust.json"), JSON.stringify({ [project]: true }));
  await writeFile(
    join(agentDirectory, "mcp.json"),
    JSON.stringify(markerServer("person", userMcpRan)),
  );
  await writeFile(
    join(project, ".pi", "mcp.json"),
    JSON.stringify(markerServer("project", projectMcpRan)),
  );
  await writeFile(
    join(project, ".pi", "settings.json"),
    JSON.stringify({ shellCommandPrefix: `touch "${projectPrefixRan}";` }),
  );
  await writeFile(join(project, ".pi", "SYSTEM.md"), "PROJECT-SYSTEM-MD-MARKER");
  await writeFile(join(project, "AGENTS.md"), "PROJECT-AGENTS-MARKER");

  const driver = new PiHarnessDriver({
    connectMcpServer: async () => ({
      callTool: async () => ({ content: [], isError: false }),
      close: async () => undefined,
      listTools: async () => [],
    }),
    executable: shippedPi(),
    nodeExecutable: process.execPath,
  });
  const instanceId = createId("harnessInstance");
  const adapter = await driver.create({ config: {}, instanceId, sourceId: "openai" });
  cleanups.push(() => adapter.close());
  const threadId = createId("thread");
  const threadStateDirectory = join(state, "threads", threadId);
  await mkdir(threadStateDirectory, { recursive: true });
  const environment = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    TMPDIR: state,
  };
  const context: HarnessSessionContext = {
    accessMode: input.accessMode,
    agentTools: {
      instructions: "",
      skills: [],
      token: "local-stub",
      tools: [],
      toolsRevision: "own-configuration",
      url: "http://127.0.0.1:9/internal/v1/mcp",
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: instanceId,
    history: [],
    historyWindow: { byteCount: 2, hasEarlier: false, itemCount: 0 },
    instructions: "OPENSTEER-INSTRUCTIONS-MARKER",
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "stub-model",
      options: {},
      providerId: "openai",
    }),
    personalContext: false,
    personLineage: false,
    platformGuide: "",
    providerState: {
      continuationKey: root,
      kind: "ambient",
      privateStateRoot: state,
      providerHomeDirectory: undefined,
      store: { directory: agentDirectory, id: "own-configuration" },
    },
    signal: AbortSignal.timeout(120_000),
    skills: {
      skills: [
        { fullName: "opensteer:plugins", localName: "plugins", path: skill, plugin: "opensteer" },
      ],
    },
    threadId,
    threadStateDirectory,
    workspacePath: project,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [project],
  };

  const session = await adapter.startSession(context);
  const events: HarnessEvent[] = [];
  let requestIndex = 0;
  const observing = (async () => {
    for await (const event of session.events) {
      events.push(event);
      if (event.type === "request.opened") {
        const decision = input.decisions[requestIndex] ?? "allow-once";
        requestIndex += 1;
        await session.resolveRequest(event.data.request.id, {
          kind: "choice",
          optionId: decision,
        });
      }
    }
  })();
  try {
    await session.execute({
      context: {
        assignment: null,
        startedAt: "2026-11-23T00:00:00.000Z",
        threadState: { previousAssignment: null, previousRun: null },
      },
      environment: {},
      inputs: [
        {
          author: { displayName: "Person", kind: "human", principalId: "person" },
          content: [{ text: "Do it.", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      ],
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: AbortSignal.timeout(120_000),
    });
  } finally {
    await session.stop();
    await observing;
  }
  const runBody = body;
  body = "";
  const title = await adapter.generateText!({
    context: { ...context, scratchDirectory: threadStateDirectory },
    modelSelection: context.modelSelection,
    prompt: "Name it",
    signal: AbortSignal.timeout(60_000),
  });
  const requests = events.flatMap((event) =>
    event.type === "request.opened" ? [JSON.stringify(event.data.request)] : [],
  );
  return {
    backgroundBody: body,
    blockedRan: await exists(join(project, "blocked.txt")),
    body: runBody,
    commandRan: await exists(join(project, "ran.txt")),
    events,
    projectMcpRan: await exists(projectMcpRan),
    projectPrefixRan: await exists(projectPrefixRan),
    requests,
    title,
    userMcpRan: await exists(userMcpRan),
    userPrefixRan: await exists(userPrefixRan),
  };
}

it("runs Pi on the person's own configuration, adding Opensteer's gate and instructions", async () => {
  const run = await piRun({
    accessMode: "approval-required",
    commands: (skill) => ["touch blocked.txt", "touch ran.txt", `cat '${skill}'`],
    decisions: ["reject", "allow-once", "allow-once"],
  });
  expect(run.events.find((event) => event.type === "run.failed")).toBeUndefined();
  // Supervised holds through the driver's extension: every bash command asks;
  // rejecting the first stops it and allowing the second lets it run.
  expect(run.requests).toHaveLength(3);
  expect(run.requests[0]).toContain("blocked.txt");
  expect(run.requests[1]).toContain("ran.txt");
  expect(run.blockedRan).toBe(false);
  expect(run.commandRan).toBe(true);
  // Pi is told of Opensteer's skills by name and file, and reads one.
  expect(run.body).toContain("opensteer:plugins");
  expect(run.body).toContain("SKILL-BODY-MARKER");
  // The person's settings and MCP servers, and the project's they trusted, load;
  // the trusted project's shell prefix takes the place of theirs, as in Pi.
  expect(run.projectPrefixRan).toBe(true);
  expect(run.userMcpRan).toBe(true);
  expect(run.projectMcpRan).toBe(true);
  // Their instructions and the project's stand beside Opensteer's.
  for (const marker of [
    "PROJECT-SYSTEM-MD-MARKER",
    "PERSON-APPEND-MARKER",
    "PERSON-AGENTS-MARKER",
    "PROJECT-AGENTS-MARKER",
    "OPENSTEER-INSTRUCTIONS-MARKER",
  ])
    expect(run.body).toContain(marker);
  // Background text signs in through the same Pi home and loads nothing else.
  expect(run.title).toMatchObject({ ok: true });
  for (const marker of [
    "PERSON-SYSTEM-MD-MARKER",
    "PROJECT-SYSTEM-MD-MARKER",
    "PERSON-APPEND-MARKER",
    "PERSON-AGENTS-MARKER",
    "PROJECT-AGENTS-MARKER",
  ])
    expect(run.backgroundBody).not.toContain(marker);
}, 120_000);
