import { expect, it } from "vitest";
import { aiPlanMakers, planSignInIsOff } from "./ai-plans.js";

const browser = (methodId = "sign-in") => ({ kind: "browser-code", methodId });
const device = { kind: "device-code", methodId: "sign-in" };
const key = { kind: "secret-input", methodId: "api-key" };
const account = (driverKind: string, sourceId = "any") => ({ driverKind, sourceId });

it("finds every maker's plan, by whichever engine signs in to it", () => {
  for (const [maker, engine] of [
    ["claude", account("claude", "anthropic")],
    ["chatgpt", account("codex", "openai")],
    ["chatgpt", account("pi", "openai-codex")],
    ["cursor", account("cursor")],
    ["copilot", account("copilot")],
    ["copilot", account("pi", "github-copilot")],
    ["grok", account("grok")],
    ["grok", account("pi", "xai")],
    ["gemini", account("antigravity")],
    ["meta", account("muse")],
    ["kimi", account("pi", "kimi-coding")],
    ["other", account("an-engine-of-next-year")],
    ["other", account("pi", "a-source-of-next-year")],
  ] as const)
    for (const method of [browser(), device]) {
      expect(planSignInIsOff([maker], engine, method), engine.driverKind).toBe(true);
      const others = aiPlanMakers.filter((name) => name !== maker);
      expect(planSignInIsOff(others, engine, method), engine.driverKind).toBe(false);
      expect(planSignInIsOff([], engine, method)).toBe(false);
    }
});

it("never takes a key, an account billed by use, or a model server's settings", () => {
  for (const engine of ["claude", "codex", "pi", "an-engine-of-next-year"])
    for (const method of [key, { kind: "local-import", methodId: "settings" }])
      expect(planSignInIsOff(aiPlanMakers, account(engine), method)).toBe(false);
  expect(planSignInIsOff(aiPlanMakers, account("claude"), browser("claude-console"))).toBe(false);
  expect(planSignInIsOff(aiPlanMakers, account("claude"), browser("claude-sso"))).toBe(true);
});
