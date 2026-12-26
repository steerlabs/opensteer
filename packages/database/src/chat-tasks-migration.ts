import { sql, type Kysely } from "kysely";

export const chatTasksMigrationName = "0266_chat_tasks";

/** `Thread.chat`: the person talks with the task, and a Run nobody wrote to finishes quietly. */
export async function applyChatTasks(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table threads add column chat boolean not null default false;
    create index threads_chat on threads(created_by) where chat;
  `.execute(database);
}
