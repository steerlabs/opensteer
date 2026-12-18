import { sql } from "kysely";
import type { Migration } from "kysely/migration";

// The existing job is the sign-in row. Stamp every real stop (including an
// expiry, logout trigger or a repeated upsert), never a retry of its due time.
// AFTER runs on the actual INSERT or UPDATE arm of ON CONFLICT. Both arms
// lock the sign-in before the browser, as does acknowledging an end.
export function browserOperationMigration(owner: "computer" | "account"): Migration {
  const browsers = owner === "computer" ? "cloud_computer_browsers" : "account_browsers";
  const signs = owner === "computer" ? "cloud_browser_sign_ins" : "account_browser_sign_ins";
  const stamp = signs + "_number_end";
  return {
    async up(db) {
      await sql
        .raw(
          `
      alter table ${browsers}
        add column operation_number bigint not null default 0 check(operation_number>=0),
        add column fleet_acknowledged_version integer check(fleet_acknowledged_version>=0),
        add column claim_id uuid,
        add column claim_until timestamptz,
        add check ((claim_id is null)=(claim_until is null));
      -- The app's sign-in table may already have copied the column via LIKE.
      alter table ${signs} add column if not exists end_order bigint;
      create function ${stamp}() returns trigger language plpgsql as $$
      declare assigned bigint;
      begin
        update ${browsers} set operation_number=operation_number+1
          where browser=new.browser returning operation_number into strict assigned;
        update ${signs} set end_order=assigned where browser=new.browser and who=new.who;
        return null;
      end $$;
      create trigger ${stamp} after insert or update of revoked_at on ${signs}
        for each row when (new.end_due_at is not null) execute function ${stamp}();
      update ${signs} set revoked_at=revoked_at where end_due_at is not null;
    `,
        )
        .execute(db);
    },
  };
}
