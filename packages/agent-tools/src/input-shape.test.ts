import { advertisedJsonSchema } from "@opensteer/shared/advertisedJsonSchema";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { inputShape } from "./input-shape.js";

/** As the Host asks it: the tool's advertised schema with every literal in it. */
const expected = (input: z.ZodType, given: unknown) =>
  inputShape(advertisedJsonSchema(z.toJSONSchema(input), { allLiterals: true }), given);

const target = z.strictObject({
  target: z.union([
    z.strictObject({ kind: z.literal("page"), url: z.url(), guest: z.literal(true) }),
    z.strictObject({ kind: z.literal("page"), url: z.url(), profileId: z.string() }),
    z.strictObject({ kind: z.literal("phone"), computerId: z.string() }),
  ]),
  note: z.string().optional(),
});
const url = "https://a.example";

describe("the expected input of a refused call", () => {
  it("names every field, which are optional, and what each takes", () => {
    const input = z.strictObject({
      tabIds: z.array(z.string()),
      view: z.enum(["messages", "activity"]).optional(),
      limit: z.number().int().optional(),
      answers: z.record(z.string(), z.array(z.string())).optional(),
    });
    expect(expected(input, { tabId: "a" })).toBe(
      '{ tabIds: string[], view?: "messages" | "activity", limit?: integer, answers?: { [name: string]: string[] } }',
    );
    expect(expected(z.strictObject({}), { extra: 1 })).toBe("{}");
  });

  it("keeps to the variants the given value can still become", () => {
    expect(expected(target, { target: { kind: "page", url } })).toBe(
      '{ target: { kind: "page", url: string, guest: true } | { kind: "page", url: string, profileId: string }, note?: string }',
    );
    expect(expected(target, { target: { kind: "page", url, guest: false } })).toBe(
      '{ target: { kind: "page", url: string, profileId: string }, note?: string }',
    );
    expect(expected(target, { url })).toContain('kind: "phone"');
    expect(expected(target, { target: { kind: "nonsense" } })).toContain('kind: "phone"');
  });

  it("is nothing where it would only repeat the shape that was refused", () => {
    const input = z.strictObject({
      limit: z.number().int().max(10),
      data: z.json().optional(),
      answers: z.record(z.string(), z.array(z.string()).min(1)).optional(),
    });
    // Out of bounds or badly written, but of the right shape.
    for (const given of [{ limit: 11 }, { limit: 1, answers: { a: [] } }]) {
      expect(input.safeParse(given).success).toBe(false);
      expect(expected(input, given)).toBeUndefined();
    }
    const page = { kind: "page", url: "nonsense", profileId: "one" };
    expect(expected(target, { target: page })).toBeUndefined();
    for (const given of [
      {},
      { limit: 2.5 },
      { limit: 1, max: 2 },
      { limit: 1, answers: { a: true } },
    ])
      expect(expected(input, given)).toContain("limit: integer");
  });

  it("is nothing where it would be long: half of it misleads", () => {
    const names = Array.from({ length: 200 }, (_, i) => `field${i}`);
    expect(expected(z.object({ choice: z.enum(names) }), {})).toBeUndefined();
    expect(
      expected(z.object(Object.fromEntries(names.map((name) => [name, z.string()]))), {}),
    ).toBeUndefined();
  });
});
