import { aiPlanMakers, planSignInOff } from "@opensteer/core";
import { expect, it } from "vitest";
import { includedLease } from "../agents/included-ai.js";
import { guestComputerFields, withoutPlanSignIns } from "./personal-resources.js";

it("marks a guest even before its Runner joins and after included AI ends, without sharing the grant", () => {
  expect(guestComputerFields(undefined, true)).toEqual({});
  for (const policy of [includedLease("waiting"), includedLease("ended"), { grant: "fixture" }]) {
    expect(guestComputerFields(policy, true)).toEqual({ guestComputer: true });
  }
  expect(guestComputerFields(includedLease("key-only"), false)).toEqual({ guestComputer: true });
  expect(guestComputerFields(includedLease("key-only"), true)).toEqual({
    guestComputer: true,
    ownKeyOnly: true,
  });
});

type Catalog = Parameters<typeof withoutPlanSignIns>[0];

const claude = (status: "ready" | "authentication-required") =>
  ({
    connections: [{ connectionSlot: "primary", status: "connected" }],
    detail: "Sign in to Claude",
    driverKind: "claude",
    setupMethods: [
      { kind: "browser-code", methodId: "claude-subscription" },
      { kind: "browser-code", methodId: "claude-console" },
      { kind: "secret-input", methodId: "claude-api-key" },
    ],
    status,
  }) as unknown as Catalog;
const left = (catalog: Catalog) => catalog.setupMethods.map(({ methodId }) => methodId);

it("hands out the ways to sign in that are left, and says why the plan's is gone", () => {
  const signedOut = withoutPlanSignIns(claude("authentication-required"), ["claude"], "anthropic");
  expect(left(signedOut)).toEqual(["claude-console", "claude-api-key"]);
  expect(signedOut).toMatchObject({ detail: planSignInOff });
});

it("changes nothing of an account that is signed in but the way to a plan", () => {
  const before = claude("ready");
  const after = withoutPlanSignIns(before, aiPlanMakers, "anthropic");
  expect(after).toEqual({ ...before, setupMethods: before.setupMethods.slice(1) });
});

it("tells the makers one engine signs in to by their source", () => {
  const pi = (methods: readonly object[]) =>
    ({
      connections: [],
      detail: "Sign in",
      driverKind: "pi",
      setupMethods: methods,
      status: "authentication-required",
    }) as unknown as Catalog;
  const device = { kind: "device-code", methodId: "pi-device-code" };
  const key = { kind: "secret-input", methodId: "pi-api-key" };
  expect(left(withoutPlanSignIns(pi([device]), ["chatgpt"], "openai-codex"))).toEqual([]);
  expect(left(withoutPlanSignIns(pi([device]), ["chatgpt"], "github-copilot"))).toHaveLength(1);
  expect(left(withoutPlanSignIns(pi([key, device]), ["grok"], "xai"))).toEqual(["pi-api-key"]);
});

it("hands out everything as it is where no maker is off, or only another", () => {
  const catalog = claude("authentication-required");
  for (const off of [undefined, [], ["chatgpt"]])
    expect(withoutPlanSignIns(catalog, off, "anthropic")).toBe(catalog);
});
