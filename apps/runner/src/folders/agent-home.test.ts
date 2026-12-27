import { afterEach, describe, expect, it } from "vitest";
import {
  access,
  mkdtemp,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import type { ComputerFolder } from "@opensteer/core";
import {
  AgentHomeManager,
  AgentInstructionsError,
  awayInstructionsSource,
  cleanupPriorRunInstructions,
  formatAgentInstructions,
  isOnThisComputer,
  readAgentHomeInstructions,
  runInstructionsDirectoryName,
} from "./agent-home.js";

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
    root,
    away: join(runnerData, "workspace"),
    agentHome: { computerId, path },
    manager: new AgentHomeManager(computerId, runnerData),
  };
}
const signal = () => new AbortController().signal;
const home = (folder: ComputerFolder) => ({ kind: "agent-home" as const, folder });

describe("Agent home", () => {
  it("works in Agent home and loads its instructions only with personal context", async () => {
    const f = await fixture();
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "PERSONAL_MEMORY_SENTINEL");
    const personal = await f.manager.prepare({ workspace: home(f.agentHome), signal: signal() });
    expect(personal.path).toBe(f.agentHome.path);
    expect(personal.instructions).toContain("PERSONAL_MEMORY_SENTINEL");
    const shared = await f.manager.prepare({
      workspace: home(f.agentHome),
      personalContext: false,
      signal: signal(),
    });
    expect(shared.instructions).toBeUndefined();
  });

  it("refuses an Agent home that now resolves elsewhere instead of following it", async () => {
    const f = await fixture();
    const elsewhere = join(f.root, "elsewhere");
    await mkdir(elsewhere);
    await rename(f.agentHome.path, join(f.root, "moved"));
    await symlink(elsewhere, f.agentHome.path);
    await expect(
      f.manager.prepare({ workspace: home(f.agentHome), signal: signal() }),
    ).rejects.toThrow(/now resolves to/);
  });

  it("resolves a device-owned server folder through filesystem aliases", async () => {
    const f = await fixture();
    const path = join(f.root, "server-folder");
    await symlink(f.agentHome.path, path);
    const folder = { ...f.agentHome, path };
    await expect(f.manager.folder(folder, folder)).rejects.toThrow(/now resolves to/);
    await expect(f.manager.folder(folder, folder, { sourceOnTarget: true })).resolves.toBe(
      f.agentHome.path,
    );
  });

  it("only canonicalizes a provisional home and refuses to create an initialized home through a symlink", async () => {
    const f = await fixture();
    const alias = join(f.root, "alias");
    await symlink(f.agentHome.path, alias);
    const home = { ...f.agentHome, path: join(alias, "new-home") };
    await expect(f.manager.ensure(home, signal(), true)).rejects.toThrow(/now resolves to/);
    await expect(access(join(f.agentHome.path, "new-home"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(f.manager.ensure(home, signal(), false)).resolves.toBe(
      join(f.agentHome.path, "new-home"),
    );
  });

  it("refuses instructions symlinked outside Agent home", async () => {
    const f = await fixture();
    const outside = join(f.root, "outside.md");
    await writeFile(outside, "outside instructions");
    await symlink(outside, join(f.agentHome.path, "AGENTS.md"));
    await expect(
      f.manager.prepare({ workspace: home(f.agentHome), signal: signal() }),
    ).rejects.toThrow();
  });

  it("knows on Windows whether a folder is on this computer, link by link", async () => {
    const links = new Map([
      ["C:\\home\\notes", "C:\\kept\\notes"],
      ["C:\\kept", "D:/kept"],
      ["C:\\home\\up", "..\\kept"],
      ["C:\\home\\junction", "\\\\?\\C:\\kept"],
      ["C:\\home\\mounted", "\\??\\C:\\kept"],
      ["C:\\home\\share", "\\\\computer\\share"],
      ["C:\\home\\slashes", "//computer/share"],
      ["C:\\home\\object", "\\??\\UNC\\computer\\share"],
      ["C:\\home\\device", "\\Device\\Mup\\computer\\share"],
      ["C:\\home\\next", "share\\inside"],
      ["C:\\home\\over", "share\\..\\notes"],
      ["C:\\home\\beside", "missing\\..\\share"],
      ["C:\\home\\drive", "D:kept"],
      ["D:\\kept\\far", "C:\\home\\share"],
      ["C:\\home\\round", "round"],
      ["\\\\nas\\home\\near", "notes\\march"],
      ["\\\\nas\\home\\out", "..\\other"],
      ["\\\\nas\\home\\away", "\\\\computer\\share"],
    ]);
    const asked: string[] = [];
    const look = async (path: string) => {
      asked.push(path);
      return path.endsWith("missing") ? undefined : (links.get(path) ?? null);
    };
    const here = (path: string, root: string | null = "C:\\home") =>
      isOnThisComputer(path, root, look, true);

    for (const path of [
      "project",
      "project\\AGENTS.md",
      "missing",
      "notes\\march",
      "up\\march",
      "junction\\march",
      "mounted\\march",
    ])
      expect(await here(`C:\\home\\${path}`), path).toBe(true);
    for (const path of [
      "share",
      "share\\march",
      "slashes",
      "object",
      "device",
      "next",
      "over",
      "beside",
      "drive",
      "up\\far",
      "round",
      "project\\..\\notes",
    ])
      expect(await here(`C:\\home\\${path}`), path).toBe(false);
    expect(await here("\\\\computer\\share", null)).toBe(false);
    expect(asked.filter((path) => !/^[CD]:\\/u.test(path))).toEqual([]);

    // Agent home itself is where its owner put it.
    asked.length = 0;
    for (const path of ["AGENTS.md", "near"])
      expect(await here(`\\\\nas\\home\\${path}`, "\\\\nas\\home"), path).toBe(true);
    for (const path of ["out", "away"])
      expect(await here(`\\\\nas\\home\\${path}`, "\\\\nas\\home"), path).toBe(false);
    expect(asked.filter((path) => !path.startsWith("\\\\nas\\home\\"))).toEqual([]);
    expect(await here("C:\\project", "\\\\nas\\home")).toBe(true);
    for (const path of ["\\\\nas\\home\\notes\\..\\near", "\\\\nas\\other", "\\\\computer\\share"])
      expect(await here(path, "\\\\nas\\home"), path).toBe(false);

    expect(await isOnThisComputer("//computer/share", null, look, false)).toBe(true);
  });

  it("loads instructions symlinked to a regular file inside Agent home", async () => {
    const f = await fixture();
    const nested = join(f.agentHome.path, "Workspaces", "main");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "AGENTS.md"), "MIGRATED_HOME_INSTRUCTIONS");
    await symlink("Workspaces/main/AGENTS.md", join(f.agentHome.path, "AGENTS.md"));
    const prepared = await f.manager.prepare({ workspace: home(f.agentHome), signal: signal() });
    expect(prepared.instructions).toContain("MIGRATED_HOME_INSTRUCTIONS");
  });

  it("resolves app folders only inside Agent home, refusing a symlink that leads out", async () => {
    const f = await fixture();
    const app = join(f.agentHome.path, "dashboard");
    await mkdir(app);
    expect(await f.manager.folder({ ...f.agentHome, path: app }, f.agentHome)).toBe(app);
    const outside = join(f.root, "outside");
    await mkdir(outside);
    const escape = join(f.agentHome.path, "escape");
    await symlink(outside, escape);
    await expect(f.manager.folder({ ...f.agentHome, path: escape }, f.agentHome)).rejects.toThrow(
      /outside Agent home/,
    );
  });

  it("refuses other computers, a missing folder, and oversized or invalid instructions", async () => {
    const f = await fixture();
    await expect(
      f.manager.prepare({
        workspace: home({ ...f.agentHome, computerId: createId("runner") }),
        signal: signal(),
      }),
    ).rejects.toThrow(/Home computer/);
    await expect(
      f.manager.prepare({
        workspace: home({ ...f.agentHome, path: join(f.root, "missing") }),
        signal: signal(),
      }),
    ).rejects.toThrow(/missing/);
    await writeFile(join(f.agentHome.path, "AGENTS.md"), Buffer.from([0xff]));
    await expect(
      f.manager.prepare({ workspace: home(f.agentHome), signal: signal() }),
    ).rejects.toThrow(/UTF-8/);
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "x".repeat(100 * 1024 + 1));
    await expect(
      f.manager.prepare({ workspace: home(f.agentHome), signal: signal() }),
    ).rejects.toThrow(/large/);
  });

  it("works away from the Home in this Runner's own workspace folder, with the Host's instructions only", async () => {
    const f = await fixture();
    // Agent home's own file is never read for a Run away from it.
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "LOCAL_FILE_IS_NOT_READ");
    // Without personal context the Run works in a temporary folder: nothing here is created.
    await expect(
      f.manager.prepare({
        workspace: { kind: "away", instructions: "HOME_SENT_INSTRUCTIONS" },
        personalContext: false,
        signal: signal(),
      }),
    ).resolves.toMatchObject({ instructions: undefined });
    await expect(stat(f.away)).rejects.toMatchObject({ code: "ENOENT" });
    const away = await f.manager.prepare({
      workspace: { kind: "away", instructions: "HOME_SENT_INSTRUCTIONS" },
      personalContext: true,
      signal: signal(),
    });
    const sent = formatAgentInstructions(awayInstructionsSource, "HOME_SENT_INSTRUCTIONS");
    expect(away).toEqual({
      path: f.away,
      instructions: sent,
      instructionsBeyondWorkingFolder: sent,
    });
    // Created owner-only.
    if (process.platform !== "win32") expect((await stat(f.away)).mode & 0o777).toBe(0o700);
    // The same folder every time, also for a new Runner process on the same data directory, so
    // an engine keyed by its working folder resumes its sessions.
    await expect(
      f.manager.prepare({ workspace: { kind: "away", instructions: null }, signal: signal() }),
    ).resolves.toEqual({ path: f.away, instructions: undefined });
    await expect(
      new AgentHomeManager(f.agentHome.computerId, join(f.root, "runner-data")).prepare({
        workspace: { kind: "away", instructions: null },
        signal: signal(),
      }),
    ).resolves.toEqual({ path: f.away, instructions: undefined });
    // Nothing of the person's is written to this computer.
    expect(await readdir(f.away)).toEqual([]);
  });

  it("retains the owner's working folder when Linux reconnects with a new device identity", async () => {
    const f = await fixture();
    const projects = join(f.root, "projects");
    await mkdir(projects);
    const prepare = () =>
      new AgentHomeManager(createId("runner"), projects).prepare({
        workspace: { kind: "away", instructions: null },
        signal: signal(),
      });
    const first = await prepare();
    expect(first.path).toBe(join(projects, "workspace"));
    await writeFile(join(first.path, "keep.txt"), "saved");
    const reconnected = await prepare();
    expect(reconnected.path).toBe(first.path);
    expect(await readdir(reconnected.path)).toEqual(["keep.txt"]);
    await expect(stat(f.away)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("re-verifies the away workspace folder on each prepare instead of caching a swapped symlink", async () => {
    const f = await fixture();
    const first = await f.manager.prepare({
      workspace: { kind: "away", instructions: null },
      signal: signal(),
    });
    expect(first.path).toBe(f.away);

    // Swapping workspace itself for a symlink fails on the next prepare.
    const elsewhere = join(f.root, "elsewhere");
    await mkdir(elsewhere);
    await rm(f.away, { recursive: true, force: true });
    await symlink(elsewhere, f.away);
    await expect(
      f.manager.prepare({ workspace: { kind: "away", instructions: null }, signal: signal() }),
    ).rejects.toThrow(/real folder/);

    // Swapping an ancestor (runner-data) for a symlink pointing elsewhere also fails canonical check.
    await rm(f.away, { force: true });
    await rename(join(f.root, "runner-data"), join(f.root, "runner-data-old"));
    await symlink(elsewhere, join(f.root, "runner-data"));
    await expect(
      f.manager.prepare({ workspace: { kind: "away", instructions: null }, signal: signal() }),
    ).rejects.toThrow(/now resolves to/);
  });

  it("sweeps orphaned run-instructions files on Runner startup", async () => {
    const f = await fixture();
    const runnerData = join(f.root, "runner-data");
    const instructionsDir = join(runnerData, runInstructionsDirectoryName);
    await mkdir(instructionsDir, { recursive: true });
    await writeFile(join(instructionsDir, "opencode-thr_crashed.md"), "stale instructions");
    await writeFile(join(instructionsDir, "pi-thr_crashed.md"), "stale instructions");

    await cleanupPriorRunInstructions(runnerData);
    await expect(stat(instructionsDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reads AGENTS.md for the Host with exactly the read a Run in Agent home makes", async () => {
    const f = await fixture();
    await expect(readAgentHomeInstructions(f.agentHome.path)).resolves.toBeNull();
    // A migrated home's symlink inside Agent home: the same text either way.
    const nested = join(f.agentHome.path, "Workspaces", "main");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "AGENTS.md"), "MIGRATED_HOME_INSTRUCTIONS ✓");
    await symlink("Workspaces/main/AGENTS.md", join(f.agentHome.path, "AGENTS.md"));
    const read = await readAgentHomeInstructions(f.agentHome.path);
    expect(read).toEqual({
      source: join(nested, "AGENTS.md"),
      text: "MIGRATED_HOME_INSTRUCTIONS ✓",
    });
    const local = await f.manager.prepare({ workspace: home(f.agentHome), signal: signal() });
    expect(local.instructions).toBe(formatAgentInstructions(read!.source, read!.text));
  });

  it("refuses for the Host every AGENTS.md a Run in Agent home refuses, saying why", async () => {
    const f = await fixture();
    const agents = join(f.agentHome.path, "AGENTS.md");
    const refusal = async () => {
      const fromHost = await readAgentHomeInstructions(f.agentHome.path).catch(
        (error: unknown) => error,
      );
      const inHome = await f.manager
        .prepare({ workspace: home(f.agentHome), signal: signal() })
        .catch((error: unknown) => error);
      expect(fromHost).toBeInstanceOf(AgentInstructionsError);
      expect((fromHost as Error).message).toBe((inHome as Error).message);
      await rm(agents, { force: true, recursive: true });
      return (fromHost as AgentInstructionsError).reason;
    };
    const outside = join(f.root, "outside.md");
    await writeFile(outside, "outside instructions");
    await symlink(outside, agents);
    expect(await refusal()).toBe("unusable");
    await mkdir(agents);
    expect(await refusal()).toBe("unusable");
    await writeFile(agents, Buffer.from([0xff]));
    expect(await refusal()).toBe("unusable");
    await writeFile(agents, "x".repeat(100 * 1024 + 1));
    expect(await refusal()).toBe("too-large");
  });

  it("formats instructions the same way whichever side read them", async () => {
    const f = await fixture();
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "SAME_TEXT");
    const local = await f.manager.prepare({ workspace: home(f.agentHome), signal: signal() });
    expect(local.instructions).toBe(
      formatAgentInstructions(join(f.agentHome.path, "AGENTS.md"), "SAME_TEXT"),
    );
  });

  it("auto-creates relative task folders inside Agent home and combines AGENTS.md instructions", async () => {
    const f = await fixture();
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "GLOBAL_HOME_RULES");
    const first = await f.manager.prepare({
      workspace: home(f.agentHome),
      taskFolder: "taxes-2026/receipts",
      signal: signal(),
    });
    expect(first.path).toBe(f.agentHome.path);
    expect(first.workingDirectory).toBe(join(f.agentHome.path, "taxes-2026", "receipts"));
    expect(first.instructions).toContain("GLOBAL_HOME_RULES");

    await writeFile(
      join(f.agentHome.path, "taxes-2026", "receipts", "AGENTS.md"),
      "TAX_FOLDER_RULES",
    );
    const second = await f.manager.prepare({
      workspace: home(f.agentHome),
      taskFolder: "taxes-2026/receipts",
      signal: signal(),
    });
    expect(second.instructions).toContain("GLOBAL_HOME_RULES");
    expect(second.instructions).toContain("TAX_FOLDER_RULES");
    // An engine that reads its working folder's AGENTS.md is handed only the rest.
    expect(second.instructionsBeyondWorkingFolder).toBe(
      formatAgentInstructions(join(f.agentHome.path, "AGENTS.md"), "GLOBAL_HOME_RULES"),
    );
    const inHome = await f.manager.prepare({ workspace: home(f.agentHome), signal: signal() });
    expect(inHome.instructions).toContain("GLOBAL_HOME_RULES");
    expect(inHome.instructionsBeyondWorkingFolder).toBeUndefined();

    // Shared messaging ignores taskFolder completely.
    const shared = await f.manager.prepare({
      workspace: home(f.agentHome),
      taskFolder: "taxes-2026/receipts",
      personalContext: false,
      signal: signal(),
    });
    expect(shared.workingDirectory).toBe(f.agentHome.path);
    expect(shared.instructions).toBeUndefined();
  });

  it("refuses symlink escapes in relative folders and refuses missing folders outside Agent home", async () => {
    const f = await fixture();
    const outside = join(f.root, "external-repo");
    await mkdir(outside);
    await writeFile(join(outside, "AGENTS.md"), "REPO_RULES");

    // Existing absolute folder outside Agent home succeeds and loads its AGENTS.md.
    const external = await f.manager.prepare({
      workspace: home(f.agentHome),
      taskFolder: outside,
      signal: signal(),
    });
    expect(external.workingDirectory).toBe(outside);
    expect(external.instructions).toContain("REPO_RULES");

    // Missing absolute folder outside Agent home is NOT auto-created.
    const missingOutside = join(f.root, "never-created");
    await expect(
      f.manager.prepare({
        workspace: home(f.agentHome),
        taskFolder: missingOutside,
        signal: signal(),
      }),
    ).rejects.toThrow(/does not exist/);

    // Relative folder traversing through a symlink outside Agent home is refused.
    await symlink(outside, join(f.agentHome.path, "sneaky"));
    await expect(
      f.manager.prepare({
        workspace: home(f.agentHome),
        taskFolder: "sneaky/sub",
        signal: signal(),
      }),
    ).rejects.toThrow(/outside Agent home/);

    // Folder AGENTS.md symlinking outside the folder reports a task-folder error (not Agent home).
    const linkedFolder = join(f.agentHome.path, "linked-notes");
    await mkdir(linkedFolder);
    await symlink(join(outside, "AGENTS.md"), join(linkedFolder, "AGENTS.md"));
    await expect(
      f.manager.prepare({
        workspace: home(f.agentHome),
        taskFolder: "linked-notes",
        signal: signal(),
      }),
    ).rejects.toThrow(/Task folder instructions must be a regular file/);
  });

  it("allows valid dotted folders like ..scratch inside Agent home", async () => {
    const f = await fixture();
    const prepared = await f.manager.prepare({
      workspace: home(f.agentHome),
      taskFolder: "..scratch/notes",
      signal: signal(),
    });
    expect(prepared.workingDirectory).toBe(join(f.agentHome.path, "..scratch", "notes"));
    await writeFile(join(prepared.workingDirectory!, "AGENTS.md"), "DOTTED_RULES");
    const reread = await f.manager.prepare({
      workspace: home(f.agentHome),
      taskFolder: "..scratch/notes",
      signal: signal(),
    });
    expect(reread.instructions).toContain("DOTTED_RULES");

    // Dotted app server folder inside Agent home is also allowed.
    const serverDir = await f.manager.folder(
      { computerId: f.agentHome.computerId, path: join(f.agentHome.path, "..scratch") },
      f.agentHome,
    );
    expect(serverDir).toBe(join(f.agentHome.path, "..scratch"));
  });

  it("refuses relative task folders away from Home and stacks Home + absolute folder AGENTS.md", async () => {
    const f = await fixture();
    await expect(
      f.manager.prepare({
        workspace: { kind: "away", instructions: "HOME_SENT_RULES" },
        taskFolder: "taxes-2026",
        signal: signal(),
      }),
    ).rejects.toThrow(/A folder given by a relative path works only on the main computer/);

    const remoteRepo = join(f.root, "remote-repo");
    await mkdir(remoteRepo);
    await writeFile(join(remoteRepo, "AGENTS.md"), "REMOTE_REPO_RULES");
    const prepared = await f.manager.prepare({
      workspace: { kind: "away", instructions: "HOME_SENT_RULES" },
      taskFolder: remoteRepo,
      signal: signal(),
    });
    expect(prepared.path).toBe(f.away);
    expect(prepared.workingDirectory).toBe(remoteRepo);
    expect(prepared.instructions).toContain("HOME_SENT_RULES");
    expect(prepared.instructions).toContain("REMOTE_REPO_RULES");
    expect(prepared.instructionsBeyondWorkingFolder).toContain("HOME_SENT_RULES");
    expect(prepared.instructionsBeyondWorkingFolder).not.toContain("REMOTE_REPO_RULES");

    await expect(
      f.manager.prepare({
        workspace: { kind: "away", instructions: null },
        taskFolder: join(f.root, "missing-remote-repo"),
        signal: signal(),
      }),
    ).rejects.toThrow(/does not exist/);
  });
});
