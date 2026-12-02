import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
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

const syncQueues = new Map<string, Promise<unknown>>();

/**
 * Ensures `<Agent home>/memory/prompts/{light,nightly}.md` exist from the
 * Runner's bundled defaults. Untouched defaults auto-update on Opensteer
 * upgrades (tracked by SHA-256 in the Runner's private state directory);
 * customized files are never overwritten; nothing is written while Memory is off.
 */
export function syncMemoryPassPrompts(
  input: SyncMemoryPassPromptsInput,
): Promise<SyncMemoryPassPromptsResult> {
  const previous = syncQueues.get(input.agentHomePath) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => syncOnce(input));
  syncQueues.set(input.agentHomePath, next);
  const release = () => {
    if (syncQueues.get(input.agentHomePath) === next) syncQueues.delete(input.agentHomePath);
  };
  void next.then(release, release);
  return next;
}

async function syncOnce(input: SyncMemoryPassPromptsInput): Promise<SyncMemoryPassPromptsResult> {
  const seeded: MemoryPassPromptRole[] = [];
  const updated: MemoryPassPromptRole[] = [];
  const unchanged: MemoryPassPromptRole[] = [];
  const preserved: MemoryPassPromptRole[] = [];
  const skipped: MemoryPassPromptRole[] = [];

  if (await isMemoryOff(input.agentHomePath)) {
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

  const memoryDir = join(input.agentHomePath, "memory");
  const promptsDir = join(memoryDir, "prompts");
  if (!(await ensureRealDirectory(memoryDir)) || !(await ensureRealDirectory(promptsDir))) {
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
      await replacePrivateFileAtomically(targetPath, template.text);
      entry[role] = template.sha256;
      stateChanged = true;
      seeded.push(role);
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
    if (entry[role] !== undefined && existingSha256 === entry[role]) {
      await replacePrivateFileAtomically(targetPath, template.text);
      entry[role] = template.sha256;
      stateChanged = true;
      updated.push(role);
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

async function isMemoryOff(agentHomePath: string): Promise<boolean> {
  const bytes = await readRegularOptional(
    join(agentHomePath, "AGENTS.md"),
    maximumAgentInstructionsBytes,
  );
  if (!bytes) return false;
  const text = decodeUtf8(bytes);
  return text !== null && memoryOffPattern.test(text);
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
