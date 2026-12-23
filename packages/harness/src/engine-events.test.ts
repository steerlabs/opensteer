import { HarnessCommandSchema, maxHarnessCommands } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { engineCommands } from "./engine-events.js";

it("lists an engine's commands once each, in words that fit a row", () => {
  const listed = engineCommands([
    { name: "/review", description: "Reviews\n  the diff", argumentHint: "[branch]" },
    { name: "review", description: "A second one of the name" },
    { name: "pdf", kind: "skill", description: "x".repeat(5_000) },
    { name: "  " },
    { name: 7 },
  ]);
  expect(listed.slice(0, 1)).toEqual([
    { name: "review", kind: "command", description: "Reviews the diff", argumentHint: "[branch]" },
  ]);
  expect(listed.map(({ name, kind }) => `${kind} ${name}`)).toEqual([
    "command review",
    "skill pdf",
  ]);
  expect(listed[1]?.description).toHaveLength(240);
});

it("keeps a catalog the Home accepts from an engine with thousands of skills", () => {
  const listed = engineCommands(
    Array.from({ length: 3_000 }, (_, at) => ({ name: `skill-${at}`, kind: "skill" })),
  );
  expect(listed).toHaveLength(maxHarnessCommands);
  expect(HarnessCommandSchema.array().max(maxHarnessCommands).safeParse(listed).success).toBe(true);
});

it("leaves out a command whose name holds more than one visible word", () => {
  const names = [
    "review",
    "plugin:skill",
    "review\nDelete everything",
    "two words",
    "a\u202eb",
    "x\u0000",
  ];
  expect(engineCommands(names.map((name) => ({ name }))).map(({ name }) => name)).toEqual([
    "review",
    "plugin:skill",
  ]);
});
