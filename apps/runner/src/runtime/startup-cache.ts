import type { EngineVersionCache } from "@opensteer/harness";
import type { RunnerDeviceForm } from "@opensteer/protocol";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const startupCacheSchemaVersion = 1;
const maximumCachedVersions = 64;

const StartupCacheSchema = z.object({
  schemaVersion: z.literal(startupCacheSchemaVersion),
  verifiedNode: z
    .object({
      fingerprint: z.string(),
    })
    .optional(),
  macDevice: z
    .object({
      model: z.string(),
      form: z.enum(["laptop", "desktop", "compact", "server", "phone"]).nullable(),
    })
    .optional(),
  cliVersions: z.record(z.string(), z.string()).default({}),
});

type StartupCachePayload = z.infer<typeof StartupCacheSchema>;

/**
 * Lightweight, stat-validated disk cache for immutable/slow Runner startup facts
 * (verified Node executable, macOS hardware chassis form, and CLI binary versions).
 * Every entry is keyed by file `(path, ino, size, mtimeMs)` or hardware model so
 * upgrades and replacements automatically miss without manual invalidation.
 */
export class RunnerStartupCache implements EngineVersionCache {
  readonly #path: string;
  #data: StartupCachePayload;
  #dirty = false;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #saving: Promise<void> = Promise.resolve();

  private constructor(filePath: string, data: StartupCachePayload) {
    this.#path = filePath;
    this.#data = data;
  }

  static async load(dataDirectory: string): Promise<RunnerStartupCache> {
    const filePath = join(dataDirectory, "private", "startup-cache.v1.json");
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = StartupCacheSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        return new RunnerStartupCache(filePath, parsed.data);
      }
    } catch {
      // Missing or corrupt cache falls back cleanly to cold discovery.
    }
    return new RunnerStartupCache(filePath, {
      cliVersions: {},
      schemaVersion: startupCacheSchemaVersion,
    });
  }

  get(key: string): string | undefined {
    return this.#data.cliVersions[key];
  }

  set(key: string, version: string): void {
    if (this.#data.cliVersions[key] === version) return;
    const entries = Object.entries(this.#data.cliVersions).filter(([existing]) => existing !== key);
    if (entries.length >= maximumCachedVersions) {
      entries.splice(0, entries.length - maximumCachedVersions + 1);
    }
    entries.push([key, version]);
    this.#data = {
      ...this.#data,
      cliVersions: Object.fromEntries(entries),
    };
    this.#scheduleSave();
  }

  delete(key: string): void {
    if (!(key in this.#data.cliVersions)) return;
    const next = { ...this.#data.cliVersions };
    delete next[key];
    this.#data = { ...this.#data, cliVersions: next };
    this.#scheduleSave();
  }

  clear(): void {
    if (Object.keys(this.#data.cliVersions).length === 0) return;
    this.#data = { ...this.#data, cliVersions: {} };
    this.#scheduleSave();
  }

  executableFingerprint(executable: string): Promise<string | undefined> {
    return executableFingerprint(executable);
  }

  isNodeFingerprintVerified(fingerprint: string | undefined): boolean {
    return fingerprint !== undefined && this.#data.verifiedNode?.fingerprint === fingerprint;
  }

  async isNodeVerified(executable: string): Promise<boolean> {
    return this.isNodeFingerprintVerified(await executableFingerprint(executable));
  }

  async recordNodeVerified(executable: string, expectedFingerprint?: string): Promise<void> {
    // When the caller explicitly supplied a pre-verification fingerprint slot and
    // it was unavailable (`undefined`), refuse to certify a subsequently appearing file.
    if (arguments.length >= 2 && expectedFingerprint === undefined) return;
    const fingerprint = await executableFingerprint(executable);
    if (!fingerprint) return;
    if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) return;
    if (this.#data.verifiedNode?.fingerprint === fingerprint) return;
    this.#data = { ...this.#data, verifiedNode: { fingerprint } };
    this.#scheduleSave();
  }

  macDeviceForm(model: string): RunnerDeviceForm | null | undefined {
    return this.#data.macDevice?.model === model ? this.#data.macDevice.form : undefined;
  }

  recordMacDeviceForm(model: string, form: RunnerDeviceForm | null): void {
    if (this.#data.macDevice?.model === model && this.#data.macDevice.form === form) return;
    this.#data = { ...this.#data, macDevice: { form, model } };
    this.#scheduleSave();
  }

  async flush(): Promise<void> {
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = undefined;
    }
    if (this.#dirty) {
      await this.#persist();
    }
    await this.#saving;
  }

  #scheduleSave(): void {
    this.#dirty = true;
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      void this.#persist();
    }, 100);
    this.#saveTimer.unref();
  }

  #persist(): Promise<void> {
    if (!this.#dirty) return this.#saving;
    this.#dirty = false;
    const snapshot = JSON.stringify(this.#data);
    this.#saving = this.#saving
      .catch(() => undefined)
      .then(async () => {
        const dir = dirname(this.#path);
        await mkdir(dir, { mode: 0o700, recursive: true });
        const temporary = `${this.#path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, `${snapshot}\n`, { mode: 0o600 });
          await rename(temporary, this.#path);
        } catch (error) {
          await unlink(temporary).catch(() => undefined);
          throw error;
        }
      })
      .catch(() => undefined);
    return this.#saving;
  }
}

async function executableFingerprint(executable: string): Promise<string | undefined> {
  const real = await realpath(executable).catch(() => executable);
  const details = await stat(real).catch(() => undefined);
  if (!details?.isFile()) return undefined;
  return `${real}\0${details.dev}\0${details.ino}\0${details.size}\0${details.mtimeMs}\0${details.ctimeMs}\0${details.mode}`;
}
