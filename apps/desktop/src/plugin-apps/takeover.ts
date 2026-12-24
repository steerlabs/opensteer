import { constants } from "node:fs";
import { lstat, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { messagesAppBundleId } from "@opensteer/protocol";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import {
  ensureMacPluginFolder,
  macPluginAppFolder,
  macPluginAppLock,
  noFollowAny,
  systemHomeDirectory,
} from "@opensteer/shared/macPluginApps";
import { z } from "zod";
import {
  computerUseHelperAppPath,
  computerUseHelperBundleId,
  computerUseHelperLockPath,
  computerUseHelperRoot,
} from "../computer-use/helper-paths.js";
import {
  defaultSignedHelperRun,
  readBundleInfo,
  withSignedHelperLifecycleLock,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";
import { takeBackGrants } from "./grants.js";
import type { PluginAppGuard } from "./guard.js";

/** The first Opensteer Computer Use that has nothing but the screen. */
const screenOnlyProtocol = 13;
/** What `tccutil` calls the grants the ones before it held, and never those it still needs. */
const earlierGrants = [
  "AddressBook",
  "AppleEvents",
  "Calendar",
  "Reminders",
  "SystemPolicyAllFiles",
];
const appleDataBundleId = "com.opensteer.data";
const lockTimeoutMs = 15_000;
const sendsFile = "imessage-sends.json";
/** In Computer Use's folder: nothing of what it did before the plugins is left to take over. */
const tookOverFile = "plugins-took-over";
const SendsSchema = z.record(
  z.string(),
  z.object({ key: z.string(), sentAt: z.string().optional() }),
);

export interface TakeoverOptions {
  readonly guard: PluginAppGuard;
  readonly homeDirectory?: string;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  /** Puts the Opensteer Computer Use this app ships in place, launching nothing. */
  readonly replaceComputerUse: () => Promise<unknown>;
  readonly run?: SignedHelperProcess;
}

/**
 * Before the Apple plugins were apps of their own, one helper of Opensteer's served them all:
 * Opensteer Computer Use at first, then Opensteer Apple Data. Whichever was here is quit, its record
 * of the replies it sent goes to Messages' plugin before that can answer anybody, and what it was
 * allowed is taken back.
 *
 * Each part is done under the lock the helper itself is started under, and goes on only once no copy
 * of that helper runs. Every step can be done again, and that they all were is written down after
 * the last, so a takeover that was interrupted is done over from its start.
 */
export async function takeOverEarlierHelpers(options: TakeoverOptions): Promise<void> {
  const home = options.homeDirectory ?? systemHomeDirectory();
  await fromComputerUse(options, home);
  await fromAppleData(options, home);
}

async function fromComputerUse(options: TakeoverOptions, home: string): Promise<void> {
  const run = options.run ?? defaultSignedHelperRun;
  const root = computerUseHelperRoot(home);
  const app = computerUseHelperAppPath(home);
  const done = path.join(root, tookOverFile);
  /** One too damaged to say which it is counts as an earlier one, and is replaced like it. */
  const earlier = async (): Promise<boolean> =>
    (await kind(app)) !== null &&
    ((await readBundleInfo(run, app))?.protocolVersion ?? 0) < screenOnlyProtocol;
  const replace = await earlier();
  if (!replace && (await kind(done))) return;
  if (replace) {
    // An Opensteer that has not updated may have put it back since the last takeover.
    await rm(done, { force: true });
    // While its files are still its own: macOS vouches for none that runs on without them.
    await options.guard.quit(computerUseHelperBundleId);
    await options.replaceComputerUse();
  }
  await ensureMacPluginFolder(root);
  await locked(computerUseHelperLockPath(home), async () => {
    // A busy one is left in place, and would answer the same texts as the plugin that follows it.
    if (await earlier())
      throw new Error("An earlier Opensteer Computer Use is still at work on this Mac.");
    await options.guard.quit(computerUseHelperBundleId);
    const sends = path.join(root, sendsFile);
    await handOverSends(options, sends, home);
    await rm(sends, { force: true });
    // macOS has nothing to take back where there is no app.
    if (await kind(app))
      for (const service of earlierGrants)
        await takeBackGrants(options, computerUseHelperBundleId, service);
    await replacePrivateFileAtomically(done, "");
  });
  if (replace) options.log?.("desktop.plugin-app.took-over", { from: computerUseHelperBundleId });
}

async function fromAppleData(options: TakeoverOptions, home: string): Promise<void> {
  const support = path.join(home, "Library", "Application Support", "Opensteer");
  const folder = path.join(support, "Apple Data");
  const leaving = path.join(support, "Apple Data (removed)");
  if ((await kind(folder)) === "folder") {
    await locked(path.join(folder, "lifecycle.lock"), async () => {
      await options.guard.quit(appleDataBundleId);
      await handOverSends(options, path.join(folder, sendsFile), home);
      // While it is still here.
      await takeBackGrants(options, appleDataBundleId);
      await rm(leaving, { force: true, recursive: true });
      await rename(folder, leaving);
    });
    options.log?.("desktop.plugin-app.took-over", { from: appleDataBundleId });
  } else {
    // One can run on without its folder.
    await options.guard.quit(appleDataBundleId);
  }
  if (!(await kind(leaving))) return;
  // An Opensteer that has not updated would install it again, and answer beside its successor: it
  // cannot make a folder where a file is. What was moved away goes only once that file is there, so
  // whatever ends this in between, the next run leaves it.
  await writeFile(folder, "", { flag: "wx", mode: 0o600 }).catch(async (error: unknown) => {
    if ((await kind(folder)) !== "file") throw error;
  });
  await rm(leaving, { force: true, recursive: true });
}

/** Adds what `from` records to what Messages' plugin does. A reply either saw sent was sent. */
async function handOverSends(options: TakeoverOptions, from: string, home: string): Promise<void> {
  const earlier = await sendsOf(from);
  if (Object.keys(earlier).length === 0) return;
  const folder = macPluginAppFolder(messagesAppBundleId, home);
  const own = path.join(folder, sendsFile);
  await ensureMacPluginFolder(path.dirname(folder));
  await locked(macPluginAppLock(messagesAppBundleId, home), async () => {
    // It reads its record once, and would write what it read over this.
    await options.guard.quit(messagesAppBundleId);
    await ensureMacPluginFolder(folder);
    const all = { ...earlier, ...(await sendsOf(own)) };
    for (const [key, sent] of Object.entries(earlier)) if (sent.sentAt) all[key] = sent;
    await replacePrivateFileAtomically(own, JSON.stringify(all));
  });
}

/** Never through a link, which could make any file of this person's part of the record. */
async function sendsOf(file: string): Promise<z.infer<typeof SendsSchema>> {
  if (!(await kind(file))) return {};
  const opened = await open(file, constants.O_RDONLY | noFollowAny);
  try {
    return SendsSchema.parse(JSON.parse(await opened.readFile("utf8")));
  } finally {
    await opened.close();
  }
}

async function locked(lockPath: string, work: () => Promise<void>): Promise<void> {
  await withSignedHelperLifecycleLock(
    {
      deadline: { at: Date.now() + lockTimeoutMs },
      identity: {
        lockBusy: () => new Error("An earlier Opensteer on this Mac is still using its helper."),
        unsupportedPlatformMessage: "Only a Mac has these helpers.",
      },
      lockPath,
    },
    work,
  );
}

async function kind(file: string): Promise<"file" | "folder" | null> {
  const found = await lstat(file).catch(() => null);
  if (found?.isSymbolicLink()) throw new Error("An earlier Opensteer's folder has a link in it.");
  return found && (found.isDirectory() ? "folder" : "file");
}
