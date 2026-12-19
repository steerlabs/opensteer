import { personalFixtureOwner } from "./personal-run-fixture.test-support.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { browserHistoryMaxEntries, browserHistoryRetentionMs } from "@opensteer/protocol";
import { createDatabase, OpensteerStore } from "./index.js";
import { cloneTestDatabase, ownTestDatabaseProducer } from "./test-database.test-support.js";
import { sql } from "kysely";

const favicon =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7i8AAAAASUVORK5CYII=";

it.runIf(Boolean(process.env.OPENSTEER_TEST_DATABASE_URL))(
  "keeps bounded profile history, visit counts and icons with owner-only erasure",
  async () => {
    const clone = await cloneTestDatabase("host");
    const { database } = await ownTestDatabaseProducer(clone.url, async () => {
      const database = createDatabase({ connectionString: clone.url, maxConnections: 3 });
      return { database, close: () => database.destroy() };
    });
    const store = new OpensteerStore(database);
    const { userId: ownerId, runnerId } = await personalFixtureOwner(database, clone.url);
    const stranger = await store.createUser("History stranger");
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", runnerId)
      .execute();
    const profile = await store.createBrowserProfile({
      ownerId,
      name: "History",
      idempotencyKey: randomUUID(),
    });
    const engine = await store.ensureEngineSignInProfile({ ownerId, runnerId, name: "Sign in" });
    const engineVisit = {
      ownerId,
      profileId: engine.id,
      url: "https://signin.test/",
      title: "Sign in",
      typed: false,
    };
    expect(await store.browserHistory.recordVisit(engineVisit)).toBe(false);
    await expect(
      store.browserHistory.list({ ownerId, profileId: engine.id }),
    ).rejects.toMatchObject({ code: "not_found" });
    // Legacy entries must also be absent from the owner's combined history.
    await database
      .insertInto("browserHistoryEntries")
      .values({
        profileId: engine.id,
        url: engineVisit.url,
        origin: "https://signin.test",
        title: "Sign in",
        typedCount: 0,
        visitCount: 1,
        lastVisitAt: new Date(),
      })
      .execute();
    expect((await store.browserHistory.list({ ownerId })).entries).toEqual([]);
    await store.deleteBrowserProfile({ ownerId, profileId: engine.id });
    const other = await store.createBrowserProfile({
      ownerId,
      name: "Other",
      idempotencyKey: randomUUID(),
    });
    const history = store.browserHistory;
    const profileId = profile.id;
    const visit = (
      url: string,
      extra: { typed?: boolean; now?: Date; favicon?: string; title?: string } = {},
    ) =>
      history.recordVisit({ profileId, ownerId, url, title: "Original", typed: false, ...extra });
    const list = () => history.list({ profileId, ownerId });
    const url = "https://www.amazon.com/";
    expect(await history.retainIcon({ profileId, origin: "https://www.amazon.com", favicon })).toBe(
      false,
    );
    expect((await list()).icons).toEqual([]);
    expect(await visit(url, { typed: true })).toBe(true);
    expect(await history.retainIcon({ profileId, origin: "https://www.amazon.com", favicon })).toBe(
      true,
    );
    expect(await history.retainIcon({ profileId, origin: "https://www.amazon.com", favicon })).toBe(
      false,
    );
    await visit(url, { title: "Updated" });
    let result = await list();
    expect(result.entries).toMatchObject([{ url, title: "Updated", typedCount: 1, visitCount: 2 }]);
    const lastVisitAt = result.entries[0]!.lastVisitAt;
    const iconRef = result.icons[0]!.iconRef;
    expect(iconRef).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await history.icons(profileId, ownerId, [iconRef])).toEqual({
      icons: [{ iconRef, favicon }],
    });
    expect(await history.retitle({ profileId, url, title: "Updated" })).toBe(false);
    expect(await history.retitle({ profileId, url, title: "A".repeat(250) })).toBe(true);
    expect((await list()).entries[0]).toMatchObject({
      title: "A".repeat(200),
      typedCount: 1,
      visitCount: 2,
      lastVisitAt,
    });
    await history.recordVisit({
      profileId: other.id,
      ownerId,
      url,
      title: "Other",
      typed: true,
      favicon,
    });
    await visit("https://www.amazon.com/two");
    await history.remove({ profileId, ownerId, url, idempotencyKey: "remove-one" });
    const journal = await database
      .selectFrom("commands")
      .select("payload")
      .where("idempotencyKey", "=", "remove-one")
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(journal.payload)).not.toContain(url);
    expect(journal.payload).toMatchObject({
      urlFingerprint: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    await expect(
      history.remove({
        profileId,
        ownerId,
        url: "https://different.example/",
        idempotencyKey: "remove-one",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await list()).icons).toHaveLength(1);
    await history.remove({
      profileId,
      ownerId,
      url: "https://www.amazon.com/two",
      idempotencyKey: "remove-two",
    });
    expect(await list()).toEqual({ entries: [], icons: [] });
    expect(await history.icons(profileId, ownerId, [iconRef])).toEqual({ icons: [] });
    expect((await history.list({ profileId: other.id, ownerId })).entries).toHaveLength(1);
    await expect(history.list({ profileId: other.id, ownerId: stranger })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(history.icons(other.id, stranger, [iconRef])).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      history.remove({
        profileId: other.id,
        ownerId: stranger,
        url,
        idempotencyKey: "stranger-remove",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      history.clear({ profileId: other.id, ownerId: stranger, idempotencyKey: "stranger-clear" }),
    ).rejects.toMatchObject({ code: "not_found" });
    // An agent's erasure is admitted where it commits (K2): refused there, nothing is erased.
    await visit(url);
    const refusal = new Error("This agent may no longer ask for this");
    await expect(
      history.clear({
        profileId,
        ownerId,
        idempotencyKey: "agent-clear",
        administration: {
          requestedBy: ownerId,
          idempotencyKey: "agent-clear",
          type: "browser.history.clear",
          request: { profileId },
          authoritySource: { kind: "mcp", callerKind: "connection", callerKey: "connection:c" },
          admit: async () => {
            throw refusal;
          },
        } as never,
      }),
    ).rejects.toBe(refusal);
    expect((await list()).entries).toHaveLength(1);
    // Erasure replays do not erase a subsequent, genuinely new visit.
    await history.remove({ profileId, ownerId, url, idempotencyKey: "remove-one" });
    expect((await list()).entries).toHaveLength(1);
    await expect(
      history.clear({ profileId, ownerId, idempotencyKey: "remove-one" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await history.clear({ profileId, ownerId, idempotencyKey: "clear" })).toBe(true);
    expect(await history.clear({ profileId, ownerId, idempotencyKey: "clear" })).toBe(false);
    expect(await history.clear({ profileId, ownerId, idempotencyKey: "empty-clear" })).toBe(false);
    expect(await history.retitle({ profileId, url, title: "Cannot resurrect" })).toBe(false);
    expect(await history.retainIcon({ profileId, origin: "https://www.amazon.com", favicon })).toBe(
      false,
    );
    expect(await list()).toEqual({ entries: [], icons: [] });

    const now = Date.now();
    await visit("https://expired.test/", {
      now: new Date(now - browserHistoryRetentionMs - 1),
      favicon,
    });
    expect((await list()).entries).toHaveLength(0);
    expect((await list()).icons).toHaveLength(0);
    await visit("https://recent.test/", { favicon });
    await database
      .updateTable("browserHistoryEntries")
      .set({ lastVisitAt: new Date(now - browserHistoryRetentionMs - 1) })
      .where("profileId", "=", profileId)
      .execute();
    expect(await list()).toEqual({ entries: [], icons: [] });
    expect(await history.icons(profileId, ownerId, [iconRef])).toEqual({ icons: [] });
    // Expiry must erase idle profiles too, without waiting for another visit.
    await database
      .updateTable("browserHistoryEntries")
      .set({ lastVisitAt: new Date(now - browserHistoryRetentionMs - 1) })
      .where("profileId", "=", other.id)
      .execute();
    const recentUrl = "https://retained.test/";
    // Insert directly so another visit's inline pruning cannot hide a broken global sweep.
    await database
      .insertInto("browserHistoryEntries")
      .values({
        profileId: other.id,
        url: recentUrl,
        origin: "https://retained.test",
        title: "Recent",
        typedCount: 0,
        visitCount: 1,
        lastVisitAt: new Date(now),
      })
      .execute();
    expect(await history.prune()).toEqual(
      expect.arrayContaining([
        { profileId, ownerId },
        { profileId: other.id, ownerId },
      ]),
    );
    expect(await history.prune()).toEqual([]);
    expect(
      await database.selectFrom("browserHistoryEntries").select(["profileId", "url"]).execute(),
    ).toEqual([{ profileId: other.id, url: recentUrl }]);
    expect(await database.selectFrom("browserHistoryIcons").selectAll().execute()).toEqual([]);
    const retained = Array.from({ length: browserHistoryMaxEntries }, (_, index) => ({
      profileId,
      url: `https://site-${index}.test/`,
      origin: `https://site-${index}.test`,
      title: "Retained",
      typedCount: 0,
      visitCount: 1,
      lastVisitAt: new Date(now + index),
    }));
    await database.insertInto("browserHistoryEntries").values(retained).execute();
    await database
      .insertInto("browserHistoryIcons")
      .values(
        retained.map(({ profileId, origin }) => ({
          profileId,
          origin,
          iconRef,
          favicon,
        })),
      )
      .execute();
    await visit(`https://site-${browserHistoryMaxEntries}.test/`, {
      now: new Date(now + browserHistoryMaxEntries),
      favicon,
    });
    result = await list();
    expect(result.entries).toHaveLength(browserHistoryMaxEntries);
    expect(result.entries[0]?.url).toBe(`https://site-${browserHistoryMaxEntries}.test/`);
    expect(result.entries.some((entry) => entry.url === "https://site-0.test/")).toBe(false);
    expect(result.icons).toHaveLength(browserHistoryMaxEntries);
    expect(
      await database
        .selectFrom("browserHistoryIcons")
        .selectAll()
        .where("profileId", "=", profileId)
        .execute(),
    ).toHaveLength(browserHistoryMaxEntries);
    await store.deleteBrowserProfile({ ownerId, profileId });
    expect(
      await database
        .selectFrom("browserHistoryEntries")
        .selectAll()
        .where("profileId", "=", profileId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("browserHistoryIcons")
        .selectAll()
        .where("profileId", "=", profileId)
        .execute(),
    ).toEqual([]);
    await expect(list()).rejects.toMatchObject({ code: "not_found" });
    expect((await history.list({ profileId: other.id, ownerId })).entries).toHaveLength(1);
  },
);

it.runIf(Boolean(process.env.OPENSTEER_TEST_DATABASE_URL))(
  "reads the person's history across every live profile they own, each page naming its profile",
  async () => {
    const clone = await cloneTestDatabase("host");
    const { database } = await ownTestDatabaseProducer(clone.url, async () => {
      const database = createDatabase({ connectionString: clone.url, maxConnections: 3 });
      return { database, close: () => database.destroy() };
    });
    const store = new OpensteerStore(database);
    const { userId: ownerId, runnerId } = await personalFixtureOwner(database, clone.url);
    const stranger = await store.createUser("History stranger");
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", runnerId)
      .execute();
    const profile = (name: string) =>
      store.createBrowserProfile({ ownerId, name, idempotencyKey: randomUUID() });
    const personal = await profile("Personal");
    const work = await profile("Work");
    const archived = await profile("Archived");
    // Someone else's profile: made here, then handed to them.
    const theirs = await profile("Theirs");
    await database
      .updateTable("browserProfiles")
      .set({ ownerId: stranger })
      .where("id", "=", theirs.id)
      .execute();
    const history = store.browserHistory;
    const now = Date.now();
    const visit = (
      profileId: typeof personal.id,
      owner: typeof ownerId,
      url: string,
      at: number,
      icon?: string,
    ) =>
      history.recordVisit({
        profileId,
        ownerId: owner,
        url,
        title: url,
        typed: false,
        now: new Date(at),
        ...(icon === undefined ? {} : { favicon: icon }),
      });
    const other =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await visit(personal.id, ownerId, "https://shared.test/", now - 3_000, favicon);
    await visit(work.id, ownerId, "https://shared.test/", now - 2_000, favicon);
    await visit(work.id, ownerId, "https://work.test/", now - 1_000);
    await visit(archived.id, ownerId, "https://archived.test/", now, other);
    await visit(theirs.id, stranger, "https://theirs.test/", now, other);
    await database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date(now) })
      .where("id", "=", archived.id)
      .execute();

    const everything = await history.list({ ownerId });
    expect(everything.entries.map(({ profileId, url }) => [profileId, url])).toEqual([
      [work.id, "https://work.test/"],
      [work.id, "https://shared.test/"],
      [personal.id, "https://shared.test/"],
    ]);
    // The same icon kept by two profiles is one ref, listed for each profile's site.
    expect(everything.icons).toHaveLength(2);
    expect(new Set(everything.icons.map((icon) => icon.profileId))).toEqual(
      new Set([personal.id, work.id]),
    );
    const iconRef = everything.icons[0]!.iconRef;
    expect(everything.icons.every((icon) => icon.iconRef === iconRef)).toBe(true);
    // One profile's read still names its profile and keeps to it.
    expect((await history.list({ ownerId, profileId: work.id })).entries).toMatchObject([
      { profileId: work.id, url: "https://work.test/" },
      { profileId: work.id, url: "https://shared.test/" },
    ]);
    await expect(history.list({ ownerId, profileId: archived.id })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(history.list({ ownerId: stranger, profileId: work.id })).rejects.toMatchObject({
      code: "not_found",
    });

    // An icon is read in a profile that keeps it, and the same ref reads in each that does.
    expect(await history.icons(personal.id, ownerId, [iconRef])).toEqual({
      icons: [{ iconRef, favicon }],
    });
    expect(await history.icons(work.id, ownerId, [iconRef])).toEqual({
      icons: [{ iconRef, favicon }],
    });
    // Once one profile forgets the site, the other still keeps its icon.
    await history.clear({ ownerId, profileId: personal.id, idempotencyKey: randomUUID() });
    expect(await history.icons(personal.id, ownerId, [iconRef])).toEqual({ icons: [] });
    expect(await history.icons(work.id, ownerId, [iconRef])).toEqual({
      icons: [{ iconRef, favicon }],
    });
    expect((await history.list({ ownerId })).entries.map(({ profileId }) => profileId)).toEqual([
      work.id,
      work.id,
    ]);
    await history.clear({ ownerId, profileId: work.id, idempotencyKey: randomUUID() });
    expect(await history.list({ ownerId })).toEqual({ entries: [], icons: [] });
  },
);
