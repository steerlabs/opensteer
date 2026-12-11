import { sql, type Kysely } from "kysely";

export const answerAttachmentsMigrationName = "0200_answer_attachments";

/**
 * A file the person attaches to an answer belongs to the question it answers
 * (`attachments.request_id`) from the moment they answer, so it never expires
 * as an unsent upload does. The agent's continuation input then claims it as a
 * message claims its files, and reads it the same way.
 */
export async function applyAnswerAttachments(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table attachments add column if not exists request_id text;
    create index if not exists attachments_request on attachments (request_id)
      where request_id is not null;
  `.execute(database);
}
