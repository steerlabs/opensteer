import { withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/**
 * Cursor runs via the bundled `@cursor/sdk` inside an isolated Node worker.
 * Retired CLI transport keys from older profiles are stripped cleanly on parse.
 */
export const CursorHarnessConfigSchema = z.preprocess(
  withoutRetiredConfigKeys([
    "hookTimeoutSeconds",
    "maxEventBytes",
    "maxEventItems",
    "maxStreamLineBytes",
    "maxStderrBytes",
    "maxTurnInputBytes",
    "subcommandTimeoutMs",
    "shutdownGraceMs",
    "startupTimeoutMs",
  ]),
  z.strictObject({}),
);

export type CursorHarnessConfig = z.infer<typeof CursorHarnessConfigSchema>;
