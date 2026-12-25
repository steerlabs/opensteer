import { harnessMinimumVersion } from "@opensteer/core";
import { AnswerTimeoutSchema, withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/** The oldest Claude Code the driver runs, the person's own CLI included. */
export const MINIMUM_CLAUDE_CODE_VERSION = harnessMinimumVersion("claude");

/** Version used by protocol fixtures; installed releases may be newer. */
export const TESTED_CLAUDE_CODE_VERSION = MINIMUM_CLAUDE_CODE_VERSION;

export const ClaudeHarnessConfigSchema = z.preprocess(
  withoutRetiredConfigKeys([
    "effort",
    "model",
    "maxTurns",
    "maxTurnDurationMs",
    "maxBudgetUsd",
    "maxErrorMessageBytes",
    "maxEventBytes",
    "maxEventItems",
    "maxStderrBytes",
    "maxTurnInputBytes",
    "startupTimeoutMs",
  ]),
  z.strictObject({
    answerTimeoutMs: AnswerTimeoutSchema,
    /** Optional AWS profile name for Amazon Bedrock accounts. */
    awsProfile: z.string().trim().min(1).max(128).optional(),
    /** Optional AWS region for Amazon Bedrock accounts (e.g. us-east-1). */
    awsRegion: z.string().trim().min(1).max(64).optional(),
    /** Optional custom endpoint base URL (Anthropic-compatible gateway, Bedrock, or Foundry). */
    baseUrl: z
      .url({ protocol: /^https?$/u })
      .max(2_048)
      .optional(),
    /** Optional Azure AI Foundry resource name. */
    foundryResource: z.string().trim().min(1).max(128).optional(),
    /** Optional Google Cloud project ID for Vertex AI accounts. */
    gcpProject: z.string().trim().min(1).max(128).optional(),
    /** Optional Google Cloud region for Vertex AI accounts (e.g. global, us-east5). */
    gcpRegion: z.string().trim().min(1).max(64).optional(),
    /** Derived from the account's source when a Run starts. */
    provider: z
      .enum(["anthropic", "anthropic-compatible", "bedrock", "vertex", "foundry"])
      .default("anthropic"),
    systemPrompt: z.string().max(500_000).optional(),
  }),
);

export type ClaudeHarnessConfig = z.infer<typeof ClaudeHarnessConfigSchema>;
