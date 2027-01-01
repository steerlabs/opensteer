import { randomUUID } from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  CloudComputerReleaseFeedResponseSchema,
  cloudComputerReleaseFeedPath,
  cloudWords,
} from "@opensteer/control-plane-protocol";
import { cloudComputerHealthPath, reportTime } from "@opensteer/protocol/problems";
import { expect, it } from "vitest";
import { insertMacDeployment } from "../main-computer/main-computer.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import {
  findHomeRelease,
  newerVersion,
  noteConfiguredRelease,
  type RestoreRead,
} from "./home-releases.js";
import { runCloudComputerOperator } from "./operator.js";

it("compares versions as numbers", () => {
  expect(newerVersion("0.2.100", "0.2.99")).toBe(true);
  expect(newerVersion("0.3.0", "0.2.999")).toBe(true);
  expect(newerVersion("0.2.99", "0.2.100")).toBe(false);
  expect(newerVersion("1.2.3", "1.2.3")).toBe(false);
});

integration("the release a Cloud Computer is given", () => {
  const f = cloudComputerFixture();
  const { cloud, config, database } = f;
  const read = {
    database: "0002_read",
    postgres: `postgres:18-alpine@sha256:${"e".repeat(64)}`,
  } satisfies RestoreRead;
  Object.assign(config, { restoreRead: read });
  const operator = (...args: string[]) => runCloudComputerOperator(cloud, args);
  const name = async (version: string, restore: RestoreRead | null = read) => {
    const digest = version.replaceAll(".", "").padEnd(64, "b");
    const images = Object.fromEntries(
      Object.keys(config.release.images).map((image) => [
        image,
        `example.test/${image}@sha256:${digest}`,
      ]),
    );
    const release = { ...config.release, version, installerSha256: digest, images };
    const row = {
      release: JSON.stringify(restore ? { ...release, restore } : release),
      sourceSha: "c".repeat(40),
      state: "named" as const,
      why: null,
      lookedAt: f.now,
      namedAt: f.now,
    };
    await database
      .insertInto("homeReleases")
      .values({ version, ...row })
      .execute();
    return release;
  };
  const given = async () => ((await operator("home-releases")) as { given: string | null }).given;

  it("is the newest one named, never older than the settings', and falls back on a hold", async () => {
    expect(await given()).toBe("1.2.3");
    await name("1.2.2");
    expect(await given()).toBe("1.2.3");
    await name("1.2.9");
    await name("1.2.10");
    expect(await given()).toBe("1.2.10");

    await expect(operator("home-release-hold", "1.2.10")).rejects.toThrow("Usage");
    expect(await operator("home-release-hold", "1.2.10", "tasks", "stop")).toMatchObject({
      given: "1.2.9",
      releases: [{ version: "1.2.10", state: "held", why: "tasks stop" }, {}, {}],
    });
    // Also one this Account has not seen yet.
    await operator("home-release-hold", "1.2.11", "reported by a person");
    expect(await given()).toBe("1.2.9");
    // The end of a hold names nothing by itself: the release is looked at anew.
    await operator("home-release-unhold", "1.2.10");
    expect(await given()).toBe("1.2.9");
    await expect(operator("home-release-unhold", "1.2.9")).rejects.toThrow("Nobody holds");
    await expect(operator("home-release-hold", "latest", "why")).rejects.toThrow("x.y.z");
  });

  /** A Cloud Computer whose Home runs, and what it signs in with. */
  const sold = async () => {
    f.app.log.level = "warn";
    const { id } = await f.buy();
    const made = (await f.getDesired(id))!;
    const { clientId, clientSecret } = (await f.bootable(made)).managedHome!.oidc;
    expect((await f.complete(made)).statusCode).toBe(200);
    const secret = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const post = (payload: object, authorization = `Basic ${secret}`) =>
      f.http({
        method: "POST",
        url: cloudComputerHealthPath(id),
        headers: { authorization },
        payload,
      });
    const feed = (tag?: string) =>
      f.http({
        method: "GET",
        url: cloudComputerReleaseFeedPath(id),
        headers: { authorization: `Basic ${secret}`, ...(tag && { "if-none-match": tag }) },
      });
    return { id, post, feed, release: made.release };
  };
  const said = (event: string) => f.logs.filter((line) => line.includes(event));

  it("keeps conditional polls separate while a pinned update is in progress", async () => {
    const practice = await sold();
    const before = config.release;
    const next = { ...before, version: "1.2.4", installerSha256: "9".repeat(64) };
    const firstRelease = { computerIds: [practice.id], release: next, restore: read };
    const oldTag = (await practice.feed()).headers.etag!;
    try {
      Object.assign(config, { restoreRead: undefined, firstRelease });
      await noteConfiguredRelease(database, before, f.now);
      await noteConfiguredRelease(database, next, f.now);
      const other = await sold();
      expect(other.release.version).toBe(before.version);
      expect((await other.feed(oldTag)).statusCode).toBe(304);
      const update = await practice.feed(oldTag);
      expect(update.statusCode).toBe(200);
      expect(update.json()).toMatchObject({ release: { version: next.version } });
      const newTag = update.headers.etag!;
      expect((await practice.feed(newTag)).statusCode).toBe(304);
      expect((await other.feed(oldTag)).statusCode).toBe(304);
      expect((await other.feed()).json()).toMatchObject({ release: { version: before.version } });
      expect((await practice.feed()).body).toBe(update.body);

      // One failure is visible to the operator. The second Home still has no pending update.
      const lastUpdate = {
        result: "rolled-back",
        at: reportTime(f.now),
        fromVersion: before.version,
        toVersion: next.version,
      };
      expect((await practice.post({ lastUpdate, updateFailure: "release" })).statusCode).toBe(204);
      expect(await operator("home-releases")).toMatchObject({
        configured: before.version,
        given: before.version,
        first: { computerIds: [practice.id], configured: next.version, given: next.version },
        releases: [{ version: next.version, wentBack: practice.id }, { version: before.version }],
      });
      await operator("home-release-hold", next.version, "investigating");
      expect((await practice.feed()).json()).toMatchObject({
        release: { version: before.version },
      });
      expect((await other.feed(oldTag)).statusCode).toBe(304);
      await operator("home-release-unhold", next.version);
      expect((await practice.feed()).body).toBe(update.body);

      // After the practice Home succeeds the operator promotes the identical build.
      Object.assign(config, { release: next, firstRelease: undefined });
      f.now = new Date(+f.now + 60_000);
      expect((await practice.feed(newTag)).statusCode).toBe(304);
      expect((await other.feed(oldTag)).json()).toMatchObject({
        release: { version: next.version },
      });
    } finally {
      Object.assign(config, { release: before, restoreRead: read, firstRelease: undefined });
    }
  });

  it("sounds each alarm once with no fallback and counts two different named Homes", async () => {
    const [first, second] = [await sold(), await sold()];
    const away = `cc_${randomUUID()}`;
    await noteConfiguredRelease(database, config.release, f.now);
    const failure = {
      lastUpdate: {
        result: "rolled-back",
        at: reportTime(f.now),
        fromVersion: "1.2.2",
        toVersion: config.release.version,
      },
      updateFailure: "release",
    };
    const choose = (...ids: string[]) => Object.assign(config, { releaseHolders: ids });
    try {
      choose(first.id);
      for (const home of [first, second, first, second]) {
        expect((await home.post(failure)).statusCode).toBe(204);
        expect(await given()).toBe(config.release.version);
      }
      expect(said("account.cloud_computer.unhealthy")).toHaveLength(2);
      choose(first.id, away);
      await first.post(failure);
      choose(second.id, away);
      await second.post(failure);
      await second.post(failure);
      expect(await given()).toBe(config.release.version);
      choose(first.id, second.id);
      await first.post(failure);
      expect(await given()).toBeNull();
      expect(said("account.cloud_computer.unhealthy")).toHaveLength(2);
      expect(said("account.home_release.refused")).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(config, "releaseHolders");
    }
  });

  it("sounds one alarm per Home, build and cause across checks and Host reports", async () => {
    const { post } = await sold();
    const alarms = () => said("account.cloud_computer.unhealthy");
    const update = (result: string, toVersion = "1.2.9") => ({
      result,
      at: reportTime(f.now),
      fromVersion: "1.2.3",
      toVersion,
    });
    const tell = async (payload: object) => expect((await post(payload)).statusCode).toBe(204);
    const failed = (result: string, updateFailure: string, version?: string) =>
      tell({ lastUpdate: update(result, version), updateFailure });
    await name("1.2.9");
    Object.assign(config, { releaseHolders: [] });
    try {
      await Promise.all([failed("failed", "local"), failed("failed", "local")]);
      minutes(3);
      await failed("failed", "local");
      await failed("not-retried", "local");
      expect(alarms()).toHaveLength(1);
      expect(alarms()[0]).toContain("local");
      const lastUpdate = update("not-retried");
      const seen = { firstSeenAt: lastUpdate.at, lastSeenAt: lastUpdate.at, count: 1 };
      const echo = {
        code: "update.failed",
        ...seen,
        fields: { updateTarget: "home", updateResult: lastUpdate.result },
      };
      const health = { schema: 1, home: "cloud-computer", version: "1.2.3", lastUpdate };
      await tell({ ...health, problems: [echo] });
      expect(alarms()).toHaveLength(1);
      await tell({ ...health, problems: [echo, { code: "backup.overdue", ...seen, fields: {} }] });
      expect(JSON.parse(alarms()[1]!).codes).toEqual(["backup.overdue"]);
      await failed("rolled-back", "release");
      await failed("not-retried", "release");
      expect(alarms()).toHaveLength(3);
      await name("1.2.10");
      await failed("not-retried", "release", "1.2.10");
      await failed("not-retried", "release", "1.2.10");
      expect(alarms()).toHaveLength(4);
      await operator("home-release-hold", "1.2.10", "replace the build");
      await operator("home-release-unhold", "1.2.10");
      minutes(3);
      await name("1.2.10");
      const fresh = { ...health, lastUpdate: update("not-retried", "1.2.10"), problems: [echo] };
      await tell(fresh);
      await tell(fresh);
      await failed("not-retried", "release", "1.2.10");
      expect(alarms()).toHaveLength(5);
    } finally {
      Reflect.deleteProperty(config, "releaseHolders");
    }
  });

  it.each(["rolled-back", "failed", "not-retried"])(
    "holds the offered release once when two Homes fail to update to it at the same time (%s)",
    async (result) => {
      const [first, second] = [await sold(), await sold()];
      const failed = (toVersion: string, at = reportTime(f.now)) => ({
        lastUpdate: { result, at, fromVersion: "1.2.3", toVersion },
        updateFailure: "release",
      });
      await name("1.2.8");
      await name("1.2.9");
      const old = reportTime(f.now.getTime() - 120_000);
      for (const { post } of [first, second]) {
        expect((await post(failed("1.2.9"), "Basic wrong")).statusCode).not.toBe(204);
        expect((await post(failed("1.2.8"))).statusCode).toBe(204);
        expect((await post(failed("1.2.9", old))).statusCode).toBe(204);
      }
      expect(said("update.failed")).toEqual([]);
      await Promise.all([first, second, first, second].map(({ post }) => post(failed("1.2.9"))));
      expect(await given()).toBe("1.2.8");
      expect(said("account.cloud_computer.unhealthy")).toHaveLength(1);
      expect(said("account.home_release.refused")).toHaveLength(1);
      expect(await operator("home-releases")).toMatchObject({
        releases: [
          { state: "held", why: expect.stringContaining("A second Home failed") },
          { state: "named" },
        ],
      });
    },
  );

  it("counts a failure without a working Host, and without replacing its last report", async () => {
    const [{ post }, second] = [await sold(), await sold()];
    const health = {
      schema: 1,
      home: "cloud-computer",
      version: "1.2.3",
      disk: "70-85",
      problems: [],
    };
    expect((await post(health)).statusCode).toBe(204);
    await name("1.2.10");
    const update = { fromVersion: "1.2.3", toVersion: "1.2.10", at: reportTime(f.now) };
    expect((await post({ lastUpdate: { ...update, result: "updated" } })).statusCode).toBe(400);
    expect(
      (await post({ lastUpdate: { ...update, result: "failed", note: "private" } })).statusCode,
    ).toBe(400);
    expect(await given()).toBe("1.2.10");
    const failed = { lastUpdate: { ...update, result: "failed" }, updateFailure: "release" };
    expect((await post({ ...failed, updateFailure: "anything else" })).statusCode).toBe(400);
    expect((await post({ ...health, updateFailure: "release" })).statusCode).toBe(400);
    expect((await post(failed)).statusCode).toBe(204);
    expect(await given()).toBe("1.2.10");
    expect((await second.post(failed)).statusCode).toBe(204);
    expect(await given()).toBe("1.2.3");
    expect(await database.selectFrom("cloudComputerHealth").select("report").execute()).toEqual([
      { report: health },
    ]);
    // A later operator decision wins over replay of an earlier attempt.
    f.now = new Date(f.now.getTime() + 120_000);
    await operator("home-release-unhold", "1.2.10");
    await name("1.2.10");
    for (const home of [{ post }, second]) expect((await home.post(failed)).statusCode).toBe(204);
    expect(await given()).toBe("1.2.10");
  });

  it.each([
    ["failed", "unconfirmed", true],
    // The old script says no more than that.
    ["failed", undefined, true],
    // Its images did not fit, so nothing was stopped.
    ["failed", "release", false],
    ["rolled-back", "unconfirmed", false],
  ])("says when a Home may still be down (%s, %s)", async (result, updateFailure, down) => {
    const { post } = await sold();
    await name("1.2.9");
    const at = reportTime(f.now);
    await post({
      lastUpdate: { result, at, fromVersion: "1.2.3", toVersion: "1.2.9" },
      ...(updateFailure ? { updateFailure } : {}),
    });
    const [told, ...more] = said("account.cloud_computer.unhealthy");
    expect(told?.includes("may still be down")).toBe(down);
    expect(more).toEqual([]);
  });

  it("tells the operator of a Home that cannot try its release for a day, and never counts it", async () => {
    const [{ id, post }, second] = [await sold(), await sold()];
    await name("1.2.8");
    await name("1.2.9");
    const since = f.now;
    const wait = (trialWait = "memory", toVersion = "1.2.9", at = since) => ({
      lastUpdate: { result: "waiting", at: reportTime(at), fromVersion: "1.2.3", toVersion },
      trialWait,
    });
    const told = async (home: Pick<typeof second, "id" | "post">, payload: object) => {
      f.logs.length = 0;
      expect((await home.post(payload)).statusCode).toBe(204);
      expect(said("account.home_release")).toEqual([]);
      return said("account.cloud_computer.unhealthy");
    };
    minutes(23 * 60 + 58);
    expect(await told({ id, post }, wait())).toEqual([]);
    minutes(2);
    const [line, ...more] = await told({ id, post }, wait());
    expect(more).toEqual([]);
    expect(line).toContain(id);
    expect(line).toContain("update.failed");
    expect(line).toContain(
      "to try an update, now 1.2.9, on a copy of its database: it has too little free memory",
    );
    for (const reason of ["disk", "timeout"])
      expect(await told(second, wait(reason))).toHaveLength(1);
    // One that is no longer given out, and one whose clock runs ahead.
    expect(await told(second, wait("disk", "1.2.8"))).toEqual([]);
    expect(await told(second, wait("disk", "1.2.9", new Date(+f.now + 60_000)))).toEqual([]);

    const { lastUpdate } = wait();
    for (const mixed of [
      { lastUpdate },
      { ...wait(), updateFailure: "release" },
      { ...wait(), trialWait: "anything else" },
      { ...wait(), lastUpdate: { ...lastUpdate, result: "failed" } },
    ])
      expect((await post(mixed)).statusCode).toBe(400);

    // Two Homes that wait hold nothing, and count for nothing when one fails later.
    expect(await given()).toBe("1.2.9");
    expect(await operator("home-releases")).toMatchObject({
      releases: [{ version: "1.2.9", state: "named", wentBack: null }, {}],
    });
  });

  it.each([
    ["waiting", 24 * 60],
    ["not-retried", 0],
    ["rolled-back", 0],
  ])(
    "hears of a %s update in a Host's own report after %i minutes",
    async (updateResult, after) => {
      const { post } = await sold();
      const at = reportTime(f.now);
      const seen = { count: 1, firstSeenAt: at, lastSeenAt: at };
      const update = {
        code: "update.failed",
        ...seen,
        fields: { updateTarget: "home", updateResult },
      };
      const backup = { code: "backup.overdue", ...seen, fields: {} };
      const heard = async (...problems: object[]) => {
        f.logs.length = 0;
        const health = { schema: 1, home: "cloud-computer", version: "1.2.3", problems };
        expect((await post(health)).statusCode).toBe(204);
        return said("account.cloud_computer.unhealthy").map((line) => JSON.parse(line).codes);
      };
      if (after) {
        minutes(after - 2);
        expect(await heard(update)).toEqual([]);
        // Whatever else is wrong with the Home is heard at once.
        expect(await heard(update, backup)).toEqual([["backup.overdue"]]);
        minutes(2);
      }
      expect(await heard(update)).toEqual([["update.failed"]]);
    },
  );

  /** A running Home that reports a failed update, and whether our operator hears of a hold. */
  const reporter = async () => {
    const { id, post } = await sold();
    const report = async (
      fromVersion: string,
      at: Date,
      toVersion = "1.2.3",
      updateFailure: string | null = "release",
    ) => {
      const answer = await post({
        lastUpdate: { result: "rolled-back", at: reportTime(at), fromVersion, toVersion },
        ...(updateFailure ? { updateFailure } : {}),
      });
      expect(answer.statusCode).toBe(204);
      const held = said("account.home_release.refused");
      f.logs.length = 0;
      return held;
    };
    return Object.assign(report, { id });
  };
  /** Two such Homes that fail with the same release, one after the other. */
  const reporters = async () => {
    const homes = [await reporter(), await reporter()];
    return async (fromVersion: string, at: Date) => {
      const held = [];
      for (const home of homes) held.push(...(await home(fromVersion, at)));
      return held;
    };
  };
  const minutes = (count: number) => (f.now = new Date(+f.now + count * 60_000));

  it("holds the one in the settings as well when two Homes fail with it, until an operator says otherwise", async () => {
    const failed = await reporters();
    const before = f.now;
    minutes(5);
    await noteConfiguredRelease(database, config.release, f.now);
    expect(await operator("home-releases")).toMatchObject({
      given: "1.2.3",
      releases: [{ version: "1.2.3", state: "in-settings" }],
    });
    // From before it was given out.
    expect(await failed("1.2.2", before)).toEqual([]);
    expect(await given()).toBe("1.2.3");

    const failure = minutes(5);
    const [told, ...more] = await failed("1.2.2", failure);
    expect(told).toContain("the one named in the settings, is held. There is no other one");
    expect(more).toEqual([]);
    expect(await given()).toBeNull();
    expect(await failed("1.2.2", failure)).toEqual([]);
    // The Account starts again with the same settings.
    await noteConfiguredRelease(database, config.release, f.now);
    expect(await given()).toBeNull();

    // An operator gives it out again. The Homes go on reporting what they reported.
    minutes(5);
    await operator("home-release-unhold", "1.2.3");
    expect(await failed("1.2.2", failure)).toEqual([]);
    expect(await given()).toBe("1.2.3");
    await name("1.2.2");
    minutes(5);
    expect((await failed("1.2.2", f.now))[0]).toContain(
      "is held. Homes are given 1.2.2 meanwhile.",
    );
    // And one held before anybody saw it stays held once the settings name it.
    await operator("home-release-hold", "1.2.4", "reported by a person");
    await noteConfiguredRelease(database, { ...config.release, version: "1.2.4" }, f.now);
    expect(await operator("home-releases")).toMatchObject({
      releases: [{ version: "1.2.4", state: "held", why: "reported by a person" }, {}, {}],
    });
  });

  // A Home from before it could say why says nothing. What any of them says is only its word.
  it.each([
    ["release", "unconfirmed"],
    ["unconfirmed", null],
    [null, "release"],
    ["release", "release"],
  ])(
    "never holds one for a single Home, but for two different ones (%s, %s)",
    async (...reasons) => {
      const [first, second] = [await reporter(), await reporter()];
      const wentBack = (home: typeof first, at: Date, version = "1.2.9") =>
        home("1.2.2", at, version, reasons[home === first ? 0 : 1]);
      await noteConfiguredRelease(database, config.release, f.now);
      await name("1.2.9");
      const failure = minutes(5);
      for (const home of [first, second])
        expect(await home("1.2.2", failure, "1.2.9", "local")).toEqual([]);
      for (let time = 0; time < 2; time++) expect(await wentBack(first, failure)).toEqual([]);
      expect(await given()).toBe("1.2.9");
      expect(await operator("home-releases")).toMatchObject({
        releases: [{ state: "named", wentBack: first.id }, { wentBack: null }],
      });

      const [told, ...more] = await wentBack(second, failure);
      expect(told).toContain("A second Home failed to update from 1.2.2 to 1.2.9");
      expect(told).toContain(second.id);
      expect(more).toEqual([]);
      // The third Home is never given it.
      expect(await given()).toBe("1.2.3");

      // Given out anew, it starts without a vote, and what both said before does not count.
      minutes(5);
      await operator("home-release-unhold", "1.2.9");
      await name("1.2.9");
      for (const home of [first, second]) expect(await wentBack(home, failure)).toEqual([]);
      expect(await wentBack(second, f.now)).toEqual([]);
      expect(await given()).toBe("1.2.9");

      // The same for the one in the settings.
      await operator("home-release-hold", "1.2.9", "seen by a person");
      expect(await wentBack(first, f.now, "1.2.3")).toEqual([]);
      expect(await given()).toBe("1.2.3");
      expect(await wentBack(second, f.now, "1.2.3")).toHaveLength(1);
      expect(await given()).toBeNull();
    },
  );

  it("tells two builds of the same number apart", async () => {
    const failed = await reporters();
    const first = config.release;
    await noteConfiguredRelease(database, first, f.now);
    const failure = minutes(5);
    // The Home ran an earlier build of 1.2.3.
    expect((await failed("1.2.3", failure))[0]).toContain("to another build of 1.2.3");
    expect(await given()).toBeNull();
    try {
      for (const next of [
        { ...first, installerSha256: "9".repeat(64) },
        {
          ...first,
          images: { ...first.images, host: `example.test/host@sha256:${"9".repeat(64)}` },
        },
      ]) {
        minutes(5);
        Object.assign(config, { release: next });
        await noteConfiguredRelease(database, next, f.now);
        expect(await given()).toBe("1.2.3");
        // What it says of the build before does not count against this one.
        expect(await failed("1.2.3", failure)).toEqual([]);
        expect(await given()).toBe("1.2.3");
        minutes(5);
        expect(await failed("1.2.3", f.now)).toHaveLength(1);
        expect(await given()).toBeNull();
      }
    } finally {
      Object.assign(config, { release: first });
    }
  });

  it("is one the restore still reads, by the settings of whoever chooses", async () => {
    const chosen = async (restoreRead: RestoreRead) =>
      (await findHomeRelease(database, { release: config.release, restoreRead }))?.version;
    const newer = `postgres:18.1-alpine@sha256:${"f".repeat(64)}`;
    await name("1.2.8", { ...read, database: "0001_before" });
    await name("1.2.9");
    await name("1.2.10", { ...read, postgres: newer });
    await name("1.2.11", { ...read, database: "0003_not_read_yet" });
    // Saved without what it needs: nothing says that it could be brought back.
    await name("1.2.12", null);

    expect(await chosen(read)).toBe("1.2.9");
    // The settings change, or another copy of the Account still runs with others.
    expect(await chosen({ ...read, database: "0003_not_read_yet" })).toBe("1.2.11");
    expect(await chosen({ ...read, database: "0003_another_step" })).toBe("1.2.9");
    expect(await chosen({ ...read, postgres: newer })).toBe("1.2.10");
    expect(await chosen({ ...read, database: "0001_before" })).toBe("1.2.8");
    // None of them fits: the settings' own.
    expect(await chosen({ ...read, database: "0000_first" })).toBe("1.2.3");
    // Passed over, never thrown away.
    expect(await database.selectFrom("homeReleases").select("state").distinct().execute()).toEqual([
      { state: "named" },
    ]);
    expect(await chosen(read)).toBe("1.2.9");
    // What is given out says nothing of the restore.
    const { id } = await f.buy();
    expect((await f.getDesired(id))!.release).not.toHaveProperty("restore");
  });

  it("is none, and a Home is told nothing, while the only one there is is held", async () => {
    const { id } = await f.buy();
    const made = (await f.getDesired(id))!;
    const booted = await f.bootable(made);
    expect((await f.complete(made)).statusCode).toBe(200);
    const { clientId, clientSecret } = booted.managedHome!.oidc;
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    const feed = () =>
      f.http({ method: "GET", url: cloudComputerReleaseFeedPath(id), headers: { authorization } });
    expect((await feed()).statusCode).toBe(200);
    expect(await operator("home-release-hold", "1.2.3", "tasks stop")).toMatchObject({
      given: null,
    });
    expect((await feed()).statusCode).toBe(503);
    await operator("home-release-unhold", "1.2.3");
    expect((await feed()).statusCode).toBe(200);
  });

  it("keeps a release held after payment out of the first boot", async () => {
    await name("1.2.10");
    const { id } = await f.buy();
    expect(await operator("home-release-hold", "1.2.10", "tasks stop")).toMatchObject({
      given: "1.2.3",
    });
    const made = (await f.getDesired(id))!;
    const booted = await f.bootable(made);
    expect([made.release.version, booted.release.version]).toEqual(["1.2.3", "1.2.3"]);
  });

  it("waits before giving out an installer if every release is held, then boots", async () => {
    const { id } = await f.buy();
    await operator("home-release-hold", "1.2.3", "tasks stop");
    expect(await f.getDesired(id)).toBeUndefined();
    await name("1.2.4");
    const made = (await f.getDesired(id))!;
    expect(made.release.version).toBe("1.2.4");
    expect((await f.bootable(made)).release.version).toBe("1.2.4");
  });

  it("replaces a held installer before the VM is requested and fences the old request", async () => {
    await name("1.2.10");
    const { id } = await f.buy();
    const sent = (await f.getDesired(id))!;
    await operator("home-release-hold", "1.2.10", "tasks stop");
    const next = (await f.getDesired(id))!;
    expect(next.generation).toBe(sent.generation);
    expect(next.revision).toBeGreaterThan(sent.revision);
    expect(next.bootstrapToken).not.toBe(sent.bootstrapToken);
    expect(await cloud.check(id, { operation: "create", revision: sent.revision })).toBe(false);
    expect((await f.bootable(next)).release.version).toBe("1.2.3");
  });

  it("changes generation if the request to make the VM has left but no answer came", async () => {
    await name("1.2.10");
    const { id } = await f.buy();
    const sent = (await f.getDesired(id))!;
    const token = randomUUID();
    expect(
      await cloud.check(id, {
        operation: "begin-provider-write",
        revision: sent.revision,
        write: { kind: "create", generation: sent.generation, token },
      }),
    ).toBe(true);
    await operator("home-release-hold", "1.2.10", "tasks stop");
    const [next, repeated] = await Promise.all([f.getDesired(id), f.getDesired(id)]);
    expect(next!.generation).toBe(sent.generation + 1);
    expect(repeated).toEqual(next);
    expect(await cloud.check(id, { operation: "finish-provider-write", token })).toBe(true);
    expect((await f.bootable(next!)).release.version).toBe("1.2.3");
  });

  it("replaces a held first boot by itself, even twice in succession", async () => {
    await name("1.2.9");
    await name("1.2.10");
    const { id } = await f.buy();
    let sent = (await f.getDesired(id))!;
    for (const version of ["1.2.10", "1.2.9"]) {
      expect(sent.release.version).toBe(version);
      expect(
        (await f.report(sent, { phase: "provisioning", observedIdentity: null })).json(),
      ).toEqual({ recorded: true });
      await operator("home-release-hold", version, "tasks stop");
      // Exercise both orders of discovery, by the installer and by the provisioner.
      if (version === "1.2.10") expect((await f.boot(sent)).statusCode).toBe(409);
      const next = (await f.getDesired(id))!;
      expect(next.generation).toBe(sent.generation + 1);
      expect(next.previousProviderServerId).toBe(7);
      expect((await f.boot(sent)).statusCode).toBe(401);
      sent = next;
    }
    expect((await f.bootable(sent)).release.version).toBe("1.2.3");
  });

  it.each([true, false])(
    "waits out a hold longer than the first boot token (new release %s)",
    async (newRelease) => {
      const { id } = await f.buy();
      const sent = (await f.getDesired(id))!;
      await f.report(sent, { phase: "provisioning", observedIdentity: null });
      await operator("home-release-hold", sent.release.version, "tasks stop");
      expect((await f.boot(sent)).statusCode).toBe(503);
      f.now = new Date(+f.now + 21 * 60_000);
      expect(await cloud.lease(f.lease, true)).toBe(true);
      expect((await f.boot(sent)).statusCode).toBe(401);
      expect(await Promise.all([f.getDesired(id), f.getDesired(id)])).toEqual([
        undefined,
        undefined,
      ]);
      if (newRelease) await name("1.2.4");
      else await operator("home-release-unhold", sent.release.version);
      const next = (await f.getDesired(id))!;
      expect(next.generation).toBe(sent.generation + 1);
      expect((await f.bootable(next)).release.version).toBe(
        newRelease ? "1.2.4" : sent.release.version,
      );
    },
  );

  it("remembers a hold seen only by the installer while the provisioner was offline", async () => {
    const { id } = await f.buy();
    const sent = (await f.getDesired(id))!;
    await f.report(sent, { phase: "provisioning", observedIdentity: null });
    await operator("home-release-hold", sent.release.version, "tasks stop");
    expect((await f.boot(sent)).statusCode).toBe(503);
    f.now = new Date(+f.now + 21 * 60_000);
    await operator("home-release-unhold", sent.release.version);
    expect(await cloud.lease(f.lease, true)).toBe(true);
    const next = (await f.getDesired(id))!;
    expect(next.generation).toBe(sent.generation + 1);
    expect((await f.bootable(next)).release.version).toBe(sent.release.version);
  });

  it("repeats the boot answer if a hold comes after the images have already gone out", async () => {
    const { id } = await f.buy();
    const made = (await f.getDesired(id))!;
    const booted = await f.bootable(made);
    await operator("home-release-hold", "1.2.3", "tasks stop");
    expect((await f.boot(made)).json()).toEqual(booted);
  });

  it("reaches a new computer, and a running Home through its feed", async () => {
    await name("1.2.10");
    const { id } = await f.buy();
    const made = (await f.getDesired(id))!;
    expect(made.release.version).toBe("1.2.10");
    const booted = await f.bootable(made);
    expect((await f.complete(made)).statusCode).toBe(200);
    const { clientId, clientSecret } = booted.managedHome!.oidc;
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    const next = await name("1.3.0");
    const answer = await f.http({
      method: "GET",
      url: cloudComputerReleaseFeedPath(id),
      headers: { authorization },
    });
    expect(CloudComputerReleaseFeedResponseSchema.parse(answer.json())).toMatchObject({
      release: { version: "1.3.0", images: next.images },
      recipe: { url: next.installerUrl, sha256: next.installerSha256 },
    });
    // Rebuilt, it starts on what is given out then.
    await operator("reissue-bootstrap", id);
    expect((await f.getDesired(id))!.release.version).toBe("1.3.0");
  });
});

integration("what a person has or pays for while every release is held", () => {
  const f = cloudComputerFixture({ snapshotCapacity: 20 });
  const { cloud } = f;
  const operator = (...args: string[]) => runCloudComputerOperator(cloud, args);
  const hold = () => operator("home-release-hold", "1.2.3", "tasks stop");
  const start = (account: Awaited<ReturnType<typeof f.createAccount>>, requestId: string) =>
    f.requestAs(account, "POST", accountCloudComputerCheckoutPath, { requestId });
  const settle = () => operator("billing-reconcile");

  it("pages past waiting computers and names only a computer on the page as its cursor", async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await f.buy()).id);
    ids.sort();
    // An entire page waits, then a page ends with another one that waits.
    await cloud.mutate(ids[2]!, "suspend");
    await cloud.mutate(ids[4]!, "suspend");
    await hold();
    const first = await cloud.desired(undefined, 2);
    expect(first.computers.map(({ id }) => id)).toEqual([ids[2]]);
    expect(first.next).toBe(ids[2]);
    const last = await cloud.desired(first.next, 2);
    expect(last.computers.map(({ id }) => id)).toEqual([ids[4]]);
    expect(last.next).toBeUndefined();
  });

  it("is a computer as soon as there is a release again, and nobody else is asked to pay", async () => {
    const account = await f.createAccount();
    const order = f.purchase(account.id);
    expect((await start(account, order.requestId)).statusCode).toBe(200);
    await hold();
    const paid = await f.webhook("checkout.session.completed", order.session);
    expect(paid.statusCode).toBe(200);
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(await cloud.listForAccount(account.id)).toEqual([]);
    expect(await operator("checkout-list")).toMatchObject({
      paidAttempts: [{ accountId: account.id, paidAt: expect.any(Date) }],
      deferredEvents: [{ stripeSessionId: order.session.id }],
    });
    const other = await start(await f.createAccount(), randomUUID());
    expect(other.json()).toMatchObject({ error: { reason: "cloud-computer-no-capacity" } });

    await operator("home-release-unhold", "1.2.3");
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(await cloud.listForAccount(account.id)).toHaveLength(1);
    expect(f.stripe.refundCheckout).not.toHaveBeenCalled();
  });

  it("is theirs again when they pay again for a computer that needs no release", async () => {
    const { account, id, order } = await f.buy();
    const made = (await f.getDesired(id))!;
    await f.report(made, { phase: "provisioning", observedIdentity: null });
    expect((await f.boot(made)).statusCode).toBe(200);
    expect((await f.complete(made)).statusCode).toBe(200);
    f.subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(await cloud.show(id)).toMatchObject({ status: "suspended" });
    await hold();
    expect((await f.buy(account)).id).toBe(id);
    expect((await f.getDesired(id))!.state).toBe("active");
  });

  it("is theirs again when it is given again", async () => {
    const account = await f.createAccount();
    const { id } = (await operator("give", account.id)) as { id: string };
    await hold();
    await operator("take-back", id);
    expect(await operator("give", account.id)).toEqual({ id, given: true });
    await expect(operator("give", (await f.createAccount()).id)).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  const minutes = async (count: number) => {
    f.now = new Date(+f.now + count * 60_000);
    expect(await cloud.lease(f.lease, true)).toBe(true);
  };
  const orderOf = (requestId: string) =>
    f.database
      .selectFrom("cloudComputerCheckouts")
      .select("status")
      .where("requestId", "=", requestId)
      .executeTakeFirstOrThrow();

  it("is paid back once a computer that never started has had none for as long as an order may wait", async () => {
    const { account, id, order } = await f.buy();
    await hold();
    expect(await f.getDesired(id)).toBeUndefined();
    await minutes(14);
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(await cloud.show(id)).toMatchObject({ status: "preparing" });
    expect(await orderOf(order.requestId)).toEqual({ status: "completed" });

    await minutes(1);
    f.stripe.refundCheckout.mockResolvedValueOnce(false);
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(f.stripe.cancel).toHaveBeenCalledWith(order.subscription);
    expect(f.stripe.refundCheckout).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: order.session.id,
        customer: order.customer,
        subscription: order.subscription,
      }),
    );
    // Stripe has not finished. The order says so until it has, and nothing starts meanwhile.
    expect(await operator("checkout-list")).toMatchObject({
      paidAttempts: [{ accountId: account.id }],
      deferredEvents: [{ stripeSessionId: order.session.id }],
    });
    await operator("home-release-unhold", "1.2.3");
    expect((await f.getDesired(id))!).toMatchObject({ state: "deleted" });
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(await orderOf(order.requestId)).toEqual({ status: "refunded" });
    expect(await operator("checkout-list")).toEqual({ paidAttempts: [], deferredEvents: [] });
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(f.stripe.refundCheckout).toHaveBeenCalledTimes(2);
  });

  it("takes back no computer that ran, was given, or is to take over an Opensteer", async () => {
    const booted = async () => {
      const { id } = await f.buy();
      const made = (await f.getDesired(id))!;
      await f.report(made, { phase: "provisioning", observedIdentity: null });
      expect((await f.boot(made)).statusCode).toBe(200);
      expect((await f.complete(made)).statusCode).toBe(200);
      return id;
    };
    await booted();
    const rebuilt = await booted();
    await operator("reissue-bootstrap", rebuilt);
    const mover = await f.createAccount();
    await insertMacDeployment(f.database, mover.id);
    const moving = await f.buy(mover);
    const { id: gift } = (await operator("give", (await f.createAccount()).id)) as { id: string };
    const ready = await f.buy();
    await f.getDesired(ready.id);

    await hold();
    await f.getDesired(moving.id);
    await minutes(30);
    // Its turn comes just as there is a release again.
    await f.database.deleteFrom("homeReleases").execute();
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect((await f.getDesired(ready.id))!.bootstrapToken).toBeDefined();
    expect(await cloud.show(ready.id)).toMatchObject({ status: "preparing" });
    await cloud.mutate(ready.id, "suspend");

    await hold();
    await f.getDesired(moving.id);
    await minutes(15);
    expect(await settle()).toEqual({ ran: true, errors: [] });
    expect(
      await f.database
        .selectFrom("cloudComputers")
        .select("id")
        .where("deletionRequestedAt", "is not", null)
        .execute(),
    ).toEqual([]);
    expect(f.stripe.refundCheckout).not.toHaveBeenCalled();
    // Nobody ends a move for its owner. They read that it does not go on, and we are paged.
    for (const id of [moving.id, gift, rebuilt])
      expect(await cloud.show(id as typeof moving.id)).toMatchObject({
        status: "needs_attention",
        reason: cloudWords("cloud.setup.timeout"),
      });
    await operator("home-release-unhold", "1.2.3");
    expect((await f.getDesired(moving.id))!.bootstrapToken).toBeDefined();
    expect(await cloud.show(moving.id)).toMatchObject({ status: "preparing" });
  });

  it("starts a computer's time to get ready with the release it waited for", async () => {
    const { id } = await f.buy();
    await hold();
    expect(await f.getDesired(id)).toBeUndefined();
    await minutes(12);
    await operator("home-release-unhold", "1.2.3");
    expect((await f.getDesired(id))!.readinessStartedAt).toBe(f.now.toISOString());
  });
});
