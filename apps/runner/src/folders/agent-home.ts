import { mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  isAbsoluteThreadFolder,
  normalizeThreadFolder,
  type ComputerFolder,
  type RunnerId,
} from "@opensteer/core";
import { readBoundedRegularFile } from "@opensteer/shared/privateFiles";

const maximumInstructionBytes = 100 * 1024;

function isOutsideRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
}

/** Agent home and working folder, checked for this Run. */
export interface AgentHomeWorkspace {
  readonly path: string;
  /** The Run's working directory (`path` unless a task folder was resolved). */
  readonly workingDirectory?: string;
  /** Agent home's AGENTS.md (plus the task folder's AGENTS.md if distinct), absent for shared Messaging. */
  readonly instructions: string | undefined;
}
export interface AgentHomeAccess {
  /** Creates and canonicalizes Agent home on the hosting computer. */
  ensure?(
    agentHome: ComputerFolder,
    signal: AbortSignal,
    requireCanonical?: boolean,
  ): Promise<string>;
  prepare(input: {
    readonly agentHome: ComputerFolder;
    readonly taskFolder?: string;
    readonly personalContext?: boolean;
    readonly signal: AbortSignal;
  }): Promise<AgentHomeWorkspace>;
  /** A folder that must resolve inside Agent home, such as an app server's. */
  folder(folder: ComputerFolder, agentHome: ComputerFolder): Promise<string>;
}

/**
 * The hosting Runner creates and canonicalizes Agent home; later Runs require the path
 * to remain canonical so a swapped symlink is refused rather than followed.
 */
export class AgentHomeManager implements AgentHomeAccess {
  readonly computerId: RunnerId;
  constructor(computerId: RunnerId) {
    this.computerId = computerId;
  }

  async ensure(
    agentHome: ComputerFolder,
    signal: AbortSignal,
    requireCanonical = false,
  ): Promise<string> {
    signal.throwIfAborted();
    if (agentHome.computerId !== this.computerId)
      throw new Error("Agent home belongs to the hosting computer");
    if (!isAbsolute(agentHome.path) || agentHome.path.includes("\0"))
      throw new Error("Agent home must be an absolute path");
    if (requireCanonical) await assertCanonicalAncestors(agentHome.path);
    signal.throwIfAborted();
    await mkdir(agentHome.path, { recursive: true });
    signal.throwIfAborted();
    const canonical = await realpath(agentHome.path);
    if (requireCanonical && canonical !== agentHome.path)
      throw new Error(`Agent home ${agentHome.path} now resolves to ${canonical}. Restore it.`);
    if (!(await stat(canonical)).isDirectory())
      throw new Error(`${agentHome.path} is not a folder`);
    return canonical;
  }

  async prepare(input: {
    readonly agentHome: ComputerFolder;
    readonly taskFolder?: string;
    readonly personalContext?: boolean;
    readonly signal: AbortSignal;
  }): Promise<AgentHomeWorkspace> {
    input.signal.throwIfAborted();
    const path = await this.#home(input.agentHome);
    if (input.personalContext === false) {
      return { path, workingDirectory: path, instructions: undefined };
    }
    const workingDirectory = input.taskFolder
      ? await resolveTaskFolder(path, input.taskFolder, input.signal)
      : path;
    input.signal.throwIfAborted();
    const homeInstructions = await readInstructions(path, join(path, "AGENTS.md"), "Agent home");
    const folderInstructions =
      workingDirectory !== path
        ? await readInstructions(
            workingDirectory,
            join(workingDirectory, "AGENTS.md"),
            "Task folder",
          )
        : undefined;
    input.signal.throwIfAborted();
    const instructions =
      [homeInstructions, folderInstructions].filter(Boolean).join("\n\n") || undefined;
    return { path, workingDirectory, instructions };
  }

  async folder(folder: ComputerFolder, agentHome: ComputerFolder): Promise<string> {
    const home = await this.#home(agentHome);
    const path = await this.#directory(folder);
    const inside = relative(home, path);
    if (isOutsideRoot(inside)) throw new Error(`${folder.path} resolves outside Agent home`);
    return path;
  }

  async #home(agentHome: ComputerFolder): Promise<string> {
    const path = await this.#directory(agentHome);
    if (path !== agentHome.path)
      throw new Error(`Agent home ${agentHome.path} now resolves to ${path}. Restore it.`);
    return path;
  }

  async #directory(folder: ComputerFolder): Promise<string> {
    if (folder.computerId !== this.computerId)
      throw new Error("Agent home belongs to the hosting computer");
    if (!isAbsolute(folder.path) || folder.path.includes("\0"))
      throw new Error("Agent home must be an absolute path");
    const canonical = await realpath(folder.path).catch((cause: unknown) => {
      throw new Error(`${folder.path} is missing`, { cause });
    });
    if (!(await stat(canonical)).isDirectory()) throw new Error(`${folder.path} is not a folder`);
    return canonical;
  }
}

async function resolveTaskFolder(
  home: string,
  taskFolder: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const normalized = normalizeThreadFolder(taskFolder);
  if (!normalized) throw new Error(`Task folder "${taskFolder}" is not a valid path`);
  const absolute = isAbsoluteThreadFolder(normalized);
  const candidate = absolute ? normalized : join(home, normalized);
  const relFromHome = relative(home, candidate);
  const insideHome = !isOutsideRoot(relFromHome);

  if (!absolute || insideHome) {
    // Subfolders inside Agent home are auto-created on first run, after verifying
    // no existing ancestor symlinks outside Agent home.
    await assertExistingAncestorInside(home, candidate);
    signal.throwIfAborted();
    await mkdir(candidate, { recursive: true });
    signal.throwIfAborted();
    const canonical = await realpath(candidate);
    const canonicalRel = relative(home, canonical);
    if (isOutsideRoot(canonicalRel)) {
      throw new Error(`Task folder ${taskFolder} resolves outside Agent home`);
    }
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error(`Task folder ${taskFolder} is not a directory`);
    }
    return canonical;
  }

  // Absolute paths outside Agent home must already exist as a real directory.
  const canonical = await realpath(candidate).catch((cause: unknown) => {
    throw new Error(`Task folder ${candidate} does not exist`, { cause });
  });
  signal.throwIfAborted();
  if (!(await stat(canonical)).isDirectory()) {
    throw new Error(`Task folder ${candidate} is not a directory`);
  }
  return canonical;
}

async function assertExistingAncestorInside(home: string, target: string): Promise<void> {
  let current = target;
  for (;;) {
    const canonical = await realpath(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (canonical !== null) {
      const rel = relative(home, canonical);
      if (isOutsideRoot(rel)) {
        throw new Error(`Task folder ${target} resolves outside Agent home`);
      }
      return;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(`Task folder ${target} resolves outside Agent home`);
    }
    current = parent;
  }
}

async function assertCanonicalAncestors(path: string): Promise<void> {
  const canonical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && dirname(path) !== path) return null;
    throw error;
  });
  if (canonical === null) return assertCanonicalAncestors(dirname(path));
  if (canonical !== path)
    throw new Error(`Agent home path ${path} now resolves to ${canonical}. Restore it.`);
}

async function readInstructions(
  root: string,
  path: string,
  label: "Agent home" | "Task folder",
): Promise<string | undefined> {
  const source = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!source) return undefined;
  const inside = relative(root, source);
  if (inside === "" || isOutsideRoot(inside))
    throw new Error(`${label} instructions must be a regular file`);
  const bytes = await readBoundedRegularFile(source, maximumInstructionBytes, {
    changedError: () => new Error(`${label} instructions changed during read`),
    invalidFileError: () => new Error(`${label} instructions must be a regular file`),
    missing: "null",
    sizeError: () => new Error(`${label} instructions file is too large`),
  });
  if (!bytes) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new Error(`${label} instructions are not valid UTF-8`, { cause });
  }
  return `Instructions from ${source}:\n${text}`;
}
