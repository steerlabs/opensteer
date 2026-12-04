// @vitest-environment happy-dom
import {
  emptyExecutionPreferences,
  ModelSelectionSchema,
  ThreadAccessModeSchema,
} from "@opensteer/core";
import {
  composerExecutionSelection,
  defaultThreadPlacement,
  executionComputers,
  selectionForExecutionComputer,
  threadPlacementOptions,
  type EnvironmentSummary,
  type ExecutionComputer,
  type ExecutionSelection,
  type HarnessSummary,
} from "@opensteer/client/host";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ComputerLabel, ComputerPicker } from "./computer-picker.js";
import { ExecutionControls } from "./execution-controls.js";

function env(
  id: string,
  kind: EnvironmentSummary["kind"],
  name: string,
  drivers: EnvironmentSummary["harnessDrivers"],
  catalogs: EnvironmentSummary["harnessCatalogs"],
  overrides: Partial<EnvironmentSummary> = {},
): EnvironmentSummary {
  return {
    can: { executeTasks: true },
    capabilities: ["filesystem"],
    connected: true,
    harnessAuthenticationAllowed: true,
    harnessCatalogs: catalogs,
    harnessDrivers: drivers,
    id,
    kind,
    name,
    runnerId: `rnr_${id}`,
    status: "connected",
    ...overrides,
  };
}

const codexSource = {
  fields: [],
  kind: "first-party" as const,
  label: "OpenAI",
  quota: "windows" as const,
  sourceId: "openai",
  stateKinds: ["ambient" as const],
};

const claudeSource = {
  fields: [],
  kind: "first-party" as const,
  label: "Anthropic",
  quota: "windows" as const,
  sourceId: "anthropic",
  stateKinds: ["ambient" as const],
};

function setupTwoComputers() {
  const homeCodexId = "hin_00000000-0000-4000-8000-000000000001";
  const laptopClaudeId = "hin_00000000-0000-4000-8000-000000000002";
  const unsignedClaudeId = "hin_00000000-0000-4000-8000-000000000003";

  const homeEnv = env(
    "env-home",
    "main",
    "Mac mini",
    [
      {
        accessModes: [...ThreadAccessModeSchema.options],
        driverKind: "codex",
        readiness: "configured",
        sources: [codexSource],
      },
    ],
    [
      HarnessInstanceCatalogSchema.parse({
        continuationIdentity: {
          continuationKey: "runner:v1:8tErnQuB1d-nw979Rab9a4JN0RE_tKRvI_Rtmy45Bbo",
          driverKind: "codex",
        },
        driverKind: "codex",
        harnessInstanceId: homeCodexId,
        models: [
          {
            displayName: "GPT-5",
            isDefault: true,
            modelId: "gpt-5",
            options: [],
            providerId: "openai",
          },
        ],
        status: "ready",
      }),
    ],
  );
  const laptopEnv = env(
    "env-laptop",
    "local",
    "Alex's MacBook Pro",
    [
      {
        accessModes: [...ThreadAccessModeSchema.options],
        driverKind: "claude",
        readiness: "configured",
        sources: [claudeSource],
      },
    ],
    [
      HarnessInstanceCatalogSchema.parse({
        continuationIdentity: {
          continuationKey: "runner:v1:XBFO4gDBdSg2fXioCLyTd-RGpc_Zcz838BvyfVUY5d0",
          driverKind: "claude",
        },
        driverKind: "claude",
        harnessInstanceId: laptopClaudeId,
        models: [
          {
            displayName: "Claude Sonnet",
            isDefault: true,
            modelId: "sonnet",
            options: [],
            providerId: "anthropic",
          },
        ],
        status: "ready",
      }),
    ],
  );
  const unsignedEnv = env(
    "env-unsigned",
    "local",
    "Studio Mac",
    [
      {
        accessModes: [...ThreadAccessModeSchema.options],
        driverKind: "claude",
        readiness: "runtime-check",
        sources: [claudeSource],
      },
    ],
    [
      HarnessInstanceCatalogSchema.parse({
        detail: "Sign in to Claude Code",
        driverKind: "claude",
        harnessInstanceId: unsignedClaudeId,
        models: [],
        setupMethods: [
          {
            connectionSlot: "primary",
            kind: "browser-code",
            label: "Subscription",
            methodId: "subscription",
          },
        ],
        status: "authentication-required",
      }),
    ],
  );
  const harnesses: HarnessSummary[] = [
    {
      driverKind: "codex",
      enabled: true,
      environmentId: "env-home",
      id: homeCodexId,
      isDefault: true,
      name: "Codex",
      runtimeRevision: 1,
      sourceId: "openai",
      stateKind: "ambient",
    },
    {
      driverKind: "claude",
      enabled: true,
      environmentId: "env-laptop",
      id: laptopClaudeId,
      isDefault: true,
      name: "Claude Code",
      runtimeRevision: 1,
      sourceId: "anthropic",
      stateKind: "ambient",
    },
    {
      driverKind: "claude",
      enabled: true,
      environmentId: "env-unsigned",
      id: unsignedClaudeId,
      isDefault: true,
      name: "Claude Code",
      runtimeRevision: 1,
      sourceId: "anthropic",
      stateKind: "ambient",
    },
  ];
  return { harnesses, homeEnv, laptopEnv, unsignedEnv };
}

describe("ComputerPicker and ExecutionControls", () => {
  it("hides the computer picker when only one computer can run tasks", async () => {
    const { harnesses, homeEnv } = setupTwoComputers();
    const computers = executionComputers({ environments: [homeEnv], machines: [] });
    const placements = threadPlacementOptions([homeEnv], harnesses);
    const selection: ExecutionSelection = {
      environmentId: homeEnv.id,
      harnessInstanceId: harnesses[0]!.id,
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5",
        options: {},
        providerId: "openai",
      }),
    };

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <ExecutionControls
              computer={{
                computers,
                kind: "picker",
                onSelect: vi.fn(),
                selectedEnvironmentId: homeEnv.id,
              }}
              onApply={vi.fn()}
              placements={placements}
              preferences={emptyExecutionPreferences}
              selection={selection}
            />
          </MemoryRouter>,
        ),
      );
      expect(container.querySelector('button[aria-label^="Computer:"]')).toBeNull();
      expect(container.querySelectorAll(".exec-pill")).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("shows the picker with two computers, filters engines on switch, and leads unsigned-in computers to Sign in", async () => {
    const { harnesses, homeEnv, laptopEnv, unsignedEnv } = setupTwoComputers();
    const environments = [homeEnv, laptopEnv, unsignedEnv];
    const allPlacements = threadPlacementOptions(environments, harnesses);
    const onAuthenticate = vi.fn();

    function Harness() {
      const [environmentId, setEnvironmentId] = useState(homeEnv.id);
      const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
      const computers = executionComputers({
        environments,
        machines: [],
        selectedEnvironmentId: environmentId,
      });
      const envPlacements = allPlacements.filter((p) => p.environmentId === environmentId);
      const selection = composerExecutionSelection({
        chosen,
        defaultPlacement: defaultThreadPlacement(environments, harnesses, null, environmentId),
        placements: envPlacements,
        remembered: null,
      });
      return (
        <ExecutionControls
          computer={{
            computers,
            kind: "picker",
            onSelect: (nextId) => {
              setEnvironmentId(nextId);
              setChosen(
                selectionForExecutionComputer({
                  environmentId: nextId,
                  history: [],
                  placements: allPlacements,
                }),
              );
            },
            selectedEnvironmentId: environmentId,
          }}
          onApply={setChosen}
          onAuthenticate={onAuthenticate}
          placements={envPlacements}
          preferences={emptyExecutionPreferences}
          selection={selection}
        />
      );
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <Harness />
          </MemoryRouter>,
        ),
      );

      // Initially on Home (Mac mini) with Codex / GPT-5.
      const computerButton = () =>
        container.querySelector<HTMLButtonElement>('button[aria-label^="Computer:"]')!;
      expect(computerButton().textContent).toContain("Mac mini");
      // Narrow composers fold only the label text down to the icon, never removing the button.
      expect(computerButton().hasAttribute("data-fold")).toBe(false);
      const computerPillLabel = computerButton().querySelector<HTMLElement>(".exec-pill__label")!;
      expect(computerPillLabel.getAttribute("data-fold")).not.toBeNull();
      expect(computerPillLabel.getAttribute("data-fold-floor")).toBe("64");
      expect(container.textContent).toContain("GPT-5");

      // Open computer picker and switch to Alex's MacBook Pro.
      await act(async () => computerButton().click());
      const rows = () => [
        ...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
      ];
      expect(rows().map((row) => row.textContent)).toEqual([
        expect.stringContaining("Mac mini"),
        expect.stringContaining("Alex's MacBook Pro"),
        expect.stringContaining("Studio Mac"),
      ]);
      const laptopRow = rows().find((row) => row.textContent?.includes("Alex's MacBook Pro"))!;
      await act(async () => laptopRow.click());

      // Switching computers re-resolves to Claude Sonnet and filters ModelPicker to Claude only.
      expect(computerButton().textContent).toContain("Alex's MacBook Pro");
      expect(container.textContent).toContain("Claude Sonnet");
      const modelButton = () =>
        container.querySelector<HTMLButtonElement>('button[aria-label^="Agent and model:"]')!;
      await act(async () => modelButton().click());
      expect(document.body.textContent).toContain("Claude Code");
      expect(document.body.textContent).not.toContain("GPT-5");
      // Close model picker.
      await act(async () => modelButton().click());

      // Switch to unsigned-in Studio Mac: stays selectable and leads to Sign in fix flow.
      await act(async () => computerButton().click());
      const studioRow = rows().find((row) => row.textContent?.includes("Studio Mac"))!;
      await act(async () => studioRow.click());
      expect(computerButton().textContent).toContain("Studio Mac");
      const chooseAiButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Agent and model:"]',
      )!;
      expect(chooseAiButton.textContent).toContain("Choose AI");
      await act(async () => chooseAiButton.click());
      const signInButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Sign in",
      );
      expect(signInButton).toBeDefined();
      await act(async () => signInButton!.click());
      expect(onAuthenticate).toHaveBeenCalledWith(
        expect.objectContaining({ environmentId: "env-unsigned", driverKind: "claude" }),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders a quiet read-only computer label on an existing task with no control to change it", async () => {
    const computer: ExecutionComputer = {
      agentsStopped: false,
      canExecuteTasks: true,
      detail: "Online",
      environmentId: "env-laptop",
      glyph: "laptop",
      home: false,
      name: "Alex's MacBook Pro",
      online: true,
      runnerId: "rnr_laptop",
      temporary: false,
    };

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () => root.render(<ComputerLabel computer={computer} />));
      const label = container.querySelector<HTMLElement>(".exec-computer-label");
      expect(label).not.toBeNull();
      expect(label?.tagName).toBe("SPAN");
      expect(label?.hasAttribute("data-fold")).toBe(false);
      const labelText = label?.querySelector<HTMLElement>(".exec-pill__label");
      expect(labelText?.getAttribute("data-fold")).not.toBeNull();
      expect(labelText?.getAttribute("data-fold-floor")).toBe("64");
      expect(label?.getAttribute("aria-label")).toBe("Runs on Alex's MacBook Pro");
      expect(label?.textContent).toContain("Alex's MacBook Pro");
      expect(container.querySelector("button")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("keeps an offline selected computer visible in the picker so the person can switch away", async () => {
    const computers: ExecutionComputer[] = [
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Home · Online",
        environmentId: "env-home",
        glyph: "compact",
        home: true,
        name: "Mac mini",
        online: true,
        runnerId: "rnr_home",
        temporary: false,
      },
      {
        agentsStopped: false,
        canExecuteTasks: false,
        detail: "Offline",
        environmentId: "env-offline",
        glyph: "laptop",
        home: false,
        name: "Travel Mac",
        online: false,
        runnerId: "rnr_offline",
        temporary: false,
      },
    ];
    const onSelect = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () =>
        root.render(
          <ComputerPicker
            computers={computers}
            onSelect={onSelect}
            selectedEnvironmentId="env-offline"
          />,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Computer:"]',
      )!;
      expect(trigger.className).toContain("is-unavailable");
      expect(trigger.getAttribute("aria-label")).toBe("Computer: Travel Mac (Offline)");
      await act(async () => trigger.click());
      const homeRow = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
      ].find((row) => row.textContent?.includes("Mac mini"))!;
      await act(async () => homeRow.click());
      expect(onSelect).toHaveBeenCalledWith("env-home");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("shows a quiet Temporary marker on temporary computer rows in the picker", async () => {
    const computers: ExecutionComputer[] = [
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Home · Online",
        environmentId: "env-home",
        glyph: "compact",
        home: true,
        name: "Mac mini",
        online: true,
        runnerId: "rnr_home",
        temporary: false,
      },
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Temporary · Online",
        environmentId: "env-temp",
        glyph: "server",
        home: false,
        name: "Cloud GPU",
        online: true,
        runnerId: "rnr_temp",
        temporary: true,
      },
    ];
    const onSelect = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () =>
        root.render(
          <ComputerPicker
            computers={computers}
            onSelect={onSelect}
            selectedEnvironmentId="env-home"
          />,
        ),
      );
      await act(async () => {
        container.querySelector<HTMLButtonElement>(".exec-pill")?.click();
      });
      const rows = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
      const tempRow = rows.find((row) => row.textContent?.includes("Cloud GPU"));
      expect(tempRow?.textContent).toContain("Temporary · Online");
      await act(async () => {
        tempRow?.click();
      });
      expect(onSelect).toHaveBeenCalledWith("env-temp");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("shows unavailable state and disables selection for agentsStopped computers", async () => {
    const computers: ExecutionComputer[] = [
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Home · Online",
        environmentId: "env-home",
        glyph: "compact",
        home: true,
        name: "Mac mini",
        online: true,
        runnerId: "rnr_home",
        temporary: false,
      },
      {
        agentsStopped: true,
        canExecuteTasks: true,
        detail: "Stopped on Studio Mac · since 9:45 AM",
        environmentId: "env-stopped",
        glyph: "desktop",
        home: false,
        name: "Studio Mac",
        online: true,
        runnerId: "rnr_stopped",
        temporary: false,
      },
    ];
    const onSelect = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () =>
        root.render(
          <ComputerPicker
            computers={computers}
            onSelect={onSelect}
            selectedEnvironmentId="env-home"
          />,
        ),
      );
      await act(async () => {
        container.querySelector<HTMLButtonElement>(".exec-pill")?.click();
      });
      const rows = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
      const stoppedRow = rows.find((row) => row.textContent?.includes("Studio Mac"))!;
      expect(stoppedRow.getAttribute("aria-disabled")).toBe("true");
      expect(stoppedRow.textContent).toContain("Stopped on Studio Mac · since 9:45 AM");
      await act(async () => stoppedRow.click());
      expect(onSelect).not.toHaveBeenCalled();

      // When selected, the pill shows unavailable styling and aria-label with detail.
      await act(async () =>
        root.render(
          <ComputerPicker
            computers={computers}
            onSelect={onSelect}
            selectedEnvironmentId="env-stopped"
          />,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Computer:"]',
      )!;
      expect(trigger.className).toContain("is-unavailable");
      expect(trigger.getAttribute("aria-label")).toBe(
        "Computer: Studio Mac (Stopped on Studio Mac · since 9:45 AM)",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
