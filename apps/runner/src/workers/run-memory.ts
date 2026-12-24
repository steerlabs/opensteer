import type { RunId } from "@opensteer/core";
import { signInRenewalsUnderWay } from "@opensteer/harness";
import { runMemoryAllowanceBytes } from "../runtime/warm-engine-pool.js";

const MiB = 1024 ** 2;
// A sign-in renewal runs outside any run's group (about 85 MiB with 2.1.294).
const signInRenewalBytes = 128 * MiB;
// Leave room for the Runner, browser and OS during a burst on the computer.
const computerReserve = 768 * MiB;

/**
 * What a Run about to start needs free on a Cloud Computer, where many start in the same moment:
 * the ones just started have not taken their memory yet, so each counts in full until it ends.
 */
export class RunMemory {
  readonly #runs = new Set<RunId>();
  readonly #each: number;
  readonly #reserve: number;

  constructor(totalBytes: number) {
    this.#each = Math.min(runMemoryAllowanceBytes, Math.floor((totalBytes * 3) / 8));
    this.#reserve = Math.min(computerReserve, Math.floor((totalBytes * 3) / 16));
  }

  required(): number {
    return (
      this.#each * (this.#runs.size + 1) +
      this.#reserve +
      signInRenewalsUnderWay().length * signInRenewalBytes
    );
  }

  started(runId: RunId): void {
    this.#runs.add(runId);
  }

  ended(runId: RunId): void {
    this.#runs.delete(runId);
  }
}
