import { AcpCommandCatalog } from "../command.js";
import { acpAcceptsImages, fxSteering } from "../session-capabilities.js";
import { harnessMinimumVersion, OpensteerError } from "@opensteer/core";
import {
  collectStreamText,
  createStderrTailCollector,
  meetsMinimumVersion,
  spawnSupervised,
  waitForStderrTail,
  type HarnessProcessLaunch,
  type ProviderProtocolLogger,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  closeAcpSessionBestEffort,
  createAcpProtocolClient,
  type AcpProtocolClient,
  type AcpProtocolHandlers,
} from "../protocol.js";
import type { AcpInspectionSnapshot, AcpProtocolVersion } from "../types.js";
import { discoverModels, type AgentIntegration } from "./models.js";

export const clientInfo = { name: "opensteer", version: "1.0.0" };
export const clientCapabilities = {
  elicitation: true,
  fileSystem: "none",
  terminal: false,
} as const;
export const initializeDeadlineMs = 10_000;

export function needsLogin(error: unknown, useCode = true) {
  return (
    (useCode && isRecord(error) && error.code === -32000) ||
    (isRecord(error) &&
      typeof error.message === "string" &&
      /auth(?:entication)? required|not (?:logged|signed) in|not authenticated|unauthorized|please (?:log|sign) in|missing api key/iu.test(
        error.message,
      ))
  );
}

export class AgentInitializationError extends Error {}

/**
 * Launches a single ACP child process, negotiates v1/v2 in-place on the same
 * connection without respawning, captures redacted stderr diagnostics with a
 * 250ms EOF flush on failure, and cleans up the process deterministically.
 */
export async function withAgent<T>(
  launch: HarnessProcessLaunch,
  signal: AbortSignal,
  preferred: AcpProtocolVersion | undefined,
  use: (
    client: AcpProtocolClient,
    info: AcpInspectionSnapshot,
    version: AcpProtocolVersion,
  ) => Promise<T>,
  loginElicitation?: AcpProtocolHandlers["elicitation"],
  options?: {
    readonly protocolLogger?: ProviderProtocolLogger;
    readonly update?: AcpProtocolHandlers["update"];
  },
): Promise<T> {
  signal.throwIfAborted();
  const initialVersion: AcpProtocolVersion = preferred === 1 ? 1 : 2;
  const child = spawnSupervised({
    ...launch,
    abortGraceMs: 200,
    environment: {
      PYTHONUNBUFFERED: "1",
      ...launch.environment,
    },
    output: "raw",
    signal,
  });
  const stderrCollector = createStderrTailCollector(
    child.stderr,
    options?.protocolLogger ? { protocolLogger: options.protocolLogger } : undefined,
  );
  const client = createAcpProtocolClient({
    handlers: {
      elicitation: loginElicitation ?? (async () => ({ action: "decline" })),
      permission: async () => null,
      readTextFile: async () => {
        throw new OpensteerError({
          code: "forbidden",
          message: "Agent inspection cannot read files.",
        });
      },
      update: options?.update ?? (() => undefined),
    },
    negotiate: true,
    process: child,
    ...(options?.protocolLogger ? { protocolLogger: options.protocolLogger } : {}),
    version: initialVersion,
  });
  try {
    let info: AcpInspectionSnapshot;
    try {
      info = await client.initialize({
        capabilities: loginElicitation
          ? { ...clientCapabilities, elicitation: false, urlElicitation: true }
          : { ...clientCapabilities, elicitation: false },
        deadlineMs: initializeDeadlineMs,
        info: clientInfo,
        signal,
      });
      if (info.protocolVersion !== 1 && info.protocolVersion !== 2) {
        throw new Error(`Unsupported ACP version ${info.protocolVersion}`);
      }
    } catch (error) {
      const stderrTail = await waitForStderrTail(stderrCollector, 250);
      if (signal.aborted || needsLogin(error)) throw error;
      if (stderrTail && needsLogin({ message: stderrTail }, false)) {
        throw new OpensteerError({
          cause: error,
          code: "unauthorized",
          message: stderrTail,
        });
      }
      const suffix = stderrTail ? ` (${stderrTail.slice(0, 400)})` : "";
      throw new AgentInitializationError(
        `ACP initialization failed: ${error instanceof Error ? error.message : String(error)}${suffix}`,
        { cause: error },
      );
    }
    const negotiatedVersion: AcpProtocolVersion = info.protocolVersion === 2 ? 2 : 1;
    try {
      return await use(client, info, negotiatedVersion);
    } catch (error) {
      const stderrTail = await waitForStderrTail(stderrCollector, 250);
      if (
        !signal.aborted &&
        !needsLogin(error) &&
        stderrTail &&
        needsLogin({ message: stderrTail }, false)
      ) {
        throw new OpensteerError({
          cause: error,
          code: "unauthorized",
          message: stderrTail,
        });
      }
      throw error;
    }
  } finally {
    client.close();
    await child.terminate(100).catch(() => undefined);
    await child.exited.catch(() => undefined);
    await stderrCollector.waitForFlush(100);
  }
}

export async function cliOutput(launch: HarnessProcessLaunch, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(8_000);
  const child = spawnSupervised({
    ...launch,
    abortGraceMs: 200,
    args,
    environment: {
      PYTHONUNBUFFERED: "1",
      ...launch.environment,
    },
    maxOutputBytes: 1024 * 1024,
    signal: AbortSignal.any([signal, timeout]),
    stdin: "closed",
  });
  const [stdout, stderr, exit] = await Promise.all([
    collectStreamText(child.stdout),
    collectStreamText(child.stderr).catch(() => ""),
    child.exited,
  ]);
  signal.throwIfAborted();
  return { code: exit.code, stderr, stdout, timedOut: timeout.aborted };
}

export type CliJsonProbeResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly code: number | null;
      readonly detail: string;
      readonly kind: "command-failed" | "invalid-json" | "timeout";
      readonly ok: false;
    };

export async function cliJsonResult(
  launch: HarnessProcessLaunch,
  args: string[],
  signal: AbortSignal,
): Promise<CliJsonProbeResult> {
  const { stdout, stderr, code, timedOut } = await cliOutput(launch, args, signal);
  if (timedOut) {
    return { code, detail: `Command timed out: ${args.join(" ")}`, kind: "timeout", ok: false };
  }
  if (code !== 0) {
    const detail = (
      stderr.trim() ||
      stdout.trim() ||
      `Exited with status ${code ?? "unknown"}`
    ).slice(0, 400);
    return { code, detail, kind: "command-failed", ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(stdout) };
  } catch {
    return {
      code,
      detail: `Invalid JSON output from ${args.join(" ")}`,
      kind: "invalid-json",
      ok: false,
    };
  }
}

export async function cliJson(
  launch: HarnessProcessLaunch,
  args: string[],
  signal: AbortSignal,
): Promise<unknown> {
  const result = await cliJsonResult(launch, args, signal);
  return result.ok ? result.value : undefined;
}

export async function checkInstalledVersion(
  launch: HarnessProcessLaunch,
  kind: "kiro" | "fx",
  signal: AbortSignal,
) {
  const { stdout, code } = await cliOutput(launch, ["--version"], signal);
  const version = code === 0 ? /(?:^|\s)v?(\d+\.\d+\.\d+)/m.exec(stdout)?.[1] : undefined;
  const minimum = harnessMinimumVersion(kind);
  if (!version || !meetsMinimumVersion(version, minimum)) {
    throw new OpensteerError({
      code: "harness_error",
      message: `${kind === "kiro" ? "Kiro CLI" : "fx"} ${version ?? "(unknown version)"} is installed. Opensteer needs ${minimum} or newer. Update the CLI on the work computer, then refresh.`,
    });
  }
  return version;
}

export function canLogout(info: AcpInspectionSnapshot, version: AcpProtocolVersion) {
  const auth = info.agentCapabilities.auth;
  return version === 2 ? info.authMethods.length > 0 : isRecord(auth) && isRecord(auth.logout);
}

export async function inspectAgent(
  launch: HarnessProcessLaunch,
  id: string,
  signal: AbortSignal,
  preferred: AcpProtocolVersion | undefined,
  custom: readonly string[],
  integration: AgentIntegration,
) {
  const advertised = new AcpCommandCatalog();
  return withAgent(
    launch,
    signal,
    preferred,
    async (client, info, version) => {
      const session = await client
        .newSession({ additionalDirectories: [], cwd: launch.cwd, mcpServers: [] }, signal)
        .catch((error: unknown) => {
          if (needsLogin(error)) return undefined;
          throw error;
        });
      if (!session) return { methods: info.authMethods, models: undefined, version };
      try {
        const acceptsImages = acpAcceptsImages(info);
        const models = discoverModels(session, id, custom, integration).map((model) => ({
          ...model,
          acceptsImages,
        }));
        return {
          commands: advertised.get(session.sessionId),
          logoutSupported: canLogout(info, version),
          methods: info.authMethods,
          models,
          steering: integration === "fx" && fxSteering(info),
          version,
        };
      } finally {
        await closeAcpSessionBestEffort(client, session.sessionId);
      }
    },
    undefined,
    { update: advertised.update },
  );
}
