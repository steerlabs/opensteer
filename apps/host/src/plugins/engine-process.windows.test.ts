import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  engineProcessGroupGone,
  engineProcessNamespace,
  superviseEngine,
  type EngineProcess,
} from "./engine-process.js";

const supervisor = process.env[processSupervisorExecutableVariable]!;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "engine process-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** An engine in the middle of its work, with the worker it started, as the Home records it. */
async function startEngine() {
  const entry = join(root, "engine.mjs");
  await writeFile(
    entry,
    `
    import { spawn } from "node:child_process";
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    process.on("message", () => process.send("working"));
  `,
  );
  const engine = superviseEngine(supervisor, pathToFileURL(entry), []);
  const working = once(engine.child, "message");
  engine.child.send("work");
  await working;
  const namespace = await engineProcessNamespace();
  expect(namespace).toMatch(/^[0-9a-f]{64}$/u);
  const record: EngineProcess = {
    launchId: "launch",
    namespace: namespace!,
    ...(await engine.target),
  };
  return { engine, record, namespace: namespace! };
}

it("holds an engine for gone once it was killed, and never while it runs", async () => {
  const { engine, record, namespace } = await startEngine();
  try {
    // A Home that restarts asks anew, and finds the same start of Windows.
    expect(await engineProcessNamespace()).toBe(namespace);
    expect(await engineProcessGroupGone(record, namespace)).toBe(false);

    process.kill(record.pid, "SIGKILL");
    await engine.closed;
    await vi.waitFor(async () =>
      expect(await engineProcessGroupGone(record, namespace)).toBe(true),
    );
  } finally {
    await engine.force();
  }
});

it("knows a process that got an engine's number from the engine", async () => {
  const { engine, record, namespace } = await startEngine();
  try {
    // The numbers are in use, by processes that started later than the engine of this record.
    const earlier = record.tree!.replace(
      /@(\d+)/gu,
      (_, start: string) => `@${BigInt(start) - 1n}`,
    );
    expect(earlier).not.toBe(record.tree);
    expect(await engineProcessGroupGone({ ...record, tree: earlier }, namespace)).toBe(true);
    expect(await engineProcessGroupGone(record, namespace)).toBe(false);
  } finally {
    await engine.force();
  }
});

it("never holds an engine for gone when nobody can tell", async () => {
  const { engine, record, namespace } = await startEngine();
  await engine.force();
  await engine.closed;
  await vi.waitFor(async () => expect(await engineProcessGroupGone(record, namespace)).toBe(true));

  // Another start of Windows or another computer, an engine nobody described, an unreadable one.
  expect(await engineProcessGroupGone({ ...record, namespace: "earlier" }, namespace)).toBe(false);
  expect(await engineProcessGroupGone({ ...record, namespace: "same" }, "same")).toBe(false);
  expect(await engineProcessGroupGone(record, null)).toBe(false);
  const { tree: _, ...undescribed } = record;
  expect(await engineProcessGroupGone(undescribed, namespace)).toBe(false);
  expect(await engineProcessGroupGone({ ...record, tree: "engine" }, namespace)).toBe(false);
  // The supervisor is missing, or answers nothing.
  vi.stubEnv(processSupervisorExecutableVariable, join(root, "missing.exe"));
  expect(await engineProcessNamespace()).toBeNull();
  expect(await engineProcessGroupGone(record, namespace)).toBe(false);
  vi.stubEnv(processSupervisorExecutableVariable, "");
  expect(await engineProcessNamespace()).toBeNull();
  expect(await engineProcessGroupGone(record, namespace)).toBe(false);
});
