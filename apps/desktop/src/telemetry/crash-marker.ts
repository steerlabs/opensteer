import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isNodeError } from "@opensteer/shared/nodeError";
import { z } from "zod";

export const TelemetryCrashCodeSchema = z.enum([
  "startup_failed",
  "uncaught_exception",
  "unhandled_rejection",
]);
export type TelemetryCrashCode = z.infer<typeof TelemetryCrashCodeSchema>;

const CrashMarkerFileSchema = z.object({
  code: TelemetryCrashCodeSchema,
});

const crashMarkerFilename = "telemetry-crash-marker.json";

/**
 * Synchronously leaves a tiny coarse crash marker (enum code only — never
 * stack traces, messages, or paths) so the next launch can report the crash
 * if telemetry is enabled.
 */
export function writeCrashMarkerSync(dataDirectory: string, code: TelemetryCrashCode): void {
  try {
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dataDirectory, crashMarkerFilename), `${JSON.stringify({ code })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Crash handlers must never throw.
  }
}

/**
 * Reads and immediately removes any previous crash marker. Callers feed the
 * returned code into `telemetry.record(...)`, so if telemetry is disabled or
 * opted out the marker is deleted without sending anything.
 */
export async function consumeCrashMarker(
  dataDirectory: string,
): Promise<TelemetryCrashCode | null> {
  const file = path.join(dataDirectory, crashMarkerFilename);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    await rm(file, { force: true }).catch(() => undefined);
    return null;
  }

  await rm(file, { force: true }).catch(() => undefined);
  try {
    const parsed = CrashMarkerFileSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.code : null;
  } catch {
    return null;
  }
}
