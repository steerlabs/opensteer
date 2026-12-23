import type { SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import {
  claudeCommandCatalog,
  claudeSkillMentions,
  mentionableClaudeSkills,
  opensWithSlashCommand,
  planClaudeSkillDispatch,
  withClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "./skill-dispatch.js";

const skills = new Map<string, ClaudeSkillTarget>(
  ["implement", "review", "team:release"].map((name) => [name, {}]),
);

describe("a skill named inside a sentence", () => {
  it("leaves money, variables and unknown names alone", () => {
    expect(planClaudeSkillDispatch("echo $HOME costs $20k or $50-100", skills)).toBeUndefined();
    expect(planClaudeSkillDispatch("the $unknown one, or cost$review", skills)).toBeUndefined();
  });

  it("keeps the whole request ahead of the command", () => {
    expect(planClaudeSkillDispatch("ok, now $implement all the tickets", skills)).toEqual({
      leadingText: "ok, now /implement all the tickets",
      commandText: "/implement all the tickets",
    });
  });

  it("is one command when the mention opens the message", () => {
    expect(planClaudeSkillDispatch("$review\nfocus on auth", skills)).toEqual({
      leadingText: undefined,
      commandText: "/review\nfocus on auth",
    });
  });

  it("runs the last of several and parts punctuation from its name", () => {
    expect(planClaudeSkillDispatch("$review it, then $team:release, please.", skills)).toEqual({
      leadingText: "/review it, then /team:release, please.",
      commandText: "/team:release , please.",
    });
    expect(planClaudeSkillDispatch("请用 $review，$implement。", skills)?.commandText).toBe(
      "/implement 。",
    );
  });

  it("names the file of an earlier skill only a person may run, once", () => {
    const userOnly = new Map([
      ["review", { userOnlyPath: "/s/review/SKILL.md" }],
      ["implement", { userOnlyPath: "/s/implement/SKILL.md" }],
    ]);
    expect(
      planClaudeSkillDispatch("$review, $review, then $implement it", userOnly)?.leadingText,
    ).toBe(
      "/review [The user invoked this skill. Follow the instructions at: /s/review/SKILL.md], /review, then /implement it",
    );
  });

  it("puts the command after the message's images, and only for a person", () => {
    const image = {
      type: "image" as const,
      source: { data: "", media_type: "image/png" as const, type: "base64" as const },
    };
    const message = (kind: "human" | "peer"): SDKUserMessage => ({
      message: {
        content: [{ text: "please $review this", type: "text" }, image],
        role: "user",
      },
      origin: kind === "human" ? { kind } : { kind, from: "x", name: "x" },
      parent_tool_use_id: null,
      session_id: "",
      type: "user",
    });
    expect(withClaudeSkillDispatch(message("human"), skills).message.content).toEqual([
      { text: "please /review this", type: "text" },
      image,
      { text: "/review this", type: "text" },
    ]);
    const other = message("peer");
    expect(withClaudeSkillDispatch(other, skills)).toBe(other);
  });

  it("lists each mention, known or not", () => {
    expect(claudeSkillMentions("$a then ($b) and x$c")).toEqual(["a"]);
  });
});

it("tells a command from a path", () => {
  for (const text of ["/compact", "/review the diff", "/team:release\nnow"])
    expect(opensWithSlashCommand(text)).toBe(true);
  for (const text of ["/tmp/a is empty", "/", "/ x", " /compact", "see /compact"])
    expect(opensWithSlashCommand(text)).toBe(false);
});

describe("Claude Code's commands in the catalog", () => {
  const command = (name: string, extra: Partial<SlashCommand> = {}): SlashCommand => ({
    argumentHint: "",
    description: "",
    name,
    ...extra,
  });

  it("reports names, words and kind, and none of Claude Code's own plumbing", () => {
    expect(
      claudeCommandCatalog(
        [
          command("compact", { argumentHint: "<instructions>", builtin: true }),
          command("review", { description: "Review the diff" }),
          command("review", { description: "A second one" }),
          command("__remote-workflow", { builtin: true }),
          command("hinted", { argumentHint: ["a|b"] as unknown as string }),
        ],
        new Set(["review"]),
      ),
    ).toEqual([
      { argumentHint: "<instructions>", kind: "command", name: "compact" },
      { description: "Review the diff", kind: "skill", name: "review" },
      { kind: "command", name: "hinted" },
    ]);
  });

  it("lets a sentence name the person's own ones, when Claude says which those are", () => {
    expect(
      mentionableClaudeSkills([command("model", { builtin: true }), command("review")]),
    ).toEqual(["review"]);
    expect(mentionableClaudeSkills([command("model"), command("review")])).toEqual([]);
  });
});
