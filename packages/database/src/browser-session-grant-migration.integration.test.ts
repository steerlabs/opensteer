import { createId, type AuthSessionId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeSessionDevice } from "@opensteer/shared/sessionDevice";
import { createDatabase } from "./connection.js";
import {
  browserSessionAccountGrantMigrationName,
  migrateToLatest,
  migrationProvider,
} from "./migrations.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { emptyPublicSchema } from "./released-home.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

let clone: TestDatabase | undefined;
let db: Kysely<DatabaseSchema> | undefined;

beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
  await sql.raw(emptyPublicSchema()).execute(db);
});

afterEach(async () => {
  try {
    await db?.destroy();
  } finally {
    await clone?.drop();
  }
});

/** What each kind of client sent as it got its session. */
const userAgents = {
  chrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Safari/537.36",
  opensteerApp:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Opensteer/0.1.808 Chrome/156.0.8078.129 Electron/45.7.0 Safari/537.36",
  iPhoneApp: "Opensteer/1 CFNetwork/3826.500.111 Darwin/25.0.0",
};

/** A Home's sessions from before 0218, remote ones as each kind of client got them. */
async function seedSessions(database: Kysely<DatabaseSchema>) {
  const owner = await seedPersonalFixture(database, "/fixture/browser-sessions");
  const session = async (
    userAgent: string | null,
    remote: { readonly delivery: "cookie" | "header"; readonly deviceId?: string } | null,
  ): Promise<AuthSessionId> => {
    const id = createId("authSession");
    await sql`insert into auth_sessions(id,user_id,token,device_label,user_agent,expires_at,absolute_expires_at,device_id)
      values(${id},${owner.userId},${`token-${id}`},${describeSessionDevice(userAgent).label},${userAgent},now() + interval '1 day',now() + interval '30 days',${remote?.deviceId ?? null})`.execute(
      database,
    );
    if (remote)
      await sql`insert into personal_remote_sessions(auth_session_id,delivery,route_generation,route_kind,route_origin)
        values(${id},${remote.delivery},1,'connect','https://connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test')`.execute(
        database,
      );
    return id;
  };
  return {
    browser: await session(userAgents.chrome, { delivery: "cookie" }),
    unknownClient: await session(null, { delivery: "cookie" }),
    // An Opensteer app hosting no agents, or not yet bound: no device binding.
    unboundApp: await session(userAgents.opensteerApp, { delivery: "cookie" }),
    // Bound to the computer hosting its agents, whatever its user agent says.
    boundApp: await session(userAgents.chrome, { delivery: "cookie", deviceId: owner.runnerId }),
    phone: await session(userAgents.iPhoneApp, { delivery: "header" }),
    home: await session(userAgents.chrome, null),
  };
}

describe("Browser sessions at the website sign-in upgrade", () => {
  it("end once for every browser signed in before it, and keep phones', bound computers' and the Home's own", async () => {
    const all = await migrationProvider().getMigrations();
    await migrateToLatest(db!, {
      getMigrations: async () =>
        Object.fromEntries(
          Object.entries(all).filter(([name]) => name < browserSessionAccountGrantMigrationName),
        ),
    });
    const sessions = await seedSessions(db!);

    await migrateToLatest(db!);

    const left = await db!.selectFrom("authSessions").select("id").execute();
    expect(left.map(({ id }) => id).sort()).toEqual(
      [sessions.boundApp, sessions.phone, sessions.home].sort(),
    );
    // Which client made a session isn't recorded, so an app's not bound to its computer ends too,
    // whatever its user agent: it gets a new session from its Opensteer account.
    expect(left.map(({ id }) => id)).not.toContain(sessions.unboundApp);
    const remote = await db!
      .selectFrom("personalRemoteSessions")
      .select(["authSessionId", "accountGrantId", "accountGrantConfirmedAt"])
      .orderBy("authSessionId")
      .execute();
    expect(remote).toEqual(
      [sessions.boundApp, sessions.phone].sort().map((authSessionId) => ({
        authSessionId,
        accountGrantId: null,
        accountGrantConfirmedAt: null,
      })),
    );
    // A grant is never kept without when the Account last vouched for it, nor the reverse.
    await expect(
      db!
        .updateTable("personalRemoteSessions")
        .set({ accountGrantId: `ahs_${crypto.randomUUID()}` })
        .where("authSessionId", "=", sessions.phone)
        .execute(),
    ).rejects.toThrow(/personal_remote_sessions_account_grant_check/u);
  });
});
