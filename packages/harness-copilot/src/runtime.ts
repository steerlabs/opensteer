import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { harnessCatalogEntry, OpensteerError } from "@opensteer/core";
import {
  createStderrTailCollector,
  spawnSupervised,
  supervisedSdkProcess,
  type HarnessProcessLaunch,
  type HarnessProcessLaunchWrapper,
  type HarnessProviderState,
  type ProviderProtocolLogger,
  type StderrTailCollector,
  type SupervisedProcess,
} from "@opensteer/harness";
import { hostCommandPlatform, resolveCommand } from "@opensteer/shared/command";
import { engineDiagnosticSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { withTimeout } from "@opensteer/shared/withTimeout";

/** A new release unpacks itself on its first start, which takes some seconds. */
const startTimeoutMs = 45_000;
const stopTimeoutMs = 5_000;

const githubTokenVariable = /^(?:COPILOT_GITHUB_TOKEN|GH_TOKEN|GITHUB_TOKEN)$/iu;
/** Copilot refuses to start with the first; an Electron app the agent starts would inherit the second. */
const withheldVariable = /^(?:COPILOT_ASSISTED_APPROVAL|ELECTRON_RUN_AS_NODE)$/iu;

/**
 * The environment Copilot starts with. It signs in, and bills, with any GitHub
 * token it is given, so one meant for `git` or `gh` must not replace the
 * account the person chose.
 */
export function copilotEnvironment(
  supplied: Readonly<Record<string, string>>,
  state: HarnessProviderState,
): Record<string, string> {
  const environment = Object.fromEntries(
    Object.entries(supplied).filter(
      ([name]) => !githubTokenVariable.test(name) && !withheldVariable.test(name),
    ),
  );
  if (state.kind === "isolated") {
    if (!state.providerHomeDirectory)
      throw new Error("GitHub Copilot isolated profile has no provider home");
    environment.COPILOT_HOME = state.providerHomeDirectory;
  }
  return environment;
}

export interface CopilotRuntimeOptions {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
  /** Signs in as this token's account and leaves every saved login alone. */
  readonly githubToken?: string | undefined;
  readonly protocolLogger?: ProviderProtocolLogger;
  readonly signal?: AbortSignal;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
}

/** One headless Copilot CLI and the SDK client speaking to it over its own pipes. */
export interface CopilotRuntime {
  readonly client: CopilotClient;
  readonly exited: SupervisedProcess["exited"];
  readonly stderrTail: StderrTailCollector;
  /** Ends the CLI and everything it started. Conversations stay on disk. */
  close(): Promise<void>;
}

export type OpenCopilotRuntime = (options: CopilotRuntimeOptions) => Promise<CopilotRuntime>;

export const copilotNotInstalled = () =>
  new OpensteerError({
    code: "harness_error",
    message: `GitHub Copilot CLI is not installed. Install it from ${copilotRequirement().installUrl}`,
    reason: "engine-missing",
  });

export function copilotRequirement() {
  const runtime = harnessCatalogEntry("copilot")?.runtime;
  if (runtime?.shape !== "installed") throw new Error("GitHub Copilot catalog runtime is invalid");
  return runtime;
}

export const openCopilotRuntime: OpenCopilotRuntime = async (options) => {
  options.signal?.throwIfAborted();
  // The SDK checks that its path exists before starting anything, so a bare name is looked up here.
  const resolved = resolveCommand(options.executable, {
    cwd: options.cwd,
    environment: options.environment,
    platform: hostCommandPlatform(),
  });
  if (!resolved) throw copilotNotInstalled();

  let owned: { process: SupervisedProcess; stderrTail: StderrTailCollector } | undefined;
  const client = new CopilotClient({
    clientInfo: { applicationName: "opensteer" },
    github: options.githubToken
      ? { token: options.githubToken, useLoggedInUser: false }
      : { useLoggedInUser: true },
    mode: "coding-agent",
    runtime: RuntimeConnection.forSpawnedStdio({
      env: { ...options.environment },
      path: resolved.path,
      // The Runner contains and proves gone every process of a Run, so it starts this one.
      spawn: (executable, args, { cwd, env }) => {
        const environment = Object.fromEntries(
          Object.entries(env ?? {}).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, value]],
          ),
        );
        const launch: HarnessProcessLaunch = {
          args,
          cwd: cwd ?? options.cwd,
          environment,
          executable,
        };
        const wrapped = options.wrapProcessLaunch?.(launch) ?? launch;
        const process =
          wrapped.start?.(options.signal) ??
          spawnSupervised({
            ...wrapped,
            output: "raw",
            ...(options.signal ? { signal: options.signal } : {}),
          });
        process.child.stdin.on("error", () => undefined);
        const stderrTail = createStderrTailCollector(process.stderr, {
          ...(options.protocolLogger ? { protocolLogger: options.protocolLogger } : {}),
          secrets: engineDiagnosticSecrets(wrapped.environment),
        });
        owned = { process, stderrTail };
        return supervisedSdkProcess(process);
      },
      workingDirectory: options.cwd,
    }),
  });

  const close = async () => {
    await withTimeout(client.stop(), stopTimeoutMs, {
      timeoutError: () => new Error("GitHub Copilot did not stop in time"),
    }).catch(() => client.forceStop().catch(() => undefined));
    await owned?.process.terminate(0);
  };
  try {
    await withTimeout(client.start(), startTimeoutMs, {
      timeoutError: () => new Error("GitHub Copilot did not start in time"),
    });
  } catch (error) {
    const stderr = await owned?.stderrTail.waitForFlush();
    await close();
    options.signal?.throwIfAborted();
    throw startFailure(error, stderr);
  }
  if (!owned) throw new Error("GitHub Copilot started without a process");
  return { client, close, exited: owned.process.exited, stderrTail: owned.stderrTail };
};

function startFailure(error: unknown, stderr: string | undefined): OpensteerError {
  const message = error instanceof Error ? error.message : String(error);
  // The SDK rejects with plain errors, so only the text tells an old CLI apart.
  if (/protocol version mismatch|unknown option|--headless/iu.test(`${message} ${stderr ?? ""}`)) {
    return new OpensteerError({
      cause: error,
      code: "harness_error",
      message: `This GitHub Copilot CLI is too old for Opensteer, which needs ${copilotRequirement().minimumVersion} or newer. Run \`copilot --no-auto-update update\``,
    });
  }
  return copilotError(error, "GitHub Copilot could not start", stderr);
}

/** What the CLI said, without credentials or the SDK's own wrapping. */
export function copilotError(error: unknown, fallback: string, stderr = ""): OpensteerError {
  if (error instanceof OpensteerError) return error;
  const said = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const detail = redactNetworkCredentials(
    [said.replace(/^Request \S+ failed with message: /u, ""), stderr].filter(Boolean).join(": "),
  )
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 2_000);
  if (
    /not (?:authenticated|signed in|logged in)|authentication (?:failed|required)|bad credentials/iu.test(
      detail,
    )
  ) {
    return new OpensteerError({
      cause: error,
      code: "unauthorized",
      message: "Sign in to GitHub Copilot in AI settings.",
    });
  }
  return new OpensteerError({
    cause: error,
    code: "harness_error",
    message: detail ? `${fallback}: ${detail}` : fallback,
  });
}
