import { describe, expect, it } from "vitest";
import {
  clientLoginId,
  ClientLoginIdSchema,
  compareSequence,
  createId,
  SequenceSchema,
  type AuthSessionId,
  type ClientLoginId,
} from "./index.js";

describe("identifiers", () => {
  it("compares sequences without losing bigint precision", () => {
    const left = SequenceSchema.parse("9007199254740993");
    const right = SequenceSchema.parse("9007199254740994");
    expect(compareSequence(left, right)).toBe(-1);
    expect(compareSequence(right, right)).toBe(0);
  });

  it("brands ClientLoginId distinctly from AuthSessionId", () => {
    const login = clientLoginId("00000000-0000-4000-8000-000000000001");
    const session = createId("authSession");
    expect(ClientLoginIdSchema.parse(login)).toBe(login);
    expect(() => ClientLoginIdSchema.parse("")).toThrow();
    // @ts-expect-error ClientScope.loginId must never be accepted where a Host AuthSessionId is expected.
    const wrongSession: AuthSessionId = login;
    // @ts-expect-error A Host AuthSessionId must be explicitly converted before entering a ClientScope.
    const wrongLogin: ClientLoginId = session;
    expect([wrongSession, wrongLogin]).toHaveLength(2);
  });
});
