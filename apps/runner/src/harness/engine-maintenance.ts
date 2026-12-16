import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
const preference = z.strictObject({
  target: z.string().nullable(),
  nextAttempt: z.number().int().nonnegative(),
  attempts: z.number().int().min(0).max(2),
});
type Preference = z.infer<typeof preference>;

function observedTarget(installation: ResolvedEngineInstallation) {
  return installation.descriptor.update === "available"
    ? (installation.plan?.targetVersion ?? null)
    : null;
}

/**
 * A preference belongs to a particular package installation on this Runner.
 * Persist when a release was first observed so a daily restart cannot prevent
 * updates forever. Only a locally resolved plan can supply a command.
 */
export class AutomaticEngineUpdates {
  readonly #changes = new MutationQueue();
  readonly #root: string;
  constructor(directory: string) {
    this.#root = join(directory, "engine-updates");
  }

  #file(key: string) {
    return join(this.#root, createHash("sha256").update(key).digest("hex") + ".json");
  }

  async #read(key: string): Promise<Preference | undefined> {
    try {
      return preference.parse(JSON.parse(await readFile(this.#file(key), "utf8")));
    } catch {
      // A missing or unreadable preference never grants permission.
      return undefined;
    }
  }

  async #save(key: string, record: Preference) {
    await ensurePrivateDirectory(this.#root);
    const destination = this.#file(key);
    const temporary = destination + "." + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  set(installation: ResolvedEngineInstallation, enabled: boolean) {
    return this.#changes.run(async () => {
      const key = installation.plan?.installationKey;
      if (!key) throw new Error("This installation does not support automatic updates.");
      if (!enabled) return rm(this.#file(key), { force: true });
      if (!(await this.#read(key))) {
        await this.#save(key, {
          target: observedTarget(installation),
          nextAttempt: Date.now() + day,
          attempts: 0,
        });
      }
    });
  }

  /** Recheck the exact release inside the update reservation before counting an attempt. */
  inspect(installation: ResolvedEngineInstallation, claim = false) {
    return this.#changes.run(async () => {
      const key = installation.plan?.installationKey;
      if (!key) return { enabled: undefined, due: false };
      const record = await this.#read(key);
      if (!record) return { enabled: false, due: false };
      // An offline registry says nothing about whether a release was withdrawn.
      // Retain its observation time and retry count until it can be checked.
      if (installation.descriptor.latestVersion === null) return { enabled: true, due: false };
      const target = observedTarget(installation);
      const now = Date.now();
      if (record.target !== target || record.nextAttempt > now + day) {
        await this.#save(key, { target, nextAttempt: now + day, attempts: 0 });
        return { enabled: true, due: false };
      }
      const due = target !== null && record.attempts < 2 && record.nextAttempt <= now;
      if (claim && due)
        await this.#save(key, { target, nextAttempt: now + day, attempts: record.attempts + 1 });
      return { enabled: true, due };
    });
  }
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
