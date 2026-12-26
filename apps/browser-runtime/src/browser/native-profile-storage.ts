import { randomUUID } from "node:crypto";
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CDPSession } from "playwright-core";

const TAB_RESTORE_RECORD_PATTERN =
  /^(?:Session_.*|Tabs_.*|Current Session|Last Session|Current Tabs|Last Tabs)$/u;
const TAB_RESTORE_DIRECTORIES = ["Sessions", "Sessions_Encrypted"] as const;

export async function initializeNativePreferences(directory: string): Promise<void> {
  if (!path.isAbsolute(directory)) throw new Error("Native profile directory must be absolute.");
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
