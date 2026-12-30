import { beforeEach, expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { followHomeReleases } from "./home-release-follower.js";
import {
  currentHomeRelease,
  endHomeReleaseHold,
  holdHomeRelease,
  listHomeReleases,
  noteConfiguredRelease,
  releasedRunner,
} from "./home-releases.js";

const releases = "https://github.com/steerlabs/opensteer/releases";
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const postgres = `postgres:18-alpine@${digest("e")}`;
const restoreRead = { database: "0270_read_so_far", postgres };

integration("following the public list of releases", () => {
  const f = cloudComputerFixture();
  const { config, database } = f;
  Object.assign(config, { restoreRead });
  const image = (name: string, version: string, letter = "a") =>
    `ghcr.io/steerlabs/opensteer-home-${name}:${version}@${digest(letter)}`;
  const listOf = (version: string) => ({
    channel: "beta",
    tag: `home-v${version}`,
    version,
    sourceSha: "c".repeat(40),
    assets: { "opensteer-home.sh": "d".repeat(64) },
    home: {
      guard: "passed",
      images: {
        host: image("host", version),
        gateway: image("gateway", version),
        "channel-runtime": image("channel-runtime", version),
      },
      restore: { database: "0270_read_so_far", postgres },
    },
  });
  /** What the Internet answers. A missing entry is a 404. */
  let answers: Record<string, string>;
  const publish = (version: string, list: unknown = listOf(version)) => {
    const files = `${releases}/download/home-v${version}`;
    answers[`${files}/release.json`] = JSON.stringify(list);
    answers[`${files}/release.json.sigstore.json`] = "{}";
    answers[`${releases}.atom`] =
      `<link href="${releases}/tag/home-v${version}"/><link href="${releases}/tag/v9.9.9-insider"/>` +
      (answers[`${releases}.atom`] ?? "");
  };
  const requireProof = vi.fn();
  const look = (instead: (url: string) => Promise<Response | undefined> = async () => undefined) =>
    followHomeReleases({
      database,
      configured: config.release,
      restoreRead,
      now: () => f.now,
      requireProof,
      fetch: async (input, init) => {
        const url = String(input);
        const other = await instead(url);
        if (other) return other;
        if (url.startsWith("https://ghcr.io/v2/"))
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer anybody");
        const body = url.startsWith("https://ghcr.io/token?")
          ? JSON.stringify({ token: "anybody" })
          : answers[url];
        return new Response(body ?? "none", { status: body === undefined ? 404 : 200 });
      },
    });
  const following = { release: config.release, restoreRead };
  const given = async () => (await currentHomeRelease(database, following)).version;

  beforeEach(() => {
    requireProof.mockReset();
    answers = {
      [`${releases}.atom`]: "",
      ...Object.fromEntries(
        ["host", "gateway", "channel-runtime"].map((name) => [
          `https://ghcr.io/v2/steerlabs/opensteer-home-${name}/manifests/${digest("a")}`,
          "{}",
        ]),
      ),
    };
  });

  it("names the newest Beta by the digests of its proven list", async () => {
    expect(await look()).toBeUndefined();
    publish("1.2.9");
    publish("1.2.10");
    expect(await look()).toEqual({ version: "1.2.10", state: "named", why: null });
    const [list] = requireProof.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(list))).toEqual(listOf("1.2.10"));
    expect(await currentHomeRelease(database, following)).toEqual({
      version: "1.2.10",
      installerUrl: `${releases}/download/home-v1.2.10/opensteer-home.sh`,
      installerSha256: "d".repeat(64),
      images: { ...config.release.images, ...listOf("1.2.10").home.images },
    });
    // Nothing new, nothing older, nothing asked twice.
    answers[`${releases}.atom`] = `"${releases}/tag/home-v1.2.9"`;
    expect(await look()).toBeUndefined();
    expect(requireProof).toHaveBeenCalledOnce();
  });

  it("knows a release that can run a browser beside the Home by the two images it names for it", async () => {
    publish("1.2.9");
    await look();
    expect(await currentHomeRelease(database, following)).not.toHaveProperty("ownBrowser");
    const ownBrowser = {
      "browser-runtime": image("browser-runtime", "1.2.10"),
      "browser-egress": image("browser-egress", "1.2.10"),
    };
    const list = listOf("1.2.10");
    publish("1.2.10", { ...list, home: { ...list.home, ownBrowser } });
    // Named, but nobody can fetch them yet.
    expect(await look()).toMatchObject({
      state: "refused",
      why: expect.stringContaining("browser"),
    });
    expect(await given()).toBe("1.2.9");
    for (const name of Object.keys(ownBrowser))
      answers[`https://ghcr.io/v2/steerlabs/opensteer-home-${name}/manifests/${digest("a")}`] =
        "{}";
    expect(await look()).toMatchObject({ version: "1.2.10", state: "named" });
    expect(await currentHomeRelease(database, following)).toMatchObject({
      version: "1.2.10",
      ownBrowser: true,
      images: ownBrowser,
    });
  });

  it("rejects a signed desktop list with the same version", async () => {
    publish("1.2.10", { ...listOf("1.2.10"), tag: "v1.2.10-insider" });
    expect(await look()).toMatchObject({ state: "refused" });
    expect(await given()).toBe("1.2.3");
  });

  it.each([
    [
      "without a proof",
      "no proof",
      (v: string) => {
        delete answers[`${releases}/download/home-v${v}/release.json.sigstore.json`];
      },
    ],
    [
      "with a proof that fails",
      "our own release workflow",
      () => {
        requireProof.mockImplementation(() => {
          throw new Error("untrusted");
        });
      },
    ],
    ["with the list of another one", "another version", (v: string) => publish(v, listOf("1.2.4"))],
    [
      "of another channel",
      "could not be read",
      (v: string) => publish(v, { ...listOf(v), channel: "stable" }),
    ],
    [
      "whose database nobody read",
      "0271_unread",
      (v: string) =>
        publish(v, {
          ...listOf(v),
          home: { ...listOf(v).home, restore: { database: "0271_unread", postgres } },
        }),
    ],
    [
      "whose last step only shares its number",
      "0270_another_step",
      (v: string) =>
        publish(v, {
          ...listOf(v),
          home: { ...listOf(v).home, restore: { database: "0270_another_step", postgres } },
        }),
    ],
    [
      "with another PostgreSQL",
      "PostgreSQL",
      (v: string) =>
        publish(v, {
          ...listOf(v),
          home: {
            ...listOf(v).home,
            restore: {
              database: "0270_read_so_far",
              postgres: postgres.replace("18", "19"),
            },
          },
        }),
    ],
    [
      "with an image from elsewhere",
      "not one of ours",
      (v: string) => {
        const list = listOf(v);
        list.home.images.host = `ghcr.io/somebody/opensteer-home-host:${v}@${digest("a")}`;
        publish(v, list);
      },
    ],
    [
      "whose images are not there yet",
      "not there yet",
      (v: string) => {
        const list = listOf(v);
        list.home.images.gateway = image("gateway", v, "b");
        publish(v, list);
      },
    ],
  ])("gives nobody a release %s, says why once, and tries again", async (_, why, spoil) => {
    publish("1.2.9");
    spoil("1.2.9");
    expect(await look()).toMatchObject({
      version: "1.2.9",
      state: "refused",
      why: expect.stringContaining(why),
    });
    expect(await given()).toBe("1.2.3");
    expect(await look()).toBeUndefined();

    requireProof.mockReset();
    publish("1.2.9");
    expect(await look()).toMatchObject({ state: "named" });
    expect(await given()).toBe("1.2.9");
  });

  it("gives a Linux machine the Runner of what its own Home runs, and none that is held", async () => {
    const { id } = await f.buy();
    const runs = async (version: string) => {
      const report = JSON.stringify({ schema: 1, home: "cloud-computer", version, problems: [] });
      const row = { report, receivedAt: f.now };
      await database
        .insertInto("cloudComputerHealth")
        .values({ computerId: id, ...row })
        .onConflict((conflict) => conflict.column("computerId").doUpdateSet(row))
        .execute();
    };
    const claude = { version: "2.1.348", sha512: "8".repeat(128) };
    const beta = async (version: string, sha256: string, archive = sha256) => {
      const list = listOf(version);
      publish(version, {
        ...list,
        assets: { ...list.assets, "opensteer-runner-linux-amd64.tar.gz": archive },
        home: { ...list.home, runner: { sha256, claude } },
      });
      return look();
    };
    const [first, second, third] = ["1", "2", "3"].map((digit) => digit.repeat(64));
    const released = (archive?: string) => releasedRunner(database, following, id, archive);
    const why = expect.stringContaining("Runner");
    expect(await beta("1.2.9", first!, "7".repeat(64))).toMatchObject({ state: "refused", why });
    await beta("1.2.9", first!);
    // Before its Home says what it runs, a computer has what it was made with.
    expect(await released()).toBeUndefined();
    const { id: later } = await f.buy();
    expect(await releasedRunner(database, following, later)).toMatchObject({ sha256: first });
    await runs("1.2.3");
    expect(await released()).toBeUndefined();
    await runs("1.2.9");
    expect(await released()).toEqual({
      sha256: first,
      claude,
      version: "1.2.9",
      sourceRevision: "c".repeat(40),
    });

    // What a Home is given says nothing of it.
    expect(await currentHomeRelease(database, following)).not.toHaveProperty("runner");

    // The next ones are out, and this Home stays behind, as after an update that failed.
    await beta("1.2.10", second!);
    publish("1.2.11");
    await look();
    expect(await released(second)).toMatchObject({ sha256: first, givenSince: undefined });
    await runs("1.2.10");
    expect(await released(first)).toMatchObject({ sha256: second, givenSince: f.now });
    // One without a Runner of its own goes on with the one before.
    await runs("1.2.11");
    expect(await released()).toMatchObject({ sha256: second });

    await beta("1.2.12", third!);
    await runs("1.2.12");
    expect(await released(second)).toMatchObject({ sha256: third, givenSince: f.now });
    await holdHomeRelease(database, "1.2.12", "tasks stop", f.now);
    expect(await released(third)).toMatchObject({ sha256: second, givenSince: undefined });
    expect((await released("5".repeat(64)))!.givenSince).toBeUndefined();
    // Following switched off, nobody's Runner changes.
    expect(await releasedRunner(database, { release: config.release }, id)).toBeUndefined();
  });

  it("reads the feed's own links, not what release notes say", async () => {
    publish("1.2.9");
    answers[`${releases}.atom`] +=
      `<content type="html"><link href="${releases}/tag/home-v8.0.0"/>\n</content>` +
      `<content type="html">&lt;a href=&quot;${releases}/tag/home-v8.0.1&quot;&gt;</content>` +
      `<title>${releases}/tag/home-v8.0.2"</title>`;
    expect(await look()).toMatchObject({ version: "1.2.9", state: "named" });
  });

  it("goes on to the one before when the newest is held", async () => {
    publish("1.2.9");
    publish("1.2.10");
    await holdHomeRelease(database, "1.2.10", "tasks stop", f.now);
    expect(await look()).toMatchObject({ version: "1.2.9", state: "named" });
    expect(await look()).toBeUndefined();
  });

  it("never names one that is held, also when the hold comes during the look", async () => {
    publish("1.2.9");
    await holdHomeRelease(database, "1.2.9", "tasks stop", f.now);
    expect(await look()).toBeUndefined();
    expect(requireProof).not.toHaveBeenCalled();

    publish("1.2.10");
    const held = holdHomeRelease.bind(undefined, database, "1.2.10", "seen just now", f.now);
    let holding: Promise<void> | undefined;
    requireProof.mockImplementation(() => {
      holding = held();
    });
    await look();
    await holding;
    expect(await given()).toBe("1.2.3");
  });

  it("gives out the one in the settings again when nobody follows the list any more", async () => {
    publish("1.2.9");
    await look();
    expect(await given()).toBe("1.2.9");
    expect(await currentHomeRelease(database, { release: config.release })).toEqual(config.release);
  });

  it("never gives out one that is held, also when the settings name it", async () => {
    await holdHomeRelease(database, "1.2.3", "tasks stop", f.now);
    await expect(given()).rejects.toMatchObject({ code: "unavailable" });
    await expect(currentHomeRelease(database, { release: config.release })).rejects.toMatchObject({
      code: "unavailable",
    });

    // The next good one ends that, and a hold on it gives nothing back to the one before.
    publish("1.2.9");
    expect(await look()).toMatchObject({ version: "1.2.9", state: "named" });
    expect(await given()).toBe("1.2.9");
    await holdHomeRelease(database, "1.2.9", "worse", f.now);
    await expect(given()).rejects.toMatchObject({ code: "unavailable" });
    await endHomeReleaseHold(database, "1.2.3", config.release, f.now);
    expect(await given()).toBe("1.2.3");
  });

  it("goes back to the last good one, older than the settings, while theirs is held", async () => {
    publish("1.2.2");
    await holdHomeRelease(database, "1.2.3", "tasks stop", f.now);
    expect(await look()).toMatchObject({ version: "1.2.2", state: "named" });
    expect(await given()).toBe("1.2.2");
  });

  it.each(["startup", "migration", "timeout", undefined, "unknown"])(
    "holds a signed release without a successful Home trial (%s), once across replicas",
    async (guard) => {
      const list = listOf("1.2.9");
      publish(list.version, { ...list, home: { ...list.home, guard } });
      const news = (await Promise.all([look(), look()])).filter(Boolean);
      expect(news).toEqual([
        { version: list.version, state: "held", why: expect.stringContaining("trial") },
      ]);
      expect(await given()).toBe("1.2.3");
      expect(await look()).toBeUndefined();
      publish("1.2.10");
      expect(await look()).toMatchObject({ state: "named" });
    },
  );

  it("holds a failed trial even when the release is also beyond restore", async () => {
    const list = listOf("1.2.9");
    list.home.guard = "migration";
    list.home.restore.database = "0271_unread";
    publish(list.version, list);
    expect(await look()).toMatchObject({
      state: "held",
      why: expect.stringContaining("migration"),
    });
    expect(await given()).toBe("1.2.3");
    expect(await look()).toBeUndefined();
    expect(requireProof).toHaveBeenCalledOnce();
  });

  it("checks the signed restore facts again when a different Account offers the Home", async () => {
    publish("1.2.9");
    expect(await look()).toMatchObject({ state: "named" });
    const older = { ...following, restoreRead: { ...restoreRead, database: "0269_older" } };
    expect(await currentHomeRelease(database, older)).toEqual(config.release);
    expect(await given()).toBe("1.2.9");
  });

  it("does not turn an unproven failure into a hold", async () => {
    const list = listOf("1.2.9");
    publish(list.version, { ...list, home: { ...list.home, guard: "migration" } });
    requireProof.mockImplementation(() => {
      throw new Error("untrusted");
    });
    expect(await look()).toMatchObject({ state: "refused" });
  });

  it("keeps a release another replica named while this one could not read it", async () => {
    publish("1.2.9");
    const news = await look(async (url) => {
      if (!url.endsWith("/release.json")) return undefined;
      expect(await look()).toMatchObject({ version: "1.2.9", state: "named" });
      return new Response("none", { status: 504 });
    });
    expect(news).toBeUndefined();
    expect(await given()).toBe("1.2.9");
  });

  it("keeps what another replica's settings name while this one's list refuses it", async () => {
    const theirs = { ...config.release, version: "1.2.9" };
    const since = f.now;
    const later = () => (f.now = new Date(+f.now + 60_000));
    const row = async () => (await listHomeReleases(database))[0];
    await noteConfiguredRelease(database, theirs, since);
    later();
    publish("1.2.9", { ...listOf("1.2.9"), home: undefined });
    expect(await look()).toBeUndefined();
    expect(await row()).toMatchObject({ state: "in-settings", namedAt: since });

    // An Account from before this rule does overwrite it. The next pass puts it right.
    const lost = { release: null, namedAt: null, why: "It could not be read." };
    await database.updateTable("homeReleases").set(lost).execute();
    await noteConfiguredRelease(database, theirs, since);
    expect(await row()).toMatchObject({ state: "in-settings", namedAt: since });

    // Another build of it in the settings of a third replica: the one that started last stays.
    const newer = { ...theirs, installerSha256: "9".repeat(64) };
    const started = later();
    for (let pass = 0; pass < 2; pass++) {
      await noteConfiguredRelease(database, newer, started);
      await noteConfiguredRelease(database, theirs, since);
      expect(await row()).toMatchObject({ state: "in-settings", namedAt: started });
    }

    // Once the list holds good, it is given out from there, and both replicas leave it so.
    later();
    publish("1.2.9");
    expect(await look()).toMatchObject({ version: "1.2.9", state: "named" });
    await noteConfiguredRelease(database, newer, started);
    await noteConfiguredRelease(database, theirs, since);
    expect(await row()).toMatchObject({ state: "named", namedAt: f.now });
    expect(await given()).toBe("1.2.9");
  });
});
