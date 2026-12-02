import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { TelemetryAppVersionSchema } from "@opensteer/control-plane-protocol/telemetry";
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
  appVersion: TelemetryAppVersionSchema.optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
});

export interface TelemetryCrashMarker {
  readonly code: TelemetryCrashCode;
  readonly appVersion?: string;
  readonly occurredAt?: string;
}

const crashMarkerFilename = "telemetry-crash-marker.json";

/**
 * Synchronously leaves a tiny coarse crash marker (enum code plus bounded app
 * version and timestamp — never stack traces, messages, or paths) so the next
 * launch can attribute the crash to the exact version that crashed even if an
 * update installed in between.
 */
export function writeCrashMarkerSync(
  dataDirectory: string,
  code: TelemetryCrashCode,
  options: { readonly appVersion?: string; readonly occurredAt?: Date } = {},
): void {
  try {
    const parsedVersion =
      options.appVersion !== undefined
        ? TelemetryAppVersionSchema.safeParse(options.appVersion.trim())
        : null;
    const occurredAt = (options.occurredAt ?? new Date()).toISOString();
    const record: TelemetryCrashMarker = {
      code,
      ...(parsedVersion?.success ? { appVersion: parsedVersion.data } : {}),
      occurredAt,
    };
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dataDirectory, crashMarkerFilename), `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Crash handlers must never throw.
  }
}

/**
 * Reads and immediately removes any previous crash marker. Callers feed the
 * returned marker into `telemetry.record(...)`, so if telemetry is disabled or
 * opted out the marker is deleted without sending anything.
 */
export async function consumeCrashMarker(
  dataDirectory: string,
): Promise<TelemetryCrashMarker | null> {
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
    if (!parsed.success) return null;
    return {
      code: parsed.data.code,
      ...(parsed.data.appVersion !== undefined ? { appVersion: parsed.data.appVersion } : {}),
      ...(parsed.data.occurredAt !== undefined ? { occurredAt: parsed.data.occurredAt } : {}),
    };
  } catch {
    return null;
  }
}
