import { writeFileSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializePrivateFileCommit } from "@opensteer/shared/atomicPrivateFile";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { afterEach, expect, it, vi } from "vitest";
import { syncMemoryPassPrompts } from "./memory-pass-prompts.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(templates: { light?: string; nightly?: string } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "memory-pass-prompts-")));
  dirs.push(root);
  const agentHomePath = join(root, "home");
  const memorySkillPath = join(root, "skill");
  const stateDirectory = join(root, "state");
  await mkdir(agentHomePath, { recursive: true });
  await mkdir(join(memorySkillPath, "references"), { recursive: true });
  await mkdir(stateDirectory, { recursive: true });
  if (templates.light !== undefined) {
    await writeFile(join(memorySkillPath, "references/light-pass.md"), templates.light, "utf8");
  }
  if (templates.nightly !== undefined) {
    await writeFile(join(memorySkillPath, "references/nightly.md"), templates.nightly, "utf8");
  }
  return { root, agentHomePath, memorySkillPath, stateDirectory };
}

it("seeds default prompts on first sync, upgrades untouched defaults, and preserves edited ones", async () => {
  const f = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });

  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: ["light", "nightly"],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: [],
  });
  expect(await readFile(join(f.agentHomePath, "memory/prompts/light.md"), "utf8")).toBe(
    "# Light v1\n",
  );
  expect(await readFile(join(f.agentHomePath, "memory/prompts/nightly.md"), "utf8")).toBe(
    "# Nightly v1\n",
  );

  // Repeat sync is a no-op.
  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: [],
    updated: [],
    unchanged: ["light", "nightly"],
    preserved: [],
    skipped: [],
  });

  // Customize light.md while leaving nightly.md untouched, then ship v2 defaults.
  await writeFile(join(f.agentHomePath, "memory/prompts/light.md"), "# Custom light\n", "utf8");
  await writeFile(join(f.memorySkillPath, "references/light-pass.md"), "# Light v2\n", "utf8");
  await writeFile(join(f.memorySkillPath, "references/nightly.md"), "# Nightly v2\n", "utf8");

  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: [],
    updated: ["nightly"],
    unchanged: [],
    preserved: ["light"],
    skipped: [],
  });
  expect(await readFile(join(f.agentHomePath, "memory/prompts/light.md"), "utf8")).toBe(
    "# Custom light\n",
  );
  expect(await readFile(join(f.agentHomePath, "memory/prompts/nightly.md"), "utf8")).toBe(
    "# Nightly v2\n",
  );

  // Deleting a customized file resets it to the latest bundled default on next sync.
  await rm(join(f.agentHomePath, "memory/prompts/light.md"));
  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: ["light"],
    updated: [],
    unchanged: ["nightly"],
    preserved: [],
    skipped: [],
  });
  expect(await readFile(join(f.agentHomePath, "memory/prompts/light.md"), "utf8")).toBe(
    "# Light v2\n",
  );
});

it("never creates or modifies prompts when Memory is off in AGENTS.md", async () => {
  const f = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  await writeFile(
    join(f.agentHomePath, "AGENTS.md"),
    "# Agent home\n\n## Memory\nMemory: off at the person's request.\n",
    "utf8",
  );

  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: [],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light", "nightly"],
  });
  await expect(
    readFile(join(f.agentHomePath, "memory/prompts/light.md"), "utf8"),
  ).rejects.toThrow();

  // Turning memory back on re-enables seeding.
  await writeFile(
    join(f.agentHomePath, "AGENTS.md"),
    "# Agent home\n\n## Memory\nMemory: on again from 2026-11-20T00:00:00Z.\n",
    "utf8",
  );
  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: ["light", "nightly"],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: [],
  });
});

it("refuses symlinks in memory/, memory/prompts/, and prompt files", async () => {
  const f = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  const outside = join(f.root, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.md"), "keep me\n", "utf8");

  // Symlinked memory directory.
  await symlink(outside, join(f.agentHomePath, "memory"));
  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: [],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light", "nightly"],
  });
  await rm(join(f.agentHomePath, "memory"));

  // A home that moved from an older place links memory/ to a folder it still holds.
  await mkdir(join(f.agentHomePath, "Workspaces/main/memory"), { recursive: true });
  await symlink("Workspaces/main/memory", join(f.agentHomePath, "memory"));
  expect((await syncMemoryPassPrompts(f)).seeded).toEqual(["light", "nightly"]);
  expect(
    await readFile(join(f.agentHomePath, "Workspaces/main/memory/prompts/light.md"), "utf8"),
  ).toBe(await readFile(join(f.memorySkillPath, "references/light-pass.md"), "utf8"));
  await rm(join(f.agentHomePath, "memory"));

  // Symlinked prompt file inside real memory/prompts.
  await mkdir(join(f.agentHomePath, "memory/prompts"), { recursive: true });
  await symlink(join(outside, "secret.md"), join(f.agentHomePath, "memory/prompts/light.md"));
  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: ["nightly"],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light"],
  });
  expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("keep me\n");
});

it("preserves pre-existing files when Runner state is absent and no-ops when templates are missing", async () => {
  const f = await fixture({ light: "# Light v2\n", nightly: "# Nightly v2\n" });
  await mkdir(join(f.agentHomePath, "memory/prompts"), { recursive: true });
  await writeFile(
    join(f.agentHomePath, "memory/prompts/light.md"),
    "# User pre-existing\n",
    "utf8",
  );

  expect(await syncMemoryPassPrompts(f)).toEqual({
    seeded: ["nightly"],
    updated: [],
    unchanged: [],
    preserved: ["light"],
    skipped: [],
  });
  expect(await readFile(join(f.agentHomePath, "memory/prompts/light.md"), "utf8")).toBe(
    "# User pre-existing\n",
  );

  // Missing bundled templates cleanly no-op without creating memory/.
  const missing = await fixture({});
  expect(await syncMemoryPassPrompts(missing)).toEqual({
    seeded: [],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light", "nightly"],
  });
});

it("follows in-home AGENTS.md symlinks for Memory: off and fails closed on unsafe AGENTS.md", async () => {
  // Symlink inside Agent home whose target says Memory: off must suppress prompt writes.
  const linkedOff = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  await mkdir(join(linkedOff.agentHomePath, "docs"), { recursive: true });
  await writeFile(
    join(linkedOff.agentHomePath, "docs/agent-instructions.md"),
    "# Agent home\n\n## Memory\nMemory: off at the person's request.\n",
    "utf8",
  );
  await symlink(
    join(linkedOff.agentHomePath, "docs/agent-instructions.md"),
    join(linkedOff.agentHomePath, "AGENTS.md"),
  );
  expect(await syncMemoryPassPrompts(linkedOff)).toEqual({
    seeded: [],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light", "nightly"],
  });
  await expect(
    readFile(join(linkedOff.agentHomePath, "memory/prompts/light.md"), "utf8"),
  ).rejects.toThrow();

  // Updating the linked in-home file to turn memory back on allows seeding.
  await writeFile(
    join(linkedOff.agentHomePath, "docs/agent-instructions.md"),
    "# Agent home\n\n## Memory\nMemory: on again from 2026-11-20T00:00:00Z.\n",
    "utf8",
  );
  expect(await syncMemoryPassPrompts(linkedOff)).toEqual({
    seeded: ["light", "nightly"],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: [],
  });

  // Symlink pointing outside Agent home fails closed.
  const outsideLink = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  const externalFile = join(outsideLink.root, "outside-agents.md");
  await writeFile(externalFile, "# Agent home\n", "utf8");
  await symlink(externalFile, join(outsideLink.agentHomePath, "AGENTS.md"));
  expect(await syncMemoryPassPrompts(outsideLink)).toEqual({
    seeded: [],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light", "nightly"],
  });

  // Dangling AGENTS.md symlink fails closed.
  const dangling = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  await symlink(
    join(dangling.agentHomePath, "missing.md"),
    join(dangling.agentHomePath, "AGENTS.md"),
  );
  expect(await syncMemoryPassPrompts(dangling)).toEqual({
    seeded: [],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light", "nightly"],
  });

  // Invalid UTF-8 AGENTS.md fails closed.
  const invalidUtf8 = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  await writeFile(join(invalidUtf8.agentHomePath, "AGENTS.md"), Buffer.from([0xff, 0xfe, 0x00]));
  expect(await syncMemoryPassPrompts(invalidUtf8)).toEqual({
    seeded: [],
    updated: [],
    unchanged: [],
    preserved: [],
    skipped: ["light", "nightly"],
  });
});

it("does not erase an edit saved between reading v1 and committing a v2 upgrade", async () => {
  const f = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  await syncMemoryPassPrompts(f);

  // Ship v2 templates while holding the commit lane for light.md so the upgrade
  // finishes hashing v1 and writing its temp file, then a concurrent user edit lands
  // before the rename runs.
  await writeFile(join(f.memorySkillPath, "references/light-pass.md"), "# Light v2\n", "utf8");
  await writeFile(join(f.memorySkillPath, "references/nightly.md"), "# Nightly v2\n", "utf8");

  const lightPath = join(f.agentHomePath, "memory/prompts/light.md");
  let releaseCommitLane!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseCommitLane = resolve;
  });
  let laneHeld!: () => void;
  const entered = new Promise<void>((resolve) => {
    laneHeld = resolve;
  });
  const hold = serializePrivateFileCommit(lightPath, async () => {
    laneHeld();
    await withTimeout(gate, 2_000, {
      timeoutError: () => new Error("Timed out waiting to release prompt commit lane"),
    });
    await writeFile(lightPath, "# User edited during upgrade\n", "utf8");
  });
  await withTimeout(entered, 2_000, {
    timeoutError: () => new Error("Timed out waiting to enter prompt commit lane"),
  });

  const upgrading = syncMemoryPassPrompts(f);
  // Wait deterministically until syncOnce has read v1, written its temp file, and queued behind the commit lane.
  await vi.waitFor(async () => {
    const names = await readdir(join(f.agentHomePath, "memory/prompts"));
    expect(names.some((name) => name.startsWith("light.md.tmp-"))).toBe(true);
  });
  releaseCommitLane();
  await hold;

  expect(await upgrading).toEqual({
    seeded: [],
    updated: ["nightly"],
    unchanged: [],
    preserved: ["light"],
    skipped: [],
  });
  expect(await readFile(lightPath, "utf8")).toBe("# User edited during upgrade\n");
  expect(await readFile(join(f.agentHomePath, "memory/prompts/nightly.md"), "utf8")).toBe(
    "# Nightly v2\n",
  );
});

it("checks once for all Runs that ask together, and again for one that asks after it began", async () => {
  const f = await fixture({ light: "# Light v1\n", nightly: "# Nightly v1\n" });
  const together = Array.from({ length: 50 }, () => syncMemoryPassPrompts(f));
  // Under way from here on.
  await Promise.resolve();
  const answers = Promise.all(together);

  // Memory goes off while it runs: whoever asks now is told so, by a check that begins after.
  writeFileSync(
    join(f.agentHomePath, "AGENTS.md"),
    "# Agent home\n\n## Memory\nMemory: off at the person's request.\n",
  );
  const later = Array.from({ length: 50 }, () => syncMemoryPassPrompts(f));
  expect(new Set(await answers).size).toBe(1);
  const told = new Set(await Promise.all(later));
  expect([...told]).toEqual([
    { seeded: [], updated: [], unchanged: [], preserved: [], skipped: ["light", "nightly"] },
  ]);
});
