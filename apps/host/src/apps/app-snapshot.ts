import { OpensteerError, type ComputerFolder } from "@opensteer/core";
import {
  AppArchiveError,
  createAppArchive,
  hostedAppMaxFileCount,
  hostedAppMaxUnpackedBytes,
  shouldExcludeHostedAppPath,
  type AppArchiveEntry,
  type CreatedAppArchive,
} from "@opensteer/shared/appArchive";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { posix, win32 } from "node:path";
import type { AgentHomeFiles } from "../threads/agent-home-files.js";

const snapshotTimeoutMs = 120_000;
const pageSize = 500;

export type AppSnapshotFiles = Pick<AgentHomeFiles, "list" | "download">;

function isWindowsPath(pathValue: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(pathValue) || pathValue.startsWith("\\\\");
}

/**
 * Resolves the relative POSIX path segments of `folder` inside `agentHome`.
 */
export function appFolderRelativeSegments(
  agentHome: ComputerFolder,
  folder: ComputerFolder,
): string[] {
  if (agentHome.computerId !== folder.computerId) {
    throw new OpensteerError({
      code: "conflict",
      message: "This app lives on another computer.",
    });
  }
  const pathImpl = isWindowsPath(agentHome.path) ? win32 : posix;
  const rel = pathImpl.relative(agentHome.path, folder.path);
  if (rel === "" || rel === ".") return [];
  if (rel.startsWith("..") || pathImpl.isAbsolute(rel)) {
    throw new OpensteerError({
      code: "bad_request",
      message: "App folder must live inside Agent home.",
    });
  }
  const segments = rel.split(/[\\/]+/u).filter(Boolean);
  if (segments.some((part) => part === "." || part === ".." || part.includes("\0"))) {
    throw new OpensteerError({
      code: "bad_request",
      message: "App folder path is invalid.",
    });
  }
  return segments;
}

/**
 * Walks a published server app's folder through `AgentHomeFiles` and produces
 * a deterministic, bounded `.tar.gz` archive ready to upload to Opensteer's
 * Control Plane builder. Skips local build artifacts (`node_modules`, `.venv`,
 * `__pycache__`, `.git`, etc.) and local secret files (`.env*`).
 */
export async function snapshotAppFolder(input: {
  readonly files: AppSnapshotFiles;
  readonly agentHome: ComputerFolder;
  readonly folder: ComputerFolder;
  readonly signal?: AbortSignal;
}): Promise<CreatedAppArchive> {
  const entries = await collectAppSources(input);
  try {
    return createAppArchive(entries);
  } catch (error) {
    if (error instanceof AppArchiveError) {
      throw new OpensteerError({ code: "bad_request", message: error.message });
    }
    throw error;
  }
}

export async function collectAppSources(input: {
  readonly files: AppSnapshotFiles;
  readonly agentHome: ComputerFolder;
  readonly folder: ComputerFolder;
  readonly signal?: AbortSignal;
  readonly portable?: true;
}): Promise<AppArchiveEntry[]> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(snapshotTimeoutMs),
    ...(input.signal ? [input.signal] : []),
  ]);

  const targetSegments = appFolderRelativeSegments(input.agentHome, input.folder);
  let folderKey = "";
  let rootScope: string | undefined;

  for (const segment of targetSegments) {
    let cursor: string | undefined;
    let found = false;
    do {
      const page = await input.files.list(
        {
          parentKey: folderKey,
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
          ...(rootScope ? { expectedRootScope: rootScope } : {}),
        },
        signal,
      );
      rootScope ??= page.rootScope;
      const entry = page.entries.find((candidate) => candidate.name === segment);
      if (entry) {
        if (entry.kind !== "directory") {
          throw new OpensteerError({
            code: "not_found",
            message: "App server folder was not found on this computer.",
          });
        }
        folderKey = entry.key;
        found = true;
        break;
      }
      cursor = page.cursor ?? undefined;
    } while (cursor);
    if (!found) {
      throw new OpensteerError({
        code: "not_found",
        message: "App server folder was not found on this computer.",
      });
    }
  }

  const collected: AppArchiveEntry[] = [];
  let totalUnpackedBytes = 0;

  const queue: Array<{ readonly key: string; readonly prefix: string }> = [
    { key: folderKey, prefix: "" },
  ];

  while (queue.length > 0) {
    signal.throwIfAborted();
    const current = queue.shift()!;
    let cursor: string | undefined;
    do {
      const page = await input.files.list(
        {
          parentKey: current.key,
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
          ...(rootScope ? { expectedRootScope: rootScope } : {}),
        },
        signal,
      );
      rootScope ??= page.rootScope;

      for (const entry of page.entries) {
        const relPath = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
        if (shouldExcludeHostedAppPath(relPath)) continue;
        if (input.portable && (relPath === "data" || relPath.startsWith("data/"))) continue;

        if (entry.kind === "directory") {
          queue.push({ key: entry.key, prefix: relPath });
          continue;
        }
        if (entry.kind !== "file") {
          if (input.portable)
            throw new OpensteerError({
              code: "bad_request",
              message: `Cannot transfer ${relPath}: use a regular file or folder.`,
            });
          continue;
        }
        if (collected.length + 1 > hostedAppMaxFileCount) {
          throw new OpensteerError({
            code: "bad_request",
            message: `This app folder has more than ${hostedAppMaxFileCount} files to upload. Remove large generated files and retry.`,
          });
        }

        const expectedSize = entry.sizeBytes ?? 0;
        if (totalUnpackedBytes + expectedSize > hostedAppMaxUnpackedBytes) {
          throw new OpensteerError({
            code: "bad_request",
            message: `This app folder exceeds the ${Math.round(hostedAppMaxUnpackedBytes / (1_024 * 1_024))} MiB cloud hosting limit.`,
          });
        }

        const response = await input.files.download(entry.key, signal, undefined, entry.revision);
        if (!response.ok) {
          await response.body?.cancel();
          throw new OpensteerError({
            code: "folder_unavailable",
            message: `Could not read ${relPath} from the app folder.`,
          });
        }

        const remainingBytes = hostedAppMaxUnpackedBytes - totalUnpackedBytes;
        const bytes = await readBoundedResponse(response, {
          maximumBytes: remainingBytes,
          signal,
          sizeError: () =>
            new OpensteerError({
              code: "bad_request",
              message: `This app folder exceeds the ${Math.round(hostedAppMaxUnpackedBytes / (1_024 * 1_024))} MiB cloud hosting limit.`,
            }),
        });
        totalUnpackedBytes += bytes.byteLength;
        const isExecutable =
          entry.executable || (entry.mode & 0o111) !== 0 || relPath.endsWith(".sh");
        collected.push({
          path: relPath,
          content: bytes,
          mode: isExecutable ? 0o755 : 0o644,
        });
      }
      cursor = page.cursor ?? undefined;
    } while (cursor);
  }

  if (collected.length === 0) {
    throw new OpensteerError({
      code: "bad_request",
      message: "App server folder is empty.",
    });
  }

  return collected;
}
