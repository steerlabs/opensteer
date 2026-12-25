import { describe, expect, it } from "vitest";
import { z } from "zod";
import { inputShape, wrongShape } from "./input-shape.js";

const target = z.toJSONSchema(
  z.strictObject({
    target: z.union([
      z.strictObject({ kind: z.literal("page"), url: z.string(), guest: z.literal(true) }),
      z.strictObject({ kind: z.literal("page"), url: z.string(), profileId: z.string() }),
      z.strictObject({ kind: z.literal("phone"), computerId: z.string() }),
    ]),
    note: z.string().optional(),
  }),
);

describe("the expected input of a refused call", () => {
  it("names every field, which are optional, and what each takes", () => {
    const schema = z.toJSONSchema(
      z.strictObject({
        tabIds: z.array(z.string()),
        view: z.enum(["messages", "activity"]).optional(),
        limit: z.number().int().optional(),
      }),
    );
    expect(inputShape(schema, { tabId: "a" })).toBe(
      '{ tabIds: string[], view?: "messages" | "activity", limit?: number }',
    );
  });

  it("keeps to the variants the given value can still become", () => {
    expect(inputShape(target, { target: { kind: "page", url: "https://a.example" } })).toBe(
      '{ target: { kind: "page", url: string, guest: true } | { kind: "page", url: string, profileId: string }, note?: string }',
    );
    expect(inputShape(target, { url: "https://a.example" })).toContain('kind: "phone"');
    expect(inputShape(target, { target: { kind: "nonsense" } })).toContain('kind: "phone"');
  });

  it("stays short whatever the schema is", () => {
    const wide = z.toJSONSchema(
      z.object(
        Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field${i}`, z.string()])),
      ),
    );
    expect(inputShape(wide, {}).length).toBeLessThan(1_000);
  });

  it("is for a wrong shape, not for a value out of bounds", () => {
    const schema = z.strictObject({ limit: z.number().max(10) });
    const issues = (value: unknown) => schema.safeParse(value).error?.issues ?? [];
    expect(wrongShape(issues({ limit: 11 }))).toBe(false);
    expect(wrongShape(issues({}))).toBe(true);
    expect(wrongShape(issues({ limit: 1, max: 2 }))).toBe(true);
  });
});
