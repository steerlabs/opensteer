import type { HarnessCommand } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { commandQuery, searchCommands } from "./composer-commands.js";

describe("the command being typed", () => {
  it("is read only where it opens the message", () => {
    expect(commandQuery("/")).toBe("");
    expect(commandQuery("/com")).toBe("com");
    expect(commandQuery("  /skill:review")).toBe("skill:review");
    for (const text of ["", "see /com", "/compact ", "/usr/local", "a\n/com", "/a\\b"])
      expect(commandQuery(text)).toBeNull();
  });
});

describe("searching an engine's commands", () => {
  const command = (name: string, description?: string): HarnessCommand => ({
    kind: "command",
    name,
    ...(description ? { description } : {}),
  });
  const names = (commands: readonly HarnessCommand[], query: string) =>
    searchCommands(commands, query).map(({ name }) => name);
  const commands = [
    command("recap"),
    command("security-review"),
    command("review-pr"),
    command("compact", "Summarize this conversation"),
    command("review"),
  ];

  it("keeps the engine's order until something is typed", () => {
    expect(names(commands, "")).toEqual(commands.map(({ name }) => name));
  });

  it("ranks the name, its start, a word in it, then what the command does", () => {
    expect(names(commands, "review")).toEqual(["review", "review-pr", "security-review"]);
    expect(names(commands, "Re")).toEqual(["recap", "review", "review-pr", "security-review"]);
    expect(names(commands, "summar")).toEqual(["compact"]);
    expect(names(commands, "nothing")).toEqual([]);
  });

  it("answers for an engine with no commands and for one with hundreds", () => {
    expect(names([], "a")).toEqual([]);
    const many = Array.from({ length: 500 }, (_, index) => command(`skill-${index}`));
    expect(names(many, "skill-49").slice(0, 2)).toEqual(["skill-49", "skill-490"]);
  });
});
