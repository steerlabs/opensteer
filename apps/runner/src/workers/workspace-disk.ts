import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { promisify } from "node:util";
import { WorkspaceDiskSchema } from "@opensteer/protocol";

const guestDisk = (...args: string[]) =>
  promisify(execFile)("/usr/bin/python3", ["-I", "-B", "/opt/opensteer-pcc/disk.py", ...args], {
    timeout: 40_000,
  });

// Run as the same user as the tasks, off the heartbeat's path. The guest also
// replenishes its reserve here, independently of whether the Home can show it.
export async function readWorkspaceDisk() {
  const { stdout } = await guestDisk();
  return stdout ? WorkspaceDiskSchema.parse(JSON.parse(stdout)) : undefined;
}

async function available(directory: string) {
  const disk = await statfs(directory);
  return disk.bavail * disk.bsize;
}

// Only the person's own message may use the guest's reserve. Do this before
// the first mkdir, without replaying a Run or retrying an uncertain action.
export async function prepareWorkspaceDisk(
  directory: string,
  asked: boolean,
  free?: number,
  release = async () => {
    await guestDisk("--message");
  },
) {
  const bytes = free ?? (await available(directory).catch(() => undefined));
  if (bytes === undefined || bytes >= 256 * 1024 ** 2) return;
  if (asked && bytes < 64 * 1024 ** 2) await release().catch(() => undefined);
  return "This computer's disk is almost full. First show the person the largest folders (du -xh -d1 ~) and ask which to clear before deleting anything. Avoid large writes until there is room.";
}
