import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createId } from "@opensteer/core";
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
