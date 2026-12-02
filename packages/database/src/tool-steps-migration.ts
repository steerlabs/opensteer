import { IntegrationCallSubjectSchema, ToolIdentitySchema } from "@opensteer/core";
import {
  classifyToolCall,
  settleToolStep,
  settlesFromOutput,
  type ToolStep,
} from "@opensteer/protocol";
import { redactToolArgumentsForStorage } from "@opensteer/protocol/command-table";
import { sql, type Kysely } from "kysely";
import { toolCardView } from "./transcript-store.js";

/**
 * A contract migration (`migrations.test.ts`): a Home from before it records calls without the
 * step this one requires.
 */
export const toolStepsMigrationName = "0136_tool_steps_contract";

/** Calls per batch, and the arguments a batch reads at most: one call's may be 480 KiB. */
const batchSize = 500;
const batchArgumentBytes = 32 * 1024 * 1024;

interface RecordedCall {
  readonly id: string;
  /** As an earlier Home stored them: read through their schemas, never trusted. */
  readonly tool: unknown;
  readonly integration: unknown;
  readonly arguments: unknown;
  readonly status: "open" | "completed" | "interrupted";
  readonly isError: boolean | null;
  readonly completedAt: Date | null;
}

/**
 * Every tool call keeps its step (`@opensteer/protocol` `ToolStep`): what the call was, read
 * from its identity and redacted arguments when it starts, and settled from its output when it
 * returns. Its card carries the step and the call's integration subject, so every app draws the
 * row without the call's arguments or output, and a tool card's view may hold more than the
 * 2 KiB other cards keep. A call the engine cancelled before it returned is `interrupted` (its
 * effect is unknown) and keeps what output the engine gave.
 *
 * Calls recorded before this get their steps the same way, and their cards are written again
 * as the Home writes them now. Apps hold cards in their saved state, so the epoch moves and
 * every app reads its tasks again.
 *
 * A step's JSON is at most 4 KiB (`toolStepMaxBytes`); the column allows twice that for the
 * spaces PostgreSQL's text form adds. A card's view is a step, the call's integration subject
 * and tool identity, and a short title.
 */
export async function applyToolSteps(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table tool_calls add column step jsonb
      check (jsonb_typeof(step) = 'object' and octet_length(step::text) <= 8192);
    alter table tool_calls drop constraint tool_calls_outcome;
    alter table tool_calls add constraint tool_calls_outcome check (
      (status = 'open' and started_at is not null and num_nonnulls(output,is_error,completed_at,completion_order) = 0)
      or (status = 'completed' and num_nonnulls(output,is_error,completed_at,completion_order) = 4)
      or (status = 'interrupted' and completed_at is not null
        and num_nonnulls(is_error,completion_order) = 0)
    );
    alter table transcript_items drop constraint transcript_items_view_check;
    alter table transcript_items add constraint transcript_items_view_check check (
      jsonb_typeof(view) = 'object'
      and octet_length(view::text) <= case when kind = 'tool' then 12288 else 2048 end
    );
  `.execute(database);

  for (let after = ""; ;) {
    const rows = (
      await sql<RecordedCall>`
        select id, tool, integration, arguments, status, "isError", "completedAt"
        from (
          select id, tool, integration, arguments, status, is_error as "isError",
            completed_at as "completedAt",
            row_number() over (order by id) as n,
            sum(coalesce(octet_length(arguments::text), 0)) over (order by id) as bytes
          from (
            select id, tool, integration, arguments, status, is_error, completed_at
            from tool_calls
            where id > ${after}
            order by id
            limit ${batchSize}
          ) next
        ) batch
        where n = 1 or bytes <= ${batchArgumentBytes}
        order by id
      `.execute(database)
    ).rows;
    if (rows.length === 0) break;
    after = rows.at(-1)!.id;

    // An identity or subject in a shape no Home writes any more is unknown, and no card says it.
    const calls = rows.map((row) => ({
      ...row,
      tool: ToolIdentitySchema.safeParse(row.tool).data ?? null,
      integration: IntegrationCallSubjectSchema.safeParse(row.integration).data ?? null,
    }));
    const started = calls.map((call) =>
      classifyToolCall({
        tool: call.tool,
        arguments: call.tool ? redactToolArgumentsForStorage(call.arguments, call.tool) : null,
        integration: call.integration,
      }),
    );
    // Only the steps that settle from their output read it: most outputs are long, and say
    // nothing a row needs.
    const reading = calls.filter(
      (call, index) => call.status === "completed" && settlesFromOutput(started[index]!),
    );
    const outputs = new Map(
      reading.length === 0
        ? []
        : (
            await sql<{ readonly id: string; readonly text: string | null }>`
              select id, output->>'text' as text from tool_calls
              where id = any(${reading.map(({ id }) => id)}::text[])
            `.execute(database)
          ).rows.map((row) => [row.id, row.text ?? ""]),
    );
    const steps: ToolStep[] = calls.map((call, index) =>
      call.status === "completed"
        ? settleToolStep(started[index]!, {
            tool: call.tool,
            output: { text: outputs.get(call.id) ?? "" },
            isError: call.isError === true,
          })
        : started[index]!,
    );

    await sql`
      update tool_calls c set step = d.step
      from jsonb_to_recordset(${JSON.stringify(
        calls.map((call, index) => ({ id: call.id, step: steps[index] })),
      )}::jsonb) as d(id text, step jsonb)
      where c.id = d.id
    `.execute(database);
    await sql`
      update transcript_items t set view = d.view
      from jsonb_to_recordset(${JSON.stringify(
        calls.map((call, index) => ({
          id: `tool:${call.id}`,
          view: toolCardView({ ...call, step: steps[index]! }),
        })),
      )}::jsonb) as d(id text, view jsonb)
      where t.id = d.id and t.kind = 'tool'
    `.execute(database);
  }

  await sql`
    alter table tool_calls alter column step set not null;
    update client_sync_state set epoch = gen_random_uuid();
  `.execute(database);
}
