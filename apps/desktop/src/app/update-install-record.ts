import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { z } from "zod";

/**
 * How long the installer may take after this app quits before a launch of the
 * old version counts as an update that did not install. A Mac needs no such
 * grace: a launch that finds its installer at work never gets this far
 * (`yieldToMacInstall`).
 */
export const updateInstallGraceMs = 5 * 60_000;

const UpdateInstallRecordSchema = z.object({
  fromVersion: z.string().min(1).max(64),
  targetVersion: z.string().min(1).max(64),
  startedAt: z.number(),
  /** The handoff failed before the installer took over: no grace to wait out. */
  failed: z.literal(true).optional(),
});
export type UpdateInstallRecord = z.infer<typeof UpdateInstallRecordSchema>;

/** Written as the installer takes over; the next launch reads it. */
export async function recordUpdateInstall(
  filePath: string,
  record: Omit<UpdateInstallRecord, "failed">,
): Promise<void> {
  await replacePrivateFileAtomically(filePath, `${JSON.stringify(record)}\n`);
}

/** The install was called off, perhaps as the app exits: there is nothing to report later. */
export function forgetUpdateInstall(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    // The next launch then says that the update did not install, which is true.
  }
}

/** When this version handed an update to the installer, or null when it did not. Synchronous: it
 * decides whether a launch goes on at all. */
export function updateInstallStarted(filePath: string, currentVersion: string): number | null {
  try {
    const record = UpdateInstallRecordSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
    return record.fromVersion === currentVersion && !record.failed ? record.startedAt : null;
  } catch {
    return null;
  }
}

/**
 * Synchronous: written on the way out, right before the old version relaunches,
 * whether or not the handoff got far enough to record its start.
 */
export function recordUpdateInstallFailed(
  filePath: string,
  record: Omit<UpdateInstallRecord, "failed">,
): void {
  const failed: UpdateInstallRecord = { ...record, failed: true };
  try {
    writeFileSync(filePath, `${JSON.stringify(failed)}\n`, { mode: 0o600 });
  } catch {
    // The next launch then has nothing to report; the relaunch still happens.
  }
}

/**
 * The update the last install was for, when this launch is still the version it
 * was installing from. `pendingMs` is how long the installer may still be
 * working; decide only once it is zero. Any other record is spent and removed.
 */
export async function readNotAppliedUpdate(
  filePath: string,
  currentVersion: string,
  now = Date.now(),
  graceMs = updateInstallGraceMs,
): Promise<{ readonly version: string; readonly pendingMs: number } | null> {
  const text = await readFile(filePath, "utf8").catch(() => null);
  if (text === null) return null;
  let record: UpdateInstallRecord | null = null;
  try {
    record = UpdateInstallRecordSchema.parse(JSON.parse(text));
  } catch {
    record = null;
  }
  if (!record || record.fromVersion !== currentVersion || record.targetVersion === currentVersion) {
    await rm(filePath, { force: true }).catch(() => undefined);
    return null;
  }
  const pendingMs = record.failed
    ? 0
    : Math.min(graceMs, Math.max(0, record.startedAt + graceMs - now));
  return { version: record.targetVersion, pendingMs };
}
