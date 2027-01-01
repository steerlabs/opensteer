import { describe, it, expect } from "vitest";
import { createId, DeviceIdSchema } from "@opensteer/core";
import { z } from "zod";
import {
  connectionCallInput,
  connectionTaskCreateInput,
  connectionToolDescription,
  connectionToolInput,
  connectionToolSchema,
} from "./connection-tools.js";
import { agentTools, type AgentToolName } from "./tools/index.js";
function tool(name: AgentToolName) {
  const spec = agentTools.find((t) => t.name === name);
  if (!spec) throw new Error(name);
  return spec;
}
describe("Opensteer tool inputs", () => {
  it("offers the full form of 16 questions and 100 choices per question", () => {
    const ask = tool("ask_person");
    const options = Array.from({ length: 100 }, (_, i) => ({ label: String(i + 1) }));
    const questions = Array.from({ length: 16 }, (_, i) => ({
      question: `Item ${i + 1}?`,
      options,
    }));
    const full = { title: "Choose", questions };
    expect(ask.input.safeParse(full).success).toBe(true);
    expect(ask.input.safeParse({ ...full, questions: [...questions, questions[0]] }).success).toBe(
      false,
    );
    const single = { ...full, questions: [questions[0]] };
    const connected = connectionCallInput(ask);
    expect(connected.safeParse(full).success).toBe(false);
    expect(connected.safeParse(single).success).toBe(true);
    for (const schema of [ask.input, connected])
      expect(
        schema.safeParse({
          title: "Choose",
          questions: [{ question: "Item?", options: [...options, { label: "101" }] }],
        }).success,
      ).toBe(false);
  });
  it("accepts one suggestion only alongside a typed answer", () => {
    const ask = tool("ask_person");
    const connected = connectionCallInput(ask);
    const listed = connectionToolInput(ask, { scope: "everything" });
    const question = { question: "Which day?", options: [{ label: "Friday" }] };
    const request = { title: "Pick a day", questions: [question] };
    expect(ask.input.safeParse(request).success).toBe(true);
    expect(connected.safeParse(request).success).toBe(false);
    expect(listed.safeParse(request).success).toBe(false);
    const one = { ...question, custom: true };
    for (const multiSelect of [false, true])
      expect(
        connected.safeParse({ ...request, questions: [{ ...one, multiSelect }] }).success,
      ).toBe(!multiSelect);
    expect(connected.safeParse({ ...request, questions: [one, one] }).success).toBe(false);
    for (const schema of [ask.input, connected, listed]) {
      for (const custom of [true, false]) {
        const input = { ...request, questions: [{ ...question, custom }] };
        expect(schema.safeParse(input).success).toBe(custom);
      }
      expect(
        schema.safeParse({ ...request, questions: [{ ...question, options: [] }] }).success,
      ).toBe(false);
    }
  });
  it("requires an explicit tab or task for Show", () => {
    const schema = tool("show_to_person").input;
    expect(schema.safeParse({ target: { tabId: "tab-from-list" } }).success).toBe(true);
    expect(schema.safeParse({ target: { taskId: createId("thread") } }).success).toBe(true);
    for (const target of [
      { current: true },
      { runId: createId("run") },
      { tabId: "one", taskId: createId("thread") },
      { place: { kind: "phone", machineId: "arbitrary", display: "main" } },
    ])
      expect(schema.safeParse({ target }).success).toBe(false);
  });
  it("refuses the removed home alias", () => {
    expect(tool("opensteer_task_read").input.safeParse({ taskId: "home", limit: 1 }).success).toBe(
      false,
    );
  });
  it("names exactly one conversation, subagent or task target", () => {
    const subagentId = createId("executionNode");
    const delegationId = createId("delegation");
    const read = tool("opensteer_task_read").input;
    const cancel = tool("opensteer_delegation_cancel").input;
    expect(tool("opensteer_subagent_read").input.safeParse({ subagentId }).success).toBe(true);
    expect(read.safeParse({}).success).toBe(true);
    expect(read.safeParse({ taskId: "home", subagentId }).success).toBe(false);
    expect(read.safeParse({ subagentId, query: "text" }).success).toBe(false);
    expect(tool("opensteer_subagent_stop").input.safeParse({ subagentId }).success).toBe(true);
    expect(cancel.safeParse({ delegationId }).success).toBe(true);
    expect(cancel.safeParse({}).success).toBe(false);
    expect(cancel.safeParse({ delegationId, subagentId }).success).toBe(false);
  });
  it("requires itemId for text offsets and refuses removed history fields", () => {
    const schema = tool("opensteer_task_read").input;
    expect(schema.safeParse({ taskId: "home", textOffset: 2 }).success).toBe(false);
    expect(schema.safeParse({ itemId: "item", textOffset: 2 }).success).toBe(true);
    expect(schema.safeParse({ itemId: "item", before: "cursor" }).success).toBe(false);
    expect(schema.safeParse({ taskId: "home", maxMessages: 1 }).success).toBe(false);
    expect(schema.safeParse({ taskId: "home", view: "activity", query: "text" }).success).toBe(
      false,
    );
  });
  it("keeps both Trigger tool input schemas union-free", () => {
    for (const name of ["opensteer_automation_list", "opensteer_automation_create"] as const) {
      const json = JSON.stringify(
        z.toJSONSchema(tool(name).input, { io: "input", target: "draft-7" }),
      );
      expect(json).not.toContain('"anyOf"');
      expect(json).not.toContain('"oneOf"');
    }
  });
  it("requires an explicit thread message delivery policy", () => {
    const schema = tool("opensteer_task_send").input;
    const base = {
      message: "A self-contained update",
      taskId: "thr_00000000-0000-4000-a000-000000000000",
    };

    expect(schema.safeParse(base).success).toBe(false);
    expect(schema.safeParse({ ...base, delivery: "report" }).success).toBe(true);
    expect(schema.safeParse({ ...base, delivery: "queue" }).success).toBe(true);
    expect(schema.safeParse({ ...base, delivery: "steer" }).success).toBe(true);
    expect(schema.safeParse({ ...base, delivery: "trigger" }).success).toBe(false);
    expect(schema.safeParse({ ...base, delivery: "turn" }).success).toBe(false);
    expect(schema.safeParse({ ...base, delivery: "notify" }).success).toBe(false);
  });
  it("rejects relative interpreter paths for authored automation scripts", () => {
    const input = tool("opensteer_automation_create").input;
    for (const interpreter of [["./node"], ["../bin/python3"], ["sub/sh"]])
      expect(
        input.safeParse({
          name: "test",
          script: {
            interpreter,
            text: "console.log('hi')",
          },
          source: { kind: "webhook" },
        }).success,
      ).toBe(false);
    expect(
      input.safeParse({
        name: "test",
        script: {
          text: "console.log('hi')",
        },
        source: { kind: "webhook" },
      }).success,
    ).toBe(true);
  });

  it("accepts optional computerId on task delegate and create, and refuses it when continuing a task", () => {
    const computerId = DeviceIdSchema.parse(createId("device"));
    const delegate = tool("opensteer_task_delegate").input;
    const create = tool("opensteer_task_create").input;
    expect(delegate.safeParse({ message: "Run on laptop", computerId }).success).toBe(true);
    expect(create.safeParse({ message: "Run on laptop", computerId }).success).toBe(true);
    expect(
      connectionTaskCreateInput.safeParse({ message: "Run on laptop", computerId }).success,
    ).toBe(true);
    expect(
      delegate.safeParse({
        message: "Continue",
        taskId: createId("thread"),
        computerId,
      }).success,
    ).toBe(false);
    expect(connectionTaskCreateInput.shape.computerId.description).toContain("Home");
  });

  it("shows connected agents how to continue a clipped item and the accepted window sizes", () => {
    const grant = { scope: "everything" } as const;
    const read = tool("opensteer_task_read");
    const words = connectionToolDescription(read, grant);
    expect(words).toContain("nextTextOffset");
    expect(words).toContain("textOffset");
    expect(connectionToolSchema(read, grant).properties).toMatchObject({
      maxCharsPerItem: { maximum: 50_000 },
    });
  });

  it("advertises the inline wait and its bound wherever a task can be started", () => {
    const grant = { scope: "everything" } as const;
    const create = tool("opensteer_task_create");
    for (const words of [create.description, connectionToolDescription(create, grant)]) {
      expect(words).toContain("mode");
      expect(words).toContain("wait");
    }
    for (const spec of [create, tool("opensteer_task_wait")]) {
      expect(connectionToolSchema(spec, grant).properties).toMatchObject({
        timeoutMs: { maximum: 100_000, default: 50_000 },
      });
    }
  });

  it("names the calls wrapper and how to repair an invalid plugin call", () => {
    const plugin = tool("plugin_call");
    expect.soft(connectionToolDescription(plugin, { scope: "everything" })).toContain("calls");
    const invalid = connectionCallInput(plugin).safeParse({ calls: { path: "tools.demo.read" } });
    expect(invalid.error?.issues[0]?.message).toContain("{path,input}");
  });

  it("names the command search field and the activity cursor in the listing", () => {
    expect(tool("opensteer_commands").description).toContain("query");
    for (const grant of [
      { scope: "everything" },
      { scope: "selected", tasks: false, resources: [] },
    ] as const)
      expect(connectionToolDescription(tool("opensteer_state"), grant)).toContain(
        "nextBefore as before",
      );
  });

  it("shows how to open and read a page in one connected browser call", () => {
    const words = connectionToolDescription(tool("browser_use"), { scope: "everything" });
    expect(words).toContain("newPage");
    expect(words).toContain("document.body.innerText");
  });

  it("tells a connected agent where a command can use an extra computer", () => {
    const description = connectionToolDescription(tool("opensteer_task_create"), {
      scope: "everything",
    });
    expect(description).toContain("extra computers for heavy work");
    // Whether it has any, and how its tools work, only that computer knows.
    expect(description).not.toContain("pcc run");
    expect(description).not.toContain("wait for a turn locally");
    expect(description).toContain("opensteer_state");
    expect(
      connectionToolDescription(tool("opensteer_task_create"), {
        scope: "selected",
        tasks: true,
        resources: [],
      }),
    ).not.toContain("opensteer_state");
  });

  it("accepts optional live facts in computer_list output", () => {
    const output = tool("computer_list").output;
    expect(
      output.safeParse({
        computers: [
          {
            computerId: DeviceIdSchema.parse(createId("device")),
            name: "Laptop",
            kind: "computer",
            online: true,
            live: {
              cpuCount: 10,
              memoryAvailableBytes: 12 * 1024 ** 3,
              memoryTotalBytes: 24 * 1024 ** 3,
              power: { batteryPercent: 55, source: "battery" },
              runningTasks: 2,
            },
            hosting: true,
            canRunTasks: true,
            capabilities: [],
            revoked: false,
            access: { browser: "enabled", apps: "enabled", files: "enabled", agents: "enabled" },
            sessions: [],
          },
        ],
        nextCursor: null,
      }).success,
    ).toBe(true);
  });
});
