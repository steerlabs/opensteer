import { createId } from "@opensteer/core";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { MainComputerLeaseKeeper } from "../main-computer/lease-keeper.js";
import { databaseMainComputerState } from "../main-computer/main-computer-state.js";
import {
  FakeMainComputerAccount,
  ManualLeaseClock,
} from "../main-computer/main-computer.test-support.js";
import { sendServiceStops } from "../agents/kept-services.js";
import {
  createDatabase,
  migrateToLatest,
  mainComputerStanding,
  keepServices,
  servicesToStop,
  stopKeptService,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { homeDeadline, homeRecovery } from "./home-demand.js";

it("an old login is not an open window, even on a daily visit", async (test) => {
  const clone = await cloneTestDatabase("host");
  const db = createDatabase({ connectionString: clone.url });
  test.onTestFinished(async () => {
    await db.destroy();
    await clone.drop();
  });
  await migrateToLatest(db);
  const demand = () => homeDeadline(db, clone.url);
  const reasons: string[] = [];
  expect(await homeDeadline(db, clone.url, reasons)).toBe(false);
  expect(reasons).toEqual(["no lease"]);
  await sql`insert into main_computer(singleton_key,lease_until) values ('primary',now()+interval '10 minutes')`.execute(
    db,
  );
  expect(await homeRecovery(db)).toBe(false);
  await homeRecovery(db, true);
  expect(await homeRecovery(db)).toBe(true);
  await homeRecovery(db, false);
  expect(await demand()).toBeNull();
  const { userId, environmentId } = await seedPersonalFixture(db, "/fixture/home");
  await sql`insert into auth_sessions(id,user_id,token,device_label,expires_at,absolute_expires_at) values('old',${userId},'test','secret name',now()+interval '5 days',now()+interval '6 days')`.execute(
    db,
  );
  const old: string[] = ["window"];
  expect(await homeDeadline(db, clone.url, old)).toBe(false);
  expect(old).toEqual(["window"]);
  // Once disconnected the regular quiet period applies, even to an unexpired login.
  await sql`update auth_sessions set last_seen_at=now()-interval '16 minutes'`.execute(db);
  expect(await demand()).toBeNull();
  await sql`insert into agent_connections (id,user_id,label,client_name,access_mode,resource,
    expires_at,"grant",grant_revision,consent_version,credential,connected_at)
    values ('agent',${userId},'private label','private name','auto','http://localhost/mcp',
    now()+interval '2 days','{}',3,2,'oauth',now())`.execute(db);
  const held: string[] = ["window"];
  expect(await homeDeadline(db, clone.url, held)).toBe(false);
  expect(held).toEqual(["window", "connected agent"]);
  const quiet: string[] = [];
  // A standing integration prevents suspension but can take an otherwise quiet release.
  expect(await homeDeadline(db, clone.url, quiet, true)).toBeNull();
  expect(quiet).toEqual(["connected agent"]);
  expect(await homeDeadline(db, clone.url, ["window"], true)).toBe(false);
  await sql`update agent_connections set revoked_at=now()`.execute(db);
  expect(await demand()).toBeNull();
  const service = { environmentId, name: "test", threadId: createId("thread") };
  await keepServices(db, [environmentId], {
    environmentId,
    services: [{ name: service.name, threadId: service.threadId, label: "service" }],
  });
  expect(await demand()).toBeNull();
  expect(await homeDeadline(db, clone.url, [], true)).toBeNull();
  await stopKeptService(db, { requestedBy: userId, service });
  expect(await demand()).toBe(false);
  expect(await homeDeadline(db, clone.url, [], true)).toBe(false);
  const offline = () => false;
  expect(await homeDeadline(db, clone.url, [], false, offline)).toBeNull();
  expect(await homeDeadline(db, clone.url, [], true, offline)).toBeNull();
  const pending = [service];
  expect(await servicesToStop(db)).toEqual(pending);
  const attached = (id: string) => id === environmentId;
  expect(await homeDeadline(db, clone.url, [], false, attached)).toBe(false);
  expect(await homeDeadline(db, clone.url, [], true, attached)).toBe(false);
  const sent: unknown[] = [];
  await sendServiceStops(db, {
    stopService: async (stop) => {
      sent.push(stop);
    },
  });
  expect(sent).toEqual(pending);
  await keepServices(db, [environmentId], { environmentId, services: [] });
  expect(await servicesToStop(db)).toEqual([]);
  expect(await homeDeadline(db, clone.url, [], false, attached)).toBeNull();
  await sql`update main_computer set backup_started_at=now()`.execute(db);
  expect(await demand()).toBe(false);
});

it("sleep can outlast the lease, only a new grant admits work", async (test) => {
  const clone = await cloneTestDatabase("host");
  const db = createDatabase({ connectionString: clone.url });
  test.onTestFinished(async () => {
    await db.destroy();
    await clone.drop();
  });
  await migrateToLatest(db);
  const { deploymentId, hostInstanceId } = await seedPersonalFixture(db, "/tmp/home-lease");
  const state = databaseMainComputerState(db);
  const account = new FakeMainComputerAccount();
  const clock = new ManualLeaseClock(Date.now());
  const keeper = new MainComputerLeaseKeeper({
    state,
    account,
    clock,
    deploymentId,
    hostInstanceId,
    kind: "cloud-computer",
    linked: async () => true,
    fallbackName: () => "Home",
  });
  try {
    await keeper.start();
    const first = await state.read();
    expect(first?.leaseUntil).toBeTruthy();
    clock.wallMs += 7200000;
    expect(mainComputerStanding(first!, new Date(clock.wallMs))).not.toBe("ok");
    account.reachable = false;
    expect(await keeper.renewAfterSleep()).toBe(false);
    account.reachable = true;
    expect(await keeper.renewAfterSleep()).toBe(true);
    expect(mainComputerStanding((await state.read())!, new Date(clock.wallMs))).toBe("ok");
    account.refusal = "main-computer-signed-out";
    expect(await keeper.renewAfterSleep()).toBe("signed-out");
  } finally {
    keeper.close();
  }
});
