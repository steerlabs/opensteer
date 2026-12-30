import { harnessRuntimeVersion } from "@opensteer/core";
import { CompatibleEndpointConfigSchema, withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/**
 * The tested Pi version from the harness catalog. Inspection uses a semver
 * compatibility range rather than exact equality so minor/patch CLI updates
 * continue working seamlessly.
 */
export const TESTED_PI_VERSION = harnessRuntimeVersion("pi");

/** Minimum Pi 1.x version supporting raw JSON Schema tools, `sourceInfo`, and `disposition`. */
export const PI_MIN_SUPPORTED_VERSION = "1.5.0";

export interface PiSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | undefined;
}

export function parsePiSemver(raw: string): PiSemver | undefined {
  const match =
    /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?:\s|$)/u.exec(
      raw.trim(),
    );
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  return { major, minor, patch, prerelease: match[4] };
}

function comparePiSemverCore(left: PiSemver, right: PiSemver): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

const testedPiSemver = parsePiSemver(TESTED_PI_VERSION);
const minPiSemver = parsePiSemver(PI_MIN_SUPPORTED_VERSION) ?? {
  major: 1,
  minor: 5,
  patch: 0,
  prerelease: undefined,
};
const maxPiMajorExclusive = testedPiSemver ? testedPiSemver.major + 1 : 2;

export const PI_SUPPORTED_VERSION_RANGE = `>=${PI_MIN_SUPPORTED_VERSION} <${maxPiMajorExclusive}.0.0`;

export function isSupportedPiVersion(raw: string): boolean {
  const parsed = parsePiSemver(raw);
  if (!parsed) return false;
  if (parsed.major >= maxPiMajorExclusive) return false;
  const cmp = comparePiSemverCore(parsed, minPiSemver);
  if (cmp < 0) return false;
  if (cmp === 0 && parsed.prerelease !== undefined) return false;
  return true;
}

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
  CompatibleEndpointConfigSchema.extend({
    includedAi: z.literal(true).optional(),
    /** Optional GitHub Enterprise Server host for GitHub Copilot accounts. */
    enterpriseDomain: z
      .string()
      .trim()
      .max(255)
      .regex(/^[a-zA-Z0-9.-]+$/u, "Enter a valid hostname such as company.ghe.com")
      .optional(),
  }),
);

export type PiHarnessConfig = z.infer<typeof PiHarnessConfigSchema>;
