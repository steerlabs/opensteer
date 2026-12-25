import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  await clearArrivals(agentHome, wanted);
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

it("never gives up what arrived because nobody at the source's address knows of it", async () => {
  const agentHome = join(root, "Opensteer");
  const { directories, folder, stateDirectory } = agentHomeArrival(agentHome, wanted);
  const nobody = createServer((_request, response) => void response.writeHead(404).end());
  await new Promise<void>((resolve) => nobody.listen(0, "127.0.0.1", resolve));
  const bring = () =>
    arriveAgentHome(agentHome, {
      archiveId: wanted,
      deploymentId: "dep_01234567-89ab-4cde-8f01-23456789abcd" as never,
      name: "agent-home",
      url: `http://127.0.0.1:${(nobody.address() as AddressInfo).port}/copy`,
      dataKey: Buffer.alloc(32, 7).toString("base64"),
      downloadToken: `otd_${"d".repeat(43)}`,
    });
  const has = async (state: object) => {
    await mkdir(stateDirectory, { recursive: true });
    await mkdir(directories["agent-home"], { recursive: true });
    await writeFile(join(stateDirectory, "position.json"), JSON.stringify(state));
    await writeFile(join(directories["agent-home"], "notes.md"), "mine");
  };
  const notes = () => readFile(join(directories["agent-home"], "notes.md"), "utf8");
  try {
    // Half of it, and an earlier move's: neither goes. Whoever knows how the move ended decides.
    await mkdir(agentHomeArrival(agentHome, earlier).folder);
    const applied = { part: 3, chain: "c".repeat(64) };
    await has({ applied, held: [], complete: false });
    await expect(bring()).resolves.toBe(8);
    await expect(notes()).resolves.toBe("mine");
    // All of it: the move went through, and another Opensteer answers there now.
    await has({ applied, held: [], complete: true });
    await expect(bring()).resolves.toBe(0);
    await expect(notes()).resolves.toBe("mine");
    expect((await readdir(root)).sort()).toEqual(
      [`Opensteer.arriving-${wanted}`, `Opensteer.arriving-${earlier}`].sort(),
    );
    // Nothing at all: no empty folder stays behind.
    await rm(folder, { recursive: true });
    await expect(bring()).resolves.toBe(8);
    expect(await readdir(root)).toEqual([`Opensteer.arriving-${earlier}`]);
  } finally {
    await new Promise((resolve) => nobody.close(resolve));
  }
});
