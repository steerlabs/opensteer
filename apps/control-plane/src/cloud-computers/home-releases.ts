import {
  CloudComputerBootReleaseSchema,
  CloudComputerReleaseSchema,
} from "@opensteer/control-plane-protocol";
import type { Kysely, Transaction } from "kysely";
import { sql } from "kysely";
import { z } from "zod";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

type Db = Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>;

/** What a Cloud Computer's Home runs: images and installer by digest. */
export const HomeReleaseSchema = CloudComputerReleaseSchema.merge(CloudComputerBootReleaseSchema);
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

/**
 * The release every Cloud Computer is given now: the newest one this Account took from the public
 * list, or the one in its settings while that is as new or the list is not followed. Never one that
 * somebody holds, wherever it is named: then the last good one, or none. This is the only place that
 * chooses it. A Home refuses an older one by itself, so holding a release keeps it from Homes that
 * don't run it yet, and takes nothing back from the others.
 */
export async function findHomeRelease(
  db: Db,
  { release: configured, restoreRead }: HomeReleaseSettings,
): Promise<HomeRelease | undefined> {
  const held = await homeReleaseHeld(db, configured.version);
  const row = restoreRead
    ? await db
        .selectFrom("homeReleases")
        .select("release")
        .where("state", "=", "named")
        .orderBy(sql`string_to_array(version, '.')::integer[]`, "desc")
        .limit(1)
        .executeTakeFirst()
    : undefined;
  const followed = row?.release ? HomeReleaseSchema.parse(row.release) : undefined;
  if (followed && (held || newerVersion(followed.version, configured.version))) return followed;
  return held ? undefined : configured;
}

/** The release a Cloud Computer is given now. Without one it waits: it is never given a held one. */
export async function currentHomeRelease(
  db: Db,
  settings: HomeReleaseSettings,
): Promise<HomeRelease> {
  const release = await findHomeRelease(db, settings);
  if (!release) throw new ControlPlaneError("unavailable", "Every release for it is held for now.");
  return release;
}

/** What the operator sees: each release looked at, newest first, and why one is not given out. */
export function listHomeReleases(db: Db) {
  return db
    .selectFrom("homeReleases")
    .select(["version", "sourceSha", "state", "why", "lookedAt", "namedAt"])
    .orderBy(sql`string_to_array(version, '.')::integer[]`, "desc")
    .limit(20)
    .execute();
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

/** Ends a hold. The release is looked at anew before anybody gets it. */
export async function endHomeReleaseHold(db: Db, version: string) {
  requireVersion(version);
  const { numDeletedRows } = await db
    .deleteFrom("homeReleases")
    .where("version", "=", version)
    .where("state", "=", "held")
    .executeTakeFirstOrThrow();
  if (!numDeletedRows) throw new ControlPlaneError("not_found", "Nobody holds that release.");
}

function requireVersion(version: string) {
  if (!CloudComputerBootReleaseSchema.shape.version.safeParse(version).success)
    throw new ControlPlaneError("bad_request", "Name the release as x.y.z.");
}
