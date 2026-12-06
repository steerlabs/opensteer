import { harnessMinimumVersion } from "@opensteer/core";
import { withoutRetiredConfigKeys } from "@opensteer/harness";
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
    /** Derived from the account's source when a Run starts. */
    provider: z.enum(["anthropic", "bedrock", "vertex", "foundry"]).default("anthropic"),
    systemPrompt: z.string().max(500_000).optional(),
  }),
);

export type ClaudeHarnessConfig = z.infer<typeof ClaudeHarnessConfigSchema>;
