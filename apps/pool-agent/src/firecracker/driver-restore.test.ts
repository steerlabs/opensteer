/**
 * The driver's wiring of a failed wake to what the agent does with it: a provably changed image
 * is a SavedImageFault that loses it at once; one that cannot be read is SavedImageUnreadable
 * (kept); a refused file-backed load counts against the image only when Firecracker's message
 * describes the snapshot itself.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { slotKey } from "../agent.js";
import { SavedImageFault, SavedImageUnreadable, type SavedImage } from "../driver.js";
import { FirecrackerApiError } from "./api.js";
import { FirecrackerDriver, fileLoadFailure } from "./driver.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function savedImage() {
  const root = await mkdtemp(join(tmpdir(), "opensteer-pool-restore-"));
  roots.push(root);
  const savedStateId = randomUUID();
  const directory = join(root, slotKey("slot-a"), savedStateId);
  await mkdir(directory, { recursive: true });
  const files = [];
  for (const [name, hashed] of [
    ["vmstate", true],
    ["memory", false],
  ] as const) {
    const bytes = Buffer.from(`${name} bytes`);
    await writeFile(join(directory, name), bytes);
    const info = await stat(join(directory, name), { bigint: true });
    files.push({
      name,
      size: Number(info.size),
      inode: Number(info.ino),
      mtimeNs: info.mtimeNs.toString(),
      ctimeNs: info.ctimeNs.toString(),
      sha256: hashed ? createHash("sha256").update(bytes).digest("hex") : null,
    });
  }
  const image: SavedImage = {
    savedStateId,
    sourceJailId: "slot-a-1",
    files,
    fingerprint: "",
    writtenAt: new Date().toISOString(),
    writeMs: 1,
  };
  const driver = new FirecrackerDriver({ savedRoot: root } as never);
  const boot = { slotId: "slot-a", jailId: "slot-a-2" } as never;
  return { root, directory, image, driver, boot };
}

describe("a disk wake's failure, as the driver gives it to the agent", () => {
  it("verifies an image that is as it was saved", async () => {
    const s = await savedImage();
    expect(await s.driver.verify("slot-a", s.image)).toBe(true);
  });

  it("loses at once an image that provably changed or is gone", async () => {
    const s = await savedImage();
    await writeFile(join(s.directory, "vmstate"), "something else");
    expect(await s.driver.verify("slot-a", s.image)).toBe(false);
    const failure = await s.driver
      .restore(s.boot, s.image, new AbortController().signal)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SavedImageFault);
    expect((failure as SavedImageFault).now).toBe(true);

    const gone = await savedImage();
    await rm(join(gone.directory, "memory"));
    expect(await gone.driver.verify("slot-a", gone.image)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    "keeps an image it could not read: the host's trouble, not the image's",
    async () => {
      const s = await savedImage();
      await chmod(s.directory, 0o000);
      await expect(s.driver.verify("slot-a", s.image)).rejects.toBeInstanceOf(SavedImageUnreadable);
      const failure = await s.driver
        .restore(s.boot, s.image, new AbortController().signal)
        .catch((error: unknown) => error);
      await chmod(s.directory, 0o700);
      expect(failure).toBeInstanceOf(SavedImageUnreadable);
      expect(failure).not.toBeInstanceOf(SavedImageFault);
    },
  );

  const refused = (fault: string) =>
    new FirecrackerApiError(
      400,
      `PUT /snapshot/load: 400 Load snapshot error: Failed to restore from snapshot: ${fault}`,
    );

  it("counts a refused file-backed load against the image when Firecracker names the snapshot", () => {
    for (const fault of [
      "Failed to get snapshot state from file: Failed to load snapshot state from file: CRC64 validation failed",
      "Failed to get snapshot state from file: Failed to load snapshot state from file: Invalid data version: 7",
      "Invalid snapshot state: No memory region defined.",
      "Failed to load guest memory: Error creating guest memory from file: Failed to restore guest memory: Memory region has zero size",
      "Failed to build microVM from snapshot: Error configuring the TSC, frequency not present in the given snapshot.",
    ]) {
      const failure = fileLoadFailure(refused(fault));
      expect(failure, fault).toBeInstanceOf(SavedImageFault);
      expect((failure as SavedImageFault).now).toBe(false);
    }
  });

  it("leaves the image parked when the refusal is the host's", () => {
    for (const fault of [
      "Failed to build microVM from snapshot: Failed to restore devices: Open tap device failed: Resource busy",
      "Failed to build microVM from snapshot: Failed to create microVM and vCPUs: Cannot create VM",
      "Failed to load guest memory: Error creating guest memory from file: Failed to restore guest memory: Cannot create mmap region: Cannot allocate memory (os error 12)",
      "Failed to get snapshot state from file: Failed to open snapshot file: No such file or directory (os error 2)",
      "Failed to get snapshot state from file: Failed to load snapshot state from file: IO Error: Input/output error (os error 5)",
      "Failed to build microVM from snapshot: Could not access KVM: Too many open files (os error 24)",
    ]) {
      const error = refused(fault);
      expect(fileLoadFailure(error), fault).toBe(error);
    }
    const timeout = new Error("PUT /snapshot/load: no answer in 60000 ms");
    expect(fileLoadFailure(timeout)).toBe(timeout);
  });
});
