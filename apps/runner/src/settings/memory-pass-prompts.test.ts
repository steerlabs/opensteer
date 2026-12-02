import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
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
