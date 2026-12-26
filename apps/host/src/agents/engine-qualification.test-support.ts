import { inspectClaudeExecutable } from "@opensteer/harness-claude";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import {
  harnessCatalog,
  harnessRuntimeExpectedVersion,
  shippedHarnessCatalogEntry,
  shipsHarnessRuntimeBytes,
  type HarnessKind,
} from "@opensteer/core";
import { hostCommandPlatform, resolveCommand } from "@opensteer/shared/command";
import { parseAgentExecutionConfig } from "@opensteer/runner";
import { setFileMode } from "@opensteer/shared/privateFiles";

export interface QualifiedEngine {
  readonly driverKind: HarnessKind;
  /** Which executable an account on the machine's own sign-in runs. */
  readonly executable: "downloaded" | "installed" | "shipped";
  readonly label: string;
  /** Operator action when the real account has no usable credential. */
  readonly signInGuidance?: string;
  readonly sourceId: string;
  /** The account's state without a key: the engine's own sign-in, or OpenCode's private one. */
  readonly stateKind: "ambient" | "isolated";
  /** The key that signs an isolated account in, and the setup method it goes through. */
  readonly apiKey?: { readonly methodId: string; readonly variable: string };
}

/**
 * Each engine is qualified on a first-party source. Given the source's key
 * in this process's environment, a private account is signed in with it
 * through the setup commands Settings sends — a Runner never hands its own
 * environment's keys to an engine. Without one, the account is the engine's
 * own sign-in on this machine (`CODEX_HOME`, Claude Code's login, Pi's home).
 * Antigravity uses a private Gemini API-key account because its profile is
 * isolated and the test Runner is disposable. OpenCode's Zen gateway serves
 * free models with no credential at all.
 */
type QualificationAccount = Omit<QualifiedEngine, "executable" | "label">;

export const qualificationAccounts = {
  kiro: {
    driverKind: "kiro",
    sourceId: "kiro",
    stateKind: "ambient",
    signInGuidance: "Run kiro-cli login.",
  },
  fx: { driverKind: "fx", sourceId: "fx", stateKind: "ambient", signInGuidance: "Run fx login." },
  acp: {
    driverKind: "acp",
    sourceId: "acp-registry",
    stateKind: "isolated",
    apiKey: { methodId: "api-key", variable: "OPENSTEER_TEST_ACP_GEMINI_API_KEY" },
    signInGuidance: "Set OPENSTEER_TEST_ACP_GEMINI_API_KEY for the Gemini CLI ACP qualification.",
  },
  antigravity: {
    apiKey: { methodId: "gemini-api-key", variable: "GEMINI_API_KEY" },
    driverKind: "antigravity",
    signInGuidance: "Set GEMINI_API_KEY to a dedicated spending-limited Gemini API key.",
    sourceId: "google-gemini-api-key",
    stateKind: "isolated",
  },
  claude: {
    apiKey: { methodId: "claude-api-key", variable: "ANTHROPIC_API_KEY" },
    driverKind: "claude",
    sourceId: "anthropic",
    stateKind: "ambient",
  },
  codex: {
    apiKey: { methodId: "codex-api-key", variable: "OPENAI_API_KEY" },
    driverKind: "codex",
    sourceId: "openai",
    stateKind: "ambient",
  },
  copilot: {
    driverKind: "copilot",
    signInGuidance: "Sign in with `copilot login`.",
    sourceId: "github-copilot",
    stateKind: "ambient",
  },
  cursor: {
    driverKind: "cursor",
    sourceId: "cursor",
    stateKind: "ambient",
  },
  grok: {
    driverKind: "grok",
    signInGuidance: "Sign in with `grok login --device-auth`.",
    sourceId: "xai",
    stateKind: "ambient",
  },
  muse: {
    driverKind: "muse",
    signInGuidance: "Sign in with `muse login`.",
    sourceId: "meta",
    stateKind: "ambient",
  },
  opencode: { driverKind: "opencode", sourceId: "opencode", stateKind: "isolated" },
  pi: {
    apiKey: { methodId: "pi-api-key", variable: "OPENAI_API_KEY" },
    driverKind: "pi",
    sourceId: "openai",
    stateKind: "ambient",
  },
} as const satisfies Record<HarnessKind, QualificationAccount>;

/** How long to hold a call on each long-hold engine: just past the limit it used to have. */
export const qualificationHoldMs: Partial<Record<HarnessKind, number>> = {
  claude: 125_000,
  codex: 125_000,
  opencode: 125_000,
  pi: 305_000,
};

export const qualifiedEngines: readonly QualifiedEngine[] = harnessCatalog.flatMap((entry) => {
  const account = qualificationAccounts[entry.kind];
  const engines: QualifiedEngine[] = [];
  if (shipsHarnessRuntimeBytes(entry)) {
    engines.push({ ...account, executable: "shipped", label: `shipped ${entry.label}` });
  }
  if (entry.runtime.shape === "downloaded") {
    engines.push({ ...account, executable: "downloaded", label: `downloaded ${entry.label}` });
  }
  if (installedCommand(entry.kind)) {
    engines.push({ ...account, executable: "installed", label: `installed ${entry.label}` });
  }
  return engines;
});

export function installedCommand(kind: HarnessKind): string | undefined {
  const entry = shippedHarnessCatalogEntry(kind);
  return entry.runtime.shape === "installed" ? entry.runtime.command : entry.installed?.command;
}

/**
 * Puts each shipped engine first on PATH under its installed command, so an
 * account on the machine's own sign-in runs the bytes this tree ships. A
 * wrapper that execs the shipped executable keeps the engine's own path
 * intact, which a `tree` runtime resolves its siblings against.
 */
export async function shippedEnginesFirstOnPath(): Promise<() => Promise<void>> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-shipped-engines-"));
  const executables = parseAgentExecutionConfig(process.env).harnessExecutables;
  for (const entry of harnessCatalog) {
    const command = "installed" in entry ? entry.installed?.command : undefined;
    if (!command) continue;
    const wrapper = join(directory, command);
    const quotedExecutable = `'${executables[entry.kind].replaceAll("'", "'\\''")}'`;
    await writeFile(wrapper, `#!/bin/sh\nexec ${quotedExecutable} "$@"\n`);
    await setFileMode(wrapper, 0o755);
  }
  const previous = process.env.PATH;
  process.env.PATH = `${directory}${delimiter}${previous ?? ""}`;
  return async () => {
    process.env.PATH = previous;
    await rm(directory, { force: true, recursive: true });
  };
}

/** What `--version` says for the executable an account on this engine runs. */
export async function qualifiedVersion(engine: QualifiedEngine): Promise<string> {
  if (engine.executable === "downloaded") return "downloaded release verified by the driver";
  const command = installedCommand(engine.driverKind);
  const account = qualificationAccount(engine);
  const executable =
    command && account.stateKind === "ambient"
      ? resolveCommand(command, {
          cwd: process.cwd(),
          environment: process.env,
          platform: hostCommandPlatform(),
        })?.path
      : undefined;
  if (engine.driverKind === "claude") {
    const result = await inspectClaudeExecutable(
      parseAgentExecutionConfig(process.env).harnessExecutables.claude,
      process.env,
    );
    if (result.status !== "available") throw new Error(result.detail);
    return `${result.version} (Claude Code)`;
  }
  if (!executable) return harnessRuntimeExpectedVersion(engine.driverKind);
  return (await promisify(execFile)(executable, ["--version"])).stdout.trim();
}

/**
 * The model a qualification Run uses: the engine's own default, or the model
 * `OPENSTEER_ENGINE_E2E_MODEL` names, which must be one the engine listed.
 */
export function qualificationModel<
  Model extends { readonly isDefault: boolean; readonly modelId: string },
>(models: readonly Model[]): Model | undefined {
  const chosen = process.env.OPENSTEER_ENGINE_E2E_MODEL?.trim();
  if (!chosen) return models.find((model) => model.isDefault);
  const model = models.find((candidate) => candidate.modelId === chosen);
  if (!model)
    throw new Error(
      `OPENSTEER_ENGINE_E2E_MODEL is ${chosen}, which the engine did not list. Listed: ${models.map((listed) => listed.modelId).join(", ")}.`,
    );
  return model;
}

export function qualificationAccount(engine: QualifiedEngine) {
  const config: Record<string, string> =
    engine.driverKind === "acp" ? { agent: "gemini", keyVariable: "GEMINI_API_KEY" } : {};
  const key = engine.apiKey ? process.env[engine.apiKey.variable] : undefined;
  // The person's own CLI only ever runs on the person's own sign-in.
  if (engine.executable !== "installed" && engine.apiKey && key) {
    return {
      apiKey: { methodId: engine.apiKey.methodId, value: key },
      config,
      driverKind: engine.driverKind,
      sourceId: engine.sourceId,
      stateKind: "isolated" as const,
    };
  }
  return {
    config,
    driverKind: engine.driverKind,
    sourceId: engine.sourceId,
    stateKind: engine.stateKind,
  };
}
