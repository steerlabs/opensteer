import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { leadsToFolder, makeLink } from "./links.js";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { force: true, recursive: true });
});

async function tree(): Promise<{ readonly outside: string; readonly root: string }> {
  const outside = await mkdtemp(join(tmpdir(), "opensteer-links-"));
  temporary.push(outside);
  const root = join(outside, "tree");
  await mkdir(join(root, "notes", "march"), { recursive: true });
  await mkdir(join(outside, "elsewhere", "march"), { recursive: true });
  await writeFile(join(root, "plan.txt"), "plan");
  return { outside, root };
}

it("knows a link to a folder by the link's own tree", async () => {
  const { outside, root } = await tree();
  await symlink(join(outside, "elsewhere"), join(root, "away"), "dir");
  const leads = (target: string, place = "link") => leadsToFolder(target, join(root, place), root);

  expect(await leads("notes")).toBe(true);
  expect(await leads("../notes/march", join("notes", "link"))).toBe(true);
  expect(await leads(".")).toBe(true);
  expect(await leads("plan.txt")).toBe(false);
  expect(await leads("missing")).toBe(false);
  expect(await leads("../elsewhere")).toBe(false);
  expect(await leads("away")).toBe(false);
  expect(await leads("away/march")).toBe(false);
  expect(await leads(join(outside, "elsewhere"))).toBe(false);
  for (const target of ["/notes", "\\notes", "C:\\notes", "C:notes"])
    expect(await leads(target)).toBe(false);
});

it("keeps where a link points as it is, wherever that leads", async () => {
  const { root } = await tree();
  for (const [index, target] of ["notes", "missing/file", "../elsewhere"].entries()) {
    const path = join(root, `link-${index}`);
    await makeLink(target, path, root);
    expect(await readlink(path)).toBe(target);
  }
});
