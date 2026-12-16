import { readPrivateFileText } from "@opensteer/shared/atomicPrivateFile";
import type { HarnessObservedConnection, HarnessWorkerEligibility } from "./types.js";

/** A sign-in file being rewritten is read again after these pauses. */
const readPausesMs = [50, 150, 400] as const;

const pauseMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Result of reading a private JSON sign-in file, after retrying transient rewrite errors. */
export type PrivateJsonRead =
  | { readonly state: "ok"; readonly value: unknown }
  | { readonly state: "missing" }
  | { readonly state: "unreadable" };

/**
 * Reads a private JSON sign-in file, retrying briefly when the engine may be
 * mid-rewrite. Missing files resolve to `"missing"`; unreadable, exposed, or
 * truncated files resolve to `"unreadable"` after the retry pauses.
 */
export async function readPrivateJsonFile(
  file: string,
  maxBytes: number,
  wait: (ms: number) => Promise<void> = pauseMs,
): Promise<PrivateJsonRead> {
  const invalid = () => new Error("Cannot read private JSON file");
  for (let attempt = 0; ; attempt += 1) {
    let result: PrivateJsonRead;
    try {
      const text = await readPrivateFileText(file, maxBytes, { exposed: invalid, invalid });
      result = text === undefined ? { state: "missing" } : { state: "ok", value: JSON.parse(text) };
    } catch {
      result = { state: "unreadable" };
    }
    const pause = readPausesMs[attempt];
    if (result.state !== "unreadable" || pause === undefined) return result;
    await wait(pause);
  }
}

/**
 * A subscription is eligible only for an engine whose worker runs are given
 * nothing that renews: the computer stays the only place it is renewed, and
 * the engine Opensteer starts on a worker is pointed away from the sign-in
 * files in the shared home.
 */
export function workerEligibility(
  kind: HarnessObservedConnection["authKind"],
  options?: { readonly subscription: true },
): HarnessWorkerEligibility {
  if (
    kind === "api-key" ||
    kind === "cloud-identity" ||
    (kind === "subscription" && options?.subscription)
  ) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: "This sign-in cannot be used on a worker. Use an account with an API key.",
  };
}
