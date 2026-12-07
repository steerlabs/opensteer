import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  UiPhoneRuntimeVersionsSchema,
  uiPhoneRuntimesPerPlatform,
  type UiPhoneRuntimeVersions,
} from "@opensteer/protocol";
import type { MobileUiPlatform } from "./expo-updates.js";

/** A phone that keeps reporting the same runtime refreshes when it was seen at most this often. */
const refreshMs = 24 * 60 * 60 * 1_000;

/**
 * The distinct runtime versions each platform's phones reported, most recently seen first: what
 * an agent publishes a mobile build for. A file beside the builds rather than a table: it is a
 * cache the next phone that checks in refills, so a missing or corrupt file reads as no phone yet,
 * and one that could not be read is read again next time.
 */
export class PhoneRuntimes {
  readonly #path: string;
  readonly #directory: string;
  readonly #now: () => Date;
  readonly #appeared: ((platform: MobileUiPlatform, runtimeVersion: string) => void) | undefined;
  #cached: Promise<UiPhoneRuntimeVersions> | undefined;
  #writes: Promise<void> = Promise.resolve();

  constructor(
    directory: string,
    now: () => Date = () => new Date(),
    /** A runtime this Home had not seen on that platform was recorded: the app was updated. */
    appeared?: (platform: MobileUiPlatform, runtimeVersion: string) => void,
  ) {
    this.#directory = directory;
    this.#path = join(directory, "phone-runtime-versions.json");
    this.#now = now;
    this.#appeared = appeared;
  }

  /** What phones reported, including a report a moment ago. */
  async read(): Promise<UiPhoneRuntimeVersions> {
    await this.#writes;
    return this.#read();
  }

  /** Records what a phone runs, in the background: a failure only loses this report. */
  saw(platform: MobileUiPlatform, runtimeVersion: string): void {
    const now = this.#now();
    this.#writes = this.#writes
      .then(() => this.#saw(platform, runtimeVersion, now))
      .catch((error: unknown) =>
        console.warn("Could not record the runtime version a phone reported", error),
      );
  }

  #read(): Promise<UiPhoneRuntimeVersions> {
    this.#cached ??= readFile(this.#path, "utf8").then(
      (text) => {
        try {
          const parsed = UiPhoneRuntimeVersionsSchema.safeParse(JSON.parse(text));
          return parsed.success ? parsed.data : {};
        } catch {
          return {};
        }
      },
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#cached = undefined;
        return {};
      },
    );
    return this.#cached;
  }

  /**
   * Most recently seen first, which is the one an agent publishes for: written when a runtime
   * other than the first reports, and for the first only when it was last written a day ago.
   */
  async #saw(platform: MobileUiPlatform, runtimeVersion: string, now: Date) {
    const phones = await this.#read();
    const known = phones[platform] ?? [];
    const seen = known.find((entry) => entry.runtimeVersion === runtimeVersion);
    if (seen === known[0] && seen && now.getTime() - Date.parse(seen.seenAt) < refreshMs) return;
    const next: UiPhoneRuntimeVersions = {
      ...phones,
      [platform]: [
        { runtimeVersion, seenAt: now.toISOString() },
        ...known.filter((entry) => entry !== seen),
      ]
        .sort((a, b) => Date.parse(b.seenAt) - Date.parse(a.seenAt))
        .slice(0, uiPhoneRuntimesPerPlatform),
    };
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const partial = `${this.#path}.${randomUUID()}.tmp`;
    try {
      await writeFile(partial, JSON.stringify(next), { mode: 0o600 });
      await rename(partial, this.#path);
    } finally {
      await rm(partial, { force: true });
    }
    // Only what reached the file: a failed write leaves what was read before.
    this.#cached = Promise.resolve(next);
    if (!seen) this.#appeared?.(platform, runtimeVersion);
  }
}
