import { voiceGuide } from "./voice-tools.js";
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
import {
  uiThemeErrorText,
  type AgentGrant,
  type TaskPurpose,
  type ThreadAccessMode,
  type UiThemeError,
} from "@opensteer/core";
import {
  agentHomeSettingsErrorText,
  type AgentHomeSettingsError,
  type RunAgentToolsPlan,
} from "@opensteer/protocol";

/** The Host owns the complete engine-facing inventory and startup context. */
export function agentToolsPlanForRun(input: {
  readonly voiceCall?: boolean;
  readonly capabilities: RunToolCapabilities;
  readonly url: string;
  readonly token: string;
  readonly purpose: TaskPurpose;
  readonly accessMode: ThreadAccessMode;
  readonly personalContext?: boolean;
  /** Why settings.json in Agent home is invalid, for the agent that can fix it. */
  readonly settingsError?: AgentHomeSettingsError | undefined;
  /** Why the active theme file in Agent home is invalid, for the agent that can fix it. */
  readonly themeError?: UiThemeError | undefined;
  /** The grant of the connection whose lineage this Run is in. */
  readonly grant?: AgentGrant;
  /** How this Run's MCP server advertises its tools (e.g. `deferred-proxy` for Antigravity). */
  readonly toolExposure?: ToolExposureMode | undefined;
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
    input: advertisedToolInputSchema(tool),
  }));
  const tools = runTools.map(({ name }) => name);
  const instructions =
    platformGuideForRun({
      purpose: input.purpose,
      capabilities: input.capabilities,
      personalContext: input.personalContext !== false,
    }) +
    (input.toolExposure === "deferred-proxy" ? `\n\n${DEFERRED_PROXY_GUIDE}` : "") +
    (input.voiceCall ? `\n\n${voiceGuide}` : "") +
    (input.settingsError
      ? `\n\nsettings.json is invalid, so background models still use its last valid version: ${agentHomeSettingsErrorText(input.settingsError)}`
      : "") +
    (input.themeError
      ? `\n\nActive UI theme is invalid, so Opensteer kept the default theme: ${uiThemeErrorText(input.themeError)}`
      : "");
  const skills = [
    ...opensteerAgentSkillsFor({
      personalContext: input.personalContext !== false,
      capabilities: input.capabilities,
    }),
  ];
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
  return { url: input.url, token: input.token, tools, toolsRevision, instructions, skills };
}

/** The input schema engines see for a tool; the Run plan's revision hashes exactly this. */
export function advertisedToolInputSchema(tool: {
  readonly input: Parameters<typeof toJsonSchemaCompat>[0];
  readonly advertisedInputSchema?: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  if (tool.advertisedInputSchema) return advertisedJsonSchema(tool.advertisedInputSchema);
  const schema = advertisedJsonSchema(
    toJsonSchemaCompat(tool.input, { strictUnions: true, pipeStrategy: "input" }),
  );
  const properties = schema.properties;
  // A receipt ID continues a connection's own work, outside the Run and program contract.
  if (properties && typeof properties === "object" && "operationId" in properties) {
    const { operationId: _operationId, ...remaining } = properties;
    return { ...schema, properties: remaining };
  }
  return schema;
}
