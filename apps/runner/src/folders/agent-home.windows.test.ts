import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { isOnThisComputer, readAgentHomeInstructions, resolveTaskFolder } from "./agent-home.js";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { force: true, recursive: true });
});

it("works through a folder's own links on Windows", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "opensteer-home-")));
  temporary.push(base);
  const home = join(base, "Opensteer");
  await mkdir(join(home, "projects", "march"), { recursive: true });
  await mkdir(join(base, "elsewhere"));
  await writeFile(join(home, "AGENTS.md"), "Be kind.");
  // Everybody may make a junction; a symbolic link takes special rights.
  await symlink(join(home, "projects"), join(home, "work"), "junction");
  await symlink(join(base, "elsewhere"), join(home, "away"), "junction");
  const { signal } = new AbortController();

  for (const path of ["AGENTS.md", "work", "work\\march", "work\\new", "away"])
    expect(await isOnThisComputer(join(home, path), home), path).toBe(true);
  expect(await readAgentHomeInstructions(home)).toMatchObject({ text: "Be kind." });
  expect(await resolveTaskFolder(home, "work/march", signal)).toBe(join(home, "projects", "march"));
  expect(await resolveTaskFolder(home, "work/april", signal, { createMissing: true })).toBe(
    join(home, "projects", "april"),
  );
  await expect(resolveTaskFolder(home, "away", signal)).rejects.toThrow("outside Agent home");
});
