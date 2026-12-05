import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { UiBuildIdSchema, type UiBuildId } from "./home-ui-contract.js";

const PreferencesSchema = z.object({
  /** Homes the person chose to see in Opensteer's own UI (View → Standard Opensteer). */
  standard: z.record(z.string(), z.literal(true)).default({}),
  /** Each Home's build last found active, to open with before the Home is asked again. */
  lastBuild: z.record(z.string(), UiBuildIdSchema).default({}),
});
export type HomeUiPreferences = z.infer<typeof PreferencesSchema>;

/** This computer's Home UI choices, one small file. */
export class HomeUiPreferencesFile {
  readonly #file: string;
  #writes: Promise<void> = Promise.resolve();

  constructor(file: string) {
    this.#file = file;
  }

  async read(): Promise<HomeUiPreferences> {
    try {
      return PreferencesSchema.parse(JSON.parse(await readFile(this.#file, "utf8")));
    } catch {
      return { standard: {}, lastBuild: {} };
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

export function preferredStandard(preferences: HomeUiPreferences, deploymentId: string): boolean {
  return preferences.standard[deploymentId] === true;
}

export function lastBuild(preferences: HomeUiPreferences, deploymentId: string): UiBuildId | null {
  return preferences.lastBuild[deploymentId] ?? null;
}
