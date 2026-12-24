import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  compareRevisionVersions,
  spawnSupervised,
  type EngineInstallPlan,
  type EngineUpdatePlan,
  type ResolvedEngineInstallation,
} from "@opensteer/harness";
import type { HarnessInstallation } from "@opensteer/protocol";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import { z } from "zod";

const day = 86_400_000;
const preference = z.strictObject({ enabled: z.boolean() });
const schedule = z.strictObject({
  target: z.string().nullable(),
  nextAttempt: z.number().int().nonnegative(),
  attempts: z.number().int().min(0).max(2),
});
type Schedule = z.infer<typeof schedule>;

function observedTarget(installation: ResolvedEngineInstallation) {
  return installation.descriptor.update === "available"
    ? (installation.plan?.targetVersion ?? null)
    : null;
}

async function readRecord<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  try {
    return schema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch {
    // A missing or unreadable record never grants permission.
    return undefined;
  }
}

async function writeRecord(file: string, record: unknown) {
  await ensurePrivateDirectory(dirname(file));
  const temporary = file + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * This computer's one automatic-updates preference, off until the person turns
 * it on, or on until they turn it off (`onByDefault`) where nobody else keeps
 * the computer current. It covers every installation a package manager can move to an exact
 * version. Each of those keeps its own schedule, persisted from when its
 * release was first observed so a daily restart cannot put an update off
 * forever. Only a locally resolved plan can supply a command.
 */
export class AutomaticEngineUpdates {
  readonly #changes = new MutationQueue();
  readonly #preference: string;
  readonly #schedules: string;
  readonly #onByDefault: boolean;
  #enabled: boolean | undefined;
  constructor(directory: string, onByDefault = false) {
    this.#onByDefault = onByDefault;
    this.#preference = join(directory, "engine-updates.json");
    this.#schedules = join(directory, "engine-updates");
  }

  #schedule(key: string) {
    return join(this.#schedules, createHash("sha256").update(key).digest("hex") + ".json");
  }

  async #isEnabled(): Promise<boolean> {
    // A preference that is there and can't be read may have said no.
    this.#enabled ??=
      (await readRecord(this.#preference, preference))?.enabled ??
      (this.#onByDefault && !existsSync(this.#preference));
    return this.#enabled;
  }

  /**
   * The preference as last read or set. Known by the time any installation
   * reports it, since reporting it is what reads it.
   */
  get current(): boolean | undefined {
    return this.#enabled;
  }

  /** A change starts every engine's wait again, so turning it on never updates at once. */
  setEnabled(enabled: boolean): Promise<void> {
    return this.#changes.run(async () => {
      if ((await this.#isEnabled()) === enabled) return;
      await rm(this.#schedules, { force: true, recursive: true });
      await writeRecord(this.#preference, { enabled });
      this.#enabled = enabled;
    });
  }

  /** Recheck the exact release inside the update reservation before counting an attempt. */
  inspect(installation: ResolvedEngineInstallation, claim = false) {
    return this.#changes.run(async () => {
      const key = installation.plan?.installationKey;
      if (!key) return { enabled: undefined, due: false };
      if (!(await this.#isEnabled())) return { enabled: false, due: false };
      const file = this.#schedule(key);
      const record: Schedule | undefined = await readRecord(file, schedule);
      const target = observedTarget(installation);
      const now = Date.now();
      if (!record) {
        await writeRecord(file, { target, nextAttempt: now + day, attempts: 0 });
        return { enabled: true, due: false };
      }
      // An offline registry says nothing about whether a release was withdrawn.
      // Retain its observation time and retry count until it can be checked.
      if (installation.descriptor.latestVersion === null) return { enabled: true, due: false };
      if (record.target !== target || record.nextAttempt > now + day) {
        await writeRecord(file, { target, nextAttempt: now + day, attempts: 0 });
        return { enabled: true, due: false };
      }
      const due = target !== null && record.attempts < 2 && record.nextAttempt <= now;
      if (claim && due)
        await writeRecord(file, { target, nextAttempt: now + day, attempts: record.attempts + 1 });
      return { enabled: true, due };
    });
  }
}

/** The same installer with the version from before, where the plan names an exact one. */
export function previousVersionPlan(
  plan: EngineUpdatePlan,
  version: string,
): EngineUpdatePlan | undefined {
  const target = plan.targetVersion && `@${plan.targetVersion}`;
  if (!target || !plan.args.some((argument) => argument.endsWith(target))) return undefined;
  return {
    ...plan,
    args: plan.args.map((argument) =>
      argument.endsWith(target) ? `${argument.slice(0, -target.length)}@${version}` : argument,
    ),
    targetVersion: version,
  };
}

/** Exit code zero only says the installer finished. Verify the CLI the Runner will actually use. */
export function verifyEngineUpdate(
  previous: HarnessInstallation,
  plan: EngineUpdatePlan,
  current: HarnessInstallation | undefined,
): HarnessInstallation {
  if (!current)
    throw new Error(
      "The update finished, but the CLI could not be found. Check the installation on this computer.",
    );
  const expected = plan.targetVersion ?? previous.latestVersion;
  if (current.version === previous.version) {
    // Some vendor updaters are also the only way to check for a release.
    if (!expected && previous.update === "unknown" && current.update !== "available")
      return { ...current, detail: `The installer left version ${current.version} unchanged.` };
    throw new Error(
      `The installer finished but the CLI is still at ${current.version}. Check for another installation on this computer.`,
    );
  }
  if (
    compareRevisionVersions(current.version, previous.version) < 0 ||
    (plan.targetVersion
      ? current.version !== plan.targetVersion
      : expected && compareRevisionVersions(current.version, expected) < 0) ||
    (current.update === "available" && !current.latestVersion)
  ) {
    throw new Error(
      `The CLI reports ${current.version}${expected ? `, expected ${expected}` : ""}. Check the installation on this computer.`,
    );
  }
  return current;
}

/**
 * An updater holds the engine's maintenance reservation, refusing its Runs and
 * sign-ins, until it ends. Long enough for Homebrew to refresh itself and then
 * download a few hundred megabytes on a slow home link; ending a healthy
 * install midway can leave the engine broken.
 */
const engineUpdateDeadlineMs = 15 * 60_000;
const engineUpdateOutputGraceMs = 1_000;

async function collectProcessOutput(chunks: AsyncIterable<Buffer>): Promise<string> {
  const values: Buffer[] = [];
  for await (const chunk of chunks) values.push(chunk);
  return Buffer.concat(values).toString("utf8");
}

export async function runEngineMaintenance(
  action: "install" | "update",
  plan: EngineInstallPlan | EngineUpdatePlan,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const child = spawnSupervised({
    args: plan.args,
    cwd: process.cwd(),
    environment: plan.environment,
    executable: plan.executable,
    maxOutputBytes: 16 * 1_024,
    signal,
  });
  let expired = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let outputGrace: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    deadline = setTimeout(() => {
      expired = true;
      resolve(undefined);
    }, engineUpdateDeadlineMs);
  });
  // Drained and dropped: an updater can echo its environment, secrets
  // included, so its output reaches no log and no report.
  const output = Promise.all([
    collectProcessOutput(child.stdout),
    collectProcessOutput(child.stderr),
  ]);
  void output.catch(() => undefined);
  try {
    const exit = await Promise.race([child.exited, timedOut]);
    let collected: readonly [string, string] | undefined;
    if (exit) {
      collected = await Promise.race([
        output,
        timedOut,
        new Promise<undefined>((resolve) => {
          outputGrace = setTimeout(() => resolve(undefined), engineUpdateOutputGraceMs);
        }),
      ]);
    }
    if (expired || !exit) throw new Error(`The ${action} didn't finish in time.`);
    if (exit.code !== 0) {
      const stderr = collected?.[1] ?? "";
      if (
        action === "install" &&
        exit.code === 127 &&
        /\bcurl\b[^a-z0-9]*(?:command )?not found/iu.test(stderr)
      ) {
        throw new Error("Could not install because curl is not available on this computer.");
      }
      throw new Error(
        `${action === "install" ? "Installer" : "Updater"} exited with code ${exit.code ?? "unknown"}`,
      );
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(outputGrace);
    try {
      await child.terminate(0).catch((error: unknown) => {
        if (!expired) throw error;
      });
    } finally {
      child.child.stdout.destroy();
      child.child.stderr.destroy();
      await output.catch(() => undefined);
    }
  }
}
