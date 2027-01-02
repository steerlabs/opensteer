import { sql, type Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { resetAccountSigningKeys } from "../auth/signing-keys.test-support.js";

export async function resetManagedCloudTables(database: Kysely<ControlPlaneDatabaseSchema>) {
  await resetAccountSigningKeys(database);
  await sql`
    truncate table
      browser_signup_line, browser_stop_actors, cloud_browser_exit_devices, cloud_browser_sign_ins, cloud_browser_grants, cloud_computer_browsers,
      cloud_computer_invitations, cloud_computer_health, home_releases,
      cloud_computer_egress_endpoints, cloud_browser_second_exits, cloud_computer_backup_namespaces,
      cloud_computer_backup_targets, cloud_computer_provisioner_lease,
      browser_pool_slots, browser_pool_hosts,
      cloud_computers, cloud_computer_stripe_events, cloud_computer_checkouts, admissions, stopped_people, billing_customers,
      billing_sales, billing_orders
  `.execute(database);
  await sql`update browser_signup_settings set public_open = default, per_hour = default, places = default, terms = default`.execute(
    database,
  );
  await sql`update billing_settings set sales_stopped = default, tries_per_hour = default,
    tries_per_day = default, sales_per_hour = default`.execute(database);
  await sql`update admission_settings
    set places = default, browsers_each = default, days = default, terms = default,
      paused = default`.execute(database);
  await database.deleteFrom("deployments").where("oidcClientId", "like", "occ\\_%").execute();
  await database.deleteFrom("oauthClients").where("clientId", "like", "occ\\_%").execute();
}
