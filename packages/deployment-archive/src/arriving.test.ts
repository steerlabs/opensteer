import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { agentHomeArrival, clearArrivals } from "./index.js";

const wanted = "arc_0192f4a1-1111-4000-8000-000000000001";
const earlier = "arc_0192f4a1-2222-4000-8000-000000000002";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "arriving-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("removes what copies brought and nothing else, but for the one still wanted", async () => {
  const agentHome = join(root, "Opensteer");
  const others = ["Opensteer", "Opensteer.arriving-soon", "Opensteer2.arriving-" + earlier];
  for (const name of others) await mkdir(join(root, name));
  const { folder } = agentHomeArrival(agentHome, wanted);
  await mkdir(join(folder, "tree"), { recursive: true });
  await mkdir(agentHomeArrival(agentHome, earlier).directories["agent-home"], { recursive: true });
  await clearArrivals(agentHome, folder);
  expect((await readdir(root)).sort()).toEqual([...others, `Opensteer.arriving-${wanted}`].sort());
  await clearArrivals(agentHome);
  expect((await readdir(root)).sort()).toEqual([...others].sort());
});

it("looks where a copy arrives when Agent home is a link, and finds nothing where nothing is", async () => {
  await mkdir(join(root, "drive", "Opensteer"), { recursive: true });
  await mkdir(join(root, "me"));
  await symlink(join(root, "drive", "Opensteer"), join(root, "me", "Opensteer"));
  await mkdir(agentHomeArrival(join(root, "drive", "Opensteer"), earlier).folder);
  await clearArrivals(join(root, "me", "Opensteer"));
  expect(await readdir(join(root, "drive"))).toEqual(["Opensteer"]);
  await expect(clearArrivals(join(root, "nobody", "Opensteer"))).resolves.toBeUndefined();
});
