import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, readlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BrowserRuntimeError } from "@opensteer/browser-runtime-core";
import type { CDPSession } from "playwright-core";

const TAB_RESTORE_RECORD_PATTERN =
  /^(?:Session_.*|Tabs_.*|Current Session|Last Session|Current Tabs|Last Tabs)$/u;
const TAB_RESTORE_DIRECTORIES = ["Sessions", "Sessions_Encrypted"] as const;

const failedWith = (error: unknown, ...codes: string[]) =>
  error instanceof Error && "code" in error && codes.includes(String(error.code));

/**
 * Chromium marks a profile in use with links that name the computer and the process. After a
 * hard stop they stay, and a new container has another name: Chromium then takes the profile for
 * one open on another computer and quits. The root lock says that no other runtime has it, so
 * only a browser still running here, left by a runtime that was killed, can.
 *
 * Containers are Linux. Elsewhere nothing here can tell such a browser for certain, and a Mac
 * changes its name with its network, so there Chromium judges its links itself.
 */
async function clearLeftSingleton(directory: string): Promise<void> {
  if (process.platform !== "linux") return;
  const owner = await readlink(path.join(directory, "SingletonLock")).catch((error) => {
    if (failedWith(error, "ENOENT", "EINVAL")) return null;
    throw error;
  });
  if (owner !== null && (await stillOpen(owner, directory)))
    throw new BrowserRuntimeError(
      "conflict",
      "This profile is still open in another browser. It was left as it is.",
    );
  // The links themselves, never what they point to.
  for (const name of ["SingletonSocket", "SingletonCookie", "SingletonLock"])
    await unlink(path.join(directory, name)).catch((error) => {
      if (!failedWith(error, "ENOENT")) throw error;
    });
}

/**
 * Whether the lock's process has exactly this profile open. The computer's name in the lock says
 * nothing: it can have changed since, and the number can belong to another program by now.
 */
async function stillOpen(owner: string, directory: string): Promise<boolean> {
  const dash = owner.lastIndexOf("-");
  const pid = owner.slice(dash + 1);
  if (dash <= 0 || !/^[1-9]\d*$/u.test(pid)) return false;
  const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch((error) => {
    if (failedWith(error, "ENOENT", "ESRCH")) return "";
    throw error;
  });
  return command.split("\0").includes(`--user-data-dir=${directory}`);
}

export async function initializeNativePreferences(directory: string): Promise<void> {
  if (!path.isAbsolute(directory)) throw new Error("Native profile directory must be absolute.");
  await clearLeftSingleton(directory);
  // The runtime holds the root lock and this profile's lifecycle lane, with no
  // browser owning this directory. Chromium defers tab restore to the first
  // window; Opensteer's durable tab descriptors are the only tab-restore authority.
  // Chromium 160+ also stores encrypted session-restore files in Sessions_Encrypted.
  for (const folder of TAB_RESTORE_DIRECTORIES) {
    const sessions = path.join(directory, "Default", folder);
    const records = await readdir(sessions, { withFileTypes: true }).catch((error) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    });
    for (const record of records) {
      if (!TAB_RESTORE_RECORD_PATTERN.test(record.name)) continue;
      if (!record.isFile()) throw new Error("Chromium tab-restore record is not a regular file.");
      await unlink(path.join(sessions, record.name));
    }
  }
  await mkdir(path.join(directory, "Default"), { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(directory, "Default", "Preferences"),
    JSON.stringify({ session: { restore_on_startup: 1 } }),
    { flag: "wx", mode: 0o600 },
  ).catch((error) => {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  });
}

/**
 * Chromium 151 Storage.setCookies only acknowledges SetCanonicalCookie. A
 * filtered CookieManager::DeleteCookies calls CookieMonster::DeleteMatchingCookies,
 * which awaits FlushStore even for zero matches. Use an unvisited, empty origin:
 * no cookie is removed and no page navigates. This commits the whole cookie jar
 * (including native session cookies) before acknowledging an Opensteer write.
 * It guarantees process-crash durability, not power-loss durability.
 * https://github.com/chromium/chromium/blob/151.0.7922.34/net/cookies/cookie_monster.cc#L873
 */
export async function flushNativeCookies(channel: CDPSession): Promise<void> {
  const host = `${randomUUID()}.invalid`;
  const { cookies } = await channel.send("Network.getAllCookies");
  if (
    cookies.some(
      (cookie) =>
        host === cookie.domain.replace(/^\./u, "") ||
        host.endsWith(`.${cookie.domain.replace(/^\./u, "")}`),
    )
  ) {
    throw new Error("Native cookie flush origin is not empty.");
  }
  await channel.send("Storage.clearDataForOrigin", {
    origin: `https://${host}`,
    storageTypes: "cookies",
  });
}
