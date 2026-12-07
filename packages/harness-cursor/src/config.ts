import { withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/**
 * Cursor's CLI is installed by the person and updates itself, so nothing in
 * this package pins a version: the oldest release the driver was written
 * against is `minimumVersion` on the catalog entry, and inspection compares
 * the installed `agent --version` against that (cursor-facts §A.1, open risk 1).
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
