import { harnessRuntimeVersion } from "@opensteer/core";
import { CompatibleEndpointConfigSchema, withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/**
 * The one place the OpenCode pin lives is the harness catalog, which is also
 * what every packager asserts the shipped executable's `--version` against.
 * `GET /global/health` answers with the same bare semver (verified 1.18.31:
 * `{"healthy":true,"version":"1.18.31"}`), so the running server is checked
 * against this pin before anything else is asked of it.
 */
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
