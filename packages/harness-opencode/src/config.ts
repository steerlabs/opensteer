import { harnessRuntimeVersion } from "@opensteer/core";
import { CompatibleEndpointConfigSchema, withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/** The packaged CLI and /api/info are checked against the same catalog pin. */
export const TESTED_OPENCODE_VERSION = harnessRuntimeVersion("opencode");

export const OpencodeHarnessConfigSchema = z.preprocess(
  withoutRetiredConfigKeys([
    "model",
    "reasoningEffort",
    "interruptTimeoutMs",
    "maxEventBytes",
    "maxEventItems",
    "maxEventLineBytes",
    "maxResponseBytes",
    "maxStderrBytes",
    "requestTimeoutMs",
    "shutdownGraceMs",
    "startupTimeoutMs",
  ]),
  CompatibleEndpointConfigSchema,
);

export type OpencodeHarnessConfig = z.infer<typeof OpencodeHarnessConfigSchema>;
