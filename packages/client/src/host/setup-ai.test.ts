import { describe, expect, it } from "vitest";
import type { EnvironmentSummary, ThreadPlacementOption } from "./index.js";
import { planSignInMethod, setupAiRows } from "./setup-ai.js";

function environment(overrides: Partial<EnvironmentSummary> = {}): EnvironmentSummary {
  return {
    capabilities: [],
    connected: true,
    harnessAuthenticationAllowed: true,
    harnessCatalogs: [],
    harnessDrivers: [],
    id: "env_main",
    kind: "main",
    name: "This Mac",
    runnerId: "run_local",
    status: "connected",
    ...overrides,
  } as unknown as EnvironmentSummary;
}

function placement(overrides: Partial<ThreadPlacementOption> = {}): ThreadPlacementOption {
  return {
    accountName: "Codex",
    availability: "authentication-required",
    available: false,
    detail: "Sign in",
    driverKind: "codex",
    environmentId: "env_main",
    environmentKind: "main",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: "h_1",
    setupAvailable: true,
    setupMethods: [
      { kind: "device-code", label: "ChatGPT device code", methodId: "codex-subscription" },
      { kind: "browser-code", label: "ChatGPT in browser", methodId: "codex-subscription-browser" },
      { inputLabel: "API key", kind: "secret-input", label: "API key", methodId: "codex-api-key" },
    ],
    sourceId: "openai",
    ...overrides,
  } as unknown as ThreadPlacementOption;
}

describe("setup-ai", () => {
  it("prefers browser-code when preferBrowser is true and device-code otherwise", () => {
    const methods = placement().setupMethods;
    expect(planSignInMethod(methods, { preferBrowser: true })).toBe("codex-subscription-browser");
    expect(planSignInMethod(methods, { preferBrowser: false })).toBe("codex-subscription");
    expect(planSignInMethod(methods)).toBe("codex-subscription");
  });

  it("offers in-place install when Runner advertises an available or installing engine", () => {
    const { rows } = setupAiRows(
      [],
      [
        environment({
          harnessDrivers: [
            {
              driverKind: "claude",
              install: {
                manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
                status: "available",
              },
              readiness: "unavailable",
              reason: "Claude Code is not installed",
            },
          ],
        }),
      ],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        action: {
          driverKind: "claude",
          environmentId: "env_main",
          installUrl: "https://code.claude.com/docs/en/setup",
          kind: "install",
          manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
          status: "available",
        },
        key: "plan:claude",
        kind: "plan",
      }),
    ]);
  });

  it("falls back to get when Runner advertises manual install only", () => {
    const { rows } = setupAiRows(
      [],
      [
        environment({
          harnessDrivers: [
            {
              driverKind: "grok",
              install: { detail: "Install Grok from its website.", status: "manual" },
              readiness: "unavailable",
              reason: "Grok is not installed",
            },
          ],
        }),
      ],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        action: { installUrl: "https://x.ai/cli", kind: "get" },
        key: "plan:grok",
        kind: "plan",
      }),
    ]);
  });

  it("keeps an installed plan visible with its detail when sign-in must happen outside Opensteer (e.g. Cursor)", () => {
    const { more } = setupAiRows(
      [
        {
          accessModes: ["full-access"],
          accountName: "Cursor",
          availability: "authentication-required",
          available: false,
          continuationIdentity: null,
          defaultAccount: true,
          detail: "Run `agent login` in a terminal to sign in to Cursor.",
          driverKind: "cursor",
          engineName: "Cursor",
          environmentId: "env_main",
          environmentKind: "main",
          harnessAuthenticationAllowed: true,
          harnessInstanceId: "hin_cursor",
          models: [],
          modelSelection: {
            modelId: "unavailable",
            options: {},
            providerId: "unavailable",
          } as never,
          observedConnections: [],
          setupAvailable: false,
          setupMethods: [],
          source: null,
          sourceId: "cursor",
          whereLabel: "Studio Mac",
        },
      ],
      [
        environment({
          harnessDrivers: [
            {
              accessModes: ["full-access"],
              driverKind: "cursor",
              readiness: "configured",
              sources: [
                {
                  fields: [],
                  kind: "first-party",
                  label: "Cursor",
                  quota: "none",
                  sourceId: "cursor",
                  stateKinds: ["ambient"],
                },
              ],
            },
          ],
        }),
      ],
    );
    expect(more).toEqual([
      expect.objectContaining({
        action: {
          detail: "Run `agent login` in a terminal to sign in to Cursor.",
          kind: "attention",
        },
        key: "plan:cursor",
        kind: "plan",
      }),
    ]);
  });

  it("offers sign-in again when the account still lists models but was refused during a task", () => {
    const expired = placement({
      availability: "runtime-check",
      available: true,
      observedConnections: [],
      reportedSignedOut: true,
    });
    const { rows } = setupAiRows([expired], [environment()]);
    expect(rows).toMatchObject([
      {
        kind: "plan",
        action: { kind: "sign-in", methodId: "codex-subscription", placement: expired },
      },
    ]);

    const working = placement({
      availability: "configured",
      available: true,
      harnessInstanceId: "h_2",
      observedConnections: [],
    });
    expect(setupAiRows([expired, working], [environment()]).rows).toMatchObject([
      { kind: "ready", placement: working },
    ]);
  });

  it("names the accounts only where two share a plan", () => {
    const here = [environment()];
    const signedIn = (harnessInstanceId: string, accountName: string) =>
      placement({ accountName, available: true, harnessInstanceId, observedConnections: [] });
    const accounts = (placements: readonly ThreadPlacementOption[]) =>
      setupAiRows(placements, here).rows.flatMap((row) =>
        row.kind === "ready" ? [row.account] : [],
      );
    expect(accounts([signedIn("h_1", "Work")])).toEqual([null]);
    expect(accounts([signedIn("h_1", "Work"), signedIn("h_2", "Home")])).toEqual(["Work", "Home"]);
  });
});
