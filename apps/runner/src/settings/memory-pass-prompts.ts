import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  createPrivateFileAtomically,
  replacePrivateFileAtomically,
} from "@opensteer/shared/atomicPrivateFile";
import { isNodeError } from "@opensteer/shared/nodeError";
import { readBoundedRegularFile } from "@opensteer/shared/privateFiles";
import { z } from "zod";

export const memoryPassPromptRoles = ["light", "nightly"] as const;
export type MemoryPassPromptRole = (typeof memoryPassPromptRoles)[number];

export const memoryPassPromptRelativePaths: Readonly<Record<MemoryPassPromptRole, string>> =
  Object.freeze({
    light: "memory/prompts/light.md",
    nightly: "memory/prompts/nightly.md",
  });

const bundledTemplateRelativePaths: Readonly<Record<MemoryPassPromptRole, string>> = Object.freeze({
  light: "references/light-pass.md",
  nightly: "references/nightly.md",
});

const maximumAgentInstructionsBytes = 100 * 1024;
const maximumPromptBytes = 256 * 1024;
const maximumStateBytes = 256 * 1024;
const stateFileName = "memory-prompts-state.json";
const memoryOffPattern = /^Memory: off at the person's request/mu;

class PromptChangedBeforePublishError extends Error {
  constructor() {
    super("Memory pass prompt changed before publication");
  }
}

const PromptStateEntrySchema = z.object({
  light: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  nightly: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
});
const PromptStateSchema = z.record(z.string(), PromptStateEntrySchema);
type PromptState = Record<string, { light?: string | undefined; nightly?: string | undefined }>;

export interface SyncMemoryPassPromptsInput {
  readonly agentHomePath: string;
  readonly memorySkillPath: string;
  readonly stateDirectory: string;
}

export interface SyncMemoryPassPromptsResult {
  readonly seeded: readonly MemoryPassPromptRole[];
  readonly updated: readonly MemoryPassPromptRole[];
  readonly unchanged: readonly MemoryPassPromptRole[];
  readonly preserved: readonly MemoryPassPromptRole[];
  readonly skipped: readonly MemoryPassPromptRole[];
}

interface SyncTurn {
  readonly input: SyncMemoryPassPromptsInput;
  begun: boolean;
  readonly sync: Promise<SyncMemoryPassPromptsResult>;
}

/** The last sync of each Agent home. */
const syncTurns = new Map<string, SyncTurn>();

/**
 * Ensures `<Agent home>/memory/prompts/{light,nightly}.md` exist from the
 * Runner's bundled defaults. Untouched defaults auto-update on Opensteer
 * upgrades (tracked by SHA-256 in the Runner's private state directory);
 * customized files are never overwritten; nothing is written while Memory is off
 * or while AGENTS.md cannot be read safely.
 *
 * One at a time for a home. Every Run asks before its engine starts, so whoever asks while one is
 * under way shares the next: it begins after all of them asked. One each, in a line, kept a
 * person's own Run from starting for 85 seconds while 300 agents woke.
 */
export function syncMemoryPassPrompts(
  input: SyncMemoryPassPromptsInput,
): Promise<SyncMemoryPassPromptsResult> {
  const home = input.agentHomePath;
  const last = syncTurns.get(home);
  if (
    last?.begun === false &&
    last.input.memorySkillPath === input.memorySkillPath &&
    last.input.stateDirectory === input.stateDirectory
  )
    return last.sync;
  const turn: SyncTurn = {
    input,
    begun: false,
    sync: (last?.sync.catch(() => undefined) ?? Promise.resolve()).then(() => {
      turn.begun = true;
      return syncOnce(input);
    }),
  };
  syncTurns.set(home, turn);
  const release = () => {
    if (syncTurns.get(home) === turn) syncTurns.delete(home);
  };
  void turn.sync.then(release, release);
  return turn.sync;
}

async function syncOnce(input: SyncMemoryPassPromptsInput): Promise<SyncMemoryPassPromptsResult> {
  const seeded: MemoryPassPromptRole[] = [];
  const updated: MemoryPassPromptRole[] = [];
  const unchanged: MemoryPassPromptRole[] = [];
  const preserved: MemoryPassPromptRole[] = [];
  const skipped: MemoryPassPromptRole[] = [];

  if ((await readMemoryOffState(input.agentHomePath)) !== "on") {
    return { seeded, updated, unchanged, preserved, skipped: [...memoryPassPromptRoles] };
  }

  const templates = new Map<
    MemoryPassPromptRole,
    { readonly text: string; readonly sha256: string }
  >();
  for (const role of memoryPassPromptRoles) {
    const templatePath = join(input.memorySkillPath, bundledTemplateRelativePaths[role]);
    const bytes = await readRegularOptional(templatePath, maximumPromptBytes);
    if (!bytes) {
      skipped.push(role);
      continue;
    }
    const text = decodeUtf8(bytes);
    if (text === null) {
      skipped.push(role);
      continue;
    }
    templates.set(role, { text, sha256: sha256Hex(bytes) });
  }
  if (templates.size === 0) {
    return { seeded, updated, unchanged, preserved, skipped };
  }

  const memoryDir = await memoryDirectory(input.agentHomePath);
  const promptsDir = memoryDir && join(memoryDir, "prompts");
  if (!promptsDir || !(await ensureRealDirectory(promptsDir))) {
    return {
      seeded,
      updated,
      unchanged,
      preserved,
      skipped: [...new Set([...skipped, ...templates.keys()])],
    };
  }

  const statePath = join(input.stateDirectory, stateFileName);
  const state = await readState(statePath);
  const entry: { light?: string | undefined; nightly?: string | undefined } = {
    ...state[input.agentHomePath],
  };
  let stateChanged = false;

  for (const [role, template] of templates) {
    const targetPath = join(promptsDir, `${role}.md`);
    const targetStat = await optionalLstat(targetPath);
    if (!targetStat) {
      await createPrivateFileAtomically(targetPath, template.text);
      const publishedStat = await optionalLstat(targetPath);
      if (!publishedStat || publishedStat.isSymbolicLink() || !publishedStat.isFile()) {
        skipped.push(role);
        continue;
      }
      const publishedBytes = await readRegularOptional(targetPath, maximumPromptBytes);
      if (publishedBytes && sha256Hex(publishedBytes) === template.sha256) {
        entry[role] = template.sha256;
        stateChanged = true;
        seeded.push(role);
      } else {
        // Another writer created this prompt concurrently; keep their version untouched.
        preserved.push(role);
      }
      continue;
    }
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      skipped.push(role);
      continue;
    }
    const existingBytes = await readRegularOptional(targetPath, maximumPromptBytes);
    if (!existingBytes) {
      // Oversized or unreadable regular file: treat as user-owned rather than overwriting.
      preserved.push(role);
      continue;
    }
    const existingSha256 = sha256Hex(existingBytes);
    if (existingSha256 === template.sha256) {
      if (entry[role] !== template.sha256) {
        entry[role] = template.sha256;
        stateChanged = true;
      }
      unchanged.push(role);
      continue;
    }
    const expectedSha256 = entry[role];
    if (expectedSha256 !== undefined && existingSha256 === expectedSha256) {
      const outcome = await replacePromptIfUnchanged(targetPath, expectedSha256, template.text);
      if (outcome === "replaced") {
        entry[role] = template.sha256;
        stateChanged = true;
        updated.push(role);
      } else {
        preserved.push(role);
      }
      continue;
    }
    preserved.push(role);
  }

  if (stateChanged) {
    state[input.agentHomePath] = entry;
    await replacePrivateFileAtomically(statePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  return { seeded, updated, unchanged, preserved, skipped };
}

async function replacePromptIfUnchanged(
  targetPath: string,
  expectedSha256: string,
  content: string,
): Promise<"replaced" | "changed"> {
  try {
    await replacePrivateFileAtomically(targetPath, content, async () => {
      const currentBytes = await readRegularOptional(targetPath, maximumPromptBytes);
      if (!currentBytes || sha256Hex(currentBytes) !== expectedSha256) {
        throw new PromptChangedBeforePublishError();
      }
    });
    return "replaced";
  } catch (error) {
    if (error instanceof PromptChangedBeforePublishError) return "changed";
    throw error;
  }
}

/**
 * Mirrors AgentHomeManager's AGENTS.md resolution: allows a symlink to a
 * regular file inside Agent home, and fails closed ("unsafe") whenever
 * AGENTS.md exists but resolves outside Agent home or cannot be read safely.
 */
async function readMemoryOffState(agentHomePath: string): Promise<"on" | "off" | "unsafe"> {
  const canonicalHome = await realpath(agentHomePath).catch(() => null);
  if (!canonicalHome) return "unsafe";
  const instructionsPath = join(canonicalHome, "AGENTS.md");
  const linkStat = await optionalLstat(instructionsPath).catch(() => null);
  if (linkStat === null) return "unsafe";
  if (linkStat === undefined) return "on";
  const source = await realpath(instructionsPath).catch(() => null);
  if (!source) return "unsafe";
  const inside = relative(canonicalHome, source);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return "unsafe";
  const bytes = await readRegularOptional(source, maximumAgentInstructionsBytes);
  if (!bytes) return "unsafe";
  const text = decodeUtf8(bytes);
  if (text === null) return "unsafe";
  return memoryOffPattern.test(text) ? "off" : "on";
}

/** `memory/`, or the folder inside Agent home it links to, as in homes that moved from an older place. */
async function memoryDirectory(agentHomePath: string): Promise<string | null> {
  const directory = join(agentHomePath, "memory");
  if (await ensureRealDirectory(directory)) return directory;
  const home = await realpath(agentHomePath).catch(() => null);
  const target = await realpath(directory).catch(() => null);
  if (!home || !target) return null;
  const inside = relative(home, target);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return null;
  return (await ensureRealDirectory(target)) ? target : null;
}

async function ensureRealDirectory(directory: string): Promise<boolean> {
  const existing = await optionalLstat(directory);
  if (!existing) {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") return false;
    }
    const created = await optionalLstat(directory);
    return created !== undefined && !created.isSymbolicLink() && created.isDirectory();
  }
  return !existing.isSymbolicLink() && existing.isDirectory();
}

async function readState(statePath: string): Promise<PromptState> {
  const bytes = await readRegularOptional(statePath, maximumStateBytes);
  if (!bytes) return {};
  const text = decodeUtf8(bytes);
  if (text === null) return {};
  try {
    const parsed = PromptStateSchema.safeParse(JSON.parse(text));
    return parsed.success ? { ...parsed.data } : {};
  } catch {
    return {};
  }
}

async function readRegularOptional(filePath: string, maxBytes: number): Promise<Buffer | null> {
  try {
    return await readBoundedRegularFile(filePath, maxBytes, {
      changedError: () => new Error("File changed during read"),
      invalidFileError: () => new Error("File is not a regular file"),
      missing: "null",
      sizeError: () => new Error("File exceeds maximum size"),
    });
  } catch {
    return null;
  }
}

async function optionalLstat(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
