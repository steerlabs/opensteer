import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import type { AccountPrincipal } from "../auth/auth.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

export type CloudBrowserGrantSource = Pick<
  AccountPrincipal,
  "kind" | "sessionId" | "nativeGrant" | "authorizationCodeId"
>;

/** The Home only carries the exchange id. Account alone names the credential that backs it. */
export async function recordBrowserGrant(
  database: Kysely<ControlPlaneDatabaseSchema>,
  ownerAccountId: string,
  deploymentId: DeploymentId,
  grantId: string,
  source: CloudBrowserGrantSource | { kind: "portal"; sessionId: string; createdAt: Date },
) {
  if (source.kind === "portal") {
    await database
      .insertInto("accountHostBrowserGrants")
      .values({
        accountSessionId: source.sessionId,
        createdAt: source.createdAt,
        deploymentId,
        grantId,
      })
      .execute();
    // PortalSessionStore moves this very grant on same-person reauthentication.
    // A second, session-bound copy would still be revoked with the earlier session.
    return;
  }
  const native = source.kind === "bearer" ? source.nativeGrant : undefined;
  if (!native && !source.sessionId)
    throw new ControlPlaneError("unauthorized", "Account token session is invalid");
  const code =
    native?.authorizationCodeId ?? (source.kind === "bearer" ? source.authorizationCodeId : null);
  await sql`insert into cloud_browser_grants(grant_id,deployment_id,session_id,native_client_id,authorization_code_id)
    select ${grantId},${deploymentId},${native ? null : source.sessionId},${native?.clientId ?? null},${code ?? null}
    where exists (select from cloud_computers where deployment_id=${deploymentId} and account_id=${ownerAccountId})`.execute(
    database,
  );
}

/**
 * Bulk sign-out and Account deletion lock refresh tokens before sessions go. Take
 * the rows the logout and stop-number triggers can write first, in key order.
 * A person joining this computer takes KEY SHARE before inserting a sign-in,
 * so no new one can appear between the ordered scan and the session delete.
 */
export async function lockBrowserLogout(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
) {
  const computers = await tx
    .selectFrom("cloudComputers")
    .select("id")
    .where("accountId", "=", accountId)
    .orderBy("id")
    // FOR UPDATE: conflict with the KEY SHARE taken by a new sign-in.
    .forUpdate()
    .execute();
  if (!computers.length) return;
  const ids = computers.map(({ id }) => id);
  await tx
    .selectFrom("cloudBrowserSignIns as s")
    .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
    .select(["s.browser", "s.who"])
    .where("b.computerId", "in", ids)
    .where("s.who", "!=", "agent")
    .where((eb) => eb.or([eb("s.revokedAt", "is", null), eb("s.resumeAfterEnd", "=", true)]))
    .orderBy("s.browser")
    .orderBy("s.who")
    .forNoKeyUpdate("s")
    .execute();
  await tx
    .selectFrom("cloudComputerBrowsers")
    .select("browser")
    .where("computerId", "in", ids)
    .orderBy("browser")
    .forNoKeyUpdate()
    .execute();
}

// Rotation can replace every refresh-token row. The OAuth family name is stable.
const liveNativeFamily = sql<boolean>`exists (
      select from oauth_refresh_token r join oauth_clients app on app.client_id=r.client_id
      where r.user_id=c.account_id and r.client_id=g.native_client_id and not app.disabled
        and r.revoked is null and r.expires_at>clock_timestamp()
        and (r.authorization_code_id=g.authorization_code_id or
          (r.authorization_code_id is null and 'legacy:'||r.client_id||':'||r.session_id=g.authorization_code_id))
    )`;

/** Run beside renewal receipt cleanup. The active family test is the one used at admission. */
export async function purgeEndedBrowserGrants(database: Kysely<ControlPlaneDatabaseSchema>) {
  await sql`with ended as (
    select g.grant_id from cloud_browser_grants g
    where g.native_client_id is not null and not exists (
      select from cloud_computers c where c.deployment_id=g.deployment_id and ${liveNativeFamily}
    )
    -- FOR UPDATE: this statement deletes each selected grant.
    order by g.grant_id limit 250 for update of g skip locked
  )
  delete from cloud_browser_grants g using ended where g.grant_id=ended.grant_id`.execute(database);
}

// Rechecked at admission, ticket publication and each revocation poll. A missing
// browser session cannot confer access. Only a matching app grant stands on its own.
export const activeGrant = sql<boolean>`exists (
  select from cloud_browser_grant_sources g
  where g.grant_id=s.grant_id and g.deployment_id=b.deployment_id and (
    (g.session_id is not null and exists (
      select from auth_sessions a where a.id=g.session_id and a.user_id=c.account_id
        and a.expires_at>clock_timestamp() and (g.authorization_code_id is null or exists (
          select from oauth_refresh_token r where r.session_id=a.id and r.user_id=a.user_id
            and r.authorization_code_id=g.authorization_code_id and r.revoked is null and r.expires_at>clock_timestamp()
        ))
    ))
    or (g.native_client_id is not null and ${liveNativeFamily})
  )
)`;
