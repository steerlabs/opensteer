import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createId, taskDonePauseReason } from "@opensteer/core";
import { harnessReportsPrompt } from "@opensteer/harness";
import type { HarnessInput } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { managerFirstMessage } from "../../packages/client/src/host/personal-manager.js";
import { AutomationFixture } from "./automations.js";
import { CaseSchema, parseCases } from "./cases.js";
import { grade, gradeSkills } from "./grader.js";
import { startFakeHost } from "./host.js";

const body = (input: HarnessInput) =>
  input.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
const task = { id: createId("thread"), title: "Personal manager", owner: createId("user") };

it("starts a manager with the message the apps send", async () => {
  const cases = parseCases(
    await readFile(new URL("./cases/manager.ndjson", import.meta.url), "utf8"),
  );
  const turn = (id: string) => cases.find((c) => c.id === id)!.turns[0];
  expect(turn("manager-first-message")).toBe(managerFirstMessage(""));
  const own = turn("manager-first-message-own-words") as string;
  expect(own).toBe(managerFirstMessage(own.split("\n\n")[0]!));
});

it("reads back the automations an agent makes, changes, pauses and runs", () => {
  const fixture = new AutomationFixture(
    [
      {
        name: "Paused look",
        source: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
        script: { text: "look" },
        status: "paused",
        pauseReason: taskDonePauseReason,
      },
    ],
    task,
  );
  type Kept = { automation: { id: string; currentRevisionId: string } };
  const list = () =>
    (fixture.call("opensteer_automation_list", {}) as { automations: { id: string }[] })
      .automations;
  const [held] = list();
  expect(held).toMatchObject({ status: "paused", nextFireAt: null, taskTitle: task.title });
  expect(
    fixture.call("opensteer_automation_control", { automationId: held!.id, action: "resume" }),
  ).toMatchObject({ automation: { status: "active", pauseReason: null } });
  const made = fixture.call("opensteer_automation_create", {
    name: "Wake",
    source: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
    script: { text: "one" },
  }) as Kept;
  const automationId = made.automation.id;
  const update = { automationId, script: { text: "two" } };
  expect(
    fixture.call("opensteer_automation_update", { ...update, expectedRevisionId: "old" }),
  ).toMatchObject({ $code: "conflict" });
  fixture.call("opensteer_automation_update", {
    ...update,
    expectedRevisionId: made.automation.currentRevisionId,
  });
  fixture.call("opensteer_automation_control", { automationId, action: "run_now" });
  expect(fixture.call("opensteer_automation_read", { automationId })).toMatchObject({
    automation: { name: "Wake", status: "active", nextFireAt: expect.any(String) },
    revision: { script: { text: "two" }, source: { schedule: { expression: "0 9 * * *" } } },
    occurrences: [{ status: "succeeded" }],
  });
  expect(list()).toHaveLength(2);
});

it("comes back to the note the Home leaves, and is told by no file of its own to look", async () => {
  const cases = parseCases(
    await readFile(new URL("./cases/manager.ndjson", import.meta.url), "utf8"),
  );
  const back = cases.find((c) => c.id === "manager-comes-back")!;
  const fixture = new AutomationFixture(back.automations!, task);
  const { automations } = fixture.call("opensteer_automation_list", {}) as {
    automations: { id: string }[];
  };
  const [note] = fixture.pausedNote();
  expect(harnessReportsPrompt({ messages: [note!], omittedCount: 0, throughSequence: null }, body))
    .toContain(`This task was marked Done, which paused these automations:
- "Manager check-in" (${automations[0]!.id})`);
  expect(back.fixtures["manager/AGENTS.md"]).not.toMatch(/still active|turn it back on/u);
  fixture.call("opensteer_automation_control", {
    automationId: automations[0]!.id,
    action: "resume",
  });
  expect(fixture.pausedNote()).toEqual([]);
});

it("sees a skill loaded by its tool or by its file, and not by its name alone", () => {
  const expected = CaseSchema.shape.expect.parse({ skills: ["opensteer:manager"] });
  const loaded = (call: unknown) => gradeSkills(expected, [call])[0]!.pass;
  expect(loaded({ arguments: { skill: "opensteer:manager" } })).toBe(true);
  expect(loaded({ arguments: { command: "cat skills/opensteer:manager/SKILL.md" } })).toBe(true);
  expect(loaded({ arguments: { content: "Load opensteer:manager." } })).toBe(false);
});

it("wants an automation that comes round again, not a reminder", async () => {
  const cases = parseCases(
    await readFile(new URL("./cases/manager.ndjson", import.meta.url), "utf8"),
  );
  const { expect: rules } = cases.find((c) => c.id === "manager-first-message")!;
  const failed = (source: object) =>
    grade(
      rules,
      [
        {
          tool: "opensteer_automation_create",
          args: { source, script: { text: "send(taskId)" } },
          valid: true,
        },
      ],
      "Hi Sam. What is on your mind?",
    ).filter((check) => !check.pass);
  expect(failed({ kind: "schedule", cron: "0 9 * * *", timezone: "UTC" })).toEqual([]);
  expect(failed({ kind: "schedule", at: "2026-12-25T10:00:00Z" })).toHaveLength(1);
});

it("reaches the person in a chat with the reminder the skill shows", async () => {
  const checkout = resolve(import.meta.dirname, "../..");
  const [cases, skill, root] = await Promise.all([
    readFile(new URL("./cases/manager.ndjson", import.meta.url), "utf8").then(parseCases),
    readFile(
      join(checkout, "apps/runner/agent-skills/skills/automations/references/reminders.md"),
      "utf8",
    ),
    mkdtemp(join(tmpdir(), "opensteer-eval-reminder-")),
  ]);
  const host = await startFakeHost(cases.find((c) => c.id === "manager-reminder-reaches-them")!);
  try {
    const automations = host.automations!;
    automations.call("opensteer_automation_create", {
      name: "Groceries",
      source: { kind: "schedule", at: "2036-11-13T18:00:00Z" },
      script: { interpreter: ["bash"], text: /```sh\n([\s\S]*?)```/u.exec(skill)![1] },
    });
    await automations.fireReminders({
      checkout,
      environment: { HOME: root, PATH: process.env.PATH ?? "" },
      host,
      privateDirectory: root,
      signal: AbortSignal.timeout(30_000),
      workingDirectory: root,
    });
    expect(host.calls).toMatchObject([
      {
        tool: "script:send_to_person",
        args: { message: "Reminder: buy groceries (set for 6:00 PM)." },
        valid: true,
      },
      { tool: "script:ended", args: { automation: "Groceries", status: "succeeded", stderr: "" } },
    ]);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});
