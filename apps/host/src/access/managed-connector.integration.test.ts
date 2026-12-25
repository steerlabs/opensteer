import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";
import type { IdentityService } from "@opensteer/identity";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createPersonalOwnerFixture } from "../runtime/personal-owner.test-support.js";
import { ManagedConnector } from "./managed-connector.js";
import { PersonalRemoteAccessService } from "./personal-remote-access-service.js";

const issuer = "https://accounts.opensteer.test";
const first = "https://first.connect.opensteer.test";
const second = "https://second.connect.opensteer.test";
const localOrigin = "http://127.0.0.1:4310";
const credential = (letter: string) => `osc_${letter.repeat(43)}`;

let home: Awaited<ReturnType<typeof createPersonalOwnerFixture>>;
beforeAll(async () => {
  home = await createPersonalOwnerFixture();
});
afterAll(async () => {
  await home?.close();
});

/** A linked Cloud Computer's connector on the real service: its Account and `cloudflared` are not. */
async function cloudComputer(intervalMs?: number) {
  const { database } = home;
  await database.deleteFrom("personalRemoteAccountLink").execute();
  await database
    .insertInto("personalRemoteAccountLink")
    .values({
      accountOperation: null,
      challengeId: `phc_${crypto.randomUUID()}`,
      grantId: `phg_${crypto.randomUUID()}`,
      hostCredential: credential("a"),
      issuer,
      linkGeneration: "g".repeat(43),
      singletonKey: "opensteer-account",
      state: "active",
      subject: `acct_${crypto.randomUUID()}`,
    })
    .execute();
  await database
    .updateTable("personalRemoteAccess")
    .set({ generation: 1, mode: "off", routeOrigin: null })
    .execute();
  const keys = generateKeyPairSync("ed25519");
  const authority = {
    canonicalOrigin: "http://127.0.0.1:4310",
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" as const },
    deploymentShape: { kind: "personal" as const },
  };
  const account = {
    address: first,
    /** Runs while the Account works on a set-up, before its answer. */
    working: async (): Promise<void> => undefined,
    report: (_origin: string): Response | undefined => undefined,
    /** The credential of every set-up asked for. */
    asked: [] as string[],
    reports: [] as string[],
  };
  const service = new PersonalRemoteAccessService({
    authority,
    database,
    fetch: async (input, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(input).endsWith("/connect/provision")) {
        const asking = new Headers(init?.headers).get("authorization")!.replace("Bearer ", "");
        account.asked.push(asking);
        await account.working();
        return Response.json({
          canonicalOrigin: authority.canonicalOrigin,
          connectorCredentialGeneration: 1,
          deploymentId: authority.deploymentId,
          hostInstanceId: authority.hostInstanceId,
          hostKeyFingerprint: hostKeyFingerprint(
            keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
          ),
          routeOrigin: account.address,
          tunnelToken: `tunnel-for-${asking}`,
        });
      }
      const { accessRoute, generation, origin, state } = body;
      account.reports.push(`${state} ${origin}`);
      return (
        account.report(origin) ??
        Response.json({ accessRoute, generation, lastSeenAt: null, origin, state })
      );
    },
    grantVerifier: { issuer } as never,
    identity: { announceSessionsEnded: () => undefined } as unknown as IdentityService,
    keys,
    managed: true,
  });
  const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
  const children: ChildProcess[] = [];
  /** The token each connector was started with. */
  const started: string[] = [];
  const launch = { beforeStart: async (): Promise<void> => undefined };
  const subject = new ManagedConnector({
    directory,
    localOrigin,
    ...(intervalMs === undefined ? {} : { intervalMs }),
    onEnded: () => undefined,
    onError: () => undefined,
    remoteAccess: {
      ensureManagedConnect: (origin) => service.ensureManagedConnect(origin),
      managedConnectLink: () => service.managedConnectLink(),
      publishManagedProjection: (state) => service.publishManagedProjection(state),
      underManagedConnectLink: async (link, start) => {
        await launch.beforeStart();
        await service.underManagedConnectLink(link, start);
      },
    },
    fetch: async () => new Response(null, { status: 200 }),
    spawn: (() => {
      started.push(readFileSync(join(directory, "tunnel-token"), "utf8"));
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      children.push(child);
      return child;
    }) as unknown as typeof spawn,
  });
  onTestFinished(async () => {
    await subject.close();
    service.administration.close();
    await rm(directory, { recursive: true, force: true });
  });
  const route = () =>
    database
      .selectFrom("personalRemoteAccess")
      .select(["generation", "mode", "routeOrigin"])
      .executeTakeFirstOrThrow();
  /** What a claim writes: another credential and grant for the same link. */
  const claimed = { grantId: `phg_${crypto.randomUUID()}`, hostCredential: credential("b") };
  const tokenFile = join(directory, "tunnel-token");
  return { account, children, claimed, database, launch, route, started, subject, tokenFile };
}

/** Something in this database waits for a row another transaction holds. */
const waitsForARow = () =>
  vi.waitFor(async () => {
    const { rows } = await sql`
      select 1 from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `.execute(home.database);
    expect(rows).toHaveLength(1);
  });

describe("a Cloud Computer's connector, on a real database", () => {
  it("comes back at another address although the last report of the old one never gets through", async () => {
    // Its checks are a moment apart, and so are its pauses.
    const { account, children, database, route, started, subject } = await cloudComputer(1);
    account.report = (origin) => {
      if (origin === first) throw new TypeError("fetch failed");
      return undefined;
    };
    await expect(subject.tick()).rejects.toThrow();
    const ended = once(children[0]!, "exit");
    children[0]!.kill("SIGKILL");
    await ended;
    account.address = second;
    await subject.tick();
    expect(account.reports).toEqual([`ready ${first}`, `ready ${second}`]);
    expect(started).toHaveLength(2);
    expect(await route()).toEqual({ generation: "3", mode: "connect", routeOrigin: second });
    const link = await database
      .selectFrom("personalRemoteAccountLink")
      .select("accountOperation")
      .executeTakeFirstOrThrow();
    expect(link.accountOperation).toBeNull();
  });

  it("drops an answer for the link before, and asks for the new one at the next check", async () => {
    const { account, claimed, database, route, started, subject } = await cloudComputer();
    account.working = async () => {
      account.working = async () => undefined;
      await database.updateTable("personalRemoteAccountLink").set(claimed).execute();
      account.address = second;
    };
    await expect(subject.tick()).rejects.toMatchObject({ code: "conflict" });
    expect(started).toEqual([]);
    expect(await route()).toEqual({ generation: "1", mode: "off", routeOrigin: null });
    await subject.tick();
    expect(account.asked).toEqual([credential("a"), credential("b")]);
    expect(started).toEqual([`tunnel-for-${credential("b")}`]);
  });

  it("starts nothing for a link that a claim is just replacing", async () => {
    const { account, claimed, database, launch, started, subject } = await cloudComputer();
    const commit = Promise.withResolvers<void>();
    onTestFinished(() => commit.resolve());
    let claim: Promise<void> | undefined;
    // The claim has written the link, and has not committed, when the connector is to start.
    launch.beforeStart = async () => {
      launch.beforeStart = async () => undefined;
      const written = Promise.withResolvers<void>();
      claim = database.transaction().execute(async (transaction) => {
        await transaction.updateTable("personalRemoteAccountLink").set(claimed).execute();
        written.resolve();
        await commit.promise;
      });
      await written.promise;
    };
    const check = subject.tick();
    await waitsForARow();
    expect(started).toEqual([]);
    commit.resolve();
    await claim;
    await check;
    expect(started).toEqual([]);
    expect(account.reports).toEqual([`offline ${first}`]);
    await subject.tick();
    expect(account.asked).toEqual([credential("a"), credential("b")]);
    expect(started).toEqual([`tunnel-for-${credential("b")}`]);
    expect(account.reports.at(-1)).toBe(`ready ${first}`);
  });

  it("starts nothing when it is closed while its start waits for the link", async () => {
    const { account, children, database, launch, started, subject } = await cloudComputer();
    const release = Promise.withResolvers<void>();
    onTestFinished(() => release.resolve());
    let holding: Promise<void> | undefined;
    launch.beforeStart = async () => {
      const held = Promise.withResolvers<void>();
      holding = database.transaction().execute(async (transaction) => {
        await transaction
          .selectFrom("personalRemoteAccountLink")
          .select("singletonKey")
          .forUpdate()
          .execute();
        held.resolve();
        await release.promise;
      });
      await held.promise;
    };
    subject.start();
    await waitsForARow();
    // Another computer took over: this Host closes the connector, and the link is as it was.
    const closed = subject.close();
    release.resolve();
    await holding;
    await closed;
    expect(account.asked).toEqual([credential("a")]);
    expect(started).toEqual([]);
    expect(children).toEqual([]);
    expect(account.reports).toEqual([]);
  });

  it.each(["being ended", "not active", "gone"])(
    "stops a healthy connector when its link is %s",
    async (end) => {
      const { account, children, database, started, subject, tokenFile } = await cloudComputer();
      await subject.tick();
      expect(account.reports).toEqual([`ready ${first}`]);
      // Its own reports are written to the link too, and are no other link.
      await subject.tick();
      expect(children[0]!.signalCode).toBeNull();
      if (end === "gone") await database.deleteFrom("personalRemoteAccountLink").execute();
      else
        await database
          .updateTable("personalRemoteAccountLink")
          .set(
            end === "not active"
              ? { state: "activating" }
              : { accountOperation: { id: crypto.randomUUID(), kind: "unlink" } },
          )
          .execute();
      await subject.tick();
      expect(children[0]!.signalCode).toBe("SIGTERM");
      expect(existsSync(tokenFile)).toBe(false);
      await subject.tick();
      expect(started).toHaveLength(1);
      expect(account.asked).toHaveLength(1);
      expect(account.reports).toHaveLength(2);
    },
  );
});
