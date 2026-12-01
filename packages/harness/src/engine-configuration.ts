import { harnessCatalogEntry, OpensteerError } from "@opensteer/core";
import { checkCodexOthersHome } from "./codex-config.js";
import { checkPiOthersHome } from "./pi-config.js";

/**
 * Every Opensteer Run executes inside Opensteer's bounded engine runtime:
 * only Opensteer's MCP server(s), allowlisted engine features, and Opensteer's
 * instructions, skills, plugins, and approval enforcement — never the engine's
 * ambient MCP servers, cloud connectors (`codex_apps`, `claude.ai`), hooks,
 * notify commands, auto-memory, or bundled skills.
 *
 * `isolateEngineHome` decides the one remaining home-level boundary: whether
 * the engine must also isolate its process home (`CODEX_HOME`, `PI_CODING_AGENT_DIR`,
 * `HOME`/`XDG_*`) from the person's ambient home.
 *
 * - `false` (`personalContext === true`): the person's own tasks, `"me"` chats,
 *   connected agents, and automations keep the engine's normal login home (so
 *   ambient keyring logins and session stores work) while still running under
 *   Opensteer's full runtime boundary.
 * - `true` (`personalContext === false`): untrusted non-personal chats where
 *   anyone besides the owner can speak also isolate the engine's home and refuse
 *   any engine or credential setup that cannot run without the person's home.
 */
export function isolateEngineHome(context: {
  readonly personalContext: boolean;
  readonly personLineage?: boolean;
}): boolean {
  return !context.personalContext;
}

/**
 * Engines that can unconditionally run with an isolated home when
 * `personalContext` is false:
 *
 * - Claude Code: disables all settings sources, auto-memory, user plugins,
 *   claude.ai connectors, and non-Opensteer MCP servers.
 * - OpenCode: runs from a Runner-owned `XDG_CONFIG_HOME` / `OPENCODE_CONFIG_DIR`
 *   with project configuration and Claude prompts switched off.
 * - Antigravity: runs from an isolated Runner-owned `GEMINI_HOME` and isolates
 *   `HOME`, `CLOUDSDK_CONFIG`, `XDG_CONFIG_HOME`, and `XDG_DATA_HOME`.
 *
 * Codex and Pi are checked dynamically below (refusing before spawning when
 * `isolateEngineHome` is true and a credential store or command-backed auth
 * setting cannot be used without running the person's programs).
 */
const enginesWithUnconditionalHomeIsolation: ReadonlySet<string> = new Set([
  "claude",
  "opencode",
  "antigravity",
]);

/**
 * The neutral refusal shown to any party that started a task (a connected
 * agent, a chat sender, or a follow-up Run). Identical for every engine and
 * every refusal reason so external callers never learn what the person has
 * configured on their computer.
 */
export const ENGINE_UNAVAILABLE_FOR_TASK_MESSAGE = "This engine is not available for this task.";

/**
 * Refusal carrying two audiences: `.message` is always neutral
 * (`ENGINE_UNAVAILABLE_FOR_TASK_MESSAGE`) for external callers and chat
 * replies, while `.ownerMessage` gives the person on their own screens the
 * exact reason and what they can change.
 */
export class EngineUnavailableForTaskError extends OpensteerError {
  readonly ownerMessage: string;

  constructor(ownerMessage: string) {
    super({ code: "forbidden", message: ENGINE_UNAVAILABLE_FOR_TASK_MESSAGE });
    this.name = "EngineUnavailableForTaskError";
    this.ownerMessage = ownerMessage;
  }
}

/**
 * The one place that refuses a Run when an engine cannot isolate its home for a
 * non-personal task (`personalContext === false`), before any process starts.
 * The Runner asks it for every Run; drivers that may refuse ask it again as a
 * backstop.
 */
export function assertEngineMayRun(
  driverKind: string,
  context: {
    readonly personalContext: boolean;
    readonly personLineage?: boolean;
    readonly environment?: Readonly<Record<string, string>>;
    readonly providerState?: { readonly kind: "ambient" | "isolated" };
  },
): void {
  if (!isolateEngineHome(context)) return;
  if (driverKind === "codex") {
    const check = checkCodexOthersHome(context);
    if (!check.ok) {
      throw new EngineUnavailableForTaskError(check.message);
    }
    return;
  }
  if (driverKind === "pi") {
    const check = checkPiOthersHome(context);
    if (!check.ok) {
      throw new EngineUnavailableForTaskError(check.message);
    }
    return;
  }
  if (enginesWithUnconditionalHomeIsolation.has(driverKind)) return;
  const label = harnessCatalogEntry(driverKind)?.label ?? "This engine";
  throw new EngineUnavailableForTaskError(
    `${label} starts with your own ${label} settings, so it cannot run in chats where anyone can write.`,
  );
}
