import { afterEach, describe, expect, it } from "vitest";
import { access, mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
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
  return { root, agentHome: { computerId, path }, manager: new AgentHomeManager(computerId) };
}
const signal = () => new AbortController().signal;

describe("Agent home", () => {
  it("works in Agent home and loads its instructions only with personal context", async () => {
    const f = await fixture();
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "PERSONAL_MEMORY_SENTINEL");
    const personal = await f.manager.prepare({ agentHome: f.agentHome, signal: signal() });
    expect(personal.path).toBe(f.agentHome.path);
    expect(personal.instructions).toContain("PERSONAL_MEMORY_SENTINEL");
    const shared = await f.manager.prepare({
      agentHome: f.agentHome,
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
    await expect(f.manager.prepare({ agentHome: f.agentHome, signal: signal() })).rejects.toThrow(
      /now resolves to/,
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
    await expect(f.manager.prepare({ agentHome: f.agentHome, signal: signal() })).rejects.toThrow();
  });

  it("loads instructions symlinked to a regular file inside Agent home", async () => {
    const f = await fixture();
    const nested = join(f.agentHome.path, "Workspaces", "main");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "AGENTS.md"), "MIGRATED_HOME_INSTRUCTIONS");
    await symlink("Workspaces/main/AGENTS.md", join(f.agentHome.path, "AGENTS.md"));
    const prepared = await f.manager.prepare({ agentHome: f.agentHome, signal: signal() });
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
        agentHome: { ...f.agentHome, computerId: createId("runner") },
        signal: signal(),
      }),
    ).rejects.toThrow(/hosting computer/);
    await expect(
      f.manager.prepare({
        agentHome: { ...f.agentHome, path: join(f.root, "missing") },
        signal: signal(),
      }),
    ).rejects.toThrow(/missing/);
    await writeFile(join(f.agentHome.path, "AGENTS.md"), Buffer.from([0xff]));
    await expect(f.manager.prepare({ agentHome: f.agentHome, signal: signal() })).rejects.toThrow(
      /UTF-8/,
    );
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "x".repeat(100 * 1024 + 1));
    await expect(f.manager.prepare({ agentHome: f.agentHome, signal: signal() })).rejects.toThrow(
      /large/,
    );
  });

  it("auto-creates relative task folders inside Agent home and combines AGENTS.md instructions", async () => {
    const f = await fixture();
    await writeFile(join(f.agentHome.path, "AGENTS.md"), "GLOBAL_HOME_RULES");
    const first = await f.manager.prepare({
      agentHome: f.agentHome,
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
      agentHome: f.agentHome,
      taskFolder: "taxes-2026/receipts",
      signal: signal(),
    });
    expect(second.instructions).toContain("GLOBAL_HOME_RULES");
    expect(second.instructions).toContain("TAX_FOLDER_RULES");

    // Shared messaging ignores taskFolder completely.
    const shared = await f.manager.prepare({
      agentHome: f.agentHome,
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
      agentHome: f.agentHome,
      taskFolder: outside,
      signal: signal(),
    });
    expect(external.workingDirectory).toBe(outside);
    expect(external.instructions).toContain("REPO_RULES");

    // Missing absolute folder outside Agent home is NOT auto-created.
    const missingOutside = join(f.root, "never-created");
    await expect(
      f.manager.prepare({
        agentHome: f.agentHome,
        taskFolder: missingOutside,
        signal: signal(),
      }),
    ).rejects.toThrow(/does not exist/);

    // Relative folder traversing through a symlink outside Agent home is refused.
    await symlink(outside, join(f.agentHome.path, "sneaky"));
    await expect(
      f.manager.prepare({
        agentHome: f.agentHome,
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
        agentHome: f.agentHome,
        taskFolder: "linked-notes",
        signal: signal(),
      }),
    ).rejects.toThrow(/Task folder instructions must be a regular file/);
  });

  it("allows valid dotted folders like ..scratch inside Agent home", async () => {
    const f = await fixture();
    const prepared = await f.manager.prepare({
      agentHome: f.agentHome,
      taskFolder: "..scratch/notes",
      signal: signal(),
    });
    expect(prepared.workingDirectory).toBe(join(f.agentHome.path, "..scratch", "notes"));
    await writeFile(join(prepared.workingDirectory!, "AGENTS.md"), "DOTTED_RULES");
    const reread = await f.manager.prepare({
      agentHome: f.agentHome,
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
});
