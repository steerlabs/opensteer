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

  it("writes a coarse code synchronously and removes the file once consumed", async () => {
    const dir = await tempDir();
    expect(await consumeCrashMarker(dir)).toBeNull();

    writeCrashMarkerSync(dir, "uncaught_exception");
    expect(await consumeCrashMarker(dir)).toBe("uncaught_exception");
    expect(await consumeCrashMarker(dir)).toBeNull();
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
