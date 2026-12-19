import { heldToolCallTimeoutMs, type ModelSelection, type ThreadAccessMode } from "@opensteer/core";
import {
  compatibleEndpointHost,
  durableHistoryWindowNotice,
  materializeResource,
  renderHarnessSkillCatalog,
  renderNativeHarnessSkill,
  type HarnessSessionContext,
  type HarnessSkill,
} from "@opensteer/harness";
import { OpensteerError } from "@opensteer/core";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ModelRef } from "./protocol.js";
import {
  opencodeCompatibleProviderId,
  opencodeCompatibleSourceId,
  opencodeProviderId,
} from "./sources.js";

export const opencodeAgentToolsServer = "opensteer";
export const opencodeRunInstructionKey = "opensteer-run";
export const opencodeIsolatedProfileDetail =
  "An OpenCode account keeps its own private credential store, so it needs a private profile.";

export interface OpencodePermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "ask" | "deny";
}

export function opencodeAccessModeConfiguration(
  accessMode: ThreadAccessMode,
  tools: readonly string[] = [],
): OpencodePermissionRule[] {
  if (accessMode === "full-access") return [{ action: "*", resource: "*", effect: "allow" }];
  return [
    { action: "*", resource: "*", effect: "ask" },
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

export interface OpencodeProviderConfiguration {
  readonly baseUrl: string | undefined;
  readonly modelId?: string;
  readonly modelContextWindow?: number;
  readonly modelMaxOutputTokens?: number;
  readonly modelAcceptsImages?: boolean;
  readonly providerId: string;
  readonly sourceId: string;
}

export interface OpencodeSessionConfigurationInput extends OpencodeProviderConfiguration {
  readonly accessMode: ThreadAccessMode;
  readonly instructionsFile: string;
  readonly modelId: string;
  readonly openSteerToolIds: readonly string[];
  readonly skillsDirectory: string;
}

export function opencodeInspectionConfiguration(
  input: OpencodeProviderConfiguration,
): Record<string, unknown> {
  const providers =
    input.sourceId === opencodeCompatibleSourceId && input.baseUrl !== undefined
      ? {
          [opencodeCompatibleProviderId]: {
            name: compatibleEndpointHost(input.baseUrl),
            package: "@ai-sdk/openai-compatible",
            settings: { baseURL: input.baseUrl },
            ...(input.modelId
              ? {
                  models: {
                    [input.modelId]: {
                      name: input.modelId,
                      ...(input.modelContextWindow
                        ? {
                            limit: {
                              context: input.modelContextWindow,
                              output:
                                input.modelMaxOutputTokens ??
                                Math.max(1, Math.floor(input.modelContextWindow / 4)),
                            },
                          }
                        : {}),
                      capabilities: {
                        input: input.modelAcceptsImages ? ["text", "image"] : ["text"],
                        output: ["text"],
                        tools: true,
                      },
                    },
                  },
                }
              : {}),
          },
        }
      : undefined;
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
    ...(providers
      ? {
          providers,
          // Small local models can spend their window on the system prompt and
          // tool schemas before there is any conversation history to summarize.
          // Their endpoint still enforces the configured request limits.
          compaction:
            input.modelContextWindow && input.modelContextWindow <= 16_384
              ? { auto: false }
              : { buffer: "15%" },
        }
      : {}),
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
    permissions: opencodeAccessModeConfiguration(input.accessMode, input.openSteerToolIds),
  };
}

/**
 * Opensteer's MCP server, as the configuration document OpenCode layers after
 * every file it reads, the Workspace's included, so a same-named server there
 * never takes its place. The bearer token stays in a private file that
 * OpenCode substitutes when it reads the document, never in an environment.
 */
export function opencodeAgentToolsConfiguration(url: string, authorizationFile: string): string {
  return JSON.stringify({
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
  return {
    providerID: opencodeProviderId(sourceId),
    id: selection.nativeModelId ?? selection.modelId,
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

/** The private file holding the session's Opensteer bearer header, removed when it stops or closes. */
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

/**
 * The instructions file every Run is given. Everything in it is stable for the
 * Thread; the one fact that changes from Run to Run — the machine-access
 * inventory — travels in a session instruction entry.
 */
export async function writeOpencodeInstructionsFile(
  path: string,
  context: HarnessSessionContext,
  openSteerToolIds: readonly string[],
): Promise<void> {
  const body = [
    context.platformGuide,
    context.instructions,
    await renderHarnessSkillCatalog(context.skills),
    durableHistoryWindowNotice(context),
    opencodeToolsNotice(openSteerToolIds),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  await replacePrivateFileAtomically(path, `${body}\n`);
}

/**
 * What Opensteer's own tools are called once OpenCode has flattened them.
 *
 * The model is told the names it must actually type: OpenCode renames an MCP
 * tool to `<server>_<tool>`, so a notice naming the servers alone would leave
 * the model guessing at every call.
 */
export function opencodeToolsNotice(openSteerToolIds: readonly string[]): string | undefined {
  if (openSteerToolIds.length === 0) return undefined;
  return [
    "## Opensteer tools",
    "Call Opensteer tools as `<server>_<tool>`; they need no prompt in any access mode.",
    `From \`${opencodeAgentToolsServer}\`: ${openSteerToolIds.join(", ")}.`,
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
    const target = join(directory, encodeURIComponent(skill.fullName));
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

export function opencodeOpensteerToolIds(tools: readonly string[]): readonly string[] {
  return tools.map((name) => `${opencodeAgentToolsServer}_${name}`);
}
