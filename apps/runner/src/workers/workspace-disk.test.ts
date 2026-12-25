import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { prepareWorkspaceDisk } from "./workspace-disk.js";

it("uses the reserve only for a person's message, before preparing the Run", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-disk-"));
  try {
    const file = join(root, "message.reserve");
    await writeFile(file, "reserved");
    expect(await prepareWorkspaceDisk(root, true, 2 ** 30)).toBeUndefined();
    await prepareWorkspaceDisk(root, false, 0);
    expect(await readFile(file, "utf8")).toBe("reserved");
    const notice = await prepareWorkspaceDisk(root, true, 0);
    expect(notice).toContain("du -x");
    expect(notice).toContain("before deleting");
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await prepareWorkspaceDisk(root, true, 0)).toContain("du -x");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
