import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AppleDataHelperMethodSchema,
  AppleDataHelperReplySchema,
  AppleDataHelperRequestSchema,
  appleDataHelperResults,
  type AppleDataHelperMethod,
} from "./computer-use.js";

/**
 * What Opensteer Apple Data itself writes, from its own Swift types, held to
 * the schemas desktop main and the Runner read it with. Its own suite holds
 * the file to what it sends.
 */
const fixture = JSON.parse(
  readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../../apps/desktop/native/apple-data-helper/Tests/Fixtures/apple-data-wire.json",
    ),
    "utf8",
  ),
) as {
  readonly error: unknown;
  readonly requests: Readonly<Record<string, unknown>>;
  readonly results: Readonly<Record<string, unknown>>;
};

const regenerateHint =
  "For an intentional wire change, regenerate apple-data-wire.json with: " +
  "(cd apps/desktop && OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --package-path native/apple-data-helper --filter HelperWireFixtureTests)";

describe("Opensteer Apple Data's wire fixture", () => {
  it("covers every method the helper answers", () => {
    expect(Object.keys(fixture.results).sort(), regenerateHint).toEqual(
      [...AppleDataHelperMethodSchema.options].sort(),
    );
  });

  it.each(Object.entries(fixture.results))("%s result matches its schema", (method, result) => {
    const parsed = appleDataHelperResults[method as AppleDataHelperMethod].safeParse(result);
    expect(parsed.error?.issues ?? [], regenerateHint).toEqual([]);
  });

  it.each(Object.entries(fixture.requests))("reads a %s request", (method, request) => {
    const parsed = AppleDataHelperRequestSchema.safeParse(request);
    expect(parsed.error?.issues ?? [], regenerateHint).toEqual([]);
    expect(parsed.data?.method).toBe(method);
  });

  it("reads a refusal", () => {
    expect(AppleDataHelperReplySchema.parse(fixture.error)).toEqual(fixture.error);
  });
});
