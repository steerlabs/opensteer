import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { sql, type Kysely, type RawBuilder, type Transaction } from "kysely";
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
    where exists (select from ${browserOf(deploymentId)} where c.account_id=${ownerAccountId})`.execute(
    database,
  );
}

/** The browser this Opensteer has, or left behind and may come back to, and its computer. */
const browserOf = (deploymentId: DeploymentId | RawBuilder<string>) =>
  sql`cloud_computer_browsers b join cloud_computers c
    on c.id=b.computer_id and b.state in ('first','open') and b.deployment_id=${deploymentId}`;

/**
 * Bulk sign-out and Account deletion lock refresh tokens before sessions go. Take
 * the rows the logout and stop-number triggers can write first, in key order.
 * A person joining this computer takes KEY SHARE before inserting a sign-in,
 * so no new one can appear between the ordered scan and the session delete.
 */
export async function lockBrowserLogout(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  includeAgents = false,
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
    .$if(!includeAgents, (query) => query.where("s.who", "!=", "agent"))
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

/**
 * Signs a person out of every browser, in the transaction that ends their sign-ins. An app whose
 * Home alone vouches for it has no grant that could end, so the moment is kept as well: from then
 * on only a sign-in begun later opens a browser.
 */
export async function signOutOfBrowsers(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
) {
  await lockBrowserLogout(tx, accountId);
  await sql`insert into account_sign_outs(account_id,at) values (${accountId},clock_timestamp())
    on conflict (account_id) do update set at=excluded.at`.execute(tx);
  await sql`update cloud_browser_sign_ins s
    set revoked_at=now(), end_due_at=now(), resume_after_end=false
    from cloud_computer_browsers b join cloud_computers c on c.id=b.computer_id
    where b.browser=s.browser and b.state in ('first','open') and c.account_id=${accountId}
      and s.who<>'agent' and (s.revoked_at is null or s.resume_after_end)`.execute(tx);
}

// Rotation can replace every refresh-token row. The OAuth family name is stable.
const liveNativeFamily = sql<boolean>`exists (
      select from oauth_refresh_token r join oauth_clients app on app.client_id=r.client_id
      where r.user_id=c.account_id and r.client_id=g.native_client_id and not app.disabled
        and r.revoked is null and r.expires_at>clock_timestamp()
        and (r.authorization_code_id=g.authorization_code_id or
          (r.authorization_code_id is null and 'legacy:'||r.client_id||':'||r.session_id=g.authorization_code_id))
    )`;

/**
 * Run beside renewal receipt cleanup. The active family test is the one used at admission. A grant
 * stays as long as its browser does, so an app is still signed in when Opensteer comes back.
 */
export async function purgeEndedBrowserGrants(database: Kysely<ControlPlaneDatabaseSchema>) {
  await sql`with ended as (
    select g.grant_id from cloud_browser_grants g
    where g.native_client_id is not null and not exists (
      select from ${browserOf(sql<string>`g.deployment_id`)} where ${liveNativeFamily}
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
