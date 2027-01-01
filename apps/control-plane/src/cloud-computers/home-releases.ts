import {
  CloudComputerBootReleaseSchema,
  CloudComputerReleaseSchema,
  type CloudComputerId,
} from "@opensteer/control-plane-protocol";
import type { Kysely, Transaction } from "kysely";
import { sql } from "kysely";
import { z } from "zod";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

type Db = Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>;

/** What a Cloud Computer's Home runs: images and installer by digest. */
export const HomeReleaseSchema = CloudComputerReleaseSchema.merge(
  CloudComputerBootReleaseSchema,
).extend({
  /**
   * Its installer knows `ownBrowser` in the boot answer, and its two browser images are its own. An
   * older one reads past that word, and the computer would come up with no browser at all.
   */
  ownBrowser: z.literal(true).optional(),
});
export type HomeRelease = z.infer<typeof HomeReleaseSchema>;

/**
 * How far our own restore of a Home was read: its newest database step and the PostgreSQL it reads.
 * A Home beyond that could not be brought back from a copy, so no Cloud Computer is given it.
 */
export const RestoreReadSchema = z.strictObject({
  database: z.string().regex(/^\d{4}_[a-z0-9_]+$/u),
  postgres: z.string().regex(/^postgres:[\w.-]+@sha256:[0-9a-f]{64}$/u),
});
export type RestoreRead = z.infer<typeof RestoreReadSchema>;

/** Why our restore, as far as it was read, could not bring back a Home that needs this. */
export function beyondRestore(needs: RestoreRead, read: RestoreRead): string | undefined {
  // The same number with another name is another step.
  const [step, readStep] = [needs.database.slice(0, 4), read.database.slice(0, 4)];
  if (step > readStep || (step === readStep && needs.database !== read.database))
    return `Its database stands at ${needs.database}, and the restore was read through ${read.database}.`;
  if (needs.postgres !== read.postgres)
    return "It brings a PostgreSQL the restore was not read with.";
  return undefined;
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
/**
 * The Runner of a Cloud Computer's Linux computer, as its release names it: the archive, and the
 * Claude Code it was checked with. That one is not ours to pass on, so the computer fetches it from
 * its maker.
 */
export const ReleasedRunnerSchema = z.strictObject({
  sha256,
  claude: z.strictObject({
    version: z.string().regex(/^\d+\.\d+\.\d+$/u),
    sha512: z.string().regex(/^[0-9a-f]{128}$/u),
  }),
});
export type ReleasedRunner = z.infer<typeof ReleasedRunnerSchema> & {
  readonly version: string;
  readonly sourceRevision: string;
  /**
   * Since when the archive asked about has been given out. Undefined for one that is held, that is
   * ahead of the Home, or that this Account never gave out.
   */
  readonly givenSince?: Date | undefined;
};

/**
 * A release taken from the public list, with what bringing a Home of it back needs. The settings
 * can change after it was named, and differ between two copies of this Account while one replaces
 * the other, so each copy compares it with its own whenever it chooses.
 */
export const FollowedReleaseSchema = HomeReleaseSchema.extend({
  restore: RestoreReadSchema,
  /** Absent in a release that brings no Runner. */
  runner: ReleasedRunnerSchema.optional(),
  /** The first Cloud Computer that failed to update to it. A second one holds it. */
  wentBack: z.string().optional(),
});

/**
 * What a Home says of an update that failed. `release`: that version itself was at fault. `local`:
 * this computer was, by its disk, its network or an old leftover. `unconfirmed`: that version did
 * not pass its check, and the one before runs again. Only its word: no one Home stops a release.
 */
export const HomeUpdateFailureSchema = z.enum(["release", "local", "unconfirmed"]);
export type HomeUpdateFailure = z.infer<typeof HomeUpdateFailureSchema>;

/** Why a Home has not yet tried a release on a copy of its database, in words for the operator. */
const trialWaits = {
  memory: "it has too little free memory",
  disk: "its disk has too little room",
  timeout: "making the copy takes too long",
} as const;
export const HomeTrialWaitSchema = z.enum(["memory", "disk", "timeout"]);
export type HomeTrialWait = z.infer<typeof HomeTrialWaitSchema>;

/** Whether an update that began to wait at `since` has waited a day. Shorter waits end by themselves. */
export function longUpdateWait(since: string, now: Date): boolean {
  return now.getTime() - Date.parse(since) >= 24 * 60 * 60_000;
}

/** What the operator hears of a long wait to try a release on a copy of a Home's database. */
export function longTrialWait(
  version: string,
  since: string,
  reason: HomeTrialWait,
  now: Date,
): string | undefined {
  if (!longUpdateWait(since, now)) return undefined;
  const minute = new Date(since).toISOString().slice(0, 16).replace("T", " ");
  return `A Home has waited since ${minute} UTC to try an update, now ${version}, on a copy of its database: ${trialWaits[reason]}. It keeps running what it has.`;
}

/** Whether `left` is a later version than `right`. Both are plain `x.y.z`. */
export function newerVersion(left: string, right: string): boolean {
  const [a, b] = [left, right].map((version) => version.split(".").map(Number));
  for (let part = 0; part < 3; part++) {
    const difference = (a![part] ?? 0) - (b![part] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

/** What this Account's settings say of releases: the one they name, and whether it follows the list. */
export interface HomeReleaseSettings {
  readonly release: HomeRelease;
  readonly firstRelease?:
    | {
        readonly computerIds: readonly CloudComputerId[];
        readonly release: HomeRelease;
      }
    | undefined;
  readonly restoreRead?: RestoreRead | undefined;
}

export async function homeReleaseHeld(db: Db, version: string): Promise<boolean> {
  const held = await db
    .selectFrom("homeReleases")
    .select("version")
    .where("version", "=", version)
    .where("state", "=", "held")
    .executeTakeFirst();
  return !!held;
}

// Boot and rebuild callers also pass entire computer rows. Only an update can use the first pin.
type ReleaseTarget = { readonly ownBrowser: boolean; readonly updateFor?: CloudComputerId };

/** The newest named release whose Homes we could bring back. One that no longer fits stays named. */
async function newestFollowed(
  db: Db,
  read: RestoreRead,
  needsOwnBrowser: boolean,
): Promise<HomeRelease | undefined> {
  const rows = await db
    .selectFrom("homeReleases")
    .select("release")
    .where("state", "=", "named")
    .orderBy(sql`string_to_array(version, '.')::integer[]`, "desc")
    // One further back is older than what Homes run, and they refuse it by themselves.
    .limit(50)
    .execute();
  for (const row of rows) {
    const found = FollowedReleaseSchema.safeParse(row.release);
    if (!found.success || beyondRestore(found.data.restore, read)) continue;
    if (needsOwnBrowser && !found.data.ownBrowser) continue;
    const { restore: _restore, runner: _runner, wentBack: _wentBack, ...release } = found.data;
    return release;
  }
  return undefined;
}

/**
 * The release a Cloud Computer is given now: the newest one this Account took from the public
 * list and could bring a Home of back, or the one in its settings while that is as new or the list
 * is not followed. Never one that somebody holds, wherever it is named: then the last good one, or
 * none. This is the only place that chooses it. A Home refuses an older one by itself, so holding a release keeps it from Homes that
 * don't run it yet, and takes nothing back from the others. A computer that runs its own browser
 * is only ever given one that can: with another it would lose that browser without a word.
 */
export async function findHomeRelease(
  db: Db,
  { release: configured, restoreRead, firstRelease }: HomeReleaseSettings,
  computer?: ReleaseTarget | "practice",
): Promise<HomeRelease | undefined> {
  const practice = computer === "practice";
  let needsOwnBrowser = !practice && computer?.ownBrowser === true;
  if (
    firstRelease &&
    (practice || (computer?.updateFor && firstRelease.computerIds.includes(computer.updateFor)))
  ) {
    const { computerIds, release } = firstRelease;
    const known = await db
      .selectFrom("cloudComputers")
      .select(["id", "ownBrowser"])
      .where("id", "in", computerIds)
      .where("bootCompletedAt", "is not", null)
      .where("leftAt", "is", null)
      .where("deletionRequestedAt", "is", null)
      .where("tombstonedAt", "is", null)
      .execute();
    // The operator asks for an offer the whole list can use, even on fallback.
    const anyBrowser = known.some((home) => home.ownBrowser);
    if (practice) needsOwnBrowser = anyBrowser;
    if (
      known.length === computerIds.length &&
      (release.ownBrowser || (!needsOwnBrowser && !anyBrowser)) &&
      !(await homeReleaseHeld(db, release.version))
    )
      return release;
  }
  const unfit =
    (await homeReleaseHeld(db, configured.version)) || (needsOwnBrowser && !configured.ownBrowser);
  const followed = restoreRead && (await newestFollowed(db, restoreRead, needsOwnBrowser));
  if (followed && (unfit || newerVersion(followed.version, configured.version))) return followed;
  return unfit ? undefined : configured;
}

/** Use the same two decisions for the operator's version numbers and browser guidance. */
export async function homeReleaseOffers(db: Db, settings: HomeReleaseSettings) {
  const given = await findHomeRelease(db, settings);
  const first = settings.firstRelease && (await findHomeRelease(db, settings, "practice"));
  return { given, first };
}

/**
 * What the operator should know of browsers beside the Home: that new computers get none although
 * the settings say so, and that those that have one wait for a release. Undefined while all is well.
 */
export async function ownBrowserStanding(
  db: Db,
  settings: HomeReleaseSettings & {
    readonly ownBrowser?: true | undefined;
    /** Set: Cloud Computers are given away, and those never get one at the browser service. */
    readonly preview?: object | undefined;
  },
  offers?: Awaited<ReturnType<typeof homeReleaseOffers>>,
): Promise<string | undefined> {
  const { firstRelease } = settings;
  const { count, listed } = await db
    .selectFrom("cloudComputers")
    .select(({ fn }) => [
      fn.countAll<string>().as("count"),
      (firstRelease
        ? fn.countAll<string>().filterWhere("id", "in", firstRelease.computerIds)
        : sql<number>`0`
      ).as("listed"),
    ])
    .where("ownBrowser", "=", true)
    .where("tombstonedAt", "is", null)
    .executeTakeFirstOrThrow();
  const have = Number(count);
  if (!settings.ownBrowser && !have) return undefined;
  const { given, first } = offers ?? (await homeReleaseOffers(db, settings));
  if (!given || given.ownBrowser) return undefined;
  // A practice release can update a Home but never boots a replacement.
  const fits = await findHomeRelease(db, settings, { ownBrowser: true });
  const staged =
    first?.ownBrowser && first.version === firstRelease?.release.version && Number(listed) > 0;
  return [
    `Home ${given.version} cannot run a browser of its own.`,
    ...(settings.ownBrowser
      ? [
          !settings.preview
            ? "New Cloud Computers get one at the hosted browser service, as before."
            : fits
              ? `Cloud Computers given now get ${fits.version} instead.`
              : "No Cloud Computer can be given until there is one that can.",
        ]
      : []),
    ...(have
      ? [
          fits
            ? `The ${have} that run their own are given ${fits.version} instead.`
            : staged
              ? `Of those running their own browser, ${listed} of ${have} can update to ${first.version}.${Number(listed) < have ? " The others stay on what they have." : ""} No computer running its own browser can be made anew.`
              : `The ${have} that run their own stay on what they have, and none of them can be made anew.`,
        ]
      : []),
  ].join(" ");
}

/** The release a Cloud Computer is given now. Without one it waits: it is never given a held one. */
export async function currentHomeRelease(
  db: Db,
  settings: HomeReleaseSettings,
  computer?: ReleaseTarget,
): Promise<HomeRelease> {
  const release = await findHomeRelease(db, settings, computer);
  if (!release)
    throw new ControlPlaneError(
      "unavailable",
      computer?.ownBrowser
        ? "No release that can run its own browser is given out now."
        : "Every release for it is held for now.",
    );
  return release;
}

/**
 * The Runner of a computer's Linux machine: that of the newest release its own Home already runs, or
 * has passed, and nobody holds. So it is never ahead of its Home, whose update may have failed.
 * Before that Home has said what it runs, it is what the computer was made with: in a move the
 * Linux machine stands ready before its Opensteer has come. Undefined while this Account follows no
 * list. With an `archive` that lies there or runs, also since when that one has been given out.
 */
export async function releasedRunner(
  db: Db,
  { restoreRead }: HomeReleaseSettings,
  computerId: CloudComputerId,
  archive?: string,
): Promise<ReleasedRunner | undefined> {
  if (!restoreRead) return undefined;
  const home = await db
    .selectFrom("cloudComputers")
    .leftJoin("cloudComputerHealth", "cloudComputerHealth.computerId", "cloudComputers.id")
    .select(["cloudComputers.release", "cloudComputerHealth.report"])
    .where("cloudComputers.id", "=", computerId)
    .executeTakeFirst();
  if (!home) return undefined;
  const [runs] = (home.report ?? home.release).version.split("-");
  const number = sql`string_to_array(version, '.')::integer[]`;
  const given = db
    .selectFrom("homeReleases")
    .where("state", "=", "named")
    .where(sql<boolean>`release->'runner' is not null`)
    .where(sql<boolean>`${number} <= string_to_array(${runs}, '.')::integer[]`);
  const newest = await given
    .select(["version", "release", "sourceSha"])
    .orderBy(number, "desc")
    .limit(1)
    .executeTakeFirst();
  const found = FollowedReleaseSchema.safeParse(newest?.release).data?.runner;
  if (!newest?.sourceSha || !found) return undefined;
  const asked = archive
    ? await given
        .select("namedAt")
        .where(sql<string>`release->'runner'->>'sha256'`, "=", archive)
        .orderBy("namedAt")
        .limit(1)
        .executeTakeFirst()
    : undefined;
  return {
    ...found,
    version: newest.version,
    sourceRevision: newest.sourceSha,
    ...(archive ? { givenSince: asked?.namedAt ?? undefined } : {}),
  };
}

/** What the operator sees: each release looked at, newest first, and why one is not given out. */
export async function listHomeReleases(db: Db) {
  const rows = await db
    .selectFrom("homeReleases")
    .select(["version", "sourceSha", "state", "why", "lookedAt", "namedAt"])
    .select(sql<string | null>`release->>'wentBack'`.as("wentBack"))
    .orderBy(sql`string_to_array(version, '.')::integer[]`, "desc")
    .limit(20)
    .execute();
  return rows.map((row) =>
    row.why === inSettings ? { ...row, state: "in-settings" as const } : row,
  );
}

/**
 * Keeps a release from every Home that does not run it yet. Also before this Account has seen it, so
 * that a bad Beta can be stopped the moment somebody knows.
 */
export async function holdHomeRelease(db: Db, version: string, why: string, now: Date) {
  requireVersion(version);
  const row = { state: "held" as const, why, lookedAt: now };
  await db
    .insertInto("homeReleases")
    .values({ version, release: null, sourceSha: null, namedAt: null, ...row })
    .onConflict((conflict) => conflict.column("version").doUpdateSet(row))
    .execute();
}

const inSettings = "Named in the settings.";
const buildSchema = z.object({
  installerSha256: z.string(),
  images: z.object({ host: z.string(), gateway: z.string(), "channel-runtime": z.string() }),
});

/** What a release is: its installer and the images a Home fetches. Its number can be given again. */
function buildOf(release: z.infer<typeof buildSchema>): string {
  const { host, gateway, "channel-runtime": channels } = release.images;
  return [
    release.installerSha256,
    ...[host, gateway, channels].map((image) => image.split("@")[1]),
  ].join();
}

const ownRow = (configured: HomeRelease, now: Date) => ({
  updateAlarms: "{}",
  release: JSON.stringify(configured),
  sourceSha: null,
  // Not taken from the list. The list can still name it later.
  state: "refused" as const,
  why: inSettings,
  lookedAt: now,
  namedAt: now,
});

/**
 * Writes down the release an Account's settings name, given out `since` this copy of it started.
 * So a Home's failure holds it like one from the list, and one from before it was named does not.
 * Another build of the same number is another release and ends a hold of the last one. A release
 * held before anybody had seen it stays held.
 * Said again at every look, it changes nothing, unless the row was lost to an earlier Account that
 * knew no such rows. Of two copies with other settings, the one that started last stays.
 */
export async function noteConfiguredRelease(
  db: Kysely<ControlPlaneDatabaseSchema>,
  configured: HomeRelease,
  since: Date,
) {
  const { version } = configured;
  const own = ownRow(configured, since);
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto("homeReleases")
      .values({ version, ...own })
      .onConflict((conflict) => conflict.column("version").doNothing())
      .execute();
    const row = await tx
      .selectFrom("homeReleases")
      .select(["state", "release", "namedAt"])
      .where("version", "=", version)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const known = buildSchema.safeParse(row.release).data;
    // Looked at on the list and refused, and named by hand all the same.
    const onlyRefused = row.state === "refused" && !row.namedAt;
    const buildBefore =
      known && buildOf(known) !== buildOf(configured) && row.namedAt && row.namedAt < since;
    if (!onlyRefused && !buildBefore) return;
    await tx.updateTable("homeReleases").set(own).where("version", "=", version).execute();
  });
}

/**
 * Ends a hold. A release of the list is looked at anew before anybody gets it. The one in the
 * settings is given out again at once, and a failure from before does not hold it a second time.
 */
export async function endHomeReleaseHold(
  db: Db,
  version: string,
  configured: HomeRelease,
  now: Date,
) {
  requireVersion(version);
  const ended =
    version === configured.version
      ? await db
          .updateTable("homeReleases")
          .set(ownRow(configured, now))
          .where("version", "=", version)
          .where("state", "=", "held")
          .returning("version")
          .executeTakeFirst()
      : await db
          .deleteFrom("homeReleases")
          .where("version", "=", version)
          .where("state", "=", "held")
          .returning("version")
          .executeTakeFirst();
  if (!ended) throw new ControlPlaneError("not_found", "Nobody holds that release.");
}

function requireVersion(version: string) {
  if (!CloudComputerBootReleaseSchema.shape.version.safeParse(version).success)
    throw new ControlPlaneError("bad_request", "Name the release as x.y.z.");
}
