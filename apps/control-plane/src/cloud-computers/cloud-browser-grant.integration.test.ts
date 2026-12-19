import { legacyGrantName } from "../auth/auth.js";
import { opensteerAccountNativeOAuthClients, opensteerDesktopOAuthClientId } from "@opensteer/core";
import { ControlPlaneStore } from "../database/store.js";
import { activeGrant, recordBrowserGrant } from "./cloud-browser-grant.js";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";

integration("Cloud browser grants", () => {
  const f = cloudComputerFixture();
  const {
    database: db,
    identity: { deploymentId },
  } = f;
  async function prepare() {
    const { id, account } = await f.buy();
    const computer = (await f.getDesired(id))!;
    const boot = await f.bootable(computer);
    expect((await f.complete(computer)).statusCode).toBe(200);
    expect((await f.report((await f.getDesired(id))!)).json()).toEqual({ recorded: true });
    const home = f.fakeHome({ hostname: computer.hostname, boot });
    expect(await f.claimer(home.fetch).runOnce()).toBe(1);
    const session = await db
      .selectFrom("authSessions")
      .selectAll()
      .where("userId", "=", account.id)
      .executeTakeFirstOrThrow();
    return { id, account, session };
  }
  it.each(["device", "expiry", "everywhere", "account deletion"])(
    "keeps a native family distinct from the approving session on %s",
    async (end) => {
      const { id, account, session } = await prepare();
      const store = new ControlPlaneStore(db, f.publicOrigin, { portalOrigin: f.portalOrigin });
      await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
      const legacy = end === "device" || end === "expiry";
      const nativeGrant = {
        clientId: opensteerDesktopOAuthClientId,
        authorizationCodeId: legacy
          ? legacyGrantName(opensteerDesktopOAuthClientId, session.id)
          : randomUUID(),
      };
      const credential = {
        ...nativeGrant,
        authorizationCodeId: legacy ? null : nativeGrant.authorizationCodeId,
        id: randomUUID(),
        token: randomUUID(),
        userId: account.id,
        sessionId: session.id,
        referenceId: null,
        scopes: JSON.stringify(["deployments:read"]),
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 600_000),
        authTime: new Date(),
      };
      await db.insertInto("oauthRefreshToken").values(credential).execute();
      const grant = "ahs_" + randomUUID();
      await recordBrowserGrant(db, account.id, deploymentId, grant, {
        kind: "bearer",
        sessionId: null,
        nativeGrant,
      });
      const web = "ahs_" + randomUUID();
      await recordBrowserGrant(db, account.id, deploymentId, web, {
        kind: "portal",
        sessionId: session.id,
        createdAt: new Date(),
      });
      await sql`insert into cloud_computer_browsers(browser,allocation,computer_id,deployment_id,state)
      values('test','test',${id},${deploymentId},'open')`.execute(db);
      await sql`insert into cloud_browser_sign_ins(browser,who,grant_id,expires_at)
      values('test','app',${grant},now()+interval '1 hour'), ('test','web',${web},now()+interval '1 hour')`.execute(
        db,
      );
      const grants = async () =>
        (
          await sql<{ who: string; live: boolean; ending: boolean }>`
        select s.who,${activeGrant} as live,s.end_order is not null as ending from cloud_browser_sign_ins s
        join cloud_computer_browsers b using(browser) join cloud_computers c on c.id=b.computer_id
        where b.browser='test' order by s.who`.execute(db)
        ).rows;
      expect(await grants()).toEqual([
        { who: "app", live: true, ending: false },
        { who: "web", live: true, ending: false },
      ]);
      if (end === "account deletion") {
        await store.deleteAccount(account.id, await store.beginAccountDeletion(account.id));
        const row = await db
          .selectFrom("cloudComputerBrowsers")
          .select("state")
          .where("browser", "=", "test")
          .executeTakeFirstOrThrow();
        expect(row.state).toBe("closing");
        return;
      }
      if (end === "everywhere") await store.revokeAccountSessions(account.id);
      else if (end === "device") await store.revokeAccountSession(account.id, session.id);
      else {
        await db
          .updateTable("authSessions")
          .set({ expiresAt: new Date(0) })
          .where("id", "=", session.id)
          .execute();
        await db
          .deleteFrom("authSessions")
          .where("id", "=", session.id)
          .where("expiresAt", "<", new Date())
          .execute();
      }
      expect(await grants()).toEqual([
        // Website logout queues a stop directly. An app loses its family at
        // global logout and the lifecycle sweep picks up that inactive grant.
        { who: "app", live: end !== "everywhere", ending: false },
        { who: "web", live: false, ending: true },
      ]);
    },
  );
  it("prunes ended app exchanges in bounded batches, keeping a living family", async () => {
    const { account, session } = await prepare();
    const store = new ControlPlaneStore(db, f.publicOrigin, { portalOrigin: f.portalOrigin });
    await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    const client = opensteerDesktopOAuthClientId;
    await sql`insert into oauth_refresh_token(id,token,user_id,client_id,session_id,authorization_code_id,created_at,expires_at,revoked,scopes)
       select gen_random_uuid(),gen_random_uuid(),${account.id},${client},${session.id},n::text,now(),
         now()+case when n>500 then interval '-1 minute' else interval '1 hour' end,
         case when n between 1 and 500 then now() end,'[]'
       from generate_series(0,1000) n`.execute(db);
    await sql`insert into cloud_browser_grants(grant_id,deployment_id,native_client_id,authorization_code_id)
       select 'app-'||n,${deploymentId},${client},n::text from generate_series(0,1000) n`.execute(
      db,
    );
    const remaining = () =>
      db
        .selectFrom("cloudBrowserGrants")
        .select("grantId")
        .where("nativeClientId", "=", client)
        .execute();
    await store.purgeExpiredRenewals();
    const first = await remaining();
    expect(first).toHaveLength(751);
    for (let i = 0; i < 4; i++) await store.purgeExpiredRenewals();
    expect(await remaining()).toEqual([{ grantId: "app-0" }]);
  });
  it("rejects an app credential without either a live session or its own grant", async () => {
    const { account } = await prepare();
    await expect(
      recordBrowserGrant(db, account.id, deploymentId, "ahs_" + randomUUID(), {
        kind: "bearer",
        sessionId: null,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });
});
