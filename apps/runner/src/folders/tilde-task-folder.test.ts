import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId, type ComputerFolder } from "@opensteer/core";
import { AgentHomeManager } from "./agent-home.js";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-home-")));
  temporary.push(root);
  const path = join(root, "Opensteer");
  await mkdir(path);
  const computerId = createId("runner");
  const runnerData = join(root, "runner-data");
  await mkdir(runnerData);
  return {
    agentHome: { computerId, path } satisfies ComputerFolder,
    manager: new AgentHomeManager(computerId, runnerData),
  };
}

const signal = () => new AbortController().signal;
const home = (folder: ComputerFolder) => ({ kind: "agent-home" as const, folder });

it("keeps a task in the folder named ~ that it already works in", async () => {
  const f = await fixture();
  const there = join(f.agentHome.path, "~", "Projects", "my-app");
  await mkdir(there, { recursive: true });

  await expect(
    f.manager.prepare({
      workspace: home(f.agentHome),
      taskFolder: "~/Projects/my-app",
      signal: signal(),
    }),
  ).resolves.toMatchObject({ workingDirectory: there });
});
