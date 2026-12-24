import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ArchiveTreeRoot } from "@opensteer/deployment-archive";

/** Where each of the brain's file trees is on this computer. */
export function archivedTreeDirectories(
  dataDirectory: string,
  agentHome: string,
): Readonly<Record<ArchiveTreeRoot, string>> {
  const data = resolve(dataDirectory);
  return {
    "host/plugins": join(data, "plugins"),
    "host/attachments": join(data, "attachments"),
    "host/apps": join(data, "apps"),
    "host/media-blobs": join(data, "media-blobs"),
    "host/output-images": join(data, "output-images"),
    "host/ui-builds": join(data, "ui-builds"),
    "agent-home": resolve(agentHome),
  };
}

/**
 * Every Host tree exists from the Host's first start, so an export can tell an empty tree from a
 * missing one (which it refuses). The Agent home is the main computer's and exists once it reports.
 * The folder of custom interfaces comes with the first one: an archive leaves it out until then.
 */
export async function ensureArchivedHostTrees(dataDirectory: string): Promise<void> {
  const directories = archivedTreeDirectories(dataDirectory, dataDirectory);
  for (const [root, directory] of Object.entries(directories))
    if (root !== "agent-home" && root !== "host/ui-builds")
      await mkdir(directory, { recursive: true, mode: 0o700 });
}
