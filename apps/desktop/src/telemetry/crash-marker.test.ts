import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consumeCrashMarker, writeCrashMarkerSync } from "./crash-marker.js";

describe("telemetry crash marker", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-crash-marker-"));
    dirs.push(dir);
    return dir;
  }

  it("writes coarse code, appVersion, and occurredAt synchronously and removes the file once consumed", async () => {
    const dir = await tempDir();
    expect(await consumeCrashMarker(dir)).toBeNull();

    const crashedAt = new Date("2026-12-02T19:45:00.000Z");
    writeCrashMarkerSync(dir, "uncaught_exception", {
      appVersion: "0.1.740-insider",
      occurredAt: crashedAt,
    });
    expect(await consumeCrashMarker(dir)).toEqual({
      code: "uncaught_exception",
      appVersion: "0.1.740-insider",
      occurredAt: "2026-12-02T19:45:00.000Z",
    });
    expect(await consumeCrashMarker(dir)).toBeNull();

    // Backward-compatible with legacy code-only marker files.
    await writeFile(
      path.join(dir, "telemetry-crash-marker.json"),
      JSON.stringify({ code: "startup_failed" }),
      "utf8",
    );
    expect(await consumeCrashMarker(dir)).toEqual({ code: "startup_failed" });
  });

  it("deletes and ignores corrupt or unknown crash markers", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "telemetry-crash-marker.json");
    await writeFile(file, "{not-json", "utf8");
    expect(await consumeCrashMarker(dir)).toBeNull();

    await writeFile(file, JSON.stringify({ code: "stack_trace_leak" }), "utf8");
    expect(await consumeCrashMarker(dir)).toBeNull();
  });
});
