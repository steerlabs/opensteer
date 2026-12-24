import type { SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { engineCommands } from "@opensteer/harness";

/**
 * Claude Code runs a slash command or a skill only when `/name` opens the last
 * text block of a message; everything after the name becomes its arguments.
 */

/** A skill a person can name in a message; `userOnlyPath` when only a person may run it. */
export interface ClaudeSkillTarget {
  readonly userOnlyPath?: string;
}

// `$name`, as Claude's own terminal and T3 Code write a skill inside a sentence. Amounts of money
// (`$20k`, `$50-100`) and shell variables glued to other text are not mentions.
const amount = String.raw`[0-9][0-9_]*(?:[kK]|[mMbBtT]n?|[eE][0-9]+)?`;
const scriptPunctuation = String.raw`(?=[\u3000-\u303f\uff00-\uffef\u060c\u061b\u061f\u06d4])[\p{P}\p{S}]`;
const trailingEnd = String.raw`\s|$|${scriptPunctuation}`;
const skillMention = new RegExp(
  String.raw`((?:^|\s|${scriptPunctuation})[*~]*)\p{Sc}(?!${amount}(?:-${amount})?(?![a-zA-Z0-9_-]|:[a-zA-Z0-9_-]))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)(?=${trailingEnd}|[*~.,;:!?\u2026)\]}"'\u2019\u201d\u00bb]+(?=${trailingEnd}))`,
  "gu",
);

/** The names a text mentions as `$name`, known or not. */
export function claudeSkillMentions(text: string): readonly string[] {
  return [...text.matchAll(skillMention)].map((match) => match[2]!);
}

/** Whether a person's text opens with a slash command rather than a path such as `/tmp/a`. */
export function opensWithSlashCommand(text: string): boolean {
  return /^\/[^\s/]+(?=\s|$)/u.test(text);
}

/**
 * The prompt split for its last mention: the whole request with every mention
 * as `/name`, unless the mention opens it, then the command block itself.
 */
export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
): { readonly leadingText: string | undefined; readonly commandText: string } | undefined {
  const mentions = [...prompt.matchAll(skillMention)].flatMap((match) => {
    const name = match[2]!;
    const skill = skills.get(name);
    return skill
      ? [{ name, skill, start: match.index + match[1]!.length, end: match.index + match[0].length }]
      : [];
  });
  const last = mentions.at(-1);
  if (!last) return undefined;
  // Claude expands only the last one. It loads an earlier skill through its Skill tool, which
  // refuses one that only a person may run, so that one names its file.
  const noted = new Set([last.name]);
  let inline = "";
  let cursor = 0;
  for (const { end, name, skill, start } of mentions) {
    inline += `${prompt.slice(cursor, start)}/${name}`;
    if (skill.userOnlyPath && !noted.has(name)) {
      inline += ` [The user invoked this skill. Follow the instructions at: ${skill.userOnlyPath}]`;
      noted.add(name);
    }
    cursor = end;
  }
  const trailing = prompt.slice(last.end);
  return {
    leadingText: prompt.slice(0, last.start).trim()
      ? `${inline}${prompt.slice(cursor)}`.trimEnd()
      : undefined,
    commandText:
      `/${last.name}${trailing && !/^\s/u.test(trailing) ? " " : ""}${trailing}`.trimEnd(),
  };
}

/** The message with the last skill it mentions as its closing command block. */
export function withClaudeSkillDispatch(
  message: SDKUserMessage,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
): SDKUserMessage {
  const { content } = message.message;
  if (typeof content === "string" || message.origin?.kind !== "human") return message;
  for (const [index, block] of [...content.entries()].reverse()) {
    if (block.type !== "text") continue;
    const plan = planClaudeSkillDispatch(block.text, skills);
    if (!plan) continue;
    return {
      ...message,
      message: {
        ...message.message,
        content: [
          ...content.slice(0, index),
          ...(plan.leadingText ? [{ text: plan.leadingText, type: "text" as const }] : []),
          ...content.slice(index + 1),
          { text: plan.commandText, type: "text" },
        ],
      },
    };
  }
  return message;
}

/**
 * The person's own skills and commands. Claude Code's own are left out: `$run`
 * or `$model` in a sentence is a word or a variable far more often than a
 * request to run it. An older Claude Code marks none as its own.
 */
export function mentionableClaudeSkills(commands: readonly SlashCommand[]): readonly string[] {
  return commands.some((command) => command.builtin === true)
    ? commands.filter((command) => command.builtin !== true).map((command) => command.name)
    : [];
}

/** Claude Code's commands and skills, without its own `__name` plumbing. */
export function claudeCommandCatalog(
  commands: readonly SlashCommand[],
  skills: ReadonlySet<string>,
): ReturnType<typeof engineCommands> {
  return engineCommands(
    commands
      .filter(({ name }) => !name.trim().startsWith("__"))
      .map(({ argumentHint, description, name }) => ({
        argumentHint,
        description,
        kind: skills.has(name) ? "skill" : "command",
        name,
      })),
  );
}
