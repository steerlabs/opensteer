import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { DesktopUpdateChannelSchema, type DesktopUpdateChannel } from "@opensteer/protocol/desktop";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { isNodeError } from "@opensteer/shared/nodeError";
import { z } from "zod";
import type { ShutdownLog } from "./desktop-shutdown.js";

const PreferenceSchema = z.strictObject({ channel: DesktopUpdateChannelSchema });

export async function loadDesktopUpdatePreference(
  dataDirectory: string,
  log: ShutdownLog,
  defaultChannel: DesktopUpdateChannel = "stable",
) {
  const file = path.join(dataDirectory, "update-channel.json");
  let channel: DesktopUpdateChannel = defaultChannel;
  try {
    const parsed = PreferenceSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (parsed.success) channel = parsed.data.channel;
    else log("desktop.update.preference-defaulted", { reason: "invalid" });
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT")
      log("desktop.update.preference-defaulted", {
        reason: error instanceof SyntaxError ? "corrupt" : "unreadable",
      });
  }
  return {
    channel,
    async save(value: DesktopUpdateChannel): Promise<void> {
      const next = PreferenceSchema.parse({ channel: value });
      await securePrivateDirectory(dataDirectory);
      await replacePrivateFileAtomically(file, `${JSON.stringify(next)}\n`);
    },
  };
}

const FollowRecordSchema = z.strictObject({
  deploymentId: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  version: z.string().min(1).max(120).nullable(),
  channel: DesktopUpdateChannelSchema.nullable(),
});

/**
 * The main computer this copy last followed and the release it last read there. A follower starts
 * from it, so a slow or failed account read after a restart never leaves it free to run ahead.
 */
export type DesktopUpdateFollowRecord = z.infer<typeof FollowRecordSchema>;

export async function loadDesktopUpdateFollowRecord(dataDirectory: string, log: ShutdownLog) {
  const file = path.join(dataDirectory, "update-follows.json");
  let record: DesktopUpdateFollowRecord | null = null;
  try {
    const parsed = FollowRecordSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (parsed.success) record = parsed.data;
    else log("desktop.update.follow-record-dropped", { reason: "invalid" });
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT")
      log("desktop.update.follow-record-dropped", {
        reason: error instanceof SyntaxError ? "corrupt" : "unreadable",
      });
  }
  // The follower saves without waiting, so the file must end as its last decision.
  const saves = new MutationQueue();
  return {
    record,
    save: (value: DesktopUpdateFollowRecord | null): Promise<void> =>
      saves.run(async () => {
        if (value === null) {
          await rm(file, { force: true });
          return;
        }
        const next = FollowRecordSchema.parse(value);
        await securePrivateDirectory(dataDirectory);
        await replacePrivateFileAtomically(file, `${JSON.stringify(next)}\n`);
      }),
  };
}
