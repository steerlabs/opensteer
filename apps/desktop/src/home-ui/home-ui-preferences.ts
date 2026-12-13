import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { UiBuildIdSchema } from "./home-ui-contract.js";

const PreferencesSchema = z.object({
  /** A broken or unconfirmed version must not restart from the offline cache. */
  recovery: z
    .record(
      z.string(),
      z.object({
        buildId: UiBuildIdSchema,
        reason: z.enum(["failed", "unsaved"]),
      }),
    )
    .default({}),
  /** Each Home's build last found active, to open with before the Home is asked again. */
  lastBuild: z.record(z.string(), UiBuildIdSchema).default({}),
});
export type HomeUiPreferences = z.infer<typeof PreferencesSchema>;

/** Local boot information only. The Home owns the interface choice. */
export class HomeUiPreferencesFile {
  readonly #file: string;
  #writes: Promise<void> = Promise.resolve();

  constructor(file: string) {
    this.#file = file;
  }

  async read(): Promise<HomeUiPreferences> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.#file, "utf8"));
      const preferences = PreferencesSchema.parse(raw);
      // Drop the former override. Require a fresh Home check before launching a
      // cached build this Mac had explicitly opted out of.
      if (raw && typeof raw === "object" && "standard" in raw) {
        if (raw.standard && typeof raw.standard === "object")
          for (const id of Object.keys(raw.standard)) delete preferences.lastBuild[id];
        await this.write(preferences).catch(() => undefined);
      }
      return preferences;
    } catch {
      return { recovery: {}, lastBuild: {} };
    }
  }

  /** Writes in the order they were asked for; a failed write is reported to its caller only. */
  write(preferences: HomeUiPreferences): Promise<void> {
    const snapshot = JSON.stringify(preferences);
    const write = this.#writes.then(async () => {
      await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      const temporary = `${this.#file}.${randomUUID()}.partial`;
      try {
        await writeFile(temporary, snapshot, { mode: 0o600 });
        await rename(temporary, this.#file);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    });
    this.#writes = write.catch(() => undefined);
    return write;
  }
}
