import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { agentHomeArrival, agentHomePlace, arriveAgentHome, clearArrivals } from "./index.js";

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

it("knows Agent home's place through a link, there or not, and that its disk is away", async () => {
  const [me, disk] = [join(root, "me"), join(root, "disk")];
  await mkdir(me);
  await mkdir(disk);
  expect(await agentHomePlace(join(me, "Opensteer"))).toBe(join(me, "Opensteer"));
  // A link to a link, each as people make them.
  await symlink("../me/Elsewhere", join(me, "Opensteer"));
  await symlink(join(disk, "Opensteer"), join(me, "Elsewhere"));
  expect(await agentHomePlace(join(me, "Opensteer"))).toBe(join(disk, "Opensteer"));
  await mkdir(join(disk, "Opensteer"));
  expect(await agentHomePlace(join(me, "Opensteer"))).toBe(join(disk, "Opensteer"));

  await rename(disk, `${disk}-away`);
  await expect(agentHomePlace(join(me, "Opensteer"))).rejects.toMatchObject({ code: "ENOENT" });
  const answer = arriveAgentHome(join(me, "Opensteer"), {
    archiveId: wanted,
    deploymentId: "dep_01234567-89ab-4cde-8f01-23456789abcd" as never,
    name: "agent-home",
    url: "http://127.0.0.1:9/nobody",
    dataKey: Buffer.alloc(32, 7).toString("base64"),
    downloadToken: `otd_${"d".repeat(43)}`,
  });
  await expect(answer).resolves.toBe(7);
  expect((await readdir(me)).sort()).toEqual(["Elsewhere", "Opensteer"]);
});
