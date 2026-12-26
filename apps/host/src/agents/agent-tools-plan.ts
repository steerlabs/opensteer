import { connectionStateAreas } from "@opensteer/agent-tools/tools";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { advertisedJsonSchema } from "@opensteer/shared/advertisedJsonSchema";
import { createHash } from "node:crypto";
import { DEFERRED_PROXY_GUIDE } from "../mcp/tool-exposure.js";
import type { ToolExposureMode } from "./run-tool-tokens.js";
import {
  type RunToolCapabilities,
  agentToolAnnotations,
  toolsFor,
  opensteerAgentSkillsFor,
  platformGuideForRun,
} from "@opensteer/agent-tools";
import { type AgentGrant, type TaskPurpose, type ThreadAccessMode } from "@opensteer/core";
import type { CompanyInForce } from "@opensteer/database";
import {
  agentHomeSettingsErrorText,
  type AgentHomeSettingsError,
  type RunAgentToolsPlan,
} from "@opensteer/protocol";

/** The Host owns the complete engine-facing inventory and startup context. */
export function agentToolsPlanForRun(input: {
  readonly voiceCall?: boolean;
  readonly capabilities: RunToolCapabilities;
  readonly purpose: TaskPurpose;
  /** The task is a chat, where the person reads only what is said to them. */
  readonly chat?: boolean | undefined;
  readonly accessMode: ThreadAccessMode;
  readonly personalContext?: boolean;
  /** Why settings.json in Agent home is invalid, for the agent that can fix it. */
  readonly settingsError?: AgentHomeSettingsError | undefined;
  /** The grant of the connection whose lineage this Run is in. */
  readonly grant?: AgentGrant;
  /** The Runner is from before `codeSkillCapability`. */
  readonly withoutCodeSkill?: boolean;
  /** False for a Runner without the skill (`managerSkillCapability`), which refuses its name. */
  readonly managerSkill?: boolean;
  /** How this Run's MCP server advertises its tools (e.g. `deferred-proxy` for Antigravity). */
  readonly toolExposure?: ToolExposureMode | undefined;
  /** The company's rules in force: its AGENTS.md is part of every Run's startup context. */
  readonly company?: CompanyInForce | null;
}): RunAgentToolsPlan {
  const runTools = toolsFor({
    kind: "run",
    ...(input.grant ? { grant: input.grant } : {}),
    capabilities: input.capabilities,
    accessMode: input.accessMode,
    personalContext: input.personalContext !== false,
  });
  const runToolsCatalog = runTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    annotations: agentToolAnnotations(tool),
    // Only hashed below, so the shared frozen schema is read and never handed out.
    input: frozenAdvertisedInputSchema(tool),
  }));
  const tools = runTools.map(({ name }) => name);
  const instructions =
    platformGuideForRun({
      purpose: input.purpose,
      chat: input.chat === true,
      voiceCall: input.voiceCall === true,
      capabilities: input.capabilities,
      personalContext: input.personalContext !== false,
      tools,
    }) +
    (input.toolExposure === "deferred-proxy" ? `\n\n${DEFERRED_PROXY_GUIDE}` : "") +
    (input.settingsError
      ? `\n\nsettings.json is invalid, so background models still use its last valid version: ${agentHomeSettingsErrorText(input.settingsError)}`
      : "") +
    companyInstructions(input.company ?? null);
  const skills = opensteerAgentSkillsFor({
    tools,
    ui: !input.grant || connectionStateAreas(input.grant).includes("ui"),
    personalContext: input.personalContext !== false,
    capabilities: input.capabilities,
  }).filter(
    (name) =>
      (name !== "opensteer:manager" || input.managerSkill !== false) &&
      (name !== "opensteer:code" || !input.withoutCodeSkill),
  );
  const toolsRevision = createHash("sha256")
    .update(
      JSON.stringify({
        catalog: runToolsCatalog,
        instructions,
        skills,
        capabilities: input.capabilities,
        ...(input.toolExposure ? { toolExposure: input.toolExposure } : {}),
      }),
    )
    .digest("hex");
  return { tools, toolsRevision, instructions, skills };
}

/** Before the person's own AGENTS.md, which the computer adds after all of this. */
function companyInstructions(company: CompanyInForce | null): string {
  const text = company?.rules?.instructions;
  return text ? `\n\nInstructions from ${company.policy!.by}, for all work here:\n${text}` : "";
}

/**
 * Each schema's advertised form, keyed by the object it is derived from: a tool's
 * `advertisedInputSchema` when it has one, otherwise its zod `input`. Tool specs are frozen
 * constants and zod schemas cannot be changed in place, so a source object's advertised form
 * never changes; a source built afresh per call simply misses and is collected with it.
 */
const advertisedSchemas = new WeakMap<object, Readonly<Record<string, unknown>>>();

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** The advertised schema, shared and deeply frozen: a caller that writes to it throws. */
function frozenAdvertisedInputSchema(tool: {
  readonly input: Parameters<typeof toJsonSchemaCompat>[0];
  readonly advertisedInputSchema?: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> {
  const source: object = tool.advertisedInputSchema ?? tool.input;
  let schema = advertisedSchemas.get(source);
  if (!schema) {
    schema = deepFreeze(deriveAdvertisedInputSchema(tool));
    advertisedSchemas.set(source, schema);
  }
  return schema;
}

/** The input schema engines see for a tool; the Run plan's revision hashes exactly this. */
export function advertisedToolInputSchema(tool: {
  readonly input: Parameters<typeof toJsonSchemaCompat>[0];
  readonly advertisedInputSchema?: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  // Callers own what they are given (MCP listings pass it on), so each gets its own copy.
  return structuredClone(frozenAdvertisedInputSchema(tool)) as Record<string, unknown>;
}

/** The advertised schema with every literal in it, to tell a refused caller what was expected. */
export const expectedToolInputSchema = (
  tool: Parameters<typeof deriveAdvertisedInputSchema>[0],
): Record<string, unknown> => deriveAdvertisedInputSchema(tool, { allLiterals: true });

function deriveAdvertisedInputSchema(
  tool: {
    readonly input: Parameters<typeof toJsonSchemaCompat>[0];
    readonly advertisedInputSchema?: Readonly<Record<string, unknown>>;
  },
  options?: Parameters<typeof advertisedJsonSchema>[1],
): Record<string, unknown> {
  if (tool.advertisedInputSchema) return advertisedJsonSchema(tool.advertisedInputSchema, options);
  const schema = advertisedJsonSchema(
    toJsonSchemaCompat(tool.input, { strictUnions: true, pipeStrategy: "input" }),
    options,
  );
  const properties = schema.properties;
  // A receipt ID continues a connection's own work, outside the Run and program contract.
  if (properties && typeof properties === "object" && "operationId" in properties) {
    const { operationId: _operationId, ...remaining } = properties;
    return { ...schema, properties: remaining };
  }
  return schema;
}
