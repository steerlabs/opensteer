import { randomUUID } from "node:crypto";
import { createId } from "@opensteer/core";
import {
  RunnerAgentInstructionsReportSchema,
  RunnerConnectionFenceSchema,
  type RunnerAgentInstructionsReport,
} from "@opensteer/protocol";
import { expect, it } from "vitest";
import {
  readAgentHomeInstructions,
  reportAgentHomeInstructions,
} from "./agent-home-instructions-store.js";
import { createDatabase } from "./connection.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { cloneTestDatabase } from "./test-database.test-support.js";

it("keeps the latest fenced AGENTS.md report from the hosting Runner", async () => {
  const clone = await cloneTestDatabase("host");
  const database = createDatabase({ connectionString: clone.url });
  try {
    const personal = await seedPersonalFixture(database, "/tmp/instructions-home");
    const read = () => readAgentHomeInstructions(database, personal.userId, personal.runnerId);
    expect(await read()).toBeNull();
    const fence = {
      ...RunnerConnectionFenceSchema.parse({
        runnerId: personal.runnerId,
        connectionGeneration: 1,
        bootId: `rbt_${randomUUID()}`,
        connectionId: `rcn_${randomUUID()}`,
        connectionLeaseId: `rls_${randomUUID()}`,
      }),
      environmentId: personal.environmentId,
    };
    const present = { status: "present", text: "# Home rules\n✓\u0000\n" } as const;
    const missing = { status: "missing" } as const;
    const unusable = {
      status: "unusable",
      message: "Agent home instructions file is too large",
    } as const;
    const report = RunnerAgentInstructionsReportSchema.parse({
      ...fence,
      type: "runner.agent-instructions.report",
      readSequence: 2,
      readAt: new Date().toISOString(),
      result: present,
    });
    const write = (
      authenticated: typeof fence,
      changes: Partial<RunnerAgentInstructionsReport> = {},
    ) => reportAgentHomeInstructions(database, authenticated, { ...report, ...changes });
    expect(await write(fence)).toBe(true);
    expect(await read()).toEqual(present);
    expect(await write(fence, { readSequence: 1, result: missing })).toBe(false);
    expect(await write(fence, { readSequence: 2, result: missing })).toBe(false);
    expect(await write(fence, { runnerId: createId("runner"), readSequence: 3 })).toBe(false);
    const otherRunner = { ...fence, runnerId: createId("runner") };
    expect(await write(otherRunner, { ...otherRunner, readSequence: 3, result: missing })).toBe(
      false,
    );
    const otherEnvironment = { ...fence, environmentId: createId("environment") };
    expect(await write(otherEnvironment, { ...otherEnvironment, readSequence: 3 })).toBe(false);
    const otherConnection = {
      ...fence,
      connectionId: RunnerConnectionFenceSchema.shape.connectionId.parse(`rcn_${randomUUID()}`),
    };
    expect(await write(otherConnection, { ...otherConnection, readSequence: 3 })).toBe(false);
    expect(await read()).toEqual(present);
    expect(
      await readAgentHomeInstructions(database, createId("user"), personal.runnerId),
    ).toBeNull();
    expect(
      await readAgentHomeInstructions(database, personal.userId, otherRunner.runnerId),
    ).toBeNull();

    expect(await write(fence, { readSequence: 3, result: unusable })).toBe(true);
    expect(await read()).toEqual(unusable);
    await database
      .updateTable("runners")
      .set({ connectionGeneration: 2 })
      .where("id", "=", personal.runnerId)
      .execute();
    expect(await write(fence, { readSequence: 4 })).toBe(false);
    expect(await read()).toEqual(unusable);
    const replacement = { ...otherConnection, connectionGeneration: 2 };
    expect(await write(replacement, { ...replacement, readSequence: 1, result: missing })).toBe(
      true,
    );
    expect(await read()).toEqual(missing);
  } finally {
    await database.destroy();
    await clone.drop();
  }
});
