import type { HarnessCommand } from "@opensteer/protocol";
import { normalizeSearchText, scoreSearchToken } from "@opensteer/shared/searchScore";

/**
 * What follows the `/` that opens a message, up to the caret; null where a slash is only text.
 * Every engine runs a command only from the start of a message.
 */
export function commandQuery(beforeCaret: string): string | null {
  return /^\s*\/([^\s/\\]*)$/u.exec(beforeCaret)?.[1] ?? null;
}

/** An engine's commands and skills for what is typed after `/`: by name, then by what they do. */
export function searchCommands(
  commands: readonly HarnessCommand[],
  query: string,
): readonly HarnessCommand[] {
  const wanted = normalizeSearchText(query);
  if (!wanted) return commands;
  return commands
    .flatMap((command) => {
      const name = scoreSearchToken(normalizeSearchText(command.name), wanted, 0, true);
      const description = scoreSearchToken(
        normalizeSearchText(command.description ?? ""),
        wanted,
        20,
        false,
      );
      const score = Math.min(name ?? Infinity, description ?? Infinity);
      return score < Infinity ? [{ command, score }] : [];
    })
    .sort((a, b) => a.score - b.score || a.command.name.length - b.command.name.length)
    .map(({ command }) => command);
}
