import { harnessCatalogEntry, OpensteerError } from "@opensteer/core";
import { checkCodexOthersHome } from "./codex-config.js";
import { checkPiOthersHome } from "./pi-config.js";

/**
 * Whose configuration an engine starts with for one Run.
 *
 * - `own`: the engine's own configuration, as if the person had started it in
 *   the task's folder themselves: their user, project and local settings, the
 *   project's instruction files, the engine's own tools (web search included)
 *   and their own MCP servers, hooks and skills. Opensteer adds its MCP server,
 *   its instructions and its skills, and overrides only what it needs to work;
 *   each driver writes the reason beside every such override. Tasks carrying
 *   personal context (the person's own tasks, their "me" chats, their
 *   connected agents, and their automations) run with `own`; access mode
 *   ceilings and grant scopes govern what each caller may do.
 * - `stripped`: none of the person's own configuration. Used when personal
 *   context is absent (chats where anyone besides the owner can speak) so
 *   untrusted outside senders never reach the person's private instructions,
 *   memory, hooks, or MCP servers.
 */
export type HarnessEngineConfiguration = "own" | "stripped";

/**
 * The one place that chooses a Run's engine configuration. Every driver asks
 * it; none decides alone. Tasks with personal context get `own`; tasks without
 * personal context (e.g., "anyone" chats) get `stripped`.
 */
export function engineConfiguration(context: {
  readonly personalContext: boolean;
  readonly personLineage?: boolean;
}): HarnessEngineConfiguration {
  return context.personalContext ? "own" : "stripped";
}

/**
 * Engines that can unconditionally run without the person's own configuration
 * (`stripped` mode, when `personalContext` is false):
 *
 * - Claude Code: disables all settings sources, auto-memory, user plugins, and
 *   non-Opensteer MCP servers (`packages/harness-claude/src/own-configuration.engine.test.ts`).
 * - OpenCode: runs from a Runner-owned `XDG_CONFIG_HOME` / `OPENCODE_CONFIG_DIR`
 *   with project configuration and Claude prompts switched off.
 * - Antigravity: runs from an isolated Runner-owned `GEMINI_HOME` and isolates
 *   `HOME`, `CLOUDSDK_CONFIG`, `XDG_CONFIG_HOME`, and `XDG_DATA_HOME` in
 *   `stripped` mode.
 *
 * Codex and Pi are checked dynamically below (refusing before spawning in
 * `stripped` mode only when a credential store or command-backed auth setting
 * cannot be used without running the person's programs).
 */
const enginesShownWithoutThePersonsConfiguration: ReadonlySet<string> = new Set([
  // packages/harness-claude/src/own-configuration.engine.test.ts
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
 * The one place that refuses a Run an engine cannot start without the person's
 * own configuration, before any process starts. Only applies when
 * `engineConfiguration(context)` is `"stripped"` (`personalContext === false`).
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
  if (engineConfiguration(context) === "own") return;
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
  if (enginesShownWithoutThePersonsConfiguration.has(driverKind)) return;
  const label = harnessCatalogEntry(driverKind)?.label ?? "This engine";
  throw new EngineUnavailableForTaskError(
    `${label} starts with your own ${label} settings, so it cannot run in chats where anyone can write.`,
  );
}
