import { isRecord } from "@opensteer/shared/isRecord";
import type { ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Whose settings turn auto mode off; the broadest when several do. */
type ClaudeSettingsOwner = "managed" | "user" | "project" | "other";

/** The permission modes Claude's settings turn off for a folder. */
export interface ClaudeModeLimits {
  readonly bypassDisabled: boolean;
  readonly autoDisabledBy?: ClaudeSettingsOwner;
}

const owners: readonly ClaudeSettingsOwner[] = ["managed", "user", "project", "other"];

function disables(settings: unknown, mode: "Auto" | "Bypass"): boolean {
  if (!isRecord(settings)) return false;
  const permissions = isRecord(settings.permissions) ? settings.permissions : {};
  return mode === "Bypass"
    ? permissions.disableBypassPermissionsMode === "disable"
    : settings.disableAutoMode === "disable" || permissions.disableAutoMode === "disable";
}

/**
 * Read from the settings files, and from the SDK's own merge where it can see
 * the account's settings. Claude can still refuse a mode for another reason,
 * such as a model that has no auto mode; its init says which mode it runs in.
 */
export async function readClaudeModeLimits(options: {
  readonly claudeConfigDir: string | undefined;
  readonly workspacePath: string;
  readonly resolve?: () => Promise<ResolvedSettings | undefined>;
}): Promise<ClaudeModeLimits> {
  const { claudeConfigDir, workspacePath } = options;
  const read = async (owner: ClaudeSettingsOwner, path: string) => ({
    owner,
    settings: await readFile(path, "utf8")
      .then((text): unknown => JSON.parse(text))
      .catch(() => undefined),
  });
  const [files, resolved] = await Promise.all([
    Promise.all([
      ...(claudeConfigDir
        ? [
            read("managed", join(claudeConfigDir, "remote-settings.json")),
            read("user", join(claudeConfigDir, "settings.json")),
          ]
        : []),
      read("project", join(workspacePath, ".claude", "settings.json")),
      read("project", join(workspacePath, ".claude", "settings.local.json")),
    ]),
    options.resolve?.().catch(() => undefined),
  ]);
  const sources: { readonly owner: ClaudeSettingsOwner; readonly settings: unknown }[] = [
    ...files,
    ...(resolved?.sources ?? []).map(({ settings, source }) => ({
      owner:
        source === "managed" || source === "user"
          ? source
          : source === "project" || source === "local"
            ? ("project" as const)
            : ("other" as const),
      settings,
    })),
    { owner: "other", settings: resolved?.effective },
  ];
  const autoDisabledBy = owners.find((owner) =>
    sources.some((source) => source.owner === owner && disables(source.settings, "Auto")),
  );
  return {
    bypassDisabled: sources.some(({ settings }) => disables(settings, "Bypass")),
    ...(autoDisabledBy ? { autoDisabledBy } : {}),
  };
}

const autoDisabledReasons: Readonly<Record<ClaudeSettingsOwner, string>> = {
  managed: "your organization's Claude settings turn auto mode off",
  other: "Claude's settings turn auto mode off",
  project: "this project's Claude settings turn auto mode off",
  user: "your Claude settings turn auto mode off",
};

/** Why a task set to Auto asks about each action instead. */
export function claudeAutoUnavailableNotice(disabledBy: ClaudeSettingsOwner | undefined): string {
  return disabledBy
    ? `Asking about each action: ${autoDisabledReasons[disabledBy]}. Switch this task to Supervised or Auto-accept edits${disabledBy === "managed" ? "" : ", or change the setting"}.`
    : "Asking about each action: Claude's auto mode is unavailable here, and Claude did not say why. Some models have none. Switch this task to Supervised or Auto-accept edits, or try another model.";
}

/** Full access that Claude refuses becomes Auto, which asks only about what its review leaves open. */
export function claudeBypassUnavailableNotice(fallback: "auto" | "default"): string {
  return fallback === "auto"
    ? "Claude's settings turn Full access off, so this task runs in Auto: Claude reviews each action and asks about what it is unsure of."
    : "Claude's settings turn Full access and auto mode off, so Claude asks before each action.";
}

/**
 * Whether Claude Code's own check for a dangerous `rm` is what asks, which it
 * does even in Full access. The SDK does not say so, so its wording is matched.
 */
export function isClaudeRemovalSafetyCheck(reason: string): boolean {
  return (
    /^Dangerous rm(?:dir)?\b/iu.test(reason) ||
    /\bdangerous removal\b/iu.test(reason) ||
    reason === "This shell -c script runs rm and could not be checked" ||
    reason === "A permission rule denies a command in this shell -c script"
  );
}

export function claudeRemovalRefusal(warning: string): string {
  return `Claude Code's removal safety check denied this command; the user did not reject it. The command did not run. Do not bypass the check by splitting the removal, putting it in a script, or using another tool or shell. If the warning below supplies a safe rewrite, use it and let the same check evaluate it. Otherwise continue the rest of the task without the removal and tell the user what you needed to delete and why. Warning: ${warning}`;
}
