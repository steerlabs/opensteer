import { describe, expect, it } from "vitest";
import {
  cloudAiLead,
  cloudAiSignIn,
  noPlanSignsIn,
  type EnvironmentSummary,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { aiPlanMakers, planSignInOff } from "@opensteer/core";
import { setupAiRows, setupPlans } from "./setup-ai.js";

function placement(overrides: Partial<ThreadPlacementOption>): ThreadPlacementOption {
  return {
    accountName: "Claude Code",
    available: true,
    availability: "configured",
    driverKind: "claude",
    engineName: "Claude Code",
    environmentKind: "main",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: "hin_claude",
    observedConnections: [{ connectionSlot: "primary", label: "Claude", status: "connected" }],
    setupAvailable: true,
    setupMethods: [],
    source: null,
    sourceId: "anthropic",
    ...overrides,
  } as unknown as ThreadPlacementOption;
}

function environment(drivers: unknown[], connected = true): EnvironmentSummary {
  return {
    connected,
    harnessAuthenticationAllowed: true,
    harnessDrivers: drivers,
    id: "env_main",
    kind: "main",
  } as unknown as EnvironmentSummary;
}

const source = (sourceId: string, fields: unknown[] = []) => ({
  fields,
  kind: "first-party",
  label: sourceId,
  sourceId,
  stateKinds: ["ambient", "isolated"],
});
const available = (driverKind: string, ...sourceIds: string[]) => ({
  accessModes: [],
  driverKind,
  readiness: "configured",
  sources: sourceIds.map((id) => source(id)),
});
const missing = (driverKind: string) => ({
  driverKind,
  readiness: "unavailable",
  reason: "missing",
});

describe("setup AI rows", () => {
  it("lists what already runs first, named for the plan, and never repeats it as a plan", () => {
    const { rows } = setupAiRows(
      [
        placement({}),
        placement({
          accountName: "Ollama",
          driverKind: "pi",
          harnessInstanceId: "hin_ollama",
          source: { kind: "compatible-endpoint" } as never,
          sourceId: "compatible",
        }),
      ],
      [environment([available("claude", "anthropic"), available("pi", "compatible")])],
    );
    expect(
      rows.map((row) => (row.kind === "ready" ? `${row.name}:${row.detail}` : row.kind)),
    ).toEqual(["Claude:Signed in", "Ollama:Running on this computer"]);
  });

  it("offers each featured plan by what it needs: sign in, add, or get", () => {
    const { rows } = setupAiRows(
      [
        placement({
          available: false,
          availability: "authentication-required",
          driverKind: "codex",
          harnessInstanceId: "hin_codex",
          setupMethods: [
            { kind: "secret-input", methodId: "codex-api-key" },
            { kind: "device-code", methodId: "codex-subscription" },
          ] as never,
          sourceId: "openai",
        }),
      ],
      [
        environment([
          missing("claude"),
          available("codex", "openai"),
          available("antigravity", "google"),
          missing("grok"),
        ]),
      ],
    );
    expect(
      rows.map((row) =>
        row.kind === "plan"
          ? `${row.plan.id}:${row.action.kind}${row.action.kind === "sign-in" ? `:${row.action.methodId}` : ""}`
          : row.kind,
      ),
    ).toEqual(["claude:get", "chatgpt:sign-in:codex-subscription", "gemini:add", "grok:get"]);
  });

  it("leaves out a plan this computer cannot offer rather than showing it dead", () => {
    const { more, rows } = setupAiRows(
      [
        // An account whose only way in is a key is not a plan sign-in.
        placement({
          available: false,
          availability: "authentication-required",
          driverKind: "grok",
          setupMethods: [{ kind: "secret-input", methodId: "xai-key" }] as never,
          sourceId: "xai",
        }),
      ],
      [environment([available("grok", "xai"), available("claude", "anthropic")])],
    );
    // Grok has an account that cannot take the plan's sign-in; Claude's plan
    // signs in only through the person's own Claude Code account, which this
    // computer no longer has; ChatGPT's and Gemini's engines are not here.
    expect(rows).toEqual([]);
    expect(more).toEqual([]);
  });

  it("leaves out a plan that is off, however it would be offered, and nobody who is signed in", () => {
    const codex = (available_: boolean) =>
      placement({
        available: available_,
        availability: available_ ? "configured" : "authentication-required",
        driverKind: "codex",
        harnessInstanceId: "hin_codex",
        setupMethods: [{ kind: "device-code", methodId: "codex-subscription" }] as never,
        sourceId: "openai",
      });
    const drivers = [available("codex", "openai"), available("antigravity", "google")];
    const shown = (placements: Parameters<typeof setupAiRows>[0]) =>
      setupAiRows(placements, [
        { ...environment(drivers), aiPlansOff: ["chatgpt"] } as EnvironmentSummary,
      ]).rows.map((row) => (row.kind === "ready" ? `${row.name}:ready` : row.key));
    expect(shown([codex(false)])).toEqual(["plan:gemini"]);
    expect(shown([])).toEqual(["plan:gemini"]);
    expect(shown([codex(true)])).toEqual(["ChatGPT:ready", "plan:gemini"]);
    // The page asks for a sign-in while there is one to ask for, and says what works once not.
    expect(cloudAiLead({ aiPlansOff: ["chatgpt"] })).toBe(cloudAiSignIn);
    expect(cloudAiLead({})).toBe(cloudAiSignIn);
    expect(cloudAiLead({ aiPlansOff: aiPlanMakers })).toBe(planSignInOff);
    expect(setupPlans.every(({ id }) => (aiPlanMakers as readonly string[]).includes(id))).toBe(
      true,
    );
  });

  it("offers Claude and ChatGPT plans with no restriction when aiPlansOff is absent", () => {
    const cloudEnvironment = environment([
      available("claude", "anthropic"),
      available("codex", "openai"),
    ]);
    const claudeAccount = placement({
      available: false,
      availability: "authentication-required",
      driverKind: "claude",
      harnessInstanceId: "hin_claude",
      setupMethods: [{ kind: "browser-code", methodId: "claude-subscription" }] as never,
      sourceId: "anthropic",
    });
    const codexAccount = placement({
      available: false,
      availability: "authentication-required",
      driverKind: "codex",
      harnessInstanceId: "hin_codex",
      setupMethods: [{ kind: "device-code", methodId: "codex-subscription" }] as never,
      sourceId: "openai",
    });
    expect(noPlanSignsIn(cloudEnvironment)).toBe(false);
    expect(cloudAiLead(cloudEnvironment)).toBe(cloudAiSignIn);
    expect(cloudAiLead(cloudEnvironment)).not.toBe(planSignInOff);
    expect(cloudAiLead(cloudEnvironment)).not.toMatch(/isn’t available|monthly|API key/iu);
    const { rows } = setupAiRows([claudeAccount, codexAccount], [cloudEnvironment]);
    expect(rows.map((row) => row.key)).toEqual(["plan:claude", "plan:chatgpt"]);
  });

  it("says why an account of a plan cannot run here, and never waits on it", () => {
    const detail =
      "Claude Code 2.1.200 is older than Opensteer supports; update it to 2.1.294 or newer";
    const { rows } = setupAiRows(
      [placement({ available: false, availability: "unavailable", detail })],
      [environment([available("claude", "anthropic")])],
    );
    expect(
      rows.map((row) =>
        row.kind === "plan"
          ? `${row.plan.id}:${row.action.kind}:${row.action.kind === "attention" ? row.action.detail : ""}`
          : row.kind,
      ),
    ).toEqual([`claude:attention:${detail}`]);
  });

  it("keeps the other plans for More AI", () => {
    const { more } = setupAiRows(
      [],
      [
        environment([
          available("cursor", "cursor"),
          available("pi", "github-copilot", "kimi-coding"),
          missing("muse"),
        ]),
      ],
    );
    expect(
      more.map((row) => (row.kind === "plan" ? `${row.plan.id}:${row.action.kind}` : row.kind)),
    ).toEqual(["cursor:add", "copilot:add", "meta:get", "kimi:add"]);
  });

  it("offers Copilot through its own CLI where that is installed, and through Pi elsewhere", () => {
    const signedOut = placement({
      available: false,
      availability: "authentication-required",
      driverKind: "copilot",
      setupMethods: [{ kind: "device-code", methodId: "github-device" }] as never,
      sourceId: "github-copilot",
    });
    // Pi asks for an Enterprise domain, which most people leave empty.
    const domain = { id: "enterpriseDomain", kind: "text", label: "Domain", required: false };
    const pi = { ...available("pi"), sources: [source("github-copilot", [domain])] };
    const signedOutPi = { ...signedOut, driverKind: "pi" };
    const offered = (
      placements: Parameters<typeof setupAiRows>[0],
      drivers: Parameters<typeof environment>[0],
    ) =>
      setupAiRows(placements, [environment(drivers)]).more.map((row) =>
        row.kind === "plan" ? `${row.plan.driverKind}:${row.action.kind}` : row.kind,
      );
    expect(offered([signedOut], [available("copilot", "github-copilot"), pi])).toEqual([
      "copilot:sign-in",
    ]);
    expect(offered([signedOutPi, signedOut], [available("copilot", "github-copilot"), pi])).toEqual(
      ["copilot:sign-in"],
    );
    expect(offered([], [missing("copilot"), pi])).toEqual(["pi:add"]);
    // A computer that has not updated names no Copilot engine.
    expect(offered([], [pi])).toEqual(["pi:add"]);
    // Either way of running the plan is the plan.
    expect(
      setupAiRows(
        [placement({ driverKind: "pi", sourceId: "github-copilot" })],
        [environment([available("copilot", "github-copilot"), pi])],
      ),
    ).toMatchObject({ more: [], rows: [{ kind: "ready", name: "GitHub Copilot" }] });
    // Models of the person's own run with nobody signed in.
    expect(
      setupAiRows(
        [
          placement({
            driverKind: "copilot",
            observedConnections: [{ status: "authentication-required" }] as never,
            sourceId: "github-copilot",
          }),
        ],
        [environment([available("copilot", "github-copilot")])],
      ).rows,
    ).toMatchObject([{ detail: "Ready", kind: "ready" }]);
  });

  it("offers nothing new while this computer is away", () => {
    const { rows } = setupAiRows([], [environment([available("codex", "openai")], false)]);
    expect(rows).toEqual([]);
  });
});
