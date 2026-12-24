import {
  heldToolCallTimeoutMs,
  OpensteerError,
  type ModelSelection,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  compatibleEndpointHost,
  durableHistoryWindowNotice,
  materializeResource,
  renderHarnessSkillCatalog,
  renderNativeHarnessSkill,
  type HarnessSessionContext,
  type HarnessSkill,
} from "@opensteer/harness";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { isRecord } from "@opensteer/shared/isRecord";
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ModelRef } from "./protocol.js";
import {
  opencodeCompatibleProviderId,
  opencodeCompatibleSourceId,
  opencodeLocalSourceId,
  opencodeProviderId,
} from "./sources.js";

export const opencodeAgentToolsServer = "opensteer";
export const opencodeSessionInstructionKey = "opensteer-session";
export const opencodeRunInstructionKey = "opensteer-run";
export const opencodeIsolatedProfileDetail =
  "An OpenCode account keeps its own private credential store, so it needs a private profile.";

export interface OpencodePermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "ask" | "deny";
}

/**
 * Deterministic per-thread MCP server name (`opensteer-<16hex>`) so sibling
 * sessions sharing one OpenCode server never collide or read each other's
 * Run-scoped Opensteer tools.
 */
export function opencodeSessionMcpServerName(threadId: string): string {
  const digest = createHash("sha256").update(threadId, "utf8").digest("hex").slice(0, 16);
  return `${opencodeAgentToolsServer}-${digest}`;
}

export function opencodeAccessModeConfiguration(
  accessMode: ThreadAccessMode,
  tools: readonly string[] = [],
  mcpServerName?: string,
): OpencodePermissionRule[] {
  const namespaced = mcpServerName !== undefined && mcpServerName !== opencodeAgentToolsServer;
  if (accessMode === "full-access") {
    return namespaced
      ? [
          { action: "*", resource: "*", effect: "allow" },
          { action: `${opencodeAgentToolsServer}-*`, resource: "*", effect: "deny" },
          { action: `${mcpServerName}_*`, resource: "*", effect: "allow" },
        ]
      : [{ action: "*", resource: "*", effect: "allow" }];
  }
  return [
    { action: "*", resource: "*", effect: "ask" },
    ...(namespaced
      ? [{ action: `${opencodeAgentToolsServer}-*`, resource: "*", effect: "deny" as const }]
      : []),
    ...["question", "read", "glob", "grep", "skill", "subagent", ...tools].map((action) => ({
      action,
      resource: "*",
      effect: "allow" as const,
    })),
    ...["edit", "write", "shell", "webfetch", "websearch", "external_directory"].map((action) => ({
      action,
      resource: "*",
      effect:
        accessMode === "auto-accept-edits" && ["edit", "write"].includes(action)
          ? ("allow" as const)
          : ("ask" as const),
    })),
  ];
}

// A resumed child receives the current Run's permissions while keeping its own refusals.
export function opencodeChildPermissionRules(
  parent: readonly OpencodePermissionRule[],
  child: readonly OpencodePermissionRule[],
  previousParent: readonly OpencodePermissionRule[],
): OpencodePermissionRule[] {
  const inherited = [...parent, ...previousParent];
  return [
    ...parent,
    ...child.filter(
      (rule) =>
        rule.effect === "deny" &&
        !inherited.some(
          (item) =>
            item.action === rule.action &&
            item.resource === rule.resource &&
            item.effect === rule.effect,
        ),
    ),
  ];
}

export interface OpencodeCompatibleModelDefinition {
  readonly modelId: string;
  readonly modelContextWindow?: number;
  readonly modelMaxOutputTokens?: number;
  readonly modelAcceptsImages?: boolean;
}

export interface OpencodeProviderConfiguration {
  readonly baseUrl: string | undefined;
  readonly modelId?: string;
  readonly modelContextWindow?: number;
  readonly modelMaxOutputTokens?: number;
  readonly modelAcceptsImages?: boolean;
  readonly compatibleModels?: readonly OpencodeCompatibleModelDefinition[];
  readonly providerId: string;
  readonly sourceId: string;
}

export interface OpencodeSessionConfigurationInput extends OpencodeProviderConfiguration {
  readonly accessMode: ThreadAccessMode;
  readonly instructionsFile: string;
  readonly modelId: string;
  readonly openSteerToolIds: readonly string[];
  readonly mcpServerName?: string;
  readonly skillsDirectory: string;
}

function compatibleModelRecord(model: OpencodeCompatibleModelDefinition): Record<string, unknown> {
  return {
    name: model.modelId,
    ...(model.modelContextWindow
      ? {
          limit: {
            context: model.modelContextWindow,
            output:
              model.modelMaxOutputTokens ?? Math.max(1, Math.floor(model.modelContextWindow / 4)),
          },
        }
      : {}),
    capabilities: {
      input: model.modelAcceptsImages ? ["text", "image"] : ["text"],
      output: ["text"],
      tools: true,
    },
  };
}

export function opencodeInspectionConfiguration(
  input: OpencodeProviderConfiguration,
): Record<string, unknown> {
  const modelsList: OpencodeCompatibleModelDefinition[] = [
    ...(input.compatibleModels ?? []),
    ...(input.modelId
      ? [
          {
            modelId: input.modelId,
            ...(input.modelContextWindow !== undefined
              ? { modelContextWindow: input.modelContextWindow }
              : {}),
            ...(input.modelMaxOutputTokens !== undefined
              ? { modelMaxOutputTokens: input.modelMaxOutputTokens }
              : {}),
            ...(input.modelAcceptsImages !== undefined
              ? { modelAcceptsImages: input.modelAcceptsImages }
              : {}),
          },
        ]
      : []),
  ];
  const modelsMap =
    modelsList.length > 0
      ? Object.fromEntries(modelsList.map((model) => [model.modelId, compatibleModelRecord(model)]))
      : undefined;
  const providers =
    input.sourceId === opencodeCompatibleSourceId && input.baseUrl !== undefined
      ? {
          [opencodeCompatibleProviderId]: {
            name: compatibleEndpointHost(input.baseUrl),
            package: "@ai-sdk/openai-compatible",
            settings: { baseURL: input.baseUrl },
            ...(modelsMap ? { models: modelsMap } : {}),
          },
        }
      : undefined;
  const smallestWindow = modelsList.reduce<number | undefined>(
    (min, item) =>
      item.modelContextWindow === undefined
        ? min
        : min === undefined
          ? item.modelContextWindow
          : Math.min(min, item.modelContextWindow),
    undefined,
  );
  const compaction = providers
    ? smallestWindow !== undefined && smallestWindow <= 16_384
      ? { auto: false, background: false }
      : { background: false, buffer: "15%" }
    : { background: false };
  return {
    update: "disable",
    share: "disabled",
    snapshots: false,
    formatter: false,
    lsp: false,
    agents: { title: { disabled: true } },
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: input.providerId, effect: "allow" },
      { action: "experimental.permission.save", resource: "*", effect: "deny" },
    ],
    compaction,
    ...(providers ? { providers } : {}),
  };
}

export function opencodeSessionConfiguration(
  input: OpencodeSessionConfigurationInput,
): Record<string, unknown> {
  return {
    ...opencodeInspectionConfiguration(input),
    model: `${input.providerId}/${input.modelId}`,
    instructions: [input.instructionsFile],
    skills: [input.skillsDirectory],
    permissions: opencodeAccessModeConfiguration(
      input.accessMode,
      input.openSteerToolIds,
      input.mcpServerName,
    ),
  };
}

/**
 * Ensures `compaction: { background: false }` is always layered in
 * `OPENCODE_CONFIG_CONTENT` for Run/shared servers (matching T3 Code's
 * `OpenCode2Server` environment builder) so compaction streams inline with
 * `session.compaction.*` events instead of detaching silently in the background.
 */
export function mergeOpencodeRunConfiguration(configContent: string | undefined): string {
  if (configContent === undefined) {
    return JSON.stringify({ compaction: { background: false } });
  }
  try {
    const parsed: unknown = JSON.parse(configContent);
    if (isRecord(parsed) && (parsed.compaction === undefined || isRecord(parsed.compaction))) {
      return JSON.stringify({
        ...parsed,
        compaction: {
          ...(isRecord(parsed.compaction) ? parsed.compaction : {}),
          background: false,
        },
      });
    }
  } catch {
    // Keep non-JSON caller content unchanged rather than corrupting it.
  }
  return configContent;
}

/**
 * Static fallback MCP configuration document for older OpenCode servers that
 * do not support dynamic `PUT /api/experimental/mcp/:server`. The bearer token
 * stays in a private file substituted by OpenCode, never in an environment.
 */
export function opencodeAgentToolsConfiguration(url: string, authorizationFile: string): string {
  return JSON.stringify({
    compaction: { background: false },
    mcp: {
      servers: {
        [opencodeAgentToolsServer]: {
          type: "remote",
          url,
          headers: { Authorization: `{file:${authorizationFile}}` },
          oauth: false,
          codemode: false,
          timeout: heldToolCallTimeoutMs,
        },
      },
    },
  });
}

export function opencodeModel(sourceId: string, selection: ModelSelection): ModelRef {
  const native = selection.nativeModelId ?? selection.modelId;
  const separator = sourceId === opencodeLocalSourceId ? native.indexOf("/") : -1;
  return {
    providerID:
      separator > 0
        ? native.slice(0, separator)
        : sourceId === opencodeLocalSourceId
          ? selection.providerId
          : opencodeProviderId(sourceId),
    id: separator > 0 ? native.slice(separator + 1) : native,
    ...(typeof selection.options.effort === "string" ? { variant: selection.options.effort } : {}),
  };
}

export function opencodeRunSystemPrompt(
  context: Pick<HarnessSessionContext, "machineAccessNotice">,
): string {
  return `## This Run's computers\n${context.machineAccessNotice}`;
}

export function opencodeSessionConfigHome(context: HarnessSessionContext): string {
  return join(context.threadStateDirectory, "opencode", "config");
}

/** The private file holding the session's Opensteer bearer header when using static MCP fallback. */
export function opencodeAgentToolsAuthorizationFile(context: HarnessSessionContext): string {
  return join(context.threadStateDirectory, "opencode", "opensteer-authorization");
}

/** The session's instructions file: written at its start, removed when it stops or closes. */
export function opencodeInstructionsFile(context: HarnessSessionContext): string {
  if (context.runInstructionsDirectory) {
    return join(
      resolve(context.runInstructionsDirectory),
      `opencode-${basename(resolve(context.threadStateDirectory))}.md`,
    );
  }
  return join(context.threadStateDirectory, "opencode", "instructions.md");
}

export async function writeOpencodeConfigurationFile(
  configHome: string,
  document: Record<string, unknown>,
): Promise<void> {
  const directory = join(configHome, "opencode");
  await mkdir(directory, { mode: 0o700, recursive: true });
  // It is replaced whole rather than written in place: `writeFile`'s mode
  // applies only when it creates the file, so a profile that already holds a
  // permissive `opencode.json` would keep it.
  await replacePrivateFileAtomically(
    join(directory, "opencode.json"),
    `${JSON.stringify(document, null, 2)}\n`,
  );
}

/** Renders the session-scoped instructions shared across Runs of a Thread. */
export async function renderOpencodeSessionInstructions(
  context: HarnessSessionContext,
  openSteerToolIds: readonly string[],
  mcpServerName = opencodeAgentToolsServer,
): Promise<string> {
  return [
    context.platformGuide,
    context.instructions,
    await renderHarnessSkillCatalog(context.skills),
    durableHistoryWindowNotice(context),
    opencodeToolsNotice(openSteerToolIds, mcpServerName),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
}

/**
 * The instructions file every Run is given. Everything in it is stable for the
 * Thread; the one fact that changes from Run to Run — the machine-access
 * inventory — travels in a session instruction entry.
 */
export async function writeOpencodeInstructionsFile(
  path: string,
  context: HarnessSessionContext,
  openSteerToolIds: readonly string[],
  mcpServerName = opencodeAgentToolsServer,
): Promise<string> {
  const body = await renderOpencodeSessionInstructions(context, openSteerToolIds, mcpServerName);
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  await replacePrivateFileAtomically(path, `${body}\n`);
  return body;
}

/**
 * What Opensteer's own tools are called once OpenCode has flattened them.
 *
 * The model is told the names it must actually type: OpenCode renames an MCP
 * tool to `<server>_<tool>`, so a notice naming the servers alone would leave
 * the model guessing at every call.
 */
export function opencodeToolsNotice(
  openSteerToolIds: readonly string[],
  mcpServerName = opencodeAgentToolsServer,
): string | undefined {
  if (openSteerToolIds.length === 0) return undefined;
  return [
    "## Opensteer tools",
    "Call Opensteer tools as `<server>_<tool>`; they need no prompt in any access mode.",
    `From \`${mcpServerName}\`: ${openSteerToolIds.join(", ")}.`,
  ].join("\n");
}

/**
 * OpenCode discovers skills as `<path>/**\/SKILL.md`, so the vendor-neutral
 * plan becomes one private directory of links inside the Thread's state
 * directory. It is rebuilt in place each session because the Thread's
 * directory is deterministic across Runs.
 */
export async function materializeOpencodeSkills(context: HarnessSessionContext): Promise<string> {
  const directory = join(context.threadStateDirectory, "opencode", "skills");
  await rm(directory, { force: true, recursive: true });
  await mkdir(directory, { mode: 0o700, recursive: true });
  assertUniqueSkillNames(context.skills?.skills ?? []);
  for (const skill of context.skills?.skills ?? []) {
    // OpenCode loads a skill by its folder's name, so that has to be the skill's own
    // (`opensteer:plugins`). Windows allows no colon in one.
    const folder = encodeURIComponent(skill.fullName);
    const target = join(
      directory,
      process.platform === "win32" ? folder : folder.replaceAll("%3A", ":"),
    );
    await mkdir(target, { mode: 0o700 });
    for (const entry of await readdir(skill.path)) {
      if (entry === "SKILL.md") {
        await writeFile(join(target, entry), await renderNativeHarnessSkill(skill), {
          mode: 0o600,
        });
      } else await materializeResource(join(skill.path, entry), join(target, entry));
    }
  }
  return directory;
}

function assertUniqueSkillNames(skills: readonly HarnessSkill[]): void {
  const names = new Set<string>();
  for (const skill of skills) {
    if (names.has(skill.fullName)) {
      throw new OpensteerError({
        code: "conflict",
        message: `OpenCode cannot load duplicate Agent Skill name ${skill.fullName}`,
      });
    }
    names.add(skill.fullName);
  }
}

export function opencodeOpensteerToolIds(
  tools: readonly string[],
  mcpServerName = opencodeAgentToolsServer,
): readonly string[] {
  return tools.map((name) => `${mcpServerName}_${name}`);
}
