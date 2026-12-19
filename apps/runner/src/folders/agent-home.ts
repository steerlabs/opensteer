import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  isAbsoluteThreadFolder,
  normalizeThreadFolder,
  type ComputerFolder,
  type RunnerId,
} from "@opensteer/core";
import { agentInstructionsMaxBytes, type RunWorkspace } from "@opensteer/protocol";
import { ensurePrivateDirectory, readBoundedRegularFile } from "@opensteer/shared/privateFiles";

/** Runner-private directory for temporary per-session instructions files (swept at startup). */
export const runInstructionsDirectoryName = "run-instructions";

function isOutsideRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
}

/** Removes orphaned per-session instructions files left behind by an earlier crashed Runner boot. */
export async function cleanupPriorRunInstructions(runnerDataDirectory: string): Promise<void> {
  await rm(join(runnerDataDirectory, runInstructionsDirectoryName), {
    force: true,
    recursive: true,
  });
}

/** Where the Home's AGENTS.md came from, for a Run away from the Home. */
export const awayInstructionsSource = "AGENTS.md in Agent home on the Home computer";

/** Agent home's AGENTS.md as the engine is given it, whichever side read it. */
export function formatAgentInstructions(source: string, text: string): string {
  return `Instructions from ${source}:\n${text}`;
}

/**
 * Agent home's AGENTS.md could not be used: `changed` while it was read (worth asking again), or
 * not usable as it is (`too-large`, `unusable`: not UTF-8, not a regular file, leaving Agent home).
 */
export class AgentInstructionsError extends Error {
  readonly reason: "changed" | "too-large" | "unusable";
  constructor(reason: AgentInstructionsError["reason"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentInstructionsError";
    this.reason = reason;
  }
}

/** Agent home's AGENTS.md as read on the Agent home computer: where it resolved, and its text. */
export interface AgentInstructions {
  readonly source: string;
  readonly text: string;
}

export function agentInstructionsErrorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message.slice(0, 500)
    : "Agent home instructions could not be read";
}

/**
 * The one read of Agent home's AGENTS.md, made on the Agent home computer for a Run there and,
 * at the Host's request, for a Run away from it and the memory passes: Agent home still where it
 * was, AGENTS.md (or a symlink resolving inside Agent home) a regular file of at most
 * `agentInstructionsMaxBytes` of UTF-8. Null without the file.
 */
export async function readAgentHomeInstructions(home: string): Promise<AgentInstructions | null> {
  const canonical = await realpath(home).catch((cause: unknown) => {
    throw new AgentInstructionsError("unusable", `${home} is missing`, { cause });
  });
  if (canonical !== home)
    throw new AgentInstructionsError(
      "unusable",
      `Agent home ${home} now resolves to ${canonical}. Restore it.`,
    );
  if (!(await stat(canonical)).isDirectory())
    throw new AgentInstructionsError("unusable", `${home} is not a folder`);
  return readInstructions(canonical, "Agent home");
}

/** The folder this Run, automation or watch works in, checked for it. */
export interface AgentHomeWorkspace {
  /**
   * Agent home on the Agent home computer; this Runner's own workspace folder everywhere else.
   * For a Run away from the Home without personal context, which works in a temporary folder of
   * its own, the workspace folder is named but not created or checked.
   */
  readonly path: string;
  /** The Run's working directory (`path` unless a task folder was resolved). */
  readonly workingDirectory?: string;
  /**
   * Agent home's AGENTS.md (read here on the Home computer and sent by the Host anywhere else),
   * stacked with the task folder's AGENTS.md when working in a distinct folder; absent without
   * personal context or without any instructions file.
   */
  readonly instructions: string | undefined;
  /**
   * The same without the working directory's own AGENTS.md, for an engine that reads that file
   * itself.
   */
  readonly instructionsBeyondWorkingFolder?: string | undefined;
}
export interface AgentHomeAccess {
  /** Creates and canonicalizes Agent home on the Home computer. */
  ensure?(
    agentHome: ComputerFolder,
    signal: AbortSignal,
    requireCanonical?: boolean,
  ): Promise<string>;
  prepare(input: {
    readonly workspace: RunWorkspace;
    readonly taskFolder?: string;
    readonly personalContext?: boolean;
    readonly signal: AbortSignal;
  }): Promise<AgentHomeWorkspace>;
  /** A folder that must resolve inside Agent home, such as an app server's. */
  folder(
    folder: ComputerFolder,
    agentHome: ComputerFolder,
    options?: { readonly sourceOnTarget: boolean },
  ): Promise<string>;
}

/**
 * The Home Runner creates and canonicalizes Agent home; later Runs require the path
 * to remain canonical so a swapped symlink is refused rather than followed.
 */
export class AgentHomeManager implements AgentHomeAccess {
  readonly computerId: RunnerId;
  readonly #awayDirectory: string;
  #awayCanonical: string | undefined;
  /**
   * Work away from the Home uses a private `workspace` folder created on first use.
   * Its parent is the Runner data directory unless the computer provides a stable
   * projects directory independent of device enrollment.
   */
  constructor(computerId: RunnerId, workspaceParent: string) {
    this.computerId = computerId;
    this.#awayDirectory = join(workspaceParent, "workspace");
  }

  async ensure(
    agentHome: ComputerFolder,
    signal: AbortSignal,
    requireCanonical = false,
  ): Promise<string> {
    signal.throwIfAborted();
    if (agentHome.computerId !== this.computerId)
      throw new Error("Agent home belongs to the Home computer");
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

  /**
   * The workspace's folder and instructions. In Agent home, its AGENTS.md is read here. Away from
   * it, the folder is this Runner's own workspace folder, the same path for every Run, across
   * restarts, so an engine keyed by its working folder finds its sessions again. No Agent home
   * file is read or written here: the instructions are the Host's, read by the Home's Runner with
   * `readAgentHomeInstructions`. The engine's own session store on this computer still keeps the
   * conversation, and an engine given the instructions as a file (OpenCode, Pi) has it removed
   * when its session stops or closes and swept on Runner startup after a crash.
   */
  async prepare(input: {
    readonly workspace: RunWorkspace;
    readonly taskFolder?: string;
    readonly personalContext?: boolean;
    readonly signal: AbortSignal;
  }): Promise<AgentHomeWorkspace> {
    input.signal.throwIfAborted();
    const { workspace } = input;
    if (workspace.kind === "away") {
      // Without personal context the Run works in a temporary folder: nothing here is touched.
      if (input.personalContext === false)
        return {
          path: this.#awayDirectory,
          ...(input.taskFolder ? { workingDirectory: this.#awayDirectory } : {}),
          instructions: undefined,
        };
      const path = await this.#away();
      input.signal.throwIfAborted();
      const workingDirectory = input.taskFolder
        ? await resolveAwayTaskFolder(input.taskFolder, input.signal)
        : path;
      const homeInstructions =
        workspace.instructions === null
          ? undefined
          : formatAgentInstructions(awayInstructionsSource, workspace.instructions);
      const folderRead =
        workingDirectory !== path ? await readInstructions(workingDirectory, "Task folder") : null;
      input.signal.throwIfAborted();
      const folderInstructions = folderRead
        ? formatAgentInstructions(folderRead.source, folderRead.text)
        : undefined;
      const instructions =
        [homeInstructions, folderInstructions].filter(Boolean).join("\n\n") || undefined;
      return {
        path,
        ...(workingDirectory !== path ? { workingDirectory } : {}),
        instructions,
        // The Home's instructions came from the Host: no file here holds them.
        instructionsBeyondWorkingFolder: homeInstructions,
      };
    }
    const path = await this.#home(workspace.folder);
    if (input.personalContext === false) {
      return {
        path,
        ...(input.taskFolder ? { workingDirectory: path } : {}),
        instructions: undefined,
      };
    }
    const workingDirectory = input.taskFolder
      ? await resolveTaskFolder(path, input.taskFolder, input.signal)
      : path;
    input.signal.throwIfAborted();
    const homeRead = await readInstructions(path, "Agent home");
    const folderRead =
      workingDirectory !== path ? await readInstructions(workingDirectory, "Task folder") : null;
    input.signal.throwIfAborted();
    const homeInstructions = homeRead
      ? formatAgentInstructions(homeRead.source, homeRead.text)
      : undefined;
    const folderInstructions = folderRead
      ? formatAgentInstructions(folderRead.source, folderRead.text)
      : undefined;
    return {
      path,
      ...(workingDirectory !== path || input.taskFolder ? { workingDirectory } : {}),
      instructions:
        [homeInstructions, folderInstructions].filter(Boolean).join("\n\n") || undefined,
      // Working in Agent home itself, its AGENTS.md is the working directory's own.
      instructionsBeyondWorkingFolder: workingDirectory !== path ? homeInstructions : undefined,
    };
  }

  async #away(): Promise<string> {
    if (!isAbsolute(this.#awayDirectory))
      throw new Error("This Runner's workspace folder must be an absolute path");
    await ensurePrivateDirectory(
      this.#awayDirectory,
      "This Runner's workspace folder must be a real folder",
    );
    const canonical = await realpath(this.#awayDirectory);
    if (!(await stat(canonical)).isDirectory())
      throw new Error(`${this.#awayDirectory} is not a folder`);
    if (this.#awayCanonical !== undefined && canonical !== this.#awayCanonical)
      throw new Error(
        `This Runner's workspace folder ${this.#awayDirectory} now resolves to ${canonical}. Restore it.`,
      );
    this.#awayCanonical = canonical;
    return canonical;
  }

  async folder(
    folder: ComputerFolder,
    agentHome: ComputerFolder,
    options?: { readonly sourceOnTarget: boolean },
  ): Promise<string> {
    if (options?.sourceOnTarget) return this.#directory(folder);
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
      throw new Error("Agent home belongs to the Home computer");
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

async function resolveAwayTaskFolder(taskFolder: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const normalized = normalizeThreadFolder(taskFolder);
  if (!normalized) throw new Error(`Task folder "${taskFolder}" is not a valid path`);
  if (!isAbsoluteThreadFolder(normalized)) {
    throw new Error("A folder given by a relative path works only on the main computer");
  }
  const canonical = await realpath(normalized).catch((cause: unknown) => {
    throw new Error(`Task folder ${normalized} does not exist`, { cause });
  });
  signal.throwIfAborted();
  if (!(await stat(canonical)).isDirectory()) {
    throw new Error(`Task folder ${normalized} is not a directory`);
  }
  return canonical;
}

/** `root` is canonical Agent home or canonical task folder. */
async function readInstructions(
  root: string,
  label: "Agent home" | "Task folder" = "Agent home",
): Promise<AgentInstructions | null> {
  const source = await realpath(join(root, "AGENTS.md")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!source) return null;
  const inside = relative(root, source);
  if (inside === "" || isOutsideRoot(inside))
    throw new AgentInstructionsError("unusable", `${label} instructions must be a regular file`);
  const bytes = await readBoundedRegularFile(source, agentInstructionsMaxBytes, {
    changedError: () =>
      new AgentInstructionsError("changed", `${label} instructions changed during read`),
    invalidFileError: () =>
      new AgentInstructionsError("unusable", `${label} instructions must be a regular file`),
    missing: "null",
    sizeError: () =>
      new AgentInstructionsError("too-large", `${label} instructions file is too large`),
  });
  if (!bytes) return null;
  try {
    return { source, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch (cause) {
    throw new AgentInstructionsError("unusable", `${label} instructions are not valid UTF-8`, {
      cause,
    });
  }
}
