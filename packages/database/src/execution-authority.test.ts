import { createId } from "@opensteer/core";
import {
  CamelCasePlugin,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { executionBindingHolds, type ExecutionBindingFacts } from "./execution-authority.js";
import { threadExecutionAdmitted } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";

function dummyDatabase(): Kysely<DatabaseSchema> {
  return new Kysely<DatabaseSchema>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [new CamelCasePlugin()],
  });
}

describe("execution admission single SQL predicate (rule 1)", () => {
  it("admits the task's own computer: the person's, not revoked, enrolled to run tasks", () => {
    const userId = createId("user");
    const sqlText = dummyDatabase()
      .selectFrom("threads")
      .select("threads.environmentId")
      .where(threadExecutionAdmitted(userId))
      .compile().sql;

    expect(sqlText).toContain("personal_settings");
    expect(sqlText).toContain("users");
    expect(sqlText).toContain("execution_environments");
    expect(sqlText).toContain("runners");
    expect(sqlText).toContain('admitted_environment.id = "threads"."environment_id"');
    expect(sqlText).toContain("admitted_runner.revoked_at is null");
    expect(sqlText).toContain("admitted_runner.allowed_modules ? 'agents'");
    expect(sqlText).toContain("admitted_runner.owner_user_id = admitted_settings.owner_id");
    expect(sqlText).toContain("admitted_runner.kind = 'main'");
    // No computer is singled out as the only place tasks run.
    expect(sqlText).not.toContain("agent_home_computer_id");
  });

  it("fences a Run to the runner, boot and generation it is bound to, on any computer", () => {
    const runnerId = createId("runner");
    const facts: ExecutionBindingFacts = {
      environmentId: createId("environment"),
      finishIntent: null,
      runHarnessInstanceId: "harness_1",
      requestedBy: createId("user"),
      runStatus: "running",
      runBindingGeneration: 3,
      threadId: createId("thread"),
      bindingGeneration: 3,
      providerSessionHarnessInstanceId: "harness_1",
      leaseExpiresAt: new Date(2_000),
      runnerBootId: "boot_1",
      runnerId,
      providerSessionStatus: "running",
      revokedAt: null,
    };
    const input = {
      bindingGeneration: 3,
      environmentId: facts.environmentId,
      requestedBy: facts.requestedBy,
      runId: createId("run"),
      runnerBootId: "boot_1",
      runnerId,
      threadId: facts.threadId,
    };
    expect(executionBindingHolds(facts, input, 1_000)).toBe(true);
    expect(executionBindingHolds(facts, { ...input, runnerId: createId("runner") }, 1_000)).toBe(
      false,
    );
    expect(executionBindingHolds(facts, { ...input, runnerBootId: "boot_2" }, 1_000)).toBe(false);
    expect(executionBindingHolds(facts, { ...input, bindingGeneration: 4 }, 1_000)).toBe(false);
    expect(executionBindingHolds({ ...facts, revokedAt: new Date(0) }, input, 1_000)).toBe(false);
    expect(executionBindingHolds(facts, input, 3_000)).toBe(false);
  });

  it("keeps execution-admission SQL clauses inside resource-access.ts instead of request-agent-response.ts", () => {
    const source = readFileSync(new URL("./request-agent-response.ts", import.meta.url), "utf8");
    expect(source).toContain("threadExecutionAdmitted");
    expect(source).not.toContain("personalSettings");
    expect(source).not.toContain("agentHomeComputerId");
    expect(source).not.toContain("executionEnvironments");
  });
});
