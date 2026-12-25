import { appFolderSegments, OpensteerError } from "@opensteer/core";
import type { FolderDirectoryPage } from "@opensteer/protocol";
import type { AgentHomeFiles } from "./agent-home-files.js";

type BundleEntry = FolderDirectoryPage["entries"][number];

/** Resolve and walk a bundle using the hosting Runner's pinned Agent home and file revisions. */
export async function staticBundleFiles(
  files: Pick<AgentHomeFiles, "list">,
  folder: string,
  options: {
    signal: AbortSignal;
    root?: "interface-update" | undefined;
    maximumFiles: number;
    maximumDepth: number;
    include: (entry: BundleEntry, path: string, depth: number) => boolean;
  },
) {
  let segments: string[];
  try {
    segments = appFolderSegments(folder);
  } catch {
    throw new OpensteerError({
      code: "bad_request",
      message: "Use a static bundle folder inside Agent home, without traversal",
    });
  }

  let rootScope: string | undefined;
  async function* entries(parentKey: string) {
    let cursor: string | undefined;
    do {
      const page = await files.list(
        {
          parentKey,
          limit: 500,
          ...(cursor ? { cursor } : {}),
          ...(rootScope ? { expectedRootScope: rootScope } : {}),
          ...(options.root ? { root: options.root } : {}),
        },
        options.signal,
      );
      rootScope ??= page.rootScope;
      yield* page.entries;
      cursor = page.cursor ?? undefined;
    } while (cursor);
  }

  let rootKey = "";
  for (const name of segments) {
    let found: BundleEntry | undefined;
    for await (const entry of entries(rootKey)) {
      if (entry.name !== name) continue;
      found = entry;
      break;
    }
    if (!found)
      throw new OpensteerError({
        code: "bad_request",
        message: `No folder is at ${folder} in Agent home`,
        next: "Give the path from Agent home, not from the folder you work in.",
      });
    if (found.kind !== "directory") {
      throw new OpensteerError({
        code: "bad_request",
        message:
          found.kind === "symlink"
            ? `${folder} is a link. It must be a real folder.`
            : found.kind === "file"
              ? `${folder} is a file, not a folder`
              : `${folder} must be a folder`,
      });
    }
    rootKey = found.key;
  }

  const collected: Array<{ relPath: string; key: string; revision: string; sizeBytes: number }> =
    [];
  async function walk(dirKey: string, prefix: string, depth: number) {
    if (depth > options.maximumDepth) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Static bundle exceeds maximum folder depth (${options.maximumDepth})`,
      });
    }
    for await (const entry of entries(dirKey)) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!options.include(entry, relPath, depth)) continue;
      if (entry.kind === "directory") {
        await walk(entry.key, relPath, depth + 1);
      } else if (entry.kind === "file") {
        if (collected.length >= options.maximumFiles) {
          throw new OpensteerError({
            code: "bad_request",
            message: `Static bundle exceeds the ${options.maximumFiles}-file limit`,
          });
        }
        if (!entry.revision) {
          throw new OpensteerError({
            code: "conflict",
            reason: "unsupported-runner",
            message: "Update the hosting computer to publish from Agent home.",
          });
        }
        collected.push({
          relPath,
          key: entry.key,
          revision: entry.revision,
          sizeBytes: entry.sizeBytes,
        });
      }
    }
  }

  await walk(rootKey, "", 0);
  return collected;
}
