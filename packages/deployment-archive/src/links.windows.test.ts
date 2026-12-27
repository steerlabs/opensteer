import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { leadsToFolder } from "./links.js";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { force: true, recursive: true });
});

it("knows a link to a folder by the link's own tree on Windows", async () => {
  const outside = await mkdtemp(join(tmpdir(), "opensteer-links-"));
  temporary.push(outside);
  const root = join(outside, "tree");
  await mkdir(join(root, "notes", "march"), { recursive: true });
  await mkdir(join(outside, "elsewhere", "march"), { recursive: true });
  await writeFile(join(root, "plan.txt"), "plan");
  // Everybody may make a junction; a symbolic link takes special rights.
  await symlink(join(outside, "elsewhere"), join(root, "away"), "junction");
  const leads = (target: string, place = "link") => leadsToFolder(target, join(root, place), root);

  for (const target of ["notes", "notes/march", "notes\\march", "."])
    expect(await leads(target), target).toBe(true);
  expect(await leads("..\\notes", join("notes", "link"))).toBe(true);
  for (const target of [
    "plan.txt",
    "missing",
    "../elsewhere",
    "..\\elsewhere",
    "away",
    "away/march",
  ])
    expect(await leads(target), target).toBe(false);
  for (const target of [join(outside, "elsewhere"), "/notes", "\\notes", "C:notes"])
    expect(await leads(target), target).toBe(false);
});
