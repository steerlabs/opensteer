import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessModelDescriptorSchema, type HarnessModelDescriptor } from "@opensteer/protocol";
import { ModelSelectionSchema, ThreadAccessModeSchema } from "@opensteer/core";
import {
  routePreferenceEntry,
  selectionForModel,
  selectionForRoute,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { MemoryRouter } from "react-router";
import { MockHostClient } from "@opensteer/client/mock";
import { ShellContext } from "./app-shell.js";
import { ModelPicker, EnginePickerPanel } from "./model-picker.js";

const gptOnCodex = HarnessModelDescriptorSchema.parse({
  displayName: "GPT-5.6-Sol",
  isDefault: true,
  modelId: "gpt-5.6-sol",
  options: [],
  providerId: "openai",
});
const sonnet = HarnessModelDescriptorSchema.parse({
  displayName: "Claude Sonnet 5",
  isDefault: true,
  modelId: "claude-sonnet-5",
  options: [],
  providerId: "anthropic",
});

const claudeMain = placement("Claude Code", "hin-claude", [sonnet]);

const personal = {
  accountLabel: "alex@personal.test",
  billingLabel: "Plus",
  connectionSlot: "primary",
  label: "Codex",
  status: "connected" as const,
  usage: {
    limitReached: false,
    observedAt: "2026-09-15T09:00:00.000Z",
    windows: [{ label: "weekly", resetsAt: "2099-01-01T00:00:00.000Z", usedPercent: 98 }],
  },
};
const work = {
  ...personal,
  accountLabel: "alex@work.test",
  billingLabel: "Team",
  usage: undefined,
};
const codexPersonal = placement("Codex", "hin-codex-personal", [gptOnCodex], {
  observedConnections: [personal],
});
const codexWork = placement("Codex", "hin-codex-work", [gptOnCodex], {
  accountName: "Codex 2",
  defaultAccount: false,
  observedConnections: [work],
});

describe("EnginePickerPanel", () => {
  it("selects the searched account even when another account is the current selection", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onSelect = vi.fn();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <EnginePickerPanel
              blocked={null}
              history={[]}
              placements={[codexPersonal, codexWork]}
              onSelect={onSelect}
              selection={{
                environmentId: "environment-main",
                harnessInstanceId: "hin-codex-personal",
                modelSelection: selectionForModel(gptOnCodex),
              }}
            />
          </MemoryRouter>,
        ),
      );
      await act(async () =>
        container.firstElementChild!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "w", bubbles: true }),
        ),
      );
      const search = container.querySelector<HTMLInputElement>(
        'input[aria-label="Search models"]',
      )!;
      const typeSearch = async (value: string) =>
        act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            search,
            value,
          );
          search.dispatchEvent(new Event("input", { bubbles: true }));
        });
      // The same model on two accounts must not sound the same: each result is
      // described by where it runs.
      await typeSearch("GPT");
      const described = [
        ...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
      ].map(
        (item) => document.getElementById(item.getAttribute("aria-describedby") ?? "")?.textContent,
      );
      expect(described).toEqual(["Codex · alex@personal.test", "Codex · alex@work.test"]);
      await typeSearch("work.test");
      const results = container.querySelector('[role="menu"][aria-label="Models"]')!;
      const rows = results.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.getAttribute("aria-label")).toBe("GPT-5.6-Sol");
      expect(row.getAttribute("aria-checked")).toBe("false");
      await act(async () => row.click());
      expect(onSelect).toHaveBeenCalledExactlyOnceWith({ model: gptOnCodex, placement: codexWork });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("is its mark alone in a chat, until its AI can't run", () => {
    const codex = placement("Codex", "hin-codex", [gptOnCodex]);
    const chosen = selectionForRoute({ model: gptOnCodex, placement: codex }, null, []);
    const button = (props: Partial<Parameters<typeof ModelPicker>[0]>) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(
        <ModelPicker
          history={[]}
          markOnly
          onSelect={vi.fn()}
          placements={[codex]}
          selection={chosen}
          summary="Low"
          {...props}
        />,
      );
      return host.querySelector("button")!;
    };
    expect(button({}).textContent).toBe("");
    expect(button({}).getAttribute("aria-label")).toContain(gptOnCodex.displayName);
    expect(button({ markOnly: false }).textContent).toContain(gptOnCodex.displayName);
    const signedOut = { ...codex, availability: "authentication-required", available: false };
    expect(
      button({
        blocked: chosen,
        placements: [signedOut as ThreadPlacementOption],
        selection: null,
        summary: null,
      }).textContent,
    ).toMatch(/gpt-5\.6-sol.*Sign in/iu);
  });

  it("shows external sign-in instructions and an explicit recheck without offering managed sign-in", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EnginePickerPanel
          blocked={null}
          history={[]}
          selection={null}
          onSelect={vi.fn()}
          onAuthenticate={vi.fn()}
          onRefresh={vi.fn()}
          placements={[
            {
              ...placement("Cursor", "hin-cursor", []),
              harnessAuthenticationAllowed: true,
              availability: "authentication-required",
              available: false,
              setupAvailable: false,
              detail: "Sign in to use Cursor. Run `agent login` on this computer.",
            },
          ]}
        />
      </MemoryRouter>,
    );
    expect(html).toContain("Sign in to use Cursor. Run `agent login` on this computer.");
    expect(html).toContain(">Sign in to use</span>");
    expect(html).not.toContain(">Unavailable</span>");
    expect(html).toContain("Try again");
    expect(html).not.toContain(">Sign in</button>");
  });

  it("offers setup for any authorized work location whose driver declares a method", () => {
    const managed: ThreadPlacementOption = {
      ...placement("Codex", "hin-codex", []),
      availability: "authentication-required",
      available: false,
      detail: "Sign in to Codex",
      environmentKind: "managed",
      harnessAuthenticationAllowed: true,
      setupAvailable: true,
    };
    const render = (overrides: Partial<ThreadPlacementOption> = {}) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <EnginePickerPanel
            blocked={null}
            history={[]}
            onAuthenticate={vi.fn()}
            onSelect={vi.fn()}
            selection={null}
            placements={[{ ...managed, ...overrides }]}
          />
        </MemoryRouter>,
      );
    const html = render();
    expect(html).toContain(">Sign in</button>");
    expect(html).not.toContain(">Main<");
    expect(html).toContain("Sign in with a ChatGPT account whose plan includes Codex.");
    expect(html).not.toContain("Connect ChatGPT");
    expect(render({ environmentKind: "local" })).toContain(">Sign in</button>");
    expect(render({ sourceId: "openai-compatible" })).not.toContain(
      "a ChatGPT account whose plan includes Codex",
    );
    for (const blocked of [{ harnessAuthenticationAllowed: false }, { setupAvailable: false }]) {
      const unavailable = render(blocked);
      expect(unavailable).not.toContain(">Sign in</button>");
      expect(unavailable).not.toContain("a ChatGPT account whose plan includes Codex");
    }
  });

  it.each([
    ["codex", "ChatGPT"],
    ["claude", "Claude"],
  ] as const)(
    "offers equal sign-in and connect actions under %s unless the company refuses",
    async (driverKind, service) => {
      const client = new MockHostClient({ latencyMs: 0, connections: [] });
      const placementToSignIn = placement(
        driverKind === "codex" ? "Codex" : "Claude Code",
        "hin-test",
        [],
        {
          driverKind,
          availability: "authentication-required",
          available: false,
          harnessAuthenticationAllowed: true,
          setupAvailable: true,
        },
      );
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      const show = () =>
        act(async () => {
          const context = {
            hostClient: client,
            snapshot: client.getSnapshot(),
          } as unknown as ShellContext;
          root.render(
            <MemoryRouter>
              <ShellContext value={context}>
                <EnginePickerPanel
                  blocked={null}
                  history={[]}
                  onAuthenticate={vi.fn()}
                  onSelect={vi.fn()}
                  placements={[placementToSignIn]}
                  selection={null}
                />
              </ShellContext>
            </MemoryRouter>,
          );
        });
      try {
        await show();
        const connect = () => container.querySelector('a[href*="external-agents?connect="]');
        await vi.waitFor(() => expect(connect()?.textContent).toBe("Connect " + service));
        expect(connect()?.getAttribute("href")).toBe(
          "/settings/external-agents?connect=" + service.toLowerCase(),
        );
        const choices = container.querySelectorAll(".execution-menu__choices section");
        expect(choices).toHaveLength(2);
        expect(choices[0]?.querySelector("strong")?.textContent).toBe(
          "Work here with " + placementToSignIn.engineName,
        );
        expect(choices[0]?.querySelector("button.btn")?.textContent).toBe("Sign in");
        expect(choices[1]?.querySelector("strong")?.textContent).toMatch(
          new RegExp("^Let " + service + " use .+"),
        );
        expect(choices[1]?.querySelector("a.btn")).toBe(connect());
        expect(container.querySelector(".execution-menu__where")).toBeNull();
        const account = "Sign in with a ChatGPT account whose plan includes Codex.";
        expect(container.textContent?.includes(account)).toBe(driverKind === "codex");
        client.mockCompany("limited", {
          limits: { says: [], refused: { agents: "Agents are off." } },
        });
        await show();
        expect(connect()).toBeNull();
        expect(container.textContent?.includes(account)).toBe(driverKind === "codex");
      } finally {
        await act(async () => root.unmount());
        container.remove();
        client.dispose();
      }
    },
  );

  it("signs a blocked AI in through its own fix, leaving the window alone", async () => {
    const managed: ThreadPlacementOption = {
      ...placement("Codex", "hin-codex", []),
      availability: "authentication-required",
      available: false,
      detail: "Sign in to Codex",
      harnessAuthenticationAllowed: true,
      setupAvailable: true,
    };
    const onAuthenticate = vi.fn();
    // A fix that closed "the menu" with a bare close() would close the window.
    const closeWindow = vi.spyOn(window, "close").mockImplementation(() => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <EnginePickerPanel
              blocked={null}
              history={[]}
              onAuthenticate={onAuthenticate}
              onSelect={vi.fn()}
              placements={[managed]}
              selection={null}
            />
          </MemoryRouter>,
        ),
      );
      const signIn = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Sign in",
      )!;
      await act(async () => signIn.click());
      expect(onAuthenticate).toHaveBeenCalledExactlyOnceWith(managed);
      expect(closeWindow).not.toHaveBeenCalled();
    } finally {
      closeWindow.mockRestore();
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("ModelPicker", () => {
  it("keeps a blocked choice on the pill instead of quietly naming something else", () => {
    const off: ThreadPlacementOption = {
      ...placement("Codex", "hin-codex-work", [], { accountName: "Codex Work" }),
      availability: "disconnected",
      available: false,
      detail: "This work location is not connected",
      whereLabel: "Studio Mac",
    };
    const blocked = {
      environmentId: "environment-main",
      harnessInstanceId: "hin-codex-work",
      modelSelection: selectionForModel(gptOnCodex),
    };

    const html = renderToStaticMarkup(
      <ModelPicker
        history={[]}
        blocked={blocked}
        placements={[claudeMain, off]}
        onSelect={vi.fn()}
        selection={null}
      />,
    );

    expect(html).toContain("gpt-5.6-sol");
    expect(html).toContain("Codex Work");
    expect(html).toContain("is-unavailable");
    expect(html).toContain("(offline)");
    expect(html).not.toContain("Claude Sonnet 5");
    expect(html).not.toContain("Choose AI");
  });

  it.each(["", "Restarting, about 2 min", "Updating, about 2 min", "Waking, about 15 sec"])(
    "keeps the choice calm during a managed interruption '%s'",
    (returning) => {
      const off = {
        ...codexWork,
        models: [],
        availability: "disconnected" as const,
        available: false,
        returning,
      };
      const blocked = {
        environmentId: off.environmentId,
        harnessInstanceId: off.harnessInstanceId,
        modelSelection: selectionForModel(gptOnCodex),
      };
      const html = renderToStaticMarkup(
        <ModelPicker
          blocked={blocked}
          history={[]}
          placements={[off]}
          onSelect={vi.fn()}
          selection={null}
        />,
      );
      expect(html).toContain("gpt-5.6-sol");
      expect(html).not.toMatch(/Offline|Unavailable|is-unavailable/u);
      if (returning) expect(html).toContain(returning);
      else expect(html).not.toContain("exec-summary");
    },
  );

  it("renders a calm pending pill instead of red unavailable during startup, probing, or unloaded resources", () => {
    const blocked = {
      environmentId: "environment-main",
      harnessInstanceId: "hin-codex-main",
      modelSelection: selectionForModel(gptOnCodex),
    };
    const checking: ThreadPlacementOption = {
      ...placement("Codex", "hin-codex-main", [], { accountName: "Codex" }),
      availability: "runtime-check",
      available: false,
      detail: "Checking models on this work location",
    };
    const disconnectedMain: ThreadPlacementOption = {
      ...placement("Codex", "hin-codex-main", [], { accountName: "Codex" }),
      availability: "disconnected",
      available: false,
      detail: "This work location is not connected",
    };

    for (const html of [
      renderToStaticMarkup(
        <ModelPicker
          history={[]}
          blocked={blocked}
          placements={[checking]}
          onSelect={vi.fn()}
          selection={null}
        />,
      ),
      renderToStaticMarkup(
        <ModelPicker
          history={[]}
          blocked={blocked}
          placements={[]}
          resourcesLoaded={false}
          onSelect={vi.fn()}
          selection={null}
        />,
      ),
      renderToStaticMarkup(
        <ModelPicker
          history={[]}
          blocked={blocked}
          placements={[disconnectedMain]}
          startingEnvironmentIds={new Set(["environment-main"])}
          onSelect={vi.fn()}
          selection={null}
        />,
      ),
      renderToStaticMarkup(
        <ModelPicker
          history={[]}
          blocked={blocked}
          placements={[disconnectedMain]}
          reconnecting
          onSelect={vi.fn()}
          selection={null}
        />,
      ),
    ]) {
      expect(html).toContain("gpt-5.6-sol");
      expect(html).toContain("is-pending");
      expect(html).not.toContain("is-unavailable");
      expect(html).not.toContain("(unavailable)");
      expect(html).not.toContain("no longer offered");
    }
  });

  it("never masks explicit unavailability states or unreadable resources as pending", () => {
    const blocked = {
      environmentId: "environment-main",
      harnessInstanceId: "hin-codex-main",
      modelSelection: selectionForModel(gptOnCodex),
    };
    for (const availability of [
      "authentication-required",
      "disabled",
      "missing",
      "unavailable",
    ] as const) {
      const explicit: ThreadPlacementOption = {
        ...placement("Codex", "hin-codex-main", [], { accountName: "Codex" }),
        availability,
        available: false,
        detail: `Account state: ${availability}`,
      };
      const html = renderToStaticMarkup(
        <ModelPicker
          history={[]}
          blocked={blocked}
          placements={[explicit]}
          resourcesLoaded={false}
          reconnecting
          onSelect={vi.fn()}
          selection={null}
        />,
      );
      expect(html).toContain("is-unavailable");
      expect(html).not.toContain("is-pending");
    }

    const unreadableHtml = renderToStaticMarkup(
      <ModelPicker
        history={[]}
        blocked={blocked}
        placements={[]}
        resourcesLoaded={false}
        resourcesUnreadable
        onSelect={vi.fn()}
        selection={null}
      />,
    );
    expect(unreadableHtml).toContain("is-unavailable");
    expect(unreadableHtml).not.toContain("is-pending");
  });

  it("marks the blocked account as current in its engine, with its reason", () => {
    const off: ThreadPlacementOption = {
      ...placement("Codex", "hin-codex-work", [], { accountName: "Codex Work" }),
      availability: "disconnected",
      available: false,
      detail: "This work location is not connected",
      whereLabel: "Studio Mac",
    };

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EnginePickerPanel
          history={[]}
          blocked={{
            environmentId: "environment-main",
            harnessInstanceId: "hin-codex-work",
            modelSelection: selectionForModel(gptOnCodex),
          }}
          placements={[claudeMain, off]}
          onSelect={vi.fn()}
          selection={null}
        />
      </MemoryRouter>,
    );

    const container = document.createElement("div");
    container.innerHTML = html;
    expect(
      container.querySelector('[role="tab"][aria-label="Codex"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(container.textContent).toContain("This work location is not connected");
  });
});

function placement(
  engineName: string,
  harnessInstanceId: string,
  models: HarnessModelDescriptor[],
  overrides: Partial<ThreadPlacementOption> = {},
): ThreadPlacementOption {
  const first = models[0];
  return {
    accessModes: [...ThreadAccessModeSchema.options],
    accountName: engineName,
    availability: "runtime-check",
    available: true,
    continuationIdentity: null,
    defaultAccount: true,
    detail: "Ready",
    driverKind: engineName.toLowerCase().replaceAll(" ", "-"),
    engineName,
    environmentId: "environment-main",
    environmentKind: "main",
    harnessAuthenticationAllowed: false,
    harnessInstanceId,
    models,
    observedConnections: [],
    modelSelection: first
      ? selectionForModel(first)
      : ModelSelectionSchema.parse({
          modelId: "unavailable",
          options: {},
          providerId: "unavailable",
        }),
    setupAvailable: false,
    setupMethods: [],
    source: {
      fields: [],
      kind: "first-party",
      label: "OpenAI",
      quota: "windows",
      sourceId: "openai",
      stateKinds: ["ambient", "isolated"],
    },
    sourceId: "openai",
    whereLabel: "Main",
    ...overrides,
  };
}
// @vitest-environment happy-dom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";

import { emptyExecutionPreferences, rememberExecutionChoice } from "@opensteer/core";
import { ExecutionControls, useModelPickerActions } from "./execution-controls.js";

it("keeps exhausted accounts visible, applies access and routes the chosen account", async () => {
  const exhausted = {
    ...codexPersonal,
    observedConnections: [{ ...personal, usage: { ...personal.usage, limitReached: true } }],
  };
  const onApply = vi.fn();
  const onAccess = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const rect = new DOMRect(10, 100, 100, 30);
  const spy = vi
    .spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue(Object.assign([rect], { item: () => rect }));
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <ExecutionControls
            placements={[exhausted, codexWork]}
            preferences={emptyExecutionPreferences}
            selection={{
              environmentId: exhausted.environmentId,
              harnessInstanceId: exhausted.harnessInstanceId,
              modelSelection: selectionForModel(gptOnCodex),
            }}
            onApply={onApply}
            access={{ engine: exhausted, mode: "full-access", onApply: onAccess }}
          />
        </MemoryRouter>,
      ),
    );
    await act(async () =>
      node.querySelector<HTMLButtonElement>('[aria-label^="Agent and model:"]')!.click(),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    const conversation = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((item) =>
      item.textContent?.includes("Full access ·"),
    )!;
    await act(async () => conversation.click());
    expect(dialog.querySelector("[data-view-back]")?.textContent).toBe("This conversation");
    const access = [...dialog.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent?.includes("Supervised"),
    )!;
    await act(async () => access.click());
    expect(onAccess).toHaveBeenCalledExactlyOnceWith("approval-required");
    const work = [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((item) =>
      item.textContent?.includes("alex@work.test"),
    )!;
    expect(dialog.querySelector(".execution-menu__exhausted")).not.toBeNull();
    await act(async () => work.click());
    expect(onApply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ harnessInstanceId: codexWork.harnessInstanceId }),
    );
  } finally {
    await act(async () => root.unmount());
    node.remove();
    spy.mockRestore();
  }
});

it("applies another account at once, with nothing to confirm", async () => {
  const onApply = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const rect = new DOMRect(10, 100, 100, 30);
  const spy = vi
    .spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue(Object.assign([rect], { item: () => rect }));
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <ExecutionControls
            placements={[codexPersonal, codexWork]}
            preferences={emptyExecutionPreferences}
            selection={{
              environmentId: codexPersonal.environmentId,
              harnessInstanceId: codexPersonal.harnessInstanceId,
              modelSelection: selectionForModel(gptOnCodex),
            }}
            onApply={onApply}
          />
        </MemoryRouter>,
      ),
    );
    await act(async () => node.querySelector("button")!.click());
    await act(async () =>
      document.querySelector<HTMLButtonElement>(".execution-menu__bottom")!.click(),
    );
    const account = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (item) => item.textContent?.includes("alex@work.test"),
    )!;
    await act(async () => account.click());
    expect(onApply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ harnessInstanceId: codexWork.harnessInstanceId }),
    );
  } finally {
    await act(async () => root.unmount());
    node.remove();
    spy.mockRestore();
  }
});

it("leaves the reasoning slider its own arrow keys inside the menu", async () => {
  const reasoning = HarnessModelDescriptorSchema.parse({
    displayName: "GPT-5.6-Sol",
    isDefault: true,
    modelId: "gpt-5.6-sol",
    providerId: "openai",
    options: [
      {
        type: "select",
        id: "effort",
        label: "Reasoning",
        defaultValue: "low",
        values: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
      },
    ],
  });
  const codex = placement("Codex", "hin-codex", [reasoning]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <ModelPicker
            history={[]}
            onSelect={vi.fn()}
            placements={[codex]}
            selection={{
              environmentId: codex.environmentId,
              harnessInstanceId: codex.harnessInstanceId,
              modelSelection: selectionForModel(reasoning),
            }}
            settings={{
              access: null,
              current: null,
              options: { model: reasoning, onChange: vi.fn(), values: {} },
            }}
          />
        </MemoryRouter>,
      ),
    );
    await act(async () => container.querySelector<HTMLButtonElement>(".exec-pill")!.click());
    const slider = document.querySelector<HTMLInputElement>('input[aria-label="Reasoning"]')!;
    slider.focus();
    for (const key of ["ArrowUp", "ArrowDown", "Home", "End"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => slider.dispatchEvent(event));
      // The menu's roving focus must not take a key that steps the slider.
      expect(event.defaultPrevented, key).toBe(false);
      expect(document.activeElement).toBe(slider);
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

describe("the model menu", () => {
  const reasoning = {
    type: "select" as const,
    id: "effort",
    label: "Reasoning",
    defaultValue: "low",
    values: [
      { value: "low", label: "Low" },
      { value: "high", label: "High" },
    ],
  };
  const model = (modelId: string, extra: Partial<HarnessModelDescriptor> = {}) =>
    HarnessModelDescriptorSchema.parse({
      displayName: modelId.toUpperCase(),
      isDefault: false,
      modelId,
      options: [],
      providerId: "openai",
      ...extra,
    });
  const on = (account: ThreadPlacementOption, chosen: HarnessModelDescriptor) => ({
    environmentId: account.environmentId,
    harnessInstanceId: account.harnessInstanceId,
    modelSelection: selectionForModel(chosen),
  });

  type Controls = Parameters<typeof ExecutionControls>[0];
  const unmounts: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const unmount of unmounts.splice(0)) await unmount();
    vi.restoreAllMocks();
  });

  /** The composer's control over a choice and favorites it keeps, with its menu open. */
  async function openMenu(
    props: Pick<Controls, "placements"> & Partial<Controls>,
  ): Promise<{ applied: ReturnType<typeof vi.fn>; starred: ReturnType<typeof vi.fn> }> {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const rect = new DOMRect(10, 100, 100, 30);
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue(
      Object.assign([rect], { item: () => rect }),
    );
    const applied = vi.fn();
    const starred = vi.fn();
    const node = document.createElement("div");
    document.body.append(node);
    const root = createRoot(node);
    unmounts.push(async () => {
      await act(async () => root.unmount());
      node.remove();
    });
    function Harness() {
      const [selection, setSelection] = useState(props.selection ?? null);
      const [preferences, setPreferences] = useState(
        props.preferences ?? emptyExecutionPreferences,
      );
      return (
        <ExecutionControls
          {...props}
          onApply={(next) => {
            applied(next);
            setSelection(next);
          }}
          onToggleFavorite={(entry, pinned) => {
            starred(entry, pinned);
            setPreferences((current) =>
              rememberExecutionChoice(current, { favorite: { entry, pinned } }),
            );
          }}
          preferences={preferences}
          selection={selection}
        />
      );
    }
    await act(async () =>
      root.render(
        <MemoryRouter>
          <Harness />
        </MemoryRouter>,
      ),
    );
    await act(async () => node.querySelector<HTMLButtonElement>("button")!.click());
    return { applied, starred };
  }

  const menu = () => document.querySelector<HTMLElement>(".execution-menu");
  const find = (selector: string) => menu()!.querySelector<HTMLElement>(selector)!;
  const names = (selector = '[role="menuitemradio"]') =>
    [...menu()!.querySelectorAll(selector)].map((item) => item.getAttribute("aria-label"));
  const tab = (name: string) => find(`[role="tab"][aria-label="${name}"]`);
  const row = (name: string) => find(`[role="menuitemradio"][aria-label="${name}"]`);
  const button = (text: string) =>
    [...menu()!.querySelectorAll<HTMLElement>("button")].find((item) =>
      item.textContent?.startsWith(text),
    )!;
  const click = (element: HTMLElement) => act(async () => element.click());
  const press = async (key: string, init: KeyboardEventInit = {}) =>
    act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
      );
    });
  const searchField = () => find('[aria-label="Search models"]') as HTMLInputElement;
  const search = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        searchField(),
        text,
      );
      searchField().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const highlighted = () => find("[data-active] > button").getAttribute("aria-label");

  it("keeps favorites from every AI on a tab that comes and goes with them", async () => {
    const codex = placement("Codex", "hin-codex", [gptOnCodex]);
    const { starred } = await openMenu({
      placements: [codex, claudeMain],
      selection: on(codex, gptOnCodex),
    });
    expect(names('[role="tab"]')).toEqual(["Codex", "Claude Code"]);
    const star = () => find('[aria-label="Favorite GPT-5.6-Sol"]');
    expect(star().getAttribute("aria-pressed")).toBe("false");
    await click(star());
    expect(starred).toHaveBeenLastCalledWith(
      { driverKind: "codex", modelId: "gpt-5.6-sol", providerId: "openai" },
      true,
    );
    expect(names('[role="tab"]')).toEqual(["Favorites", "Codex", "Claude Code"]);
    await click(tab("Claude Code"));
    await click(find('[aria-label="Favorite Claude Sonnet 5"]'));
    await click(tab("Favorites"));
    expect(names()).toEqual(["Claude Sonnet 5", "GPT-5.6-Sol"]);
    await click(star());
    await click(find('[aria-label="Favorite Claude Sonnet 5"]'));
    // Nothing is left to list, so the menu is back on the AI in use.
    expect(names('[role="tab"]')).toEqual(["Codex", "Claude Code"]);
    expect(tab("Codex").getAttribute("aria-selected")).toBe("true");
  });

  it("collapses sub-providers and keeps a signed-out one with how to sign in", async () => {
    const fx = placement(
      "fx",
      "hin-fx",
      [
        model("gateway-a", { subProviderId: "gateway" }),
        model("gateway-b", { subProviderId: "gateway" }),
        model("codex-a", { subProviderId: "codex" }),
      ],
      {
        defaultAlias: {
          label: "Default (GATEWAY-A)",
          modelId: model("gateway-a").modelId,
          providerId: model("gateway-a").providerId,
        },
        subProviders: [
          { id: "gateway", label: "Vercel AI Gateway" },
          { id: "codex", label: "Codex subscription" },
          { id: "google", label: "Google", unavailableReason: "Run fx login google." },
        ],
      },
    );
    await openMenu({ placements: [fx], selection: on(fx, fx.models[0]!) });
    expect(names()).toEqual(["Default (GATEWAY-A)", "GATEWAY-A", "GATEWAY-B"]);
    // One choice is in force, so one row says so.
    expect(menu()!.querySelectorAll('[role="menuitemradio"][aria-checked="true"]')).toHaveLength(1);
    expect(row("GATEWAY-A").getAttribute("aria-checked")).toBe("true");
    const signedOut = find(".execution-menu__group.is-signed-out");
    expect(signedOut.textContent).toBe("GoogleRun fx login google.");
    expect(signedOut.closest("button")).toBeNull();
    const codex = button("Codex subscription");
    expect(codex.textContent).toContain("1");
    expect(codex.getAttribute("aria-expanded")).toBe("false");
    await click(codex);
    expect(names()).toContain("CODEX-A");
    await click(button("Vercel AI Gateway"));
    expect(names()).toEqual(["Default (GATEWAY-A)", "CODEX-A"]);
  });

  it("folds older models away, except the one in use", async () => {
    const codex = placement("Codex", "hin-codex", [
      model("now"),
      model("held", { isLegacy: true }),
      model("old", { isLegacy: true }),
      model("older", { isLegacy: true }),
    ]);
    await openMenu({ placements: [codex], selection: on(codex, codex.models[1]!) });
    expect(names()).toEqual(["NOW", "HELD"]);
    await click(button("Show more (2)"));
    expect(names()).toEqual(["NOW", "HELD", "OLD", "OLDER"]);
    await click(button("Show fewer"));
    expect(names()).toEqual(["NOW", "HELD"]);
  });

  it("marks a model released this week, and names an engine update apart from the rows", async () => {
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 24 * 60 * 60_000).toISOString().slice(0, 10);
    const waiting = (modelId: string) => ({
      displayName: modelId,
      minVersion: "1.0.0",
      modelId: model(modelId).modelId,
      providerId: model(modelId).providerId,
      reason: "Update Codex",
    });
    const codex = placement(
      "Codex",
      "hin-codex",
      [model("fresh", { releasedAt: daysAgo(2) }), model("month", { releasedAt: daysAgo(30) })],
      { updateRequiredModels: [waiting("next-a"), waiting("next-b")] },
    );
    await openMenu({ placements: [codex], selection: on(codex, codex.models[0]!) });
    expect(row("FRESH").textContent).toContain("New");
    expect(row("MONTH").textContent).not.toContain("New");
    expect(names()).toEqual(["FRESH", "MONTH"]);
    expect(find(".execution-menu__notice").textContent).toBe(
      "next-a, next-b need a newer Codex. Update Codex",
    );
    // Named when searched for, wherever the person is looking.
    await search("next-b");
    expect(find(".execution-menu__notice").textContent).toBe(
      "next-b needs Codex 1.0.0 or later. Update Codex",
    );
    expect(find(".execution-menu__notice a").getAttribute("href")).toBe(
      `/settings/ai?location=${codex.environmentId}`,
    );
    await search("fresh");
    expect(menu()!.querySelector(".execution-menu__notice")).toBeNull();
  });

  it("stays open on a model with settings, with the keyboard on them, and closes on one without", async () => {
    const codex = placement("Codex", "hin-codex", [
      model("plain"),
      model("deep", { options: [reasoning] }),
    ]);
    const { applied } = await openMenu({
      placements: [codex],
      selection: on(codex, codex.models[0]!),
    });
    expect(menu()!.querySelector(".execution-menu__options")).toBeNull();
    await click(row("DEEP"));
    expect(applied).toHaveBeenCalledOnce();
    expect(find(".execution-menu__options").getAttribute("aria-label")).toBe("DEEP settings");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Reasoning");
    await click(row("PLAIN"));
    expect(applied).toHaveBeenCalledTimes(2);
    expect(menu()).toBeNull();
  });

  it("says the mode an engine would run in, and greys out what cannot run, with why", async () => {
    const codex = placement("Codex", "hin-codex", [model("one"), model("two")]);
    const limited = {
      ...codex,
      accessModes: ["approval-required" as const],
      unavailableModels: [
        { ...model("gone"), unavailableReason: "Your plan does not include it." },
      ],
    };
    const { applied } = await openMenu({
      access: {
        engine: limited,
        kept: "full-access",
        mode: "approval-required",
        onApply: () => {},
      },
      placements: [limited],
      selection: on(limited, limited.models[0]!),
    });
    expect(row("ONE · Supervised")).toBeDefined();
    const gone = row("GONE · Supervised")!;
    expect(gone.getAttribute("aria-disabled")).toBe("true");
    expect(gone.textContent).toContain("Your plan does not include it.");
    await click(gone);
    expect(applied).not.toHaveBeenCalled();
    await click(row("TWO · Supervised"));
    expect(applied).toHaveBeenCalledOnce();
    // The button says it too, and says it once.
    const pill = document.querySelector(".exec-controls")!;
    expect(pill.querySelector("button")!.getAttribute("aria-label")).toContain("TWO · Supervised");
    expect(pill.textContent!.match(/Supervised/gu)).toHaveLength(1);
  });

  it("is worked from the keyboard, stepping back one thing at a time", async () => {
    const codex = placement("Codex", "hin-codex", [
      model("one", { options: [reasoning] }),
      model("two", { options: [reasoning] }),
      model("three"),
    ]);
    const { applied } = await openMenu({
      placements: [codex, claudeMain],
      selection: on(codex, codex.models[0]!),
    });
    await act(async () => searchField().focus());
    expect(highlighted()).toBe("ONE");
    await press("ArrowUp");
    expect(highlighted()).toBe("THREE");
    await press("ArrowDown");
    await press("ArrowDown");
    expect(highlighted()).toBe("TWO");
    // The field keeps the caret and says which row it is on.
    expect(document.activeElement).toBe(searchField());
    expect(searchField().getAttribute("aria-activedescendant")).toBe(row("TWO").id);
    await press("Enter");
    expect(applied).toHaveBeenLastCalledWith(
      expect.objectContaining({ modelSelection: expect.objectContaining({ modelId: "two" }) }),
    );
    const inOptions = () => find(".execution-menu__options").contains(document.activeElement);
    expect(inOptions()).toBe(true);
    await press("Escape");
    expect(inOptions()).toBe(false);
    for (const key of ["ArrowRight", "Tab"]) {
      await act(async () => searchField().focus());
      await press(key);
      expect(inOptions(), key).toBe(true);
    }
    await press("Escape");
    await act(async () => row("TWO").focus());
    await press("x");
    expect(searchField().value).toBe("x");
    expect(document.activeElement).toBe(searchField());
    await press("Escape");
    expect(searchField().value).toBe("");
    for (const modifier of [{ metaKey: true }, { altKey: true, key: "™" }]) {
      await press("2", { code: "Digit2", ...modifier });
      expect(tab("Claude Code").getAttribute("aria-selected")).toBe("true");
      await press("1", { code: "Digit1", metaKey: true });
      expect(tab("Codex").getAttribute("aria-selected")).toBe("true");
    }
    await press("Escape");
    expect(menu()).toBeNull();
  });

  it("checks for newer models behind the ones it shows", async () => {
    const settle: (() => void)[] = [];
    const onRevalidate = vi.fn(() => new Promise<void>((resolve) => settle.push(resolve)));
    const codex = placement("Codex", "hin-codex", [gptOnCodex], {
      capturedAt: new Date().toISOString(),
      harnessAuthenticationAllowed: true,
      lastReadyAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      retained: true,
    });
    await openMenu({ onRevalidate, placements: [codex], selection: on(codex, gptOnCodex) });
    const refresh = () => find('[aria-label="Refresh models"]') as HTMLButtonElement;
    expect(onRevalidate.mock.calls).toEqual([["environment-main"]]);
    expect(refresh().getAttribute("aria-busy")).toBe("true");
    expect(names()).toEqual(["GPT-5.6-Sol"]);
    await act(async () => settle[0]!());
    expect(refresh().getAttribute("aria-busy")).toBe("false");
    // The failed check is not when these models were read.
    expect(refresh().textContent).toBe("Saved models · from 5m ago");
    await click(refresh());
    expect(onRevalidate.mock.calls.at(-1)).toEqual(["environment-main", { force: true }]);
    await act(async () => settle[1]!());
  });

  it("checks each computer once, as its models are first looked at", async () => {
    const onRevalidate = vi.fn(async () => undefined);
    const managed = { harnessAuthenticationAllowed: true };
    const here = placement("Codex", "hin-codex", [gptOnCodex], managed);
    const there = placement("Claude Code", "hin-claude", [sonnet], {
      ...managed,
      environmentId: "environment-studio",
    });
    const away = placement("Cursor", "hin-cursor", [], {
      ...managed,
      availability: "disconnected",
      available: false,
      environmentId: "environment-away",
    });
    const shared = placement("Pi", "hin-pi", [model("pi")], {
      environmentId: "environment-shared",
    });
    await openMenu({
      onRevalidate,
      placements: [here, there, away, shared],
      selection: on(here, gptOnCodex),
    });
    expect(onRevalidate.mock.calls).toEqual([["environment-main"]]);
    await click(tab("Claude Code"));
    expect(onRevalidate.mock.calls).toEqual([["environment-main"], ["environment-studio"]]);
    // Nothing is asked of a computer that is away, or that is someone else's to manage.
    for (const name of ["Codex", "Claude Code", "Cursor", "Pi", "Codex"]) await click(tab(name));
    expect(onRevalidate).toHaveBeenCalledTimes(2);
    await press("Escape");
    expect(menu()).toBeNull();
    await click(document.querySelector<HTMLElement>(".exec-pill")!);
    expect(onRevalidate.mock.calls.slice(2)).toEqual([["environment-main"]]);
  });

  it("names the computer a blocked account is on, and offers only what can help", async () => {
    const onAuthenticate = vi.fn();
    const onRefresh = vi.fn(async () => undefined);
    const onRevalidate = vi.fn(async () => undefined);
    const blocked = (overrides: Partial<ThreadPlacementOption>) =>
      placement("Codex", "hin-codex", [], {
        available: false,
        harnessAuthenticationAllowed: true,
        setupAvailable: true,
        whereLabel: "Studio Mac",
        ...overrides,
      });
    const actions = async (
      account: ThreadPlacementOption,
      refreshes = true,
      detail = account.detail,
    ) => {
      await openMenu({
        onAuthenticate,
        ...(refreshes ? { onRefresh } : {}),
        onRevalidate,
        placements: [account],
        selection: on(account, gptOnCodex),
      });
      expect(find(".picker__empty").textContent).toBe(`Studio Mac${detail}`);
      expect(menu()!.querySelector('[aria-label="Refresh models"]')).toBeNull();
      return [...menu()!.querySelectorAll<HTMLButtonElement>(".execution-menu__scroll button")];
    };
    const close = async () => {
      for (const unmount of unmounts.splice(0)) await unmount();
    };
    for (const account of [
      blocked({ availability: "disconnected", detail: "This work location is not connected" }),
      blocked({ availability: "disabled", detail: "This AI engine is turned off" }),
      blocked({ availability: "missing", detail: "This AI engine is not available here" }),
      ...(["authentication-required", "unavailable"] as const).map((availability) =>
        blocked({ availability, detail: "Ask its owner", harnessAuthenticationAllowed: false }),
      ),
    ]) {
      expect(await actions(account), account.availability).toEqual([]);
      await close();
    }

    const signedOut = blocked({ availability: "authentication-required", detail: "Sign in" });
    const [signIn, ...others] = await actions(
      signedOut,
      true,
      "Sign in with a ChatGPT account whose plan includes Codex.",
    );
    expect(signIn!.textContent).toBe("Sign in");
    expect(others).toEqual([]);
    await click(signIn!);
    expect(onAuthenticate).toHaveBeenCalledExactlyOnceWith(signedOut);
    await close();

    const failed = blocked({ availability: "unavailable", detail: "Codex did not answer" });
    const [retry] = await actions(failed);
    expect(retry!.textContent).toBe("Try again");
    await click(retry!);
    expect(onRefresh).toHaveBeenCalledExactlyOnceWith(failed);
    await close();

    // Where one account cannot be asked for by itself, its computer is.
    const [again] = await actions(failed, false);
    await click(again!);
    expect(onRevalidate).toHaveBeenLastCalledWith("environment-main", { force: true });
  });

  it("says a ready account's sign-in was refused, above the models it still lists", async () => {
    const onAuthenticate = vi.fn();
    const onRefresh = vi.fn(async () => undefined);
    const attention = async (overrides: Partial<ThreadPlacementOption>) => {
      for (const unmount of unmounts.splice(0)) await unmount();
      const account = placement("Codex", "hin-codex", [gptOnCodex], {
        harnessAuthenticationAllowed: true,
        reportedSignedOut: true,
        setupAvailable: true,
        ...overrides,
      });
      await openMenu({
        onAuthenticate,
        onRefresh,
        placements: [account],
        selection: on(account, gptOnCodex),
      });
      expect(names()).toEqual(["GPT-5.6-Sol"]);
      const banner = menu()!.querySelector<HTMLElement>(".execution-menu__attention");
      return { account, banner, buttons: [...(banner?.querySelectorAll("button") ?? [])] };
    };
    const refused = await attention({});
    expect(refused.banner!.textContent).toBe(
      "Sign-in needs attention. Sign in with a ChatGPT account whose plan includes Codex.Sign in",
    );
    expect(
      refused.banner!.compareDocumentPosition(find('[role="menu"]')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await click(refused.buttons[0]!);
    expect(onAuthenticate).toHaveBeenCalledExactlyOnceWith(refused.account);

    const elsewhere = await attention({ setupAvailable: false });
    expect(elsewhere.buttons.map((item) => item.textContent)).toEqual(["Try again"]);
    await click(elsewhere.buttons[0]!);
    expect(onRefresh).toHaveBeenCalledExactlyOnceWith(elsewhere.account);

    const shared = await attention({ harnessAuthenticationAllowed: false });
    expect(shared.banner).not.toBeNull();
    expect(shared.buttons).toEqual([]);
    expect((await attention({ reportedSignedOut: false })).banner).toBeNull();
  });

  it("never takes a key on a narrow menu for a control that is not shown", async () => {
    const codex = placement("Codex", "hin-codex", [model("deep", { options: [reasoning] })]);
    await openMenu({
      placements: [codex, claudeMain],
      selection: on(codex, codex.models[0]!),
    });
    const style = document.createElement("style");
    document.head.append(style);
    unmounts.push(async () => style.remove());
    // thread.css: another AI's models put the bottom settings band away.
    style.textContent = ".execution-menu__options[data-away] { display: none; }";
    const send = async (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => document.activeElement!.dispatchEvent(event));
      return event.defaultPrevented;
    };
    const options = () => find(".execution-menu__options");

    await act(async () => searchField().focus());
    expect(await send("Tab")).toBe(true);
    expect(options().contains(document.activeElement)).toBe(true);

    await click(tab("Claude Code"));
    expect(options().hasAttribute("data-away")).toBe(true);
    for (const from of [searchField(), row("Claude Sonnet 5")])
      for (const key of ["Tab", "ArrowRight"]) {
        await act(async () => from.focus());
        expect(await send(key), key).toBe(false);
        expect(document.activeElement).toBe(from);
      }
    // The AIs are a row of chips there, and still a step to the left.
    expect(await send("ArrowLeft")).toBe(true);
    expect(document.activeElement).toBe(tab("Claude Code"));

    style.textContent += ".execution-menu__engines { display: none; }";
    await act(async () => searchField().focus());
    expect(await send("ArrowLeft")).toBe(false);
    expect(document.activeElement).toBe(searchField());
  });

  it("lists another account's models without moving the choice to it", async () => {
    const mine = placement("Codex", "hin-mine", [model("mine")], {
      observedConnections: [personal],
    });
    const team = placement("Codex", "hin-team", [model("team")], {
      accentColor: "teal",
      defaultAccount: false,
      observedConnections: [work],
    });
    const { applied } = await openMenu({
      placements: [mine, team],
      selection: on(mine, mine.models[0]!),
    });
    const strip = find('[role="group"][aria-label="Accounts"]');
    expect(strip.querySelector('[data-accent="teal"]')).not.toBeNull();
    await click(button("alex@work.test"));
    expect(names()).toEqual(["TEAM"]);
    expect(button("alex@work.test").getAttribute("aria-pressed")).toBe("true");
    expect(applied).not.toHaveBeenCalled();
    await click(row("TEAM"));
    expect(applied).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ harnessInstanceId: "hin-team" }),
    );
  });

  it("draws only the rows near the view of a long list, and still reaches its end", async () => {
    // Rows have a size only in a browser; without one, all of them fit.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    const long = placement(
      "fx",
      "hin-fx",
      Array.from({ length: 277 }, (_, index) => model(`m-${index}`)),
    );
    await openMenu({ placements: [long], selection: on(long, long.models[0]!) });
    expect(names().length).toBeLessThan(100);
    expect(row("M-0").getAttribute("aria-setsize")).toBe("277");
    const shown = vi.spyOn(Element.prototype, "scrollIntoView");
    await act(async () => row("M-0").focus());
    await press("End");
    expect(highlighted()).toBe("M-276");
    expect(document.activeElement).toBe(row("M-276"));
    expect(row("M-276").getAttribute("aria-posinset")).toBe("277");
    expect(shown.mock.contexts.at(-1)).toBe(row("M-276"));
    await press("ArrowDown");
    expect(document.activeElement).toBe(row("M-0"));
  });
});

it("asks the Host to check models, speaking up only when the person asked", async () => {
  const refreshModels = vi.fn(async () => {
    throw new Error("offline");
  });
  const rememberExecution = vi.fn(async () => emptyExecutionPreferences);
  const report = vi.fn();
  const reportFailure = () => report;
  const client = {
    refresh: vi.fn(async () => {}),
    rememberExecution,
    rpc: { "harness.catalog.refresh": refreshModels },
  } as unknown as HostClient;
  let actions!: ReturnType<typeof useModelPickerActions>;
  function Probe() {
    actions = useModelPickerActions(client, reportFailure);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  await actions.onRevalidate("environment-main");
  expect(refreshModels).toHaveBeenLastCalledWith({ environmentId: "environment-main" });
  expect(report).not.toHaveBeenCalled();
  await actions.onRevalidate("environment-main", { force: true });
  expect(refreshModels).toHaveBeenLastCalledWith({
    environmentId: "environment-main",
    force: true,
  });
  expect(report).toHaveBeenCalledOnce();
  const entry = routePreferenceEntry({ model: sonnet, placement: claudeMain });
  actions.onToggleFavorite(entry, true);
  expect(rememberExecution).toHaveBeenCalledWith({ favorite: { entry, pinned: true } });
});
