import type { EnvironmentId, RunnerId, UserId } from "@opensteer/core";
import {
  RunnerAgentInstructionsReportSchema,
  sameRunnerConnectionFence,
  type RunnerAgentInstructionsReport,
  type RunnerConnectionFence,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { lockAgentHomeReportSource } from "./agent-home-settings-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";

export async function reportAgentHomeInstructions(
  database: Kysely<DatabaseSchema>,
  authenticated: RunnerConnectionFence & { readonly environmentId: EnvironmentId },
  input: RunnerAgentInstructionsReport,
): Promise<boolean> {
  const report = RunnerAgentInstructionsReportSchema.parse(input);
  if (
    !sameRunnerConnectionFence(authenticated, report) ||
    authenticated.environmentId !== report.environmentId
  )
    return false;
  return commitPersonalMutation(database, async (transaction) => {
    if (!(await lockAgentHomeReportSource(transaction, authenticated))) return false;
    const { result } = report;
    const written = await transaction
      .insertInto("agentHomeInstructions")
      .values({
        computerId: report.runnerId,
        environmentId: report.environmentId,
        bootId: report.bootId,
        connectionGeneration: report.connectionGeneration,
        connectionId: report.connectionId,
        connectionLeaseId: report.connectionLeaseId,
        readSequence: report.readSequence,
        readAt: report.readAt,
        fileStatus: result.status,
        // PostgreSQL text cannot hold a NUL character, which the UTF-8 reader accepts.
        fileText: result.status === "present" ? Buffer.from(result.text, "utf8") : null,
        fileError: result.status === "unusable" ? Buffer.from(result.message, "utf8") : null,
      })
      .onConflict((conflict) =>
        conflict
          .column("computerId")
          .doUpdateSet(({ ref }) => ({
            environmentId: ref("excluded.environmentId"),
            bootId: ref("excluded.bootId"),
            connectionGeneration: ref("excluded.connectionGeneration"),
            connectionId: ref("excluded.connectionId"),
            connectionLeaseId: ref("excluded.connectionLeaseId"),
            readSequence: ref("excluded.readSequence"),
            readAt: ref("excluded.readAt"),
            fileStatus: ref("excluded.fileStatus"),
            fileText: ref("excluded.fileText"),
            fileError: ref("excluded.fileError"),
          }))
          .where((eb) =>
            eb.or([
              eb(
                "agentHomeInstructions.connectionGeneration",
                "<",
                eb.ref("excluded.connectionGeneration"),
              ),
              eb.and([
                eb(
                  "agentHomeInstructions.connectionGeneration",
                  "=",
                  eb.ref("excluded.connectionGeneration"),
                ),
                eb("agentHomeInstructions.bootId", "=", eb.ref("excluded.bootId")),
                eb("agentHomeInstructions.connectionId", "=", eb.ref("excluded.connectionId")),
                eb(
                  "agentHomeInstructions.connectionLeaseId",
                  "=",
                  eb.ref("excluded.connectionLeaseId"),
                ),
                eb("agentHomeInstructions.readSequence", "<", eb.ref("excluded.readSequence")),
              ]),
            ]),
          ),
      )
      .returning("computerId")
      .executeTakeFirst();
    return written !== undefined;
  });
}

export async function readAgentHomeInstructions(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  computerId: RunnerId,
): Promise<RunnerAgentInstructionsReport["result"] | null> {
  const row = await database
    .selectFrom("personalSettings")
    .innerJoin(
      "agentHomeInstructions",
      "agentHomeInstructions.computerId",
      "personalSettings.agentHomeComputerId",
    )
    .select([
      "agentHomeInstructions.fileStatus",
      "agentHomeInstructions.fileText",
      "agentHomeInstructions.fileError",
    ])
    .where("personalSettings.ownerId", "=", ownerId)
    .where("agentHomeInstructions.computerId", "=", computerId)
    .executeTakeFirst();
  if (!row) return null;
  return RunnerAgentInstructionsReportSchema.shape.result.parse({
    status: row.fileStatus,
    ...(row.fileText ? { text: row.fileText.toString("utf8") } : {}),
    ...(row.fileError ? { message: row.fileError.toString("utf8") } : {}),
  });
}
