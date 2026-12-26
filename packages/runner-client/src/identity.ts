import {
  createPrivateFileAtomically,
  readPrivateFileText,
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { isNodeError } from "@opensteer/shared/nodeError";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { link, lstat, open, readdir, rm, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  EnvironmentIdSchema,
  RunnerIdSchema,
  createId,
  type EnvironmentId,
  type ProviderContinuationIdentity,
  type RunnerId,
} from "@opensteer/core";
import { z } from "zod";
import { processNamespace } from "@opensteer/shared/processNamespace";

const maximumIdentityBytes = 48 * 1_024;
const IdentityFileSchema = z.strictObject({
  createdAt: z.iso.datetime({ offset: true }),
  /**
   * Null for a computer that runs no agents. A browser or messaging Runner has
   * no work location, and inventing one would make it look dispatchable.
   */
  environmentId: EnvironmentIdSchema.nullable(),
  lastConnectionGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  privateKeyPem: z.string().min(64).max(16_384),
  publicKeyPem: z.string().min(64).max(16_384),
  runnerId: RunnerIdSchema,
  version: z.literal(3),
});

// Version 3 only made environmentId nullable so module-only Runners could omit
// a work location. Existing agent Runners have a non-null version 2 binding;
// accepting that exact shape preserves their enrolled key and Host lineage.
const LegacyIdentityFileSchema = IdentityFileSchema.extend({
  environmentId: EnvironmentIdSchema,
  version: z.literal(2),
});
const PersistedIdentityFileSchema = z.union([IdentityFileSchema, LegacyIdentityFileSchema]);

export interface RunnerIdentity {
  readonly createdAt: string;
  readonly environmentId: EnvironmentId | null;
  readonly lastConnectionGeneration: number;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly publicKeyPem: string;
  readonly runnerId: RunnerId;
  readonly version: 3;
}

export interface RunnerIdentityOptions {
  readonly dataDirectory: string;
  readonly environmentId?: EnvironmentId;
  /** True for a Runner with no agents module, which needs no work location. */
  readonly environmentless?: boolean;
  readonly runnerId?: RunnerId;
}

export interface RunnerIdentityDescriptor {
  readonly enrolled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly runnerId: RunnerId;
}

/** The Runner-private continuation source the Runner composes for one profile. */
interface ProviderContinuationSource {
  readonly continuationKey: string;
  readonly driverKind: ProviderContinuationIdentity["driverKind"];
}

export type ProviderContinuationIdentityProjector = (
  identity: ProviderContinuationSource,
) => ProviderContinuationIdentity;

/**
 * Replace a provider's private state-store path with a stable Runner-scoped
 * identifier before it crosses the Runner boundary. Signing makes the value
 * deterministic for this persisted Runner identity without making filesystem
 * paths guessable from public Runner metadata.
 */
export function providerContinuationIdentityProjector(
  privateKey: KeyObject,
): ProviderContinuationIdentityProjector {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new TypeError("Provider continuation projection requires the Runner Ed25519 private key");
  }
  return (identity) => {
    const transcript = Buffer.from(
      JSON.stringify([
        "opensteer-provider-continuation-identity-v1",
        identity.driverKind,
        identity.continuationKey,
      ]),
      "utf8",
    );
    const fingerprint = createHash("sha256")
      .update(sign(null, transcript, privateKey))
      .digest("base64url");
    return {
      continuationKey: `runner:v1:${fingerprint}`,
      driverKind: identity.driverKind,
    };
  };
}

export async function inspectRunnerIdentity(
  dataDirectory: string,
): Promise<RunnerIdentityDescriptor | null> {
  const identity = await readIdentity(join(resolve(dataDirectory), "identity.json"), false);
  return identity
    ? {
        enrolled: identity.lastConnectionGeneration > 0,
        environmentId: identity.environmentId,
        runnerId: identity.runnerId,
      }
    : null;
}

export class FileRunnerIdentityStore {
  readonly #directory: string;
  readonly #environmentId: EnvironmentId | undefined;
  readonly #environmentless: boolean;
  readonly #identityPath: string;
  readonly #runnerId: RunnerId | undefined;

  constructor(options: RunnerIdentityOptions) {
    this.#directory = resolve(options.dataDirectory);
    this.#environmentId = options.environmentId;
    this.#environmentless = options.environmentless ?? false;
    this.#identityPath = join(this.#directory, "identity.json");
    this.#runnerId = options.runnerId;
  }

  async loadOrCreate(): Promise<RunnerIdentity> {
    await securePrivateDirectory(this.#directory);
    const existing = await readIdentity(this.#identityPath, true);
    if (existing) {
      assertConfiguredIdentity(existing, this.#runnerId ? { runnerId: this.#runnerId } : {});
      if (!this.#environmentless && existing.environmentId === null) {
        const file = IdentityFileSchema.parse({
          createdAt: existing.createdAt,
          lastConnectionGeneration: existing.lastConnectionGeneration,
          publicKeyPem: existing.publicKeyPem,
          runnerId: existing.runnerId,
          version: 3,
          environmentId: this.#environmentId ?? createId("environment"),
          privateKeyPem: existing.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        });
        await replacePrivateFileAtomically(
          this.#identityPath,
          `${JSON.stringify(file, undefined, 2)}\n`,
        );
        return this.loadOrCreate();
      }
      assertConfiguredIdentity(existing, {
        ...(this.#environmentId ? { environmentId: this.#environmentId } : {}),
        ...(this.#runnerId ? { runnerId: this.#runnerId } : {}),
      });
      return existing;
    }

    const pair = generateKeyPairSync("ed25519");
    const file = IdentityFileSchema.parse({
      createdAt: new Date().toISOString(),
      environmentId: this.#environmentless
        ? null
        : (this.#environmentId ?? createId("environment")),
      lastConnectionGeneration: 0,
      privateKeyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId: this.#runnerId ?? createId("runner"),
      version: 3,
    });
    await createPrivateFileAtomically(
      this.#identityPath,
      `${JSON.stringify(file, undefined, 2)}\n`,
    );
    const stored = await readIdentity(this.#identityPath, false);
    if (!stored) throw new Error("Runner identity disappeared after it was created");
    assertConfiguredIdentity(stored, {
      ...(this.#environmentId ? { environmentId: this.#environmentId } : {}),
      ...(this.#runnerId ? { runnerId: this.#runnerId } : {}),
    });
    return stored;
  }

  async acceptHostConnection(input: {
    readonly connectionGeneration: number;
    readonly environmentIds: readonly EnvironmentId[];
    readonly reenrolled: boolean;
    readonly runnerId: RunnerId;
  }): Promise<RunnerIdentity> {
    const current = await readIdentity(this.#identityPath, false);
    if (!current) throw new Error("Runner identity is missing");
    if (input.runnerId !== current.runnerId) {
      throw new Error("Host acknowledged a different Runner identity");
    }
    const acknowledged = current.environmentId === null ? [] : [current.environmentId];
    // A Runner that advertises no agents module is acknowledged with no
    // environment at all, which is not a changed binding: its saved work
    // location stays on disk for the day the same computer runs agents again.
    if (
      input.environmentIds.length > 0 &&
      (input.environmentIds.length !== acknowledged.length ||
        input.environmentIds.some((environmentId, index) => environmentId !== acknowledged[index]))
    ) {
      throw new Error("Host acknowledged a different execution environment binding");
    }
    if (!input.reenrolled && input.connectionGeneration <= current.lastConnectionGeneration) {
      throw new Error("Host Runner connection generation did not advance");
    }
    const file = IdentityFileSchema.parse({
      createdAt: current.createdAt,
      environmentId: current.environmentId,
      lastConnectionGeneration: input.connectionGeneration,
      privateKeyPem: current.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      publicKeyPem: current.publicKeyPem,
      runnerId: current.runnerId,
      version: 3,
    });
    await replacePrivateFileAtomically(
      this.#identityPath,
      `${JSON.stringify(file, undefined, 2)}\n`,
    );
    const stored = await readIdentity(this.#identityPath, false);
    if (!stored) throw new Error("Updated Runner identity is missing");
    return stored;
  }
}

export async function loadOrCreateRunnerIdentity(
  options: RunnerIdentityOptions,
): Promise<RunnerIdentity> {
  return new FileRunnerIdentityStore(options).loadOrCreate();
}

/**
 * How often the owner refreshes its claim on the data directory. A renewal is
 * one `utimes`, so the cadence can be brisk without costing anything.
 */
const lockRenewalIntervalMs = 2_000;

/** Fallback for a lease from an unknown process namespace or an earlier release. */
const lockStaleAfterMs = 15_000;

/**
 * A seam for tests, which cannot afford to wait out the real window. Production
 * always uses the constants above; there is no configuration surface for them.
 */
export interface RunnerDataDirectoryLockTimings {
  readonly renewalIntervalMs?: number;
  readonly staleAfterMs?: number;
}

/** A file as one look found it. Comparing two looks says whether anything touched it in between. */
interface Lease {
  readonly content: string | undefined;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
}

async function look(path: string): Promise<Lease | undefined> {
  try {
    const { ino, mtimeNs } = await lstat(path, { bigint: true });
    return { content: await readIdentityFile(path).catch(() => undefined), ino, mtimeNs };
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function untouched(before: Lease, now: Lease): boolean {
  return before.ino === now.ino && before.mtimeNs === now.mtimeNs;
}

/** The time a released lease carries. Every Runner, earlier ones too, takes it for long expired. */
const released = new Date(0);

const LockOwnerSchema = z.object({
  startedAt: z.iso.datetime(),
  namespace: z.string(),
  pid: z.number().int().positive().max(0x7fffffff),
});

/** Only a missing process in the same namespace proves death. PID reuse tells us nothing. */
function ownerIsDead(content: string | undefined, namespace: string | null): boolean {
  if (!namespace) return false;
  let owner;
  try {
    owner = LockOwnerSchema.parse(JSON.parse(content ?? ""));
  } catch {
    return false;
  }
  if (owner.namespace !== namespace) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return isNodeError(error) && error.code === "ESRCH";
  }
}

/** What `.runner.lock` says once numbered claims decide. It names no owner, so nobody reads one. */
const doorContent = '{"claims":".runner.lock.d"}\n';

async function claimNames(claims: string): Promise<string[]> {
  try {
    return await readdir(claims);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return [];
    throw error;
  }
}

/** Zero when nobody has claimed the directory yet. */
async function highestClaim(claims: string): Promise<number> {
  const names = await claimNames(claims);
  return Math.max(0, ...names.filter((name) => /^[1-9]\d*$/u.test(name)).map(Number));
}

/**
 * Exclusive ownership of a Runner data directory, held as a renewed lease.
 *
 * A process can sleep between any check and the change it makes next, and a path may name another
 * Runner's lease by the time it wakes. So no change here depends on a check still being true:
 *
 * - `.runner.lock.d/<n>` are the claims, and the highest number owns the directory. Taking over is
 *   creating the next number, which only one contender can do. Only numbers below an existing one
 *   are ever deleted, so the highest never goes back and a late claim or deletion changes nothing.
 * - `.runner.lock`, the door, is what earlier Runners look at. It is created only where there is
 *   none and never deleted. The owner writes to it through `<n>.door`, a second name for the very
 *   file it examined, so a late write cannot reach a lease an earlier Runner has put there since.
 *   The next owner deletes that name first, and with it whatever its predecessor had yet to do.
 */
export class RunnerDataDirectoryLock {
  readonly #claim: string;
  readonly #claims: string;
  readonly #directory: string;
  readonly #door: string;
  readonly #number: number;
  readonly #path: string;
  readonly #renewalIntervalMs: number;
  readonly #staleAfterMs: number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #renewal: Promise<void> | undefined;
  #released = false;
  #lostReason: Error | undefined;
  #onLost: ((reason: Error) => void) | undefined;

  private constructor(
    directory: string,
    number: number,
    renewalIntervalMs: number,
    staleAfterMs: number,
  ) {
    this.#directory = directory;
    this.#path = join(directory, ".runner.lock");
    this.#claims = `${this.#path}.d`;
    this.#number = number;
    this.#claim = join(this.#claims, `${number}`);
    this.#door = `${this.#claim}.door`;
    this.#renewalIntervalMs = renewalIntervalMs;
    this.#staleAfterMs = staleAfterMs;
  }

  static async acquire(
    runtimeDirectory: string,
    timings: RunnerDataDirectoryLockTimings = {},
  ): Promise<RunnerDataDirectoryLock> {
    const renewalIntervalMs = timings.renewalIntervalMs ?? lockRenewalIntervalMs;
    const staleAfterMs = timings.staleAfterMs ?? lockStaleAfterMs;
    const directory = resolve(runtimeDirectory);
    await securePrivateDirectory(directory);
    const path = join(directory, ".runner.lock");
    const claims = `${path}.d`;
    const held = new Error(`Another Opensteer Runner is already using ${directory}`);
    const namespace = await processNamespace();
    const deadline = performance.now() + staleAfterMs + renewalIntervalMs;
    const retryMs = Math.max(25, Math.floor(renewalIntervalMs / 4));

    const watch = () => {
      let first: (Lease & { readonly at: number }) | undefined;
      return (lease: Lease | undefined): boolean => {
        if (!lease || lease.mtimeNs === 0n) return true;
        // Renewed or replaced while we watched, so somebody is using the directory.
        if (first && !untouched(first, lease)) throw held;
        first ??= { ...lease, at: performance.now() };
        // PID reuse, earlier leases, unreadable files and other namespaces retain
        // the normal expiry, including a full observation window for clock skew.
        return (
          ownerIsDead(lease.content, namespace) ||
          Date.now() - Number(lease.mtimeNs / 1_000_000n) >= staleAfterMs ||
          performance.now() - first.at >= staleAfterMs
        );
      };
    };
    const claimIsFree = watch();
    const doorIsFree = watch();
    for (;;) {
      const number = await highestClaim(claims);
      const claim = number ? await look(join(claims, `${number}`)) : undefined;
      const door = await look(path);
      // A door that defers to the claims has nothing of its own to say.
      const free = [claimIsFree(claim), door?.content === doorContent || doorIsFree(door)];
      if (free.every(Boolean)) {
        const lock = new RunnerDataDirectoryLock(
          directory,
          number + 1,
          renewalIntervalMs,
          staleAfterMs,
        );
        if (await lock.#take(door, namespace)) {
          lock.#startRenewing();
          return lock;
        }
      }
      if (performance.now() > deadline) throw held;
      await sleep(retryMs);
    }
  }

  /** False when another contender got there first, at the claim or at the door. */
  async #take(examined: Lease | undefined, namespace: string | null): Promise<boolean> {
    const startedAt = new Date(performance.timeOrigin).toISOString();
    const content = `${JSON.stringify({ namespace, pid: process.pid, startedAt })}\n`;
    let taken = false;
    try {
      if (!(await createPrivateFileAtomically(this.#claim, content))) return false;
    } catch (error) {
      // A later owner has already cleared this number away.
      if (isNodeError(error) && error.code === "ENOENT") return false;
      throw error;
    }
    try {
      if ((await highestClaim(this.#claims)) !== this.#number) return false;
      for (const name of await claimNames(this.#claims)) {
        if (Number.parseInt(name, 10) < this.#number) {
          await rm(join(this.#claims, name), { force: true });
        }
      }
      if (!examined) await createPrivateFileAtomically(this.#path, doorContent);
      await link(this.#path, this.#door);
      const door = await look(this.#door);
      if (door?.content !== doorContent) {
        // Someone else's file, and no longer the abandoned one that was examined.
        if (!door || !examined || !untouched(examined, door)) return false;
        await writeDoor(this.#door);
      }
      taken = await this.#refresh();
      return taken;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return false;
      throw error;
    } finally {
      if (!taken) {
        await rm(this.#door, { force: true }).catch(() => undefined);
        await age(this.#claim).catch(() => undefined);
      }
    }
  }

  /**
   * The lease was taken by another process: this Runner no longer owns its data
   * directory and must stop. Registered after `acquire` so the caller can wire
   * it into the same shutdown path as an external abort.
   */
  onLost(listener: (reason: Error) => void): void {
    this.#onLost = listener;
    if (this.#lostReason) listener(this.#lostReason);
  }

  /** Needs no free space, and leaves both files for the next Runner to take at once. */
  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    this.#stopRenewing();
    // A renewal already under way would make the released lease look alive.
    await this.#renewal;
    await age(this.#door);
    await age(this.#claim);
  }

  #startRenewing(): void {
    const timer = setInterval(() => {
      this.#renewal ??= this.#renew().finally(() => {
        this.#renewal = undefined;
      });
    }, this.#renewalIntervalMs);
    // A held lease is not a reason for the process to stay alive.
    timer.unref?.();
    this.#timer = timer;
  }

  #stopRenewing(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Never throws: a renewal that fails leaves the verdict to the next tick. */
  async #renew(): Promise<void> {
    try {
      if (!(await this.#refresh()) && !this.#released) this.#lose();
    } catch {
      // A transient filesystem error is not proof the lease was taken.
    }
  }

  /** Renews first and then looks, so that a true answer still has a whole window ahead of it. */
  async #refresh(): Promise<boolean> {
    for (;;) {
      const now = new Date();
      try {
        await utimes(this.#claim, now, now);
        await utimes(this.#door, now, now);
      } catch (error) {
        // Only a later owner deletes these names.
        if (isNodeError(error) && error.code === "ENOENT") return false;
        throw error;
      }
      if (!(await this.#owns())) return false;
      // Asleep for a window in the middle of looking: the answer describes the past.
      if (Date.now() - now.getTime() < this.#staleAfterMs) return true;
    }
  }

  /** No higher claim, and no earlier Runner has replaced the door. */
  async #owns(): Promise<boolean> {
    if ((await highestClaim(this.#claims)) !== this.#number) return false;
    const [door, ours] = await Promise.all([look(this.#path), look(this.#door)]);
    return door !== undefined && door.ino === ours?.ino;
  }

  #lose(): void {
    if (this.#lostReason) return;
    this.#stopRenewing();
    this.#lostReason = new Error(
      `Another process took the Opensteer Runner lock on ${this.#directory}`,
    );
    this.#onLost?.(this.#lostReason);
  }
}

/** In place, because the file must stay the one that was examined. */
async function writeDoor(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.writeFile(doorContent);
    await handle.truncate(Buffer.byteLength(doorContent));
  } finally {
    await handle.close();
  }
}

/** Gives a lease up. A name the next owner has already deleted needs nothing more. */
async function age(path: string): Promise<void> {
  try {
    await utimes(path, released, released);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
  }
}

function assertConfiguredIdentity(
  identity: RunnerIdentity,
  options: Pick<RunnerIdentityOptions, "environmentId" | "runnerId">,
): void {
  if (options.runnerId && options.runnerId !== identity.runnerId) {
    throw new Error(
      `OPENSTEER_RUNNER_ID does not match the persisted Runner identity (${identity.runnerId})`,
    );
  }
  if (options.environmentId && options.environmentId !== identity.environmentId) {
    throw new Error(
      `OPENSTEER_ENVIRONMENT_ID does not match the persisted Runner identity (${identity.environmentId})`,
    );
  }
}

async function readIdentity(
  path: string,
  upgradeLegacy: boolean,
): Promise<RunnerIdentity | undefined> {
  const content = await readIdentityFile(path);
  if (content === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    throw new Error("Runner identity file contains invalid JSON", { cause: error });
  }
  const file = PersistedIdentityFileSchema.parse(value);
  let privateKey: KeyObject;
  let publicKey: KeyObject;
  try {
    privateKey = createPrivateKey(file.privateKeyPem);
    publicKey = createPublicKey(file.publicKeyPem);
  } catch (error) {
    throw new Error("Runner identity file contains an invalid key", { cause: error });
  }
  if (privateKey.asymmetricKeyType !== "ed25519" || publicKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Runner identity keys must be Ed25519");
  }
  const probe = Buffer.from("opensteer-runner-key-pair-check", "utf8");
  if (!verify(null, probe, publicKey, sign(null, probe, privateKey))) {
    throw new Error("Runner identity key pair does not match");
  }
  if (file.version === 2 && upgradeLegacy) {
    const upgraded = IdentityFileSchema.parse({ ...file, version: 3 });
    await replacePrivateFileAtomically(path, `${JSON.stringify(upgraded, undefined, 2)}\n`);
  }
  return {
    createdAt: file.createdAt,
    environmentId: file.environmentId,
    lastConnectionGeneration: file.lastConnectionGeneration,
    privateKey,
    publicKey,
    publicKeyPem: file.publicKeyPem,
    runnerId: file.runnerId,
    version: 3,
  };
}

async function readIdentityFile(path: string): Promise<string | undefined> {
  return readPrivateFileText(path, maximumIdentityBytes, {
    exposed: () => new Error("Runner identity or lock file must not be accessible by other users"),
    invalid: () => new Error("Runner identity or lock file is invalid"),
  });
}
