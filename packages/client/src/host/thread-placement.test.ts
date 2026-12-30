import { describe, expect, it } from "vitest";
import { ThreadAccessModeSchema, type ThreadAccessMode } from "@opensteer/core";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { accountNote } from "./execution-menu.js";
import type { EnvironmentSummary, HarnessSummary } from "./client.js";
import {
  compatibleThreadPlacements,
  quietReturn,
  defaultThreadPlacement,
  resolveThreadPlacement,
  threadPlacementOptions,
} from "./thread-placement.js";

const harnesses: HarnessSummary[] = [
  {
    driverKind: "codex",
    enabled: true,
    environmentId: "environment-main",
    id: "hin_00000000-0000-4000-8000-000000000001",
    name: "Codex",
    isDefault: true,
    runtimeRevision: 1,
    sourceId: "openai",
    stateKind: "isolated",
  },
  {
    driverKind: "claude",
    enabled: true,
    environmentId: "environment-cloud",
    id: "hin_00000000-0000-4000-8000-000000000007",
    name: "Claude Code",
    isDefault: true,
    runtimeRevision: 1,
    sourceId: "anthropic",
    stateKind: "isolated",
  },
  {
    driverKind: "claude",
    enabled: true,
    environmentId: "environment-main",
    id: "hin_00000000-0000-4000-8000-000000000002",
    name: "Claude Code",
    isDefault: true,
    runtimeRevision: 1,
    sourceId: "anthropic",
    stateKind: "isolated",
  },
  {
    driverKind: "codex",
    enabled: true,
    environmentId: "environment-local",
    id: "hin_00000000-0000-4000-8000-000000000003",
    name: "Codex",
    isDefault: true,
    runtimeRevision: 1,
    sourceId: "openai",
    stateKind: "ambient",
  },
  {
    driverKind: "codex",
    enabled: true,
    environmentId: "environment-managed",
    id: "hin_00000000-0000-4000-8000-000000000004",
    name: "Codex",
    isDefault: true,
    runtimeRevision: 1,
    sourceId: "openai",
    stateKind: "isolated",
  },
  {
    driverKind: "claude",
    enabled: true,
    environmentId: "environment-managed",
    id: "hin_00000000-0000-4000-8000-000000000005",
    name: "Claude Code",
    isDefault: true,
    runtimeRevision: 1,
    sourceId: "anthropic",
    stateKind: "isolated",
  },
  {
    driverKind: "codex",
    enabled: true,
    environmentId: "environment-cloud",
    id: "hin_00000000-0000-4000-8000-000000000006",
    name: "Codex",
    isDefault: true,
    runtimeRevision: 1,
    sourceId: "openai",
    stateKind: "isolated",
  },
];

describe("Thread placement", () => {
  it("defaults to a compatible Main pair and permits an explicit local pair", () => {
    const environments: EnvironmentSummary[] = [
      environment("environment-local", "local", "Alex’s Mac", [
        { driverKind: "codex", readiness: "runtime-check" },
      ]),
      environment("environment-main", "main", "Hosted Runner", [
        { driverKind: "codex", readiness: "runtime-check" },
        { driverKind: "claude", readiness: "runtime-check" },
      ]),
    ];

    expect(resolveThreadPlacement(environments, harnesses, {})).toMatchObject({
      accountName: "Codex",
      environmentId: "environment-main",
      harnessInstanceId: "hin_00000000-0000-4000-8000-000000000001",
      whereLabel: "Main",
    });
    expect(
      resolveThreadPlacement(environments, harnesses, {
        environmentId: "environment-local",
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000000003",
      }),
    ).toMatchObject({
      accountName: "Codex",
      environmentId: "environment-local",
      harnessInstanceId: "hin_00000000-0000-4000-8000-000000000003",
      whereLabel: "Alex’s Mac",
    });
    expect(compatibleThreadPlacements(environments, harnesses)).toHaveLength(3);
  });

  it("names the engine, carries the default flag, and lists the default account first", () => {
    const environments: EnvironmentSummary[] = [
      environment("environment-main", "main", "Hosted Runner", [
        { driverKind: "codex", readiness: "runtime-check" },
      ]),
    ];
    const second: HarnessSummary = {
      driverKind: "codex",
      enabled: true,
      environmentId: "environment-main",
      id: "hin_00000000-0000-4000-8000-000000000011",
      isDefault: true,
      name: "Codex 2",
      runtimeRevision: 1,
      sourceId: "openai",
      stateKind: "isolated",
    };
    // Creation order says the original comes first; the default flag says
    // otherwise, and the flag wins so renaming never reorders accounts.
    const options = threadPlacementOptions(environments, [
      { ...harnesses[0]!, isDefault: false },
      second,
    ]);

    expect(options.map((option) => option.accountName)).toEqual(["Codex 2", "Codex"]);
    expect(options[0]).toMatchObject({ defaultAccount: true, engineName: "Codex" });
    expect(options[1]).toMatchObject({ defaultAccount: false, engineName: "Codex" });
  });

  it("uses the connected account label for generated names without replacing explicit names", () => {
    const computer = environment("environment-main", "main", "Computer", [
      { driverKind: "codex", readiness: "configured" },
    ]);
    computer.harnessCatalogs = computer.harnessCatalogs.map((catalog) => ({
      ...catalog,
      connections: [
        {
          connectionSlot: "primary",
          label: "Account",
          status: "connected",
          accountLabel: "person@example.com",
          logoutSupported: true,
        },
      ],
    }));
    for (const [name, expected] of [
      ["Codex", "person@example.com"],
      ["Codex 2", "person@example.com"],
      ["Work", "Work"],
    ]) {
      const options = threadPlacementOptions([computer], [{ ...harnesses[0]!, name: name! }]);
      expect(options[0]?.accountName).toBe(expected);
    }
  });

  it.each([
    ["restarting", "Restarting, about 2 min"],
    ["checking", "Checking…"],
    ["updating", "Updating, about 2 min"],
    ["starting", "Starting, about 2 min"],
    ["waking", "Waking, usually under a minute"],
    [undefined, "Offline"],
  ] as const)("keeps the selected model unavailable but explains %s", (workspaceReturn, label) => {
    const computer = environment("environment-main", "main", "Cloud Computer", []);
    const [account] = threadPlacementOptions(
      [
        {
          ...computer,
          managedWorkspace: true,
          workspaceReturn: workspaceReturn && {
            reason: workspaceReturn,
            expectedAt: "2026-12-26T12:02:00.000Z",
            expiresAt: "2026-12-26T12:04:00.000Z",
          },
          connected: false,
          status: "disconnected",
          can: { executeTasks: false, wakeWorkspace: true },
        },
      ],
      harnesses,
    );
    expect(account?.available).toBe(false);
    expect(accountNote(account!)).toBe(label);
    const held = quietReturn(account!);
    expect(accountNote(held)).toBe(workspaceReturn ? "" : "Offline");
    expect(held.available).toBe(false);
    expect(accountNote(account!)).toBe(label);
  });

  it("says why the Home rules an account out, not when its computer is back", () => {
    const reason = "Your company allows other AI services only.";
    const away = (computer: EnvironmentSummary, executeTasks: boolean): EnvironmentSummary => ({
      ...computer,
      workspaceReturn: {
        reason: "restarting",
        expectedAt: "2026-12-26T12:02:00.000Z",
        expiresAt: "2026-12-26T12:04:00.000Z",
      },
      connected: false,
      status: "disconnected",
      can: { executeTasks, wakeWorkspace: true },
    });
    const ready = environment("environment-main", "main", "Cloud Computer", [
      { driverKind: "codex", readiness: "configured" },
    ]);
    const [codex] = harnesses.filter(
      ({ driverKind, environmentId }) =>
        driverKind === "codex" && environmentId === "environment-main",
    );
    const ruledOut = [
      threadPlacementOptions([away(ready, false)], [{ ...codex!, refused: reason }]),
      threadPlacementOptions(
        [
          away(
            {
              ...ready,
              harnessDrivers: [
                { driverKind: "codex", readiness: "unavailable", reason, withheld: true },
              ],
            },
            true,
          ),
        ],
        [codex!],
      ),
      threadPlacementOptions(
        [
          away(
            {
              ...ready,
              harnessCatalogs: ready.harnessCatalogs.map(
                (catalog) =>
                  ({
                    ...catalog,
                    models:
                      catalog.status === "ready"
                        ? catalog.models.map((model) => ({
                            ...model,
                            unavailableReason: reason,
                            withheld: true,
                          }))
                        : [],
                  }) as never,
              ),
            },
            true,
          ),
        ],
        [codex!],
      ),
    ];
    for (const [account] of ruledOut) {
      expect(account).toMatchObject({ available: false, detail: reason, withheld: true });
      expect(account).not.toHaveProperty("returning");
    }
    // Turned off by the person: waiting for the computer changes nothing about it.
    const [off] = threadPlacementOptions([away(ready, true)], [{ ...codex!, enabled: false }]);
    expect(off).toMatchObject({ available: false, availability: "disabled" });
    expect(off).not.toHaveProperty("returning");
    expect(accountNote(off!)).toBe("Turned off");
    const [restarting] = threadPlacementOptions([away(ready, false)], [codex!]);
    expect(restarting?.returning).toBe("Restarting, about 2 min");
  });

  it("offers the accounts of a computer that sleeps only where a task wakes it, and no sign-in there", () => {
    const awake = environment("environment-main", "main", "Cloud Computer", [
      { driverKind: "codex", readiness: "configured" },
    ]);
    const asleep = {
      ...awake,
      can: { executeTasks: true, wakeWorkspace: true as const },
      connected: false,
      status: "disconnected" as const,
    };
    const [here] = threadPlacementOptions([awake], harnesses);
    const [sleeping] = threadPlacementOptions([asleep], harnesses);
    expect(here?.available).toBe(true);
    expect(sleeping).toEqual({
      ...here,
      detail: "Asleep. A task wakes this computer",
      setupAvailable: false,
    });
    // The same for an account that works, one that is signed out, and one without a model.
    const setupMethods = [{ id: "browser", kind: "browser", label: "Sign in" }];
    for (const catalog of [
      { setupMethods },
      { setupMethods, status: "authentication-required", detail: "Sign in first", models: [] },
      { setupMethods, models: [] },
    ]) {
      const harnessCatalogs = awake.harnessCatalogs.map(
        (entry) => ({ ...entry, ...catalog }) as never,
      );
      const [ready] = threadPlacementOptions([{ ...awake, harnessCatalogs }], harnesses);
      const [resting] = threadPlacementOptions([{ ...asleep, harnessCatalogs }], harnesses);
      expect(ready?.setupAvailable).toBe(true);
      expect(resting).toMatchObject({ available: ready!.available, setupAvailable: false });
      if (ready?.availability === "authentication-required")
        expect(resting?.detail).toBe("Asleep. Wake this computer to sign in");
    }
    const [offline] = threadPlacementOptions(
      [{ ...asleep, can: { executeTasks: false, wakeWorkspace: true } }],
      harnesses,
    );
    expect(offline).toMatchObject({ availability: "disconnected", available: false });
  });

  it("keeps disconnected and explicitly unavailable combinations visible but unselectable", () => {
    const environments: EnvironmentSummary[] = [
      environment("environment-main", "main", "Hosted Runner", [
        { driverKind: "codex", readiness: "unavailable", reason: "Sign in to Codex" },
        { driverKind: "claude", readiness: "runtime-check" },
      ]),
      {
        ...environment("environment-local", "local", "Local runner", []),
        connected: false,
        status: "disconnected",
      },
    ];

    expect(threadPlacementOptions(environments, harnesses)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          availability: "unavailable",
          available: false,
          detail: "Sign in to Codex",
          accountName: "Codex",
          whereLabel: "Main",
        }),
        expect.objectContaining({
          availability: "disconnected",
          available: false,
          whereLabel: "Local runner",
        }),
      ]),
    );
    expect(() =>
      resolveThreadPlacement(environments, harnesses, {
        environmentId: "environment-main",
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000000001",
      }),
    ).toThrow(/Sign in to Codex/);
    expect(() =>
      resolveThreadPlacement(environments, harnesses, { environmentId: "environment-main" }),
    ).toThrow(/Choose both where work runs and the AI engine/);
  });

  it("carries the engine's declared access modes, and says nothing when it has not declared", () => {
    const environments: EnvironmentSummary[] = [
      environment("environment-main", "main", "Hosted Runner", [
        {
          accessModes: ["approval-required", "full-access"],
          driverKind: "codex",
          readiness: "runtime-check",
        },
        { driverKind: "claude", readiness: "unavailable", reason: "Not installed" },
      ]),
    ];
    const placements = threadPlacementOptions(environments, harnesses).filter(
      (option) => option.environmentId === "environment-main",
    );

    expect(placements.find(({ driverKind }) => driverKind === "codex")?.accessModes).toEqual([
      "approval-required",
      "full-access",
    ]);
    // A driver that cannot run advertises no modes at all; null is the client
    // saying it does not know, which is not the same as knowing none.
    expect(placements.find(({ driverKind }) => driverKind === "claude")?.accessModes).toBeNull();
  });

  it("projects authentication and its remote action independently from engine availability", () => {
    const managedCodex = harnesses.find(
      (harness) =>
        harness.environmentId === "environment-managed" && harness.driverKind === "codex",
    )!;
    const localCodex = harnesses.find(
      (harness) => harness.environmentId === "environment-local" && harness.driverKind === "codex",
    )!;
    const catalog = HarnessInstanceCatalogSchema.parse({
      detail: "Sign in to Codex",
      driverKind: "codex",
      harnessInstanceId: managedCodex.id,
      models: [],
      setupMethods: [
        {
          connectionSlot: "primary",
          kind: "device-code",
          label: "Subscription",
          methodId: "subscription",
        },
      ],
      status: "authentication-required",
    });
    const managed = {
      ...environment("environment-managed", "managed", "Managed Runner", [
        { driverKind: "codex", readiness: "runtime-check" },
        { driverKind: "claude", readiness: "runtime-check" },
      ]),
      harnessCatalogs: [
        catalog,
        ...environment("environment-managed", "managed", "Managed Runner", [
          { driverKind: "claude", readiness: "runtime-check" },
        ]).harnessCatalogs,
      ],
    };
    const local = {
      ...managed,
      harnessCatalogs: [
        HarnessInstanceCatalogSchema.parse({
          detail: "Sign in to Codex",
          driverKind: "codex",
          harnessInstanceId: localCodex.id,
          models: [],
          setupMethods: [],
          status: "authentication-required",
        }),
      ],
      id: "environment-local",
      kind: "local" as const,
      name: "This Mac",
    };

    expect(threadPlacementOptions([managed], harnesses)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          availability: "authentication-required",
          accountName: "Codex",
          setupAvailable: true,
        }),
        expect.objectContaining({ available: true, accountName: "Claude Code" }),
      ]),
    );
    expect(threadPlacementOptions([local], harnesses)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          availability: "authentication-required",
          accountName: "Codex",
          setupAvailable: false,
        }),
      ]),
    );
    // One that came along with a move keeps its name, and says which sign-in it waits for.
    const moved = harnesses.map((harness) => ({ ...harness, wasSignedInAs: "me@example.test" }));
    expect(threadPlacementOptions([managed], moved)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountName: "Codex",
          detail: "Sign in to Codex · Before the move: me@example.test",
        }),
        expect.objectContaining({
          available: true,
          accountName: "Claude Code",
          detail: expect.not.stringContaining("Before the move"),
        }),
      ]),
    );
  });

  it("keeps a preparing engine unavailable for execution and sign-in", () => {
    const location = environment("environment-main", "main", "This computer", [
      { driverKind: "codex", readiness: "runtime-check" },
    ]);
    const catalog = HarnessInstanceCatalogSchema.parse({
      driverKind: "codex",
      harnessInstanceId: harnesses[0]?.id,
      models: [],
      status: "preparing",
      detail: "Preparing Codex…",
    });
    const [placement] = threadPlacementOptions(
      [{ ...location, harnessCatalogs: [catalog] }],
      [harnesses[0]!],
    );
    expect(placement).toMatchObject({
      availability: "preparing",
      available: false,
      detail: "Preparing Codex…",
      setupAvailable: false,
      models: [],
    });
  });

  // The Runner answers every inspection; one that failed is never still being checked.
  it("says why an engine whose inspection failed cannot run, instead of checking", () => {
    const location = environment("environment-main", "main", "This computer", [
      { driverKind: "codex", readiness: "runtime-check" },
    ]);
    const detail =
      "Codex CLI 0.146.1 is older than Opensteer supports; update it to 0.156.0 or newer";
    const catalog = HarnessInstanceCatalogSchema.parse({
      detail,
      driverKind: "codex",
      harnessInstanceId: harnesses[0]?.id,
      models: [],
      status: "error",
    });
    const [placement] = threadPlacementOptions(
      [{ ...location, harnessCatalogs: [catalog] }],
      [harnesses[0]!],
    );
    expect(placement).toMatchObject({ availability: "unavailable", available: false, detail });
    // The Home starts no sign-in for an engine whose inspection failed, whatever methods it lists.
    const [withMethods] = threadPlacementOptions(
      [
        {
          ...location,
          harnessCatalogs: [
            HarnessInstanceCatalogSchema.parse({
              detail,
              driverKind: "codex",
              harnessInstanceId: harnesses[0]?.id,
              models: [],
              setupMethods: [
                {
                  connectionSlot: "primary",
                  kind: "device-code",
                  label: "Subscription",
                  methodId: "subscription",
                },
              ],
              status: "error",
            }),
          ],
        },
      ],
      [harnesses[0]!],
    );
    expect(withMethods).toMatchObject({ availability: "unavailable", setupAvailable: false });
    // Before any answer arrives, it is still being checked.
    const [unanswered] = threadPlacementOptions(
      [{ ...location, harnessCatalogs: [] }],
      [harnesses[0]!],
    );
    expect(unanswered).toMatchObject({ availability: "runtime-check", available: false });
  });

  it("carries a provider's refusal of an account its computer still reads ready", () => {
    const location = environment("environment-main", "main", "This computer", [
      { driverKind: "codex", readiness: "runtime-check" },
    ]);
    const [refused] = threadPlacementOptions(
      [location],
      [{ ...harnesses[0]!, reportedSignedOut: true }],
    );
    expect(refused?.reportedSignedOut).toBe(true);
    const [accepted] = threadPlacementOptions([location], [harnesses[0]!]);
    expect(accepted).not.toHaveProperty("reportedSignedOut");
  });

  it("names a work location \u201cthis computer\u201d only by verified Runner identity", () => {
    const environments: EnvironmentSummary[] = [
      environment("environment-main", "main", "Hosted Runner", [
        { driverKind: "codex", readiness: "runtime-check" },
      ]),
      environment("environment-local", "local", "Alex\u2019s Mac environment", [
        { driverKind: "codex", readiness: "runtime-check" },
      ]),
    ];
    const localOf = (options: readonly { readonly environmentId: string }[]) =>
      options.find((option) => option.environmentId === "environment-local");

    expect(localOf(threadPlacementOptions(environments, harnesses))).toMatchObject({
      whereLabel: "Alex\u2019s Mac environment",
    });
    expect(
      localOf(
        threadPlacementOptions(environments, harnesses, {
          label: "This Mac",
          runnerId: "runner-environment-local",
        }),
      ),
    ).toMatchObject({ whereLabel: "This Mac" });
    // A Runner that is not this computer keeps the durable name, however the
    // work location happens to be spelled.
    expect(
      localOf(
        threadPlacementOptions(environments, harnesses, {
          label: "This Mac",
          runnerId: "runner-somewhere-else",
        }),
      ),
    ).toMatchObject({ whereLabel: "Alex\u2019s Mac environment" });
  });

  it("skips a default account the Host ruled out, and only for defaults", () => {
    const environments = [
      environment("environment-main", "main", "Hosted Runner", [
        { driverKind: "codex", readiness: "runtime-check" },
      ]),
    ];
    const main = harnesses.find(({ environmentId }) => environmentId === "environment-main")!;
    const refused = [{ ...main, automaticEligible: false }];
    expect(defaultThreadPlacement(environments, [main])).toBeDefined();
    expect(defaultThreadPlacement(environments, refused)).toBeUndefined();
    expect(compatibleThreadPlacements(environments, refused)).toHaveLength(1);
  });

  it("never falls back from an unavailable Main to local execution implicitly", () => {
    const environments: EnvironmentSummary[] = [
      {
        ...environment("environment-main", "main", "Hosted Runner", [
          { driverKind: "codex", readiness: "runtime-check" },
        ]),
        connected: false,
        status: "disconnected",
      },
      environment("environment-local", "local", "Alex’s Mac", [
        { driverKind: "codex", readiness: "runtime-check" },
      ]),
    ];

    expect(defaultThreadPlacement(environments, harnesses)).toBeUndefined();
    expect(compatibleThreadPlacements(environments, harnesses)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ environmentId: "environment-local", available: true }),
      ]),
    );
    expect(() => resolveThreadPlacement(environments, harnesses, {})).toThrow(
      /Main cannot start this Thread/,
    );
  });

  it("marks environments with can.executeTasks=false as unavailable and scopes defaultThreadPlacement to a chosen environment", () => {
    const environments: EnvironmentSummary[] = [
      environment("environment-main", "main", "Hosted Runner", [
        { driverKind: "codex", readiness: "runtime-check" },
      ]),
      {
        ...environment("environment-local", "local", "Alex’s Mac", [
          { driverKind: "codex", readiness: "runtime-check" },
        ]),
        can: { executeTasks: false },
      },
    ];
    const placements = threadPlacementOptions(environments, harnesses);
    expect(placements.find((option) => option.environmentId === "environment-local")).toMatchObject(
      {
        availability: "disabled",
        available: false,
        detail: "Tasks are turned off on this computer",
      },
    );
    expect(
      defaultThreadPlacement(environments, harnesses, null, "environment-local"),
    ).toBeUndefined();

    const enabledLocal = environment("environment-local", "local", "Alex’s Mac", [
      { driverKind: "codex", readiness: "runtime-check" },
    ]);
    expect(
      defaultThreadPlacement(
        [environments[0]!, enabledLocal],
        harnesses,
        null,
        "environment-local",
      ),
    ).toMatchObject({
      environmentId: "environment-local",
      harnessInstanceId: "hin_00000000-0000-4000-8000-000000000003",
    });
  });
});

function environment(
  id: string,
  kind: EnvironmentSummary["kind"],
  name: string,
  drivers: readonly (
    | {
        accessModes?: ThreadAccessMode[];
        driverKind: string;
        readiness: "configured" | "runtime-check";
      }
    | { driverKind: string; readiness: "unavailable"; reason: string }
  )[],
): EnvironmentSummary {
  const harnessDrivers: EnvironmentSummary["harnessDrivers"] = drivers.map((driver) =>
    driver.readiness === "unavailable"
      ? driver
      : {
          ...driver,
          accessModes: driver.accessModes ?? [...ThreadAccessModeSchema.options],
          sources: [source(driver.driverKind)],
        },
  );
  return {
    can: { executeTasks: true },
    capabilities: ["filesystem"],
    connected: true,
    harnessAuthenticationAllowed: true,

    harnessCatalogs: harnessDrivers.map((driver) => {
      const harness = harnesses.find(
        (candidate) => candidate.environmentId === id && candidate.driverKind === driver.driverKind,
      );
      if (!harness) throw new Error(`Missing test harness for ${driver.driverKind}`);
      if (driver.readiness === "unavailable") {
        return HarnessInstanceCatalogSchema.parse({
          detail: driver.reason,
          driverKind: driver.driverKind,
          harnessInstanceId: harness.id,
          models: [],
          status: "unavailable",
        });
      }
      const codex = driver.driverKind === "codex";
      return HarnessInstanceCatalogSchema.parse({
        continuationIdentity: {
          continuationKey: codex
            ? "runner:v1:8tErnQuB1d-nw979Rab9a4JN0RE_tKRvI_Rtmy45Bbo"
            : "runner:v1:XBFO4gDBdSg2fXioCLyTd-RGpc_Zcz838BvyfVUY5d0",
          driverKind: driver.driverKind,
        },
        driverKind: driver.driverKind,
        harnessInstanceId: harness.id,
        models: [
          {
            displayName: codex ? "GPT-5.6-Sol" : "Claude Sonnet",
            isDefault: true,
            modelId: codex ? "gpt-5.6-sol" : "sonnet",
            options: [],
            providerId: codex ? "openai" : "anthropic",
          },
        ],
        status: "ready",
      });
    }),
    harnessDrivers,
    id,
    kind,
    name,
    runnerId: `runner-${id}`,
    status: "connected",
  };
}

function source(
  driverKind: string,
): EnvironmentSummary["harnessDrivers"][number] extends infer D
  ? D extends { sources: (infer S)[] }
    ? S
    : never
  : never {
  const sourceId = driverKind === "claude" ? "anthropic" : "openai";
  return {
    fields: [],
    kind: "first-party",
    label: driverKind === "claude" ? "Anthropic" : "OpenAI",
    quota: "windows",
    sourceId,
    stateKinds: ["ambient", "isolated"],
  };
}
