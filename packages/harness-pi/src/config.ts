import { harnessRuntimeVersion } from "@opensteer/core";
import { CompatibleEndpointConfigSchema, withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/**
 * The one place the Pi pin lives is the harness catalog, which is also what
 * every packager asserts the staged tree's `node <path> --version` against.
 * Pi reports exactly `0.85.1\n` and nothing else (pi-facts §1).
 */
export const TESTED_PI_VERSION = harnessRuntimeVersion("pi");

export const PiHarnessConfigSchema = z.preprocess(
  withoutRetiredConfigKeys([
    "model",
    "reasoningEffort",
    "interruptTimeoutMs",
    "maxEventBytes",
    "maxEventItems",
    "maxProtocolLineBytes",
    "maxStderrBytes",
    "maxWriteBufferBytes",
    "requestTimeoutMs",
    "shutdownGraceMs",
    "startupTimeoutMs",
  ]),
  CompatibleEndpointConfigSchema,
);

export type PiHarnessConfig = z.infer<typeof PiHarnessConfigSchema>;
