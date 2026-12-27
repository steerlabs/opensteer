import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createId } from "@opensteer/core";
import { agentHomeArrival } from "@opensteer/deployment-archive";
import { PersonalHomeShelf } from "./personal-home-shelf.js";

let directory: string;
let data: string;
let agentHome: string;
const older = { deploymentId: createId("deployment"), hostInstanceId: createId("hostInstance") };
const moving = { deploymentId: createId("deployment"), hostInstanceId: createId("hostInstance") };

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "home-shelf-"));
  data = path.join(directory, "data");
  agentHome = path.join(directory, "Opensteer");
});
afterEach(() => rm(directory, { force: true, recursive: true }));

async function home(at: { deploymentId: string; hostInstanceId: string }, marker: string) {
  await mkdir(path.join(data, "deployments", at.deploymentId, "postgres"), { recursive: true });
  await writeFile(path.join(data, "deployments", at.deploymentId, "postgres", "marker"), marker);
  await writeFile(path.join(data, "personal-deployment.v1.json"), JSON.stringify(at));
}

const listing = async (dir: string) => (await readdir(dir).catch(() => [])).sort();

describe("this Mac's Opensteer set aside, never deleted", () => {
  it("keeps the Home that moved to another computer beside where it was", async () => {
    await home(older, "older");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.setAsideMoved(older);
    // Repeating it after a crash changes nothing.
    await shelf.setAsideMoved(older);
    expect(await shelf.current()).toBeNull();
    expect(await listing(data)).toContain(
      `personal-deployment.v1.json.moved-${older.hostInstanceId}`,
    );
    expect(
      await readFile(
        path.join(
          data,
          "deployments",
          `${older.deploymentId}.moved-${older.hostInstanceId}`,
          "postgres",
          "marker",
        ),
        "utf8",
      ),
    ).toBe("older");
  });

  it("sets an older Home and a full Agent home aside for an adoption, and puts them back when it stops", async () => {
    await home(older, "older");
    await mkdir(agentHome, { recursive: true });
    await writeFile(path.join(agentHome, "notes.md"), "mine");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId);
    expect(await shelf.current()).toBeNull();
    expect(await listing(agentHome)).toEqual([]);
    // The adoption makes its Home...
    await home(moving, "adopted");
    await mkdir(agentHome, { recursive: true });
    await writeFile(path.join(agentHome, "from-archive.md"), "theirs");
    // ...and stops: what it made is kept aside, whole, and the older Home is back.
    await shelf.parkAdopted(moving.hostInstanceId);
    expect(await shelf.current()).toEqual(older);
    expect(await listing(path.join(data, "deployments"))).toEqual(
      [older.deploymentId, `${moving.deploymentId}.unfinished-${moving.hostInstanceId}`].sort(),
    );
    expect(
      await readFile(
        path.join(
          data,
          "deployments",
          `${moving.deploymentId}.unfinished-${moving.hostInstanceId}`,
          "postgres",
          "marker",
        ),
        "utf8",
      ),
    ).toBe("adopted");
    expect(await listing(data)).toContain(
      `personal-deployment.v1.json.unfinished-${moving.hostInstanceId}`,
    );
    expect(await readFile(path.join(agentHome, "notes.md"), "utf8")).toBe("mine");
    expect(await listing(directory)).toContain(`Opensteer.unfinished-${moving.hostInstanceId}`);
  });

  it("makes a Home from a copy of the one kept here, which stays as it is, around the Agent home here", async () => {
    await home(older, "kept");
    const root = path.join(data, "deployments", older.deploymentId);
    await mkdir(path.join(root, "host"));
    // Only the instance before ever had these: its number, its way in from outside, its link.
    await mkdir(path.join(root, "runtime", "connect"), { recursive: true });
    const oldOnes = [
      "host/host-instance.json",
      "connect.v1.json",
      "personal-account-link.v1.json",
      "runtime/connect/token.v1",
    ];
    for (const file of oldOnes) await writeFile(path.join(root, file), "the old one");
    await writeFile(path.join(root, "personal-secrets.v1.json"), "the Home's own");
    await mkdir(agentHome, { recursive: true });
    await writeFile(path.join(agentHome, "notes.md"), "mine");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    expect(await shelf.kept(older.deploymentId)).toBeNull();
    await mkdir(path.join(root, "runner", "private", "reply-folders"), { recursive: true });
    await shelf.setAsideMoved(older);
    const privateDir = path.join(root + ".moved-" + older.hostInstanceId, "runner", "private");
    expect(await listing(privateDir)).toEqual([]);
    // Simulate a shelf made by an older release.
    await mkdir(path.join(privateDir, "reply-folders"));
    const kept = await shelf.kept(older.deploymentId);
    expect(kept).toMatchObject(older);
    expect(Date.now() - Date.parse(kept!.movedAt)).toBeLessThan(60_000);
    expect(await shelf.kept(moving.deploymentId)).toBeNull();

    const next = createId("hostInstance");
    const marker = (folder: string) => path.join(folder, "postgres", "marker");
    for (const attempt of ["first", "again after a quit"]) {
      await shelf.copyKept(older, next);
      expect(await shelf.current()).toEqual({ ...older, hostInstanceId: next });
      expect(await readFile(marker(root), "utf8")).toBe("kept");
      expect(await listing(path.join(root, "host"))).toEqual([]);
      expect(await listing(root)).toEqual([
        "host",
        "personal-secrets.v1.json",
        "postgres",
        "runner",
      ]);
      expect(await listing(path.join(root, "runner", "private"))).toEqual([]);
      // Whatever is done to the copy never reaches the one kept.
      await writeFile(marker(root), attempt);
      expect(await readFile(marker(`${root}.moved-${older.hostInstanceId}`), "utf8")).toBe("kept");
    }
    await shelf.parkAdopted(next, { agentHomeStays: true });
    expect(await shelf.current()).toBeNull();
    expect(await shelf.kept(older.deploymentId)).toMatchObject(older);
    expect(await readFile(path.join(agentHome, "notes.md"), "utf8")).toBe("mine");
    expect(await listing(directory)).toEqual(["Opensteer", "data"]);
  });

  it("starts a repeated adoption of the same attempt over, and never touches an older Home", async () => {
    await home(older, "older");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId);
    await home(moving, "half-adopted");
    await shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId);
    expect(await shelf.current()).toBeNull();
    expect(await listing(path.join(data, "deployments"))).toEqual([older.deploymentId]);
    expect(await listing(data)).toContain(
      `personal-deployment.v1.json.before-${moving.hostInstanceId}`,
    );
  });

  it("keeps each try's Agent home under its own name, so a third try is never stopped by the second", async () => {
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId);
    for (const attempt of ["second", "third"]) {
      await home(moving, "half-adopted");
      await mkdir(agentHome, { recursive: true });
      await writeFile(path.join(agentHome, "notes.txt"), attempt);
      await shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId);
      // The way is clear for the next try: nothing of the last one is left in Agent home.
      expect(await listing(agentHome)).toEqual([]);
    }
    const aside = `Opensteer.unfinished-${moving.hostInstanceId}`;
    expect(await readFile(path.join(directory, aside, "notes.txt"), "utf8")).toBe("second");
    expect(await readFile(path.join(directory, `${aside}-2`, "notes.txt"), "utf8")).toBe("third");
  });

  describe("with Agent home a link to another disk", () => {
    const archiveId = "arc_0192f4a1-1111-4000-8000-000000000001";
    let disk: string;
    let shelf: PersonalHomeShelf;
    beforeEach(async () => {
      disk = path.join(await realpath(directory), "disk");
      await mkdir(path.join(disk, "Opensteer"), { recursive: true });
      await symlink(path.join(disk, "Opensteer"), agentHome);
      await writeFile(path.join(agentHome, "notes.md"), "mine");
      shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    });

    it("leaves the link, and the way clear where the Runner looks for what arrived", async () => {
      // What travels ahead is beside the folder the link leads to.
      const arrived = agentHomeArrival(await realpath(agentHome), archiveId).folder;
      await mkdir(arrived);
      await shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId);
      expect(await readlink(agentHome)).toBe(path.join(disk, "Opensteer"));
      expect(await listing(agentHome)).toEqual([]);
      expect(agentHomeArrival(await realpath(agentHome), archiveId).folder).toBe(arrived);
      const aside = `Opensteer.before-${moving.hostInstanceId}`;
      expect(await listing(disk)).toEqual(["Opensteer", path.basename(arrived), aside].sort());
      expect(await listing(directory)).toEqual(["Opensteer", "disk"]);

      // The adoption stops: all is as it was, on the disk it was on.
      await home(moving, "adopted");
      await writeFile(path.join(agentHome, "from-archive.md"), "theirs");
      await shelf.parkAdopted(moving.hostInstanceId);
      expect(await readlink(agentHome)).toBe(path.join(disk, "Opensteer"));
      expect(await readFile(path.join(agentHome, "notes.md"), "utf8")).toBe("mine");
      expect(
        await listing(path.join(disk, `Opensteer.unfinished-${moving.hostInstanceId}`)),
      ).toEqual(["from-archive.md"]);
    });

    it("goes on after a quit between setting aside and making room", async () => {
      const aside = path.join(disk, `Opensteer.before-${moving.hostInstanceId}`);
      await rename(path.join(disk, "Opensteer"), aside);
      await shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId);
      expect(await listing(agentHome)).toEqual([]);
      expect(await readFile(path.join(aside, "notes.md"), "utf8")).toBe("mine");
    });

    it("touches nothing while that disk is not connected", async () => {
      await home(older, "older");
      await rename(disk, `${disk}-away`);
      await expect(
        shelf.clearForAdoption(moving.deploymentId, moving.hostInstanceId),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(await shelf.current()).toEqual(older);
      expect(await readlink(agentHome)).toBe(path.join(disk, "Opensteer"));
    });
  });

  it("sets nothing aside when this Mac's record names another Home", async () => {
    await home(older, "older");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.parkAdopted(moving.hostInstanceId);
    expect(await shelf.current()).toEqual(older);
    expect(await listing(path.join(data, "deployments"))).toEqual([older.deploymentId]);
  });

  it("moves the same Opensteer back onto a Mac it once left", async () => {
    await home(older, "first time here");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.setAsideMoved(older);
    const back = { deploymentId: older.deploymentId, hostInstanceId: createId("hostInstance") };
    await shelf.clearForAdoption(back.deploymentId, back.hostInstanceId);
    await home(back, "back again");
    expect(await listing(path.join(data, "deployments"))).toEqual([
      older.deploymentId,
      `${older.deploymentId}.moved-${older.hostInstanceId}`,
    ]);
  });
});

describe("a quit at any point of setting an adopted Home aside", () => {
  // The same Opensteer this Mac kept before (a Restore onto the Mac it was on): the adopted
  // Home's folder is in the very place the older one goes back to.
  const same = { deploymentId: older.deploymentId, hostInstanceId: moving.hostInstanceId };
  const deployments = () => path.join(data, "deployments");
  const manifest = () => path.join(data, "personal-deployment.v1.json");
  const root = () => path.join(deployments(), same.deploymentId);
  /** Every rename setting it aside makes, in order. */
  const renames = () => [
    [manifest(), `${manifest()}.parking-${same.hostInstanceId}`],
    [root(), `${root()}.unfinished-${same.hostInstanceId}`],
    [agentHome, `${agentHome}.unfinished-${same.hostInstanceId}`],
    [
      `${manifest()}.parking-${same.hostInstanceId}`,
      `${manifest()}.unfinished-${same.hostInstanceId}`,
    ],
    [`${root()}.before-${same.hostInstanceId}`, root()],
    [`${agentHome}.before-${same.hostInstanceId}`, agentHome],
    [`${manifest()}.before-${same.hostInstanceId}`, manifest()],
  ];

  for (let done = 0; done <= 7; done += 1)
    it(`converges after a quit with ${done} of its renames done`, async () => {
      await home(older, "older");
      await mkdir(agentHome, { recursive: true });
      await writeFile(path.join(agentHome, "notes.md"), "mine");
      await new PersonalHomeShelf({ dataDirectory: data, agentHome }).clearForAdoption(
        same.deploymentId,
        same.hostInstanceId,
      );
      await home(same, "adopted");
      await mkdir(agentHome, { recursive: true });
      await writeFile(path.join(agentHome, "from-archive.md"), "theirs");
      for (const [from, to] of renames().slice(0, done)) await rename(from!, to!);

      const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
      await shelf.parkAdopted(same.hostInstanceId);
      // Repeating it changes nothing.
      await new PersonalHomeShelf({ dataDirectory: data, agentHome }).parkAdopted(
        same.hostInstanceId,
      );

      expect(await shelf.current()).toEqual(older);
      expect(await readFile(path.join(root(), "postgres", "marker"), "utf8")).toBe("older");
      expect(
        await readFile(
          path.join(`${root()}.unfinished-${same.hostInstanceId}`, "postgres", "marker"),
          "utf8",
        ),
      ).toBe("adopted");
      expect(await readFile(path.join(agentHome, "notes.md"), "utf8")).toBe("mine");
      expect(
        await readFile(
          path.join(`${agentHome}.unfinished-${same.hostInstanceId}`, "from-archive.md"),
          "utf8",
        ),
      ).toBe("theirs");
      expect(await listing(directory)).toEqual(
        ["Opensteer", `Opensteer.unfinished-${same.hostInstanceId}`, "data"].sort(),
      );
      expect(await listing(data)).toEqual(
        [
          "deployments",
          "personal-deployment.v1.json",
          `personal-deployment.v1.json.unfinished-${same.hostInstanceId}`,
        ].sort(),
      );
    });

  it("puts nothing back over something in its place, and the older record last", async () => {
    await home(older, "older");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.clearForAdoption(same.deploymentId, same.hostInstanceId);
    await home(same, "adopted");
    // Something that isn't the adopted Home's sits where the older folder goes back.
    await rm(path.join(data, "personal-deployment.v1.json"));
    await writeFile(path.join(root(), "postgres", "marker"), "someone else's");
    await writeFile(
      `${manifest()}.unfinished-${same.hostInstanceId}`,
      JSON.stringify({ deploymentId: same.deploymentId, hostInstanceId: same.hostInstanceId }),
    );
    await expect(shelf.parkAdopted(same.hostInstanceId)).rejects.toThrow(/in the way/u);
    // The older record isn't put back to name a folder that isn't its own.
    expect(await shelf.current()).toBeNull();
    expect(await readFile(path.join(root(), "postgres", "marker"), "utf8")).toBe("someone else's");
  });
});

describe("a former main computer carrying on as a device", () => {
  it("finishes the handoff at the next launch after a quit right after its Home was set aside", async () => {
    const { finishFormerMainHandoff } = await import("./former-main-handoff.js");
    await home(older, "older");
    await new PersonalHomeShelf({ dataDirectory: data, agentHome }).setAsideMoved(older);
    // The app quits here: no record of this Mac's Opensteer is left, and no device membership.
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    expect(await shelf.current()).toBeNull();
    const continued: { deploymentId: string; identityDirectory: string }[] = [];
    const ports = {
      shelf,
      retire: (at: typeof older) => shelf.setAsideMoved(at),
      continueAsDevice: async (input: { deploymentId: string; identityDirectory: string }) => {
        continued.push(input);
      },
    };
    await finishFormerMainHandoff(ports);
    expect(continued).toEqual([
      { deploymentId: older.deploymentId, identityDirectory: shelf.movedRunnerDirectory(older) },
    ]);
    expect(await shelf.pendingHandoff()).toBeNull();
    // Done once: a later launch adds nothing again.
    await finishFormerMainHandoff(ports);
    expect(continued).toHaveLength(1);
  });

  it("makes no device of an Opensteer moved back here since", async () => {
    const { finishFormerMainHandoff } = await import("./former-main-handoff.js");
    await home(older, "older");
    const shelf = new PersonalHomeShelf({ dataDirectory: data, agentHome });
    await shelf.setAsideMoved(older);
    await home({ deploymentId: older.deploymentId, hostInstanceId: moving.hostInstanceId }, "back");
    const continued: unknown[] = [];
    await finishFormerMainHandoff({
      shelf,
      retire: async () => undefined,
      continueAsDevice: async (input) => {
        continued.push(input);
      },
    });
    expect(continued).toEqual([]);
    expect(await shelf.pendingHandoff()).toBeNull();
  });
});
