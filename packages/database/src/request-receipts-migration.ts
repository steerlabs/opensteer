import { sql, type Kysely } from "kysely";

export const requestReceiptsMigrationName = "0223_request_receipts";

/**
 * A request's receipt keeps what was asked, as a digest, and the ids that answered it.
 *
 * Tab receipts also kept the request as written, so the address or title of a page stayed there
 * after the person cleared their history or deleted the profile, beside a copy of the whole tab
 * list. The pages a browser reported had receipts too, under keys the Home made up and no retry
 * carries: a request's key is a digest, and theirs are not.
 *
 * An AI engine change kept what the Home read off the live catalog beside what was asked, so a
 * retry after that catalog changed read as another request.
 */
export async function applyRequestReceipts(database: Kysely<unknown>): Promise<void> {
  await sql`
    delete from commands
      where type like 'tab.%' and idempotency_key !~ '^[0-9a-f]{64}$';
    update commands set payload = jsonb_build_object(
      'request',
      case when payload->>'request' like 'sha256:%' then payload->>'request'
        else 'sha256:' || encode(sha256(convert_to(payload->>'request', 'UTF8')), 'hex') end,
      'result',
      (payload->'result') - 'layout' || case when type = 'tab.group.close' then
        jsonb_build_object('keptTabIds', coalesce(
          (select item->'group'->'tabIds'
            from jsonb_array_elements(payload->'result'->'layout'->'items') items(item)
            where item->'group'->>'groupId' = (payload->>'request')::jsonb->>'groupId'),
          '[]'::jsonb))
        else '{}'::jsonb end)
      where type like 'tab.%' and payload->'result' ? 'layout';
    update commands
      set payload = (payload - 'continuationIdentity') #- '{modelSelection,nativeModelId}'
      where type = 'thread.execution.update'
  `.execute(database);
}
