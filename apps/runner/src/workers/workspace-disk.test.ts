import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { prepareWorkspaceDisk } from "./workspace-disk.js";

it("asks the guest for room only for a person's message, leaving application files alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-disk-"));
  try {
    const file = join(root, "message.reserve");
    await writeFile(file, "mine");
    const release = vi.fn(async () => undefined);
    expect(await prepareWorkspaceDisk(root, true, 2 ** 30, release)).toBeUndefined();
    await prepareWorkspaceDisk(root, false, 0, release);
    expect(release).not.toHaveBeenCalled();
    const notice = await prepareWorkspaceDisk(root, true, 0, release);
    expect(notice).toContain("du -x");
    expect(notice).toContain("before deleting");
    expect(await readFile(file, "utf8")).toBe("mine");
    expect(release).toHaveBeenCalledOnce();
    release.mockRejectedValueOnce(new Error("older guest"));
    expect(await prepareWorkspaceDisk(root, true, 0, release)).toContain("du -x");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
