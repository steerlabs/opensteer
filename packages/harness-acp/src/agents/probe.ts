import { acpAcceptsImages, fxSteering } from "../session-capabilities.js";
import { harnessMinimumVersion, OpensteerError } from "@opensteer/core";

import {
  meetsMinimumVersion,
  collectStreamText,
  spawnSupervised,
  type HarnessProcessLaunch,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  createAcpProtocolClient,
  closeAcpSessionBestEffort,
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

// Negotiation can restart an incompatible process. Never repeat a session creation,
// an authentication attempt, or any other operation once initialize has succeeded.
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
): Promise<T> {
  const versions: readonly AcpProtocolVersion[] = preferred === 1 ? [1, 2] : [2, 1];
  for (const version of versions) {
    signal.throwIfAborted();
    const child = spawnSupervised({ ...launch, signal, output: "raw", abortGraceMs: 200 });
    child.child.stderr.resume();
    const client = createAcpProtocolClient({
      process: child,
      version,
      handlers: {
        permission: async () => null,
        elicitation: loginElicitation ?? (async () => ({ action: "decline" })),
        update: () => undefined,
        readTextFile: async () => {
          throw new OpensteerError({
            code: "forbidden",
            message: "Agent inspection cannot read files.",
          });
        },
      },
    });
    try {
      let info: AcpInspectionSnapshot;
      try {
        info = await client.initialize({
          capabilities: loginElicitation
            ? { ...clientCapabilities, elicitation: false, urlElicitation: true }
            : { ...clientCapabilities, elicitation: false },
          info: clientInfo,
          deadlineMs: initializeDeadlineMs,
          signal,
        });
        if (info.protocolVersion !== version) throw new Error("Unsupported ACP version");
      } catch (error) {
        if (signal.aborted || needsLogin(error)) throw error;
        if (version === versions[0]) continue;
        throw new AgentInitializationError("ACP initialization failed.", { cause: error });
      }
      return await use(client, info, version);
    } finally {
      client.close();
      await child.terminate(100);
      await child.exited;
    }
  }
  throw new Error("No compatible ACP version");
}

export async function cliOutput(launch: HarnessProcessLaunch, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(8_000);
  const child = spawnSupervised({
    ...launch,
    args,
    signal: AbortSignal.any([signal, timeout]),
    stdin: "closed",
    maxOutputBytes: 1024 * 1024,
    abortGraceMs: 200,
  });
  const [stdout, stderr, exit] = await Promise.all([
    collectStreamText(child.stdout),
    collectStreamText(child.stderr).catch(() => ""),
    child.exited,
  ]);
  signal.throwIfAborted();
  return { stdout, stderr, code: exit.code, timedOut: timeout.aborted };
}

export type CliJsonProbeResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly kind: "command-failed" | "invalid-json" | "timeout";
      readonly code: number | null;
      readonly detail: string;
    };

export async function cliJsonResult(
  launch: HarnessProcessLaunch,
  args: string[],
  signal: AbortSignal,
): Promise<CliJsonProbeResult> {
  const { stdout, stderr, code, timedOut } = await cliOutput(launch, args, signal);
  if (timedOut) {
    return { ok: false, kind: "timeout", code, detail: `Command timed out: ${args.join(" ")}` };
  }
  if (code !== 0) {
    const detail = (
      stderr.trim() ||
      stdout.trim() ||
      `Exited with status ${code ?? "unknown"}`
    ).slice(0, 400);
    return { ok: false, kind: "command-failed", code, detail };
  }
  try {
    return { ok: true, value: JSON.parse(stdout) };
  } catch {
    return {
      ok: false,
      kind: "invalid-json",
      code,
      detail: `Invalid JSON output from ${args.join(" ")}`,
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
  return withAgent(launch, signal, preferred, async (client, info, version) => {
    const session = await client
      .newSession({ additionalDirectories: [], cwd: launch.cwd, mcpServers: [] }, signal)
      .catch((error: unknown) => {
        if (needsLogin(error)) return undefined;
        throw error;
      });
    if (!session) return { version, methods: info.authMethods, models: undefined };
    try {
      const acceptsImages = acpAcceptsImages(info);
      const models = discoverModels(session, id, custom, integration).map((model) => ({
        ...model,
        acceptsImages,
      }));
      return {
        version,
        methods: info.authMethods,
        models,
        steering: integration === "fx" && fxSteering(info),
        logoutSupported: canLogout(info, version),
      };
    } finally {
      await closeAcpSessionBestEffort(client, session.sessionId);
    }
  });
}
