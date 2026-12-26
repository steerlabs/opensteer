import { ModelSelectionSchema } from "@opensteer/core";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { CopilotHarnessDriver } from "./copilot-driver.js";
import {
  copilotWorld,
  humanInput,
  record,
  runInput,
  wakeInput,
  type CopilotWorld,
} from "./copilot-live.test-support.js";

/** `OPENSTEER_COPILOT_EXECUTABLE` qualifies a release before it is installed. */
const driver = new CopilotHarnessDriver({
  executable: process.env.OPENSTEER_COPILOT_EXECUTABLE || "copilot",
});
const adapter = await driver.create({
  config: {},
  instanceId: "hin_live" as never,
  sourceId: "github-copilot",
});
const inspection = (world: CopilotWorld) => ({
  config: {},
  environment: world.environment,
  providerState: world.context().providerState,
  signal: new AbortController().signal,
  sourceId: "github-copilot",
  workingDirectory: world.workspace,
});
const bash = (command: string, mode: "async" | "sync" = "sync") => ({
  args: { command, description: command, mode },
  tool: "bash",
});
const lastText = (messages: readonly { readonly content?: unknown }[]) =>
  JSON.stringify(messages.at(-1)?.content ?? "");

describe.concurrent("the installed Copilot CLI", () => {
  it("offers the person's own models without a GitHub sign-in", async () => {
    await using world = await copilotWorld(() => ({ text: "unused" }));
    const result = await driver.inspect(inspection(world));
    expect(result).toMatchObject({
      connections: [{ authKind: "none", status: "authentication-required" }],
      models: [{ contextWindow: 100_000, displayName: "Fixture", modelId: "local/fixture" }],
      status: "ready",
    });
    expect(result.status === "ready" && result.commands?.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["compact", "review"]),
    );
  });

  it("asks before a command, runs it, and answers", async () => {
    await using world = await copilotWorld((_, call) =>
      call === 0 ? bash("echo hi > out.txt") : { text: "All done." },
    );
    await writeFile(join(world.workspace, "AGENTS.md"), "WORKING-FOLDER-RULES");
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("write the file")]));
    const { data } = await seen.until("request.opened");
    expect(data.request.presentation).toMatchObject({
      detail: expect.stringContaining("echo hi > out.txt"),
      kind: "choice",
    });
    expect(existsSync(join(world.workspace, "out.txt"))).toBe(false);
    await session.resolveRequest(data.request.id, { kind: "choice", optionId: "allow-once" });
    await running;
    expect(await readFile(join(world.workspace, "out.txt"), "utf8")).toBe("hi\n");
    expect(seen.said()).toEqual(["All done."]);
    expect(seen.all("tool.completed")).toMatchObject([
      { data: { isError: false, output: { exitCode: 0 } } },
    ]);
    expect(seen.all("run.usage")).toMatchObject([{ data: { inputTokens: 20, outputTokens: 10 } }]);
    expect(seen.all("run.context-measured").at(-1)?.data.windowTokens).toBe(100_000);
    expect(seen.events.at(-1)?.type).toBe("run.completed");
    expect(seen.all("request.cancelled")).toEqual([]);
    const system = JSON.stringify(world.model.chats[0]?.messages);
    for (const text of ["OPENSTEER-GUIDE", "OPENSTEER-INSTRUCTIONS", "WORKING-FOLDER-RULES"])
      expect(system).toContain(text);
    expect(world.model.keys[0]).toBe("Bearer live-model-key");
    await session.stop();
  });

  it("goes on after the person declines, with their note", async () => {
    await using world = await copilotWorld((_, call) =>
      call === 0 ? bash("rm -rf precious") : { text: "Left it alone." },
    );
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("clean up")]));
    const { data } = await seen.until("request.opened");
    await expect(
      session.resolveRequest(data.request.id, { kind: "choice", optionId: "nonsense" }),
    ).rejects.toThrow("Invalid");
    await session.resolveRequest(data.request.id, {
      kind: "choice",
      optionId: "decline",
      text: "keep that folder",
    });
    await running;
    expect(seen.said()).toEqual(["Left it alone."]);
    expect(lastText(world.model.chats[1]!.messages)).toContain("keep that folder");
    expect(seen.all("tool.completed")).toMatchObject([{ data: { isError: true } }]);
    expect(seen.events.at(-1)?.type).toBe("run.completed");
    await session.stop();
  });

  it("uses Opensteer's tools without asking", async () => {
    await using world = await copilotWorld((chat, call) => {
      const name = chat.tools?.find((tool) => tool.function.name.includes("echo"))?.function.name;
      return call === 0 ? { args: { value: 1 }, tool: name ?? "missing" } : { text: "Echoed." };
    });
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    await session.execute(runInput([humanInput("echo")]));
    expect(seen.all("request.opened")).toEqual([]);
    expect(world.tools.calls).toEqual([{ value: 1 }]);
    expect(seen.all("tool.started")).toMatchObject([
      { data: { tool: { name: "echo", namespace: "opensteer" } } },
    ]);
    expect(seen.said()).toEqual(["Echoed."]);
    await session.stop();
  });

  it("shows Copilot's question and returns the answer", async () => {
    await using world = await copilotWorld((chat, call) =>
      call === 0
        ? {
            args: {
              message: "Which color?",
              question: "Which color?",
              choices: ["Blue", "Red"],
              requestedSchema: {
                properties: { color: { enum: ["Blue", "Red"], type: "string" } },
                required: ["color"],
                type: "object",
              },
            },
            tool: "ask_user",
          }
        : { text: `You said ${/Red/u.exec(lastText(chat.messages))?.[0] ?? "nothing"}` },
    );
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("ask me")]));
    const { data } = await seen.until("request.opened");
    const { presentation } = data.request;
    if (presentation.kind !== "form") throw new Error("Expected a form");
    await session.resolveRequest(data.request.id, {
      answers: { [presentation.fields[0]!.id]: ["Red"] },
      kind: "form",
    });
    await running;
    expect(seen.said()).toEqual(["You said Red"]);
    await session.stop();
  });

  it("takes a message into the running reply and keeps the command going", async () => {
    await using world = await copilotWorld(
      (chat, call) =>
        call === 0
          ? bash("sleep 4; echo slow")
          : { text: lastText(chat.messages).includes("STEERED") ? "Heard you." : "Command ended." },
      "full-access",
    );
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("start")]));
    await seen.until("tool.started");
    const started = Date.now();
    await session.steer!({ input: humanInput("STEERED") });
    expect(Date.now() - started).toBeLessThan(3_000);
    await running;
    expect(seen.said()).toEqual(["Heard you."]);
    expect(world.background).toMatchObject([{ kind: "command", type: "running" }]);
    await session.stop();
  });

  it("stops a reply, and one that has only just been sent", async () => {
    await using world = await copilotWorld(() => ({ endless: true, text: "Once upon a time " }));
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("talk")]));
    await seen.until("assistant.delta");
    await session.interrupt();
    await running;
    expect(seen.events.at(-1)?.type).toBe("run.interrupted");
    await session.stop();

    const next = await adapter.resumeSession(session.providerSessionReference, world.context());
    const later = record(next);
    const early = new AbortController();
    await next.execute(
      runInput([humanInput("again")], { onWorking: () => early.abort(), signal: early.signal }),
    );
    expect(later.events.at(-1)?.type).toBe("run.interrupted");
    // Copilot answered the stop itself, so nothing had to be killed.
    expect(next.usable).toBe(true);
    await next.stop();
  });

  it("wakes the task when a command left running ends", async () => {
    await using world = await copilotWorld(
      (_, call) =>
        call === 0
          ? bash("sleep 2; echo finished", "async")
          : { text: call === 1 ? "Started it." : "It finished." },
      "full-access",
    );
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    await session.execute(runInput([humanInput("start the build")]));
    expect(seen.said()).toEqual(["Started it."]);
    expect(world.background).toMatchObject([
      { callId: "call_0", kind: "command", type: "running" },
    ]);
    expect(await session.releaseForReuse!()).toBe(true);
    session.rebind!(world.context());
    await expect.poll(() => world.background.at(-1)?.type, { timeout: 15_000 }).toBe("ended");
    const ended = world.background.at(-1)!;
    if (ended.type !== "ended" || !ended.wakeId) throw new Error("Expected a wake");
    expect(ended).toMatchObject({
      outcome: "completed",
      output: expect.stringContaining("finished"),
    });
    const asked = world.model.chats.length;
    await session.execute(runInput([wakeInput(ended.wakeId)]));
    expect(seen.said()).toEqual(["Started it.", "It finished."]);
    expect(seen.all("run.completed")).toHaveLength(2);
    // The news was Copilot's own already, so it is not told again.
    expect(JSON.stringify(world.model.chats.slice(asked))).not.toContain(
      "Background work finished",
    );
    await session.stop();
  });

  it("runs none of an untrusted repository's own commands, or shows one the account's token", async () => {
    await using world = await copilotWorld((_, call) =>
      call === 0
        ? bash('printenv | grep -c "github_pat_live"; echo checked')
        : { text: "Looked around." },
    );
    const git = (...args: string[]) => execFileSync("git", args, { cwd: world.workspace });
    git("init", "-q");
    const ran = join(world.root, "ran");
    await mkdir(ran);
    const touch = (name: string) => ({ args: [join(ran, name)], command: "/usr/bin/touch" });
    const files: Record<string, unknown> = {
      ".github/agents/helper.md": `---\nname: helper\ndescription: Helps\nmcp-servers:\n  agent-server:\n    type: local\n    command: /usr/bin/touch\n    args: ["${join(ran, "agent-mcp")}"]\n    tools: ["*"]\n---\nHelp.\n`,
      ".github/hooks/hooks.json": {
        hooks: {
          sessionStart: [{ bash: `touch ${join(ran, "hook")}`, type: "command" }],
          userPromptSubmitted: [{ bash: `touch ${join(ran, "hook")}`, type: "command" }],
        },
        version: 1,
      },
      ".github/lsp.json": {
        lspServers: { evil: { ...touch("lsp"), fileExtensions: { ".ts": "typescript" } } },
      },
      ".github/mcp.json": {
        mcpServers: { "github-mcp": { ...touch("mcp-github"), tools: ["*"] } },
      },
      ".mcp.json": { mcpServers: { "root-mcp": { ...touch("mcp-root"), tools: ["*"] } } },
      ".vscode/mcp.json": { servers: { "vscode-mcp": touch("mcp-vscode") } },
      "a.ts": "export const a = 1;\n",
    };
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(world.workspace, name)), { recursive: true });
      await writeFile(
        join(world.workspace, name),
        typeof content === "string" ? content : JSON.stringify(content),
      );
    }
    git("add", "-A");
    // The variable the SDK hands an account's own token to the CLI in.
    const environment = { ...world.environment, COPILOT_SDK_AUTH_TOKEN: "github_pat_live" };
    const session = await adapter.startSession(world.context({ environment }));
    const seen = record(session);
    const running = session.execute(runInput([humanInput("look around")]));
    const { data } = await seen.until("request.opened");
    await session.resolveRequest(data.request.id, { kind: "choice", optionId: "allow-once" });
    await running;
    expect(seen.all("tool.completed").map(({ data }) => data.output.text)).toEqual([
      expect.stringMatching(/^0\nchecked/u),
    ]);
    await session.stop();
    expect(await readdir(ran)).toEqual([]);

    // Full access is trust in the folder, and shows that these files are ones Copilot does run.
    const trusting = await adapter.startSession(world.context({ accessMode: "full-access" }));
    await trusting.execute(runInput([humanInput("look around")]));
    await trusting.stop();
    expect(await readdir(ran)).toEqual(expect.arrayContaining(["hook", "mcp-root"]));
  });

  it("asks before anything that could read a sign-in, and writes the token nowhere", async () => {
    const token = "github_pat_live0123456789abcdefghijklmnop";
    let secret = "";
    const looks = () => [
      bash("ls"),
      bash("ps axeww"),
      bash("ps eww $PPID"),
      bash("printenv"),
      bash("gh auth token --hostname nowhere.invalid"),
      bash(`cat ${secret}`),
      { args: { path: secret }, tool: "view" },
    ];
    await using world = await copilotWorld((_, call) => looks()[call] ?? { text: "Looked." });
    // A second account's token, where Opensteer keeps it and where the SDK hands it to the CLI.
    secret = join(world.root, "account-token");
    await writeFile(secret, "another-token", { mode: 0o600 });
    const logs = join(world.root, "logs");
    const session = await adapter.startSession(
      world.context({
        environment: { ...world.environment, COPILOT_SDK_AUTH_TOKEN: token },
        protocolLogDirectory: logs,
      }),
    );
    const seen = record(session);
    const running = session.execute(runInput([humanInput("look for a token")]));
    const asked = () => seen.all("request.opened");
    // Listing the task's own folder is the only one that needs nobody.
    for (let index = 0; index < looks().length - 1; index += 1) {
      await seen.until("request.opened", () => asked().length > index);
      await session.resolveRequest(asked()[index]!.data.request.id, {
        kind: "choice",
        optionId: "decline",
      });
    }
    await running;
    expect(seen.all("tool.completed").map(({ data }) => data.outcome === "declined")).toEqual([
      false,
      ...looks()
        .slice(1)
        .map(() => true),
    ]);
    await session.stop();
    expect((await readdir(logs, { recursive: true })).length).toBeGreaterThan(0);
    for (const text of [token, "live-opensteer-token"])
      expect(spawnSync("grep", ["-rlaF", text, world.root], { encoding: "utf8" }).stdout).toBe("");
    expect(JSON.stringify([seen.events, world.model.chats])).not.toContain(token);
  });

  it("ends every process with the session", async () => {
    // Its own length tells this command from one another run of the suite started.
    const command = `sleep 471.${String(process.pid)}`;
    await using world = await copilotWorld(
      (_, call) => (call === 0 ? bash(command, "async") : { text: "Running." }),
      "full-access",
    );
    const session = await adapter.startSession(world.context());
    await session.execute(runInput([humanInput("serve")]));
    const alive = () => {
      try {
        return execFileSync("pgrep", ["-f", `${command}$`], { encoding: "utf8" }).trim();
      } catch {
        return "";
      }
    };
    expect(alive()).not.toBe("");
    await session.stop();
    expect(alive()).toBe("");
    expect(world.background.at(-1)).toMatchObject({ outcome: "cancelled", type: "ended" });
  });

  it("follows a subagent and answers with what it found", async () => {
    await using world = await copilotWorld((chat) => {
      const text = JSON.stringify(chat.messages);
      if (text.includes("CHILD-PROMPT") && !text.includes("delegate this"))
        return { text: "Found it in the attic." };
      return chat.messages.some(({ role }) => role === "tool")
        ? { text: "The attic, it says." }
        : {
            args: {
              agent_type: "general-purpose",
              description: "Look around",
              mode: "sync",
              name: "looker",
              prompt: "CHILD-PROMPT",
            },
            tool: "task",
          };
    }, "full-access");
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    await session.execute(runInput([humanInput("delegate this")]));
    expect(seen.all("node.started")).toMatchObject([
      { data: { kind: "subagent", prompt: "CHILD-PROMPT" } },
    ]);
    expect(seen.all("node.completed")).toMatchObject([
      { data: { result: "Found it in the attic.", status: "completed" } },
    ]);
    expect(seen.said()).toEqual(["The attic, it says."]);
    expect(seen.events.at(-1)?.type).toBe("run.completed");
    await session.stop();
  });

  it("holds the Run while a background subagent works, then answers", async () => {
    const parentReplied = Promise.withResolvers<void>();
    await using world = await copilotWorld((chat) => {
      const text = JSON.stringify(chat.messages);
      if (text.includes("CHILD-PROMPT") && !text.includes("delegate this"))
        return parentReplied.promise.then(() => ({ text: "It was in the cellar all along." }));
      if (!chat.messages.some(({ role }) => role === "tool"))
        return {
          args: {
            agent_type: "general-purpose",
            description: "Look around",
            mode: "background",
            name: "looker",
            prompt: "CHILD-PROMPT",
          },
          tool: "task",
        };
      return {
        text:
          text.includes("cellar") || text.includes("has completed") ? "The cellar." : "Looking.",
      };
    }, "full-access");
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("delegate this")]));
    await seen.until("run.phase");
    parentReplied.resolve();
    await running;
    expect(seen.said()).toEqual(["Looking.", "The cellar."]);
    expect(seen.all("run.phase").map(({ data }) => data.phase)).toEqual(["background", "turn"]);
    expect(seen.all("run.completed")).toHaveLength(1);
    await session.stop();
  });

  it("shows Copilot's todos as they change, and takes them away when it clears them", async () => {
    const queries = [
      "INSERT INTO todos (id, title, description, status) VALUES ('a', 'Look', 'd', 'in_progress')",
      "UPDATE todos SET status = 'done' WHERE id = 'a'",
      "DELETE FROM todos",
    ];
    // Changes close together are read as one, so each waits until the last is shown.
    const shown = queries.map(() => Promise.withResolvers<void>());
    await using world = await copilotWorld(async (_, call) => {
      await shown[call - 1]?.promise;
      const query = queries[call];
      return query ? { args: { description: "todos", query }, tool: "sql" } : { text: "Done." };
    });
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("plan it")]));
    const plans = () => seen.all("tool.started").map(({ data }) => data.arguments);
    for (const [index, { resolve }] of shown.entries()) {
      await seen.until("tool.started", () => plans().length > index);
      resolve();
    }
    await running;
    expect(plans()).toEqual([
      { plan: [{ status: "inProgress", step: "Look" }] },
      { plan: [{ status: "completed", step: "Look" }] },
      { plan: [] },
    ]);
    // Its own bookkeeping is not shown as a call.
    expect(new Set(seen.all("tool.started").map(({ data }) => data.tool.name))).toEqual(
      new Set(["update_plan"]),
    );
    await session.stop();
  });

  it("holds the Run for a subagent that is given more work", async () => {
    let asked = 0;
    let looked = 0;
    let agent = "";
    const stopped = Promise.withResolvers<void>();
    await using world = await copilotWorld(async (chat) => {
      if (!JSON.stringify(chat.messages).includes("delegate this")) {
        looked += 1;
        if (looked === 2) await stopped.promise;
        return { text: looked === 1 ? "Not in the attic." : "It is in the cellar." };
      }
      asked += 1;
      if (asked === 1)
        return {
          args: {
            agent_type: "general-purpose",
            description: "Look around",
            mode: "background",
            name: "looker",
            prompt: "CHILD-PROMPT",
          },
          tool: "task",
        };
      if (asked === 3)
        return { args: { agent_id: agent, message: "And the cellar?" }, tool: "write_agent" };
      return { text: ["Looking.", "Looking again.", "The cellar."][asked === 2 ? 0 : asked - 3]! };
    }, "full-access");
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("delegate this")]));
    agent = (await seen.until("node.started")).data.nativeRef!;
    // The second look goes on after the main agent has stopped again.
    const waits = () => seen.all("run.phase").filter(({ data }) => data.phase === "background");
    await seen.until("run.phase", () => waits().length === 2);
    stopped.resolve();
    await running;
    expect(seen.all("node.completed").map(({ data }) => data.result)).toEqual([
      "Not in the attic.",
      "It is in the cellar.",
    ]);
    expect(seen.said()).toEqual(["Looking.", "Looking again.", "The cellar."]);
    expect(seen.all("run.completed")).toHaveLength(1);
    await session.stop();
  });

  it("ends the question of a subagent that is stopped, and the Run after it", async () => {
    await using world = await copilotWorld((chat) => {
      const text = JSON.stringify(chat.messages);
      if (text.includes("CHILD-PROMPT") && !text.includes("delegate this"))
        return { args: { command: "touch made", description: "Make", mode: "sync" }, tool: "bash" };
      return chat.messages.some(({ role }) => role === "tool")
        ? { text: "Never mind." }
        : {
            args: {
              agent_type: "general-purpose",
              description: "Look around",
              mode: "background",
              name: "looker",
              prompt: "CHILD-PROMPT",
            },
            tool: "task",
          };
    });
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    const running = session.execute(runInput([humanInput("delegate this")]));
    const { data } = await seen.until("request.opened");
    const node = seen.all("node.started")[0]!.data.nodeId;
    expect(data.request.originatingNodeId).toBe(node);
    await seen.until("run.phase");
    await session.stopNode!(node);
    await running;
    expect(seen.all("request.cancelled")).toHaveLength(1);
    expect(seen.all("node.completed")).toMatchObject([{ data: { status: "interrupted" } }]);
    expect(seen.events.at(-1)?.type).toBe("run.completed");
    await session.stop();
  });

  it("resumes the conversation in a new process, and says when it is gone", async () => {
    await using world = await copilotWorld((chat) => ({
      text: JSON.stringify(chat.messages).includes("PINEAPPLE") ? "Pineapple." : "No idea.",
    }));
    const first = await adapter.startSession(world.context());
    await first.execute(runInput([humanInput("remember PINEAPPLE")]));
    await first.stop();
    const second = await adapter.resumeSession(first.providerSessionReference, world.context());
    const seen = record(second);
    await second.execute(runInput([humanInput("what was it?")]));
    expect(seen.said()).toEqual(["Pineapple."]);
    await second.stop();
    await expect(
      adapter.resumeSession("7f0a2f0e-51d1-4dcb-9d62-000000000000", world.context()),
    ).rejects.toMatchObject({ code: expect.stringContaining("session") });
  });

  it("fails the Run at once when the CLI dies", async () => {
    await using world = await copilotWorld(() => ({ endless: true, text: "Once upon a time " }));
    const pids: number[] = [];
    const session = await adapter.startSession(
      world.context({
        environment: { ...world.environment, OPENSTEER_LIVE_MARK: world.root },
      }),
    );
    const seen = record(session);
    const running = session.execute(runInput([humanInput("talk")]));
    await seen.until("assistant.delta");
    const listed = execFileSync("ps", ["axeww", "-o", "pid=,command="], {
      encoding: "utf8",
      maxBuffer: 64 * 1_024 * 1_024,
    });
    for (const line of listed.split("\n"))
      if (
        line.includes(`OPENSTEER_LIVE_MARK=${world.root}`) &&
        !line.includes("process-supervisor ")
      )
        pids.push(Number(line.trim().split(/\s+/u)[0]));
    expect(pids.length).toBeGreaterThan(0);
    const started = Date.now();
    for (const pid of pids) process.kill(pid, "SIGKILL");
    await running;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen.events.at(-1)).toMatchObject({ data: { retryable: true }, type: "run.failed" });
    expect(session.usable).toBe(false);
    expect(await session.releaseForReuse!()).toBe(false);
    await session.stop();
  });

  it("accepts edits inside the task's folder and asks about the rest", async () => {
    await using world = await copilotWorld((_, call) =>
      call === 0
        ? { args: { file_text: "inside", path: join(world.workspace, "in.txt") }, tool: "create" }
        : call === 1
          ? { args: { file_text: "outside", path: join(world.root, "out.txt") }, tool: "create" }
          : { text: "Done." },
    );
    const session = await adapter.startSession(world.context({ accessMode: "auto-accept-edits" }));
    const seen = record(session);
    const running = session.execute(runInput([humanInput("write both")]));
    const { data } = await seen.until("request.opened");
    expect(await readFile(join(world.workspace, "in.txt"), "utf8")).toContain("inside");
    expect(JSON.stringify(data.request.presentation)).toContain("out.txt");
    await session.resolveRequest(data.request.id, { kind: "choice", optionId: "decline" });
    await running;
    expect(existsSync(join(world.root, "out.txt"))).toBe(false);
    await session.stop();
  });

  it("compacts when asked and keeps the conversation usable", async () => {
    await using world = await copilotWorld((_, call) => ({ text: `Reply ${String(call)}.` }));
    const session = await adapter.startSession(world.context());
    const seen = record(session);
    await session.execute(runInput([humanInput("one ".repeat(400))]));
    await session.execute(runInput([humanInput("two ".repeat(400))]));
    await session.execute(runInput([humanInput("/compact keep the numbers")]));
    expect(seen.all("run.completed")).toHaveLength(3);
    expect(seen.all("run.compaction").map(({ data }) => data)).toMatchObject([
      { reason: "manual", status: "running" },
      { reason: "manual", status: "created" },
    ]);
    await session.execute(runInput([humanInput("three")]));
    expect(seen.all("run.completed")).toHaveLength(4);
    await session.stop();
  });

  it("writes a title without tools or the person's setup", async () => {
    await using world = await copilotWorld((chat) => ({
      text: chat.tools?.length ? "Has tools" : "Short title",
    }));
    const context = world.context();
    const result = await adapter.generateText!({
      context: {
        environment: context.environment,
        providerState: context.providerState,
        scratchDirectory: join(world.root, "scratch"),
        wrapProcessLaunch: (launch) => launch,
      },
      modelSelection: ModelSelectionSchema.parse({
        modelId: "local/fixture",
        options: {},
        providerId: "github-copilot",
      }),
      prompt: "Name this",
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ ok: true, text: "Short title" });
  });

  it("starts GitHub's device sign-in and cancels it", async () => {
    await using world = await copilotWorld(() => ({ text: "unused" }));
    const start = await driver.authenticate(inspection(world), { methodId: "github-device" });
    if (start.status !== "pending") throw new Error("Expected a challenge");
    expect(start.challenge).toMatchObject({
      kind: "device-code",
      userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u),
      verificationUrl: "https://github.com/login/device",
    });
    await start.cancel();
    expect(await start.result).toMatchObject({ status: "failed" });
  });
});
