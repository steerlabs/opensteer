import type { DesktopTelemetryEnvOverride } from "@opensteer/protocol/desktop";

export interface DesktopTelemetryPolicy {
  /** True only for packaged macOS release builds outside test/CI environments. */
  readonly available: boolean;
  /** First environment variable forcing telemetry off, or null. */
  readonly envDisabledBy: DesktopTelemetryEnvOverride | null;
}

const truthyValues = new Set(["1", "true", "yes", "on"]);
const falsyValues = new Set(["0", "false", "no", "off"]);

function normalizedEnv(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = environment[name]?.trim().toLowerCase();
  return value ? value : undefined;
}

function isAutomatedTestEnvironment(environment: NodeJS.ProcessEnv): boolean {
  if (normalizedEnv(environment, "OPENSTEER_DESKTOP_MODE") === "test") return true;
  if (normalizedEnv(environment, "NODE_ENV") === "test") return true;
  if (normalizedEnv(environment, "VITEST") !== undefined) return true;
  const ci = normalizedEnv(environment, "CI");
  return ci !== undefined && truthyValues.has(ci);
}

export function resolveDesktopTelemetryPolicy(input: {
  readonly accountUrl: URL | null;
  readonly environment?: NodeJS.ProcessEnv;
  readonly packaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly testGuest?: boolean;
}): DesktopTelemetryPolicy {
  const environment = input.environment ?? process.env;
  const available =
    input.packaged &&
    input.platform === "darwin" &&
    input.accountUrl !== null &&
    input.testGuest !== true &&
    !isAutomatedTestEnvironment(environment);

  let envDisabledBy: DesktopTelemetryEnvOverride | null = null;
  const dnt = normalizedEnv(environment, "DO_NOT_TRACK");
  if (dnt !== undefined && truthyValues.has(dnt)) {
    envDisabledBy = "DO_NOT_TRACK";
  } else {
    const opensteerTelemetry = normalizedEnv(environment, "OPENSTEER_TELEMETRY");
    if (opensteerTelemetry !== undefined && falsyValues.has(opensteerTelemetry)) {
      envDisabledBy = "OPENSTEER_TELEMETRY";
    } else {
      const opensteerTelemetryEnabled = normalizedEnv(environment, "OPENSTEER_TELEMETRY_ENABLED");
      if (opensteerTelemetryEnabled !== undefined && falsyValues.has(opensteerTelemetryEnabled)) {
        envDisabledBy = "OPENSTEER_TELEMETRY_ENABLED";
      }
    }
  }

  return { available, envDisabledBy };
}
