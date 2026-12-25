// @vitest-environment happy-dom
import {
  addAccountChoice,
  groupSourcesByCategory,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { acpAgents, DeviceIdSchema, type HarnessId } from "@opensteer/core";
import type { HarnessSourceDescriptor } from "@opensteer/protocol";
import * as Clipboard from "expo-clipboard";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Alert, Linking } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddAccountFields, useAddAccountForm } from "./add-account-form.js";
import { accountUsage, useAiAccounts, type AiSettingsAccounts } from "./settings-ai-accounts.js";

vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (input: { default?: unknown }) => input.default },
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn(async () => undefined) },
  Pressable: ({
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    children,
    onPress,
  }: {
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean; selected?: boolean };
    children?: ReactNode;
    onPress?: () => void;
  }) => (
    <button
      aria-checked={accessibilityState?.checked ?? accessibilityState?.selected}
      aria-label={accessibilityLabel}
      onClick={onPress}
      role={accessibilityRole}
    >
      {children}
    </button>
  ),
  StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn(), scheduleOnUI: vi.fn() }));
vi.mock("@expo/ui/jetpack-compose", async () => {
  const { compose } = await import("../../test-support/jetpack-compose-mock.js");
  return {
    ...compose,
    LinearProgressIndicator: () => null,
    // The shared mock's switch has no name; here each one is found by the model it shows.
    Switch: (props: {
      modifiers?: readonly { label?: string }[];
      onCheckedChange?: (value: boolean) => void;
      value: boolean;
    }) => (
      <button
        aria-checked={props.value}
        aria-label={props.modifiers?.find(({ label }) => label !== undefined)?.label}
        onClick={() => props.onCheckedChange?.(!props.value)}
        role="switch"
      />
    ),
  };
});
vi.mock(
  "@expo/ui/jetpack-compose/modifiers",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
);
vi.mock("@expo/ui/swift-ui", () => {
  interface SwiftProps {
    readonly children?: ReactNode;
    readonly isExpanded?: boolean;
    readonly isOn?: boolean;
    readonly label?: string;
    readonly modifiers?: readonly { readonly label?: string }[];
    readonly onIsExpandedChange?: (expanded: boolean) => void;
    readonly onIsOnChange?: (on: boolean) => void;
    readonly onPress?: () => void;
  }
  const name = (props: SwiftProps) =>
    props.modifiers?.find(({ label }) => label !== undefined)?.label;
  const view = ({ children }: SwiftProps) => <div>{children}</div>;
  return {
    Button: (props: SwiftProps) => (
      <button aria-label={name(props)} onClick={props.onPress}>
        {props.label}
        {props.children}
      </button>
    ),
    Circle: () => null,
    DisclosureGroup: (props: SwiftProps) => (
      <div>
        <button onClick={() => props.onIsExpandedChange?.(props.isExpanded !== true)}>
          {props.label}
        </button>
        {props.children}
      </div>
    ),
    HStack: view,
    Image: () => null,
    Menu: view,
    Picker: view,
    ProgressView: () => null,
    RNHostView: view,
    Section: view,
    Spacer: () => null,
    Text: ({ children }: SwiftProps) => <span>{children}</span>,
    Toggle: (props: SwiftProps) => (
      <button
        aria-checked={props.isOn}
        aria-label={name(props)}
        onClick={() => props.onIsOnChange?.(props.isOn !== true)}
        role="switch"
      >
        {props.label}
        {props.children}
      </button>
    ),
    VStack: view,
  };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const none = () => ({});
  return {
    accessibilityAddTraits: none,
    accessibilityHidden: none,
    accessibilityHint: none,
    accessibilityLabel: (label: string) => ({ label }),
    accessibilityValue: none,
    background: none,
    buttonStyle: none,
    contentShape: none,
    controlSize: none,
    disabled: none,
    font: none,
    foregroundStyle: none,
    frame: none,
    labelStyle: none,
    pickerStyle: none,
    progressViewStyle: none,
    shapes: { circle: none, rectangle: none, roundedRectangle: none },
    tag: none,
    textSelection: none,
    tint: none,
  };
});
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("../ui/primitives.js", () => {
  const button = ({
    accessibilityLabel,
    disabled,
    label,
    onPress,
  }: {
    accessibilityLabel?: string;
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  );
  return {
    AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Field: (props: {
      label: string;
      input: { onBlur?: () => void; onChangeText: (value: string) => void; value: string };
    }) => (
      <input
        aria-label={props.label}
        onBlur={() => props.input.onBlur?.()}
        onChange={(event) => props.input.onChangeText(event.currentTarget.value)}
        value={props.input.value}
      />
    ),
    Notice: ({ detail }: { detail: string }) => <p>{detail}</p>,
    PrimaryButton: button,
    RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    SecondaryButton: button,
    SectionLabel: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Toggle: (props: {
      accessibilityLabel: string;
      onChange: (value: boolean) => void;
      value: boolean;
    }) => (
      <button
        aria-checked={props.value}
        aria-label={props.accessibilityLabel}
        onClick={() => props.onChange(!props.value)}
        role="switch"
      />
    ),
    monoFontFamily: "monospace",
  };
});
vi.mock("../ui/integration-icon.js", () => ({ IntegrationIcon: () => null }));
vi.mock("../ui/choice-menu.js", () => ({ ChoiceMenu: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
// The step's frame, which only a route sheet draws; this page draws the sign-in as a sheet.
vi.mock("@react-navigation/native", () => ({ useFocusEffect: () => undefined }));
vi.mock("../ui/screen.js", () => ({
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../ui/sheet-scroll.js", () => import("../../test-support/sheet-scroll-mock.js"));
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({
    children,
    footer,
    onClose,
    title,
  }: {
    children?: ReactNode;
    footer?: ReactNode;
    onClose: () => void;
    title: string;
  }) => (
    <section aria-label={title}>
      <button onClick={onClose}>Close</button>
      {children}
      {footer}
    </section>
  ),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient;
let form: AiSettingsAccounts;
let backgroundNote: string;

function Page(props: { readonly host: HostClient }): ReactNode {
  const accounts = useAiAccounts(props.host);
  form = accounts.form;
  backgroundNote = accounts.backgroundNote;
  return accounts.sheet;
}

beforeEach(async () => {
  vi.useFakeTimers();
  client = new MockHostClient({ latencyMs: 0, now: () => new Date(Date.now()) });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Page host={client} />));
});
it("keeps sign-in on personal Linux even when a connected laptop sorts first, until a deliberate switch", async () => {
  const { environments } = client.getSnapshot();
  const main = environments.find(({ kind }) => kind === "main")!;
  const laptop = environments.find(({ kind }) => kind === "local")!;
  main.managedWorkspace = true;
  environments.splice(0, environments.length, laptop, main);
  await act(async () => client.setEnvironmentConnected(main.id, false));
  expect(form.locationId).toBe(main.id);
  expect(form.line?.text).toContain("Cloud Computer is offline");
  await act(async () => form.onChooseLocation(laptop.id));
  await act(async () => client.setEnvironmentConnected(main.id, true));
  expect(form.locationId).toBe(laptop.id);
  expect(form.line?.text).toBeUndefined();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  client.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function signedOutAccount(driverKind: string, name: string) {
  const account = client.getSnapshot().harnesses.find((item) => item.driverKind === driverKind)!;
  const created = await act(async () =>
    client.dispatch({
      driverKind,
      environmentId: account.environmentId,
      idempotencyKey: `create-${name}`,
      name,
      sourceId: account.sourceId,
      stateKind: "isolated",
      type: "harness.create",
    }),
  );
  if (created.type !== "harness.create") throw new Error("Create command mismatch.");
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const row = form.groups
    .find((group) => group.driverKind === driverKind)
    ?.rows.find((candidate) => candidate.id === created.harness.id);
  expect(row, `${name} never reached the page`).toBeDefined();
  return row!;
}

const press = async (label: string) => {
  const target = [...document.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
};

const type = async (label: string, value: string) => {
  const field = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  expect(field, label).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const leave = async (label: string) =>
  act(async () =>
    document
      .querySelector(`input[aria-label="${label}"]`)!
      .dispatchEvent(new FocusEvent("focusout", { bubbles: true })),
  );

const tap = async (name: string) => {
  const target = document.querySelector<HTMLElement>(`button[aria-label="${name}"]`)!;
  expect(target, name).not.toBeNull();
  await act(async () => target.click());
};

describe("what an account's row can do on a phone", () => {
  const codex = () => client.getSnapshot().harnesses.find((item) => item.driverKind === "codex")!;
  const row = (id: string = codex().id) =>
    form.groups.flatMap((group) => group.rows).find((candidate) => candidate.id === id)!;
  const menu = (id: string) => row().menu.find((action) => action.id === id)!;

  it("names and colors an account in one sheet, sending a color only when it changed", async () => {
    const dispatch = vi.spyOn(client, "dispatch");
    const { environmentId, id } = codex();
    expect(menu("rename").label).toBe("Name and color");

    await act(async () => form.onAction(id, menu("rename")));
    const save = () =>
      [...document.querySelectorAll("button")].find((each) => each.textContent === "Save")!;
    expect(save().disabled).toBe(true);
    await type("Name", "Work");
    await act(async () => save().click());
    expect(dispatch).toHaveBeenLastCalledWith({
      environmentId,
      harnessInstanceId: id,
      idempotencyKey: expect.any(String),
      name: "Work",
      type: "harness.rename",
    });
    expect(document.querySelector("section")).toBeNull();

    await act(async () => form.onAction(id, menu("rename")));
    expect(document.querySelectorAll('button[role="radio"]')).toHaveLength(8);
    await tap("Blue");
    await act(async () => save().click());
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ accentColor: "blue", name: "Work", type: "harness.rename" }),
    );
  });

  it("adds a model the engine does not list, and shows it among the account's models", async () => {
    const { id } = codex();
    await act(async () => form.onAction(id, menu("extra-models")));
    const save = () =>
      [...document.querySelectorAll("button")].find((each) => each.textContent === "Save")!;
    expect(save().disabled).toBe(true);
    await type("Other model IDs", "gpt-9-sol, gpt-9-luna gpt-9-sol");
    await act(async () => save().click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(codex().extraModelIds).toEqual(["gpt-9-sol", "gpt-9-luna"]);
    expect(document.querySelector("section")).toBeNull();
    await act(async () => row().models!.onToggle());
    await act(async () => row().models!.more?.onPress());
    expect(row().models!.rows.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["gpt-9-sol", "gpt-9-luna"]),
    );
  });

  it("lists an engine's MCP servers from its account's menu, with one control for each", async () => {
    const dispatch = vi.spyOn(client, "dispatch");
    const { id } = codex();
    const named = (label: string) =>
      document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    const settle = (ms = 0) => act(async () => vi.advanceTimersByTimeAsync(ms));

    await act(async () => form.onAction(id, menu("mcp-servers")));
    await settle();
    const list = document.querySelector('section[aria-label="MCP servers"]')!;
    expect(list.querySelectorAll('button:not(:first-child), [role="switch"]')).toHaveLength(2);
    expect(list.textContent).toContain("Always on");
    await act(async () => named("Use docs")!.click());
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false, mcpServer: "docs", type: "harness.mcpServer.set" }),
    );
    expect(named("Use docs")!.getAttribute("aria-checked")).toBe("false");

    // Nothing is presented over a sheet: the sign-in takes its place, and gives it back.
    await act(async () => named("Sign in to github")!.click());
    await settle();
    expect(document.querySelector('section[aria-label="MCP servers"]')).toBeNull();
    expect(document.querySelector('section[aria-label="Sign in to github"]')).not.toBeNull();
    await settle(6_000);
    expect(named("Use github")!.getAttribute("aria-checked")).toBe("true");
    expect(named("Use docs")!.getAttribute("aria-checked")).toBe("false");
  });

  it("offers no MCP servers for an engine that reports none", () => {
    const others = form.groups.filter(
      ({ driverKind }) => !["claude", "codex"].includes(driverKind),
    );
    expect(others.flatMap(({ rows }) => rows).length).toBeGreaterThan(0);
    for (const { menu: actions } of others.flatMap(({ rows }) => rows))
      expect(actions.map((action) => action.id)).not.toContain("mcp-servers");
  });

  it("signs a working account in again, first in its menu", async () => {
    expect(row().primary).toBeNull();
    expect(row().menu[0]).toEqual({ id: "sign-in", label: "Sign in again" });
    await act(async () => form.onAction(codex().id, row().menu[0]!));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(document.querySelector('[aria-label="Sign in to Codex"]')).not.toBeNull();
  });

  it("turns an account off and on again", async () => {
    const dispatch = vi.spyOn(client, "dispatch");
    const { id } = codex();
    await act(async () => form.onAction(id, menu("toggle-enabled")));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: false,
        harnessInstanceId: id,
        type: "harness.enabled.set",
      }),
    );
    expect(codex().enabled).toBe(false);
  });

  it("signs an account out only after the person confirms", async () => {
    const dispatch = vi.spyOn(client, "dispatch");
    const { id } = codex();
    await act(async () => form.onAction(id, menu("sign-out")));
    expect(dispatch).not.toHaveBeenCalled();
    const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2];
    await act(async () => buttons?.find((button) => button.style === "destructive")?.onPress?.());
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        connectionSlot: expect.any(String),
        harnessInstanceId: id,
        type: "harness.authentication.logout",
      }),
    );
  });

  it("says whether the computer is there, and looks at every account on it again when asked", async () => {
    const { rpc } = client;
    const refresh = vi.fn(rpc["harness.catalog.refresh"]);
    Object.defineProperty(client, "rpc", {
      value: new Proxy(rpc, {
        get: (target, key) =>
          key === "harness.catalog.refresh" ? refresh : Reflect.get(target, key),
      }),
    });
    const { environmentId } = codex();
    expect(form.computer).toMatchObject({ refreshable: true, refreshing: false });
    expect(form.computer?.status).toMatch(/^Awake/u);
    await act(async () => form.computer?.onRefreshAll());
    expect(refresh).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentId, force: true }),
    );
    expect(refresh.mock.calls[0]![0]).not.toHaveProperty("harnessInstanceId");
    await act(async () => client.setEnvironmentConnected(environmentId, false));
    expect(form.computer).toMatchObject({ refreshable: false });
    expect(form.computer?.status).toMatch(/^Asleep/u);
  });

  it("reads a plan's limits as what is left of them, and when each starts over", () => {
    const now = new Date(2026, 0, 5, 9, 0).getTime();
    const connection = (windows: readonly object[]) =>
      ({
        connectionSlot: "primary",
        label: "ChatGPT",
        status: "connected",
        usage: { capturedAt: new Date(now).toISOString(), windows },
      }) as unknown as Parameters<typeof accountUsage>[0];
    const usage = accountUsage(
      connection([
        {
          label: "5 hours",
          resetsAt: new Date(2026, 0, 5, 13, 30).toISOString(),
          usedPercent: 64,
        },
        { label: "Week", resetsAt: null, usedPercent: 100 },
      ]),
      now,
    );
    expect(usage).toMatchObject([
      { label: "5 hours", left: 0.36, low: false },
      { detail: "Limit reached", label: "Week", left: 0, low: true },
    ]);
    expect(usage[0]!.detail).toMatch(/^36% left · resets 1:30/u);
    expect(accountUsage(null, now)).toEqual([]);
  });
});

it("says an account comes from the company, leaves nothing to edit, and gives the Home's reason", async () => {
  const isDefault = () =>
    form.groups.flatMap((group) => group.rows).filter((row) => row.isDefault && row.line);
  expect(form).toMatchObject({ addRefused: null, addComputerRefused: null });
  expect(isDefault()).not.toEqual([]);
  await act(async () => client.mockCompany("limited"));
  expect(form.addComputerRefused).toBe("Not allowed by Acme.");
  expect(isDefault().filter(({ line }) => line === "Not allowed by Acme.")).toEqual([]);
  // No account can be added: said once, and no engine that only waits for one is listed.
  expect(form.addRefused).toBe("Not allowed by Acme.");
  expect(form.groups.some(({ addable, rows }) => addable || rows.length === 0)).toBe(false);
  expect(form.installable).toEqual([]);
  const rows = form.groups.flatMap((group) => group.rows);
  const given = rows.find(({ line }) => line?.startsWith("From Acme"))!;
  expect(given.menu.map(({ id }) => id)).toEqual(
    expect.not.arrayContaining(["rename", "extra-models", "sign-in", "sign-out", "remove"]),
  );
  // The person's own, which the company rules out: the reason is no fault to fix, and only what
  // the Home still does with it is offered.
  const own = rows.filter(({ line }) => line === "Not allowed by Acme.");
  expect(own.length).toBeGreaterThan(0);
  for (const { attention, menu, primary } of own) {
    expect({ attention, primary }).toEqual({ attention: null, primary: null });
    expect(menu.map(({ id }) => id)).toEqual(expect.arrayContaining(["rename", "remove"]));
    expect(menu.filter(({ id }) => !["sign-out", "rename", "remove"].includes(id))).toEqual([]);
  }
});

describe("choosing who a new account talks to", () => {
  const source = (
    sourceId: string,
    label: string,
    kind: HarnessSourceDescriptor["kind"],
    fields: HarnessSourceDescriptor["fields"] = [],
  ): HarnessSourceDescriptor => ({
    fields,
    kind,
    label,
    quota: "none",
    sourceId,
    stateKinds: ["isolated"],
  });
  const sources = [
    source("anthropic", "Anthropic", "first-party"),
    source("bedrock", "Amazon Bedrock", "cloud-identity", [
      { id: "region", kind: "text", label: "AWS region" },
    ]),
    source("azure", "Azure AI Foundry", "cloud-identity", [
      { id: "baseUrl", kind: "url", label: "Endpoint" },
    ]),
    source("vertex", "Google Vertex AI", "cloud-identity"),
    source("openrouter", "OpenRouter", "gateway"),
    source("vercel", "Vercel AI Gateway", "gateway"),
    source("groq", "Groq", "gateway"),
    source("mistral", "Mistral", "gateway"),
    source("acp-registry", "ACP Registry", "compatible-endpoint", [
      { id: "agent", kind: "text", label: "Agent" },
    ]),
    source("claude-gateway", "Claude gateway", "compatible-endpoint", [
      { id: "baseUrl", kind: "url", label: "Base URL" },
    ]),
    {
      ...source("local-server", "Local models", "compatible-endpoint", [
        { id: "baseUrl", kind: "url", label: "Base URL" },
      ]),
      modelSettings: true,
    },
  ] as readonly HarnessSourceDescriptor[];
  let chosen: ReturnType<typeof useAddAccountForm>;
  function Fields(): ReactNode {
    chosen = useAddAccountForm(sources);
    return <AddAccountFields form={chosen} whereLabel="Studio Mac" />;
  }
  const headings = () => [...document.querySelectorAll("h2")].map((each) => each.textContent);
  const offered = () =>
    [...document.querySelectorAll('button[role="radio"]:not([aria-label])')].map(
      (each) => each.textContent,
    );
  beforeEach(async () => act(async () => root!.render(<Fields />)));

  it("groups the sources by kind, enterprise clouds together, with every source once", () => {
    const groups = groupSourcesByCategory(sources);
    expect(headings()).toEqual([
      "Who should this account talk to?",
      ...groups.map(({ label }) => label),
    ]);
    expect(offered()).toEqual(groups.flatMap((group) => group.sources.map(({ label }) => label)));
    expect(
      groups.find(({ kind }) => kind === "cloud-identity")?.sources.map(({ label }) => label),
    ).toEqual(["Amazon Bedrock", "Azure AI Foundry", "Google Vertex AI"]);
  });

  it("finds a source by name, and keeps the chosen one in view", async () => {
    await type("Search", "bedr");
    expect(offered().toSorted()).toEqual(["Amazon Bedrock", "Anthropic"]);
    await press("Amazon Bedrock");
    expect(document.querySelector('[aria-label="AWS region"]')).not.toBeNull();
    await type("Search", "openr");
    expect(offered().toSorted()).toEqual(["Amazon Bedrock", "OpenRouter"]);
  });

  it("finds an agent of the ACP Registry by its name and fills in its id", async () => {
    await press("ACP Registry");
    const agent = acpAgents[0]!;
    await type("Agent", agent.name);
    await press(agent.name);
    expect(chosen.values.agent).toBe(agent.id);
  });

  it.each([
    ["Azure AI Foundry", "Endpoint", "https://lab.services.ai.azure.com/"],
    ["Claude gateway", "Address", "https://gateway.example.com"],
  ])("keeps the address typed for %s as it is", async (label, field, address) => {
    await press(label);
    await type(field, address);
    await leave(field);
    const kept = address.replace(/\/$/u, "");
    expect(chosen.values.baseUrl).toBe(kept);
    expect(addAccountChoice(chosen.source!, chosen.values).fields.baseUrl).toBe(kept);
  });

  it("completes a local model server's address with the path it serves", async () => {
    await press("Local models");
    await type("Address", "192.168.1.20:11434");
    await leave("Address");
    expect(chosen.values.baseUrl).toBe("http://192.168.1.20:11434/v1");
  });

  it("takes a color off with a second tap", async () => {
    await tap("Blue");
    expect(chosen.accent).toBe("blue");
    await tap("Blue");
    expect(chosen.accent).toBeNull();
  });
});

describe("accounts on the AI settings page", () => {
  it("signs a signed-out account in from its row and says who it is", async () => {
    const row = await signedOutAccount("codex", "Codex signed out");
    expect(row.primary?.label).toBe("Sign in");
    expect(row.line).toBeNull();

    await act(async () => form.onAction(row.id, row.primary!));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(document.querySelector('[aria-label="Sign in to Codex"]')).not.toBeNull();
    expect(document.body.textContent).toContain("DEMO-1234");

    await act(async () => vi.advanceTimersByTimeAsync(9_500));
    await vi.waitFor(
      () =>
        expect(form.confirmation, "the finished sign-in was never confirmed").toBe(
          "Signed in as side@opensteer.test",
        ),
      { timeout: 1_000 },
    );
    expect(document.querySelector("section")).toBeNull();
  });

  it("checks again for an account that signs in on its computer", async () => {
    const cursor = client.getSnapshot().harnesses.find((item) => item.driverKind === "cursor")!;
    await act(async () =>
      client.dispatch({
        environmentId: cursor.environmentId,
        harnessInstanceId: cursor.id,
        idempotencyKey: "cursor-signed-out",
        type: "harness.authentication.logout",
      }),
    );
    const row = form.groups
      .find((group) => group.driverKind === "cursor")
      ?.rows.find((candidate) => candidate.id === cursor.id);
    expect(row?.primary?.label).toBe("Try again");
    expect(row?.line).toBe("Sign in required");
    const { rpc } = client;
    const refresh = vi.fn(rpc["harness.catalog.refresh"]);
    Object.defineProperty(client, "rpc", {
      value: new Proxy(rpc, {
        get: (target, key) =>
          key === "harness.catalog.refresh" ? refresh : Reflect.get(target, key),
      }),
    });

    await act(async () => form.onAction(cursor.id, row!.primary!));

    expect(refresh).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ harnessInstanceId: cursor.id }),
    );
    expect(document.querySelector("section")).toBeNull();
  });

  it("removes an account only after the person confirms", async () => {
    const row = await signedOutAccount("codex", "Codex to remove");
    const remove = row.menu.find((action) => action.id === "remove")!;

    await act(async () => form.onAction(row.id, remove));
    expect(client.getSnapshot().harnesses.some((item) => item.id === row.id)).toBe(true);

    const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2];
    await act(async () => buttons?.find((button) => button.text === "Remove")?.onPress?.());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(client.getSnapshot().harnesses.some((item) => item.id === row.id)).toBe(false);
  });

  it("starts with the service's own sign-in, and leaves nothing behind for another provider or a closed sheet", async () => {
    const before = client.getSnapshot().harnesses.length;
    await act(async () => form.onAdd("claude"));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(client.getSnapshot().harnesses).toHaveLength(before + 1);

    await press("Another provider");
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(document.body.textContent).toContain("Who should this account talk to?");
    expect(client.getSnapshot().harnesses).toHaveLength(before);

    const dispatch = vi.spyOn(client, "dispatch");
    await tap("Green");
    await press("Continue");
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ accentColor: "green", type: "harness.create" }),
    );
    expect(client.getSnapshot().harnesses).toHaveLength(before + 1);

    await press("Close");
    await act(async () => vi.advanceTimersByTimeAsync(0));

    expect(document.querySelector("section")).toBeNull();
    expect(client.getSnapshot().harnesses).toHaveLength(before);
  });
});

describe.each([
  ["iOS", () => import("./settings-ai-form.ios.js")],
  ["Android", () => import("./settings-ai-form.android.js")],
] as const)("an account's models on the AI settings page on %s", (platform, load) => {
  const codex = () => client.getSnapshot().harnesses.find((item) => item.driverKind === "codex")!;
  const models = () => {
    const catalog = client
      .getSnapshot()
      .environments.flatMap(({ harnessCatalogs }) => harnessCatalogs)
      .find(({ harnessInstanceId }) => harnessInstanceId === codex().id)!;
    return catalog.status === "ready" ? catalog.models : [];
  };
  const entry = (index: number) => {
    const { modelId, providerId } = models()[index]!;
    return { driverKind: "codex" as HarnessId, modelId, providerId };
  };
  const switchFor = (name: string) =>
    document.querySelector<HTMLElement>(`[role="switch"][aria-label="Show ${name}"]`);
  const star = (name: string) =>
    platform === "iOS" ? `Favorite ${name}` : `Add ${name} to favorites`;
  const fold = () => form.groups.flatMap(({ rows }) => rows).find(({ id }) => id === codex().id)!;
  const openModels = async () => act(async () => fold().models!.onToggle());

  async function show() {
    const { AiSettingsForm } = await load();
    function FormPage(): ReactNode {
      form = useAiAccounts(client).form;
      return (
        <AiSettingsForm aiAccounts={form} backgroundModels={null} modelAccess={null} page="ai" />
      );
    }
    await act(async () => root!.render(<FormPage />));
  }

  it("brings back a model hidden on another device, and stars one", async () => {
    await client.rememberExecution({ hiddenModel: { entry: entry(1), hidden: true } });
    await show();
    const [first, second] = models();
    // Folded, it draws no model; it only says one is hidden.
    expect(document.body.textContent).toContain("Models · 1 hidden");
    expect(switchFor(second!.displayName)).toBeNull();

    await openModels();
    expect(switchFor(second!.displayName)?.getAttribute("aria-checked")).toBe("false");
    await tap(`Show ${second!.displayName}`);
    expect(client.getSnapshot().executionPreferences.hiddenModels).toEqual([]);
    expect(switchFor(second!.displayName)?.getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).toContain(`Models · ${String(models().length)} visible`);

    await tap(star(first!.displayName));
    expect(client.getSnapshot().executionPreferences.favorites).toEqual([entry(0)]);

    await tap(`Show ${second!.displayName}`);
    expect(client.getSnapshot().executionPreferences.hiddenModels).toEqual([entry(1)]);
  });

  it("holds a change while it is on its way, and takes it back with a reason when it fails", async () => {
    await show();
    await openModels();
    const { displayName } = models()[1]!;
    const gate = Promise.withResolvers<never>();
    vi.spyOn(client, "rememberExecution").mockImplementationOnce(() => gate.promise);
    await tap(`Show ${displayName}`);
    expect(switchFor(displayName)?.getAttribute("aria-checked")).toBe("false");
    await act(async () => gate.reject(new Error("refused")));
    expect(switchFor(displayName)?.getAttribute("aria-checked")).toBe("true");
    expect(form.line).toMatchObject({ tone: "danger" });
  });
});

it("lists a long catalog ten at a time until the rest is asked for", async () => {
  const codex = client.getSnapshot().harnesses.find((item) => item.driverKind === "codex")!;
  const catalog = client
    .getSnapshot()
    .environments.flatMap(({ harnessCatalogs }) => harnessCatalogs)
    .find(({ harnessInstanceId }) => harnessInstanceId === codex.id)!;
  if (catalog.status !== "ready") throw new Error("Codex is not ready.");
  const [model] = catalog.models;
  Object.assign(catalog, {
    models: Array.from({ length: 24 }, (_, index) => ({
      ...model!,
      displayName: `Model ${String(index)}`,
      modelId: `model-${String(index)}`,
    })),
  });
  const models = () =>
    form.groups.flatMap(({ rows }) => rows).find(({ id }) => id === codex.id)!.models!;
  await act(async () => models().onToggle());
  expect(models().rows).toHaveLength(10);
  expect(models().more?.label).toBe("Show all 24");
  await act(async () => models().more!.onPress());
  expect(models().rows).toHaveLength(24);
  expect(models().more).toBeNull();
});

describe("an engine's version and updates on a phone", () => {
  /**
   * The page again, on a Host whose snapshots report Codex's installation
   * through `patch`, so what the mock Host changes still shows through it.
   */
  async function setCodexInstallation(
    patch: (installation: Record<string, unknown>) => Record<string, unknown>,
    snapshotPatch: Partial<HostSnapshot> = {},
  ) {
    let source: HostSnapshot | null = null;
    let patched: HostSnapshot | null = null;
    const read = (): HostSnapshot => {
      const current = client.getSnapshot();
      if (current === source && patched) return patched;
      source = current;
      patched = {
        ...current,
        ...snapshotPatch,
        environments: current.environments.map((environment, index) =>
          index !== 0
            ? environment
            : {
                ...environment,
                harnessDrivers: environment.harnessDrivers.map((driver) =>
                  driver.driverKind === "codex" && "installation" in driver && driver.installation
                    ? { ...driver, installation: patch(driver.installation) as never }
                    : driver,
                ),
              },
        ),
      };
      return patched;
    };
    const host = new Proxy(client, {
      get(target, property) {
        if (property === "getSnapshot") return read;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as HostClient;
    await act(async () => root!.render(<Page host={host} key="patched" />));
  }
  const codex = () => form.groups.find((group) => group.driverKind === "codex")!;
  const mainEnvironment = () =>
    client.getSnapshot().environments.find((environment) => environment.kind === "main")!;
  const coveredEngines = (environmentId: string) =>
    client
      .getSnapshot()
      .environments.find((environment) => environment.id === environmentId)!
      .harnessDrivers.flatMap((driver) =>
        driver.installation?.automaticUpdates === undefined
          ? []
          : [[driver.driverKind, driver.installation.automaticUpdates] as const],
      );

  it("labels a bundled engine without offering a step", () => {
    expect(form.groups.find((group) => group.driverKind === "pi")?.status).toMatchObject({
      action: null,
      detail: "Included with Opensteer",
      manual: null,
      title: expect.stringMatching(/^Version \d+\.\d+\.\d+$/),
      tone: "ok",
    });
  });

  it("shows the version with its accounts and updates it when asked", async () => {
    expect(codex().status).toMatchObject({
      action: { accessibilityLabel: "Update Codex to 0.166.0", kind: "update", label: "Update" },
      busy: false,
      detail: "0.166.0 available",
      title: "Version 0.163.0",
      tone: "accent",
    });
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => form.onEngineAction("codex", "update"));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      driverKind: "codex",
      environmentId: mainEnvironment().id,
      idempotencyKey: expect.any(String),
      type: "harness.update",
    });
    expect(codex().status).toMatchObject({ action: null, busy: false, tone: "ok" });
    expect(codex().status.title).toBe("Version 0.166.0");
  });

  it("refuses a step the engine doesn't offer", async () => {
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => form.onEngineAction("codex", "install"));
    await act(async () => form.onEngineAction("claude", "update"));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("lists engines this computer could install apart from the installed ones", () => {
    expect(form.groups.map((group) => group.driverKind)).not.toContain("kiro");
    const kiro = form.installable.find((engine) => engine.driverKind === "kiro");
    expect(kiro?.status).toMatchObject({ title: "Kiro", tone: "quiet" });
    expect(kiro?.status.detail ?? "").not.toContain("Not installed");
  });

  it("opens an engine's install guide", async () => {
    await act(async () => form.onOpenGuide("https://kiro.dev/docs/cli"));
    expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith("https://kiro.dev/docs/cli");
  });

  it("turns automatic updates on and off for the whole computer with one switch", async () => {
    const environmentId = mainEnvironment().id;
    expect(form.automaticUpdates).toEqual({
      changeable: true,
      description: expect.stringContaining("Opensteer waits a day, then updates it"),
      enabled: false,
      title: "Update engines automatically",
    });
    // No engine carries a switch of its own.
    expect(form.groups.every((group) => !("automatic" in group.status))).toBe(true);
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => form.onAutomaticUpdates(true));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      enabled: true,
      environmentId,
      idempotencyKey: expect.any(String),
      type: "harness.automaticUpdates.set",
    });
    expect(form.automaticUpdates?.enabled).toBe(true);
    // Every engine the computer keeps current says so.
    expect(coveredEngines(environmentId).length).toBeGreaterThan(1);
    expect(coveredEngines(environmentId).every(([, enabled]) => enabled)).toBe(true);
    await act(async () => form.onAutomaticUpdates(false));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      enabled: false,
      type: "harness.automaticUpdates.set",
    });
    expect(form.automaticUpdates?.enabled).toBe(false);
    expect(coveredEngines(environmentId).every(([, enabled]) => !enabled)).toBe(true);
  });

  it("keeps a pending switch on the computer that requested it", async () => {
    const [first, second] = client.getSnapshot().environments;
    Object.assign(second!, {
      can: { ...second!.can, automaticEngineUpdates: true },
      connected: true,
      harnessDrivers: first!.harnessDrivers,
    });
    const gate = Promise.withResolvers<void>();
    const dispatch = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementationOnce(async (command) => {
      await gate.promise;
      return dispatch(command);
    });
    try {
      await act(async () => form.onChooseLocation(first!.id));
      await act(async () => form.onAutomaticUpdates(true));
      expect(form.automaticUpdates?.enabled).toBe(true);
      expect(form.busyId).toBe("automatic-updates");
      await act(async () => form.onChooseLocation(second!.id));
      expect(form.automaticUpdates?.enabled).toBe(false);
      await act(async () => form.onChooseLocation(first!.id));
      expect(form.automaticUpdates?.enabled).toBe(true);
    } finally {
      await act(async () => gate.resolve());
    }
  });

  it("shows no switch where the computer or its Home predates the one preference", async () => {
    const [, second] = client.getSnapshot().environments;
    expect(second!.can.automaticEngineUpdates).toBeUndefined();
    await act(async () => form.onChooseLocation(second!.id));
    expect(form.automaticUpdates).toBeNull();
  });

  it("sends nothing where updates aren't allowed", async () => {
    const dispatch = vi.spyOn(client, "dispatch");
    await setCodexInstallation((installation) => installation, { harnessUpdateAvailable: false });
    expect(codex().status.action).toBeNull();
    await act(async () => form.onEngineAction("codex", "update"));
    await act(async () => client.setEnvironmentConnected(mainEnvironment().id, false));
    expect(form.automaticUpdates).toMatchObject({ changeable: false });
    await act(async () => form.onAutomaticUpdates(true));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps a failed update's detail, Try again, and the command to run by hand", async () => {
    await setCodexInstallation((installation) => ({
      ...installation,
      detail: "The CLI still reports 0.163.0.",
      manualCommand: "npm i -g @openai/codex@latest",
      update: "failed",
    }));
    expect(codex().status).toEqual({
      action: {
        accessibilityLabel: "Try updating Codex again",
        kind: "update",
        label: "Try again",
      },
      busy: false,
      detail: "Update failed\nThe CLI still reports 0.163.0.",
      manual: {
        command: "npm i -g @openai/codex@latest",
        lead: "Run this in Terminal",
        title: "How to update",
        url: null,
      },
      modelHint: null,
      title: "Version 0.163.0",
      tone: "bad",
    });
  });

  it("shows clipboard failures and a successful retry beside the command", async () => {
    const manualCommand = "npm i -g @openai/codex@0.166.0";
    await setCodexInstallation((installation) => ({
      ...installation,
      manualCommand,
      update: "failed",
    }));
    vi.mocked(Clipboard.setStringAsync)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("blocked"));
    for (const lead of [
      "Couldn’t copy. Try again.",
      "Couldn’t copy. Try again.",
      "Command copied.",
    ]) {
      await act(async () => form.onCopyCommand(manualCommand));
      expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(manualCommand);
      expect(codex().status.manual).toMatchObject({ command: manualCommand, lead });
      expect(form.confirmation).toBeNull();
    }
  });

  it("opens on the main computer when another sorts first and hides computers with tasks off", async () => {
    const initial = client.getSnapshot();
    const main = initial.environments.find(({ kind }) => kind === "main")!;
    const locals = initial.environments.filter(({ kind }) => kind !== "main");
    const [firstLocal, secondLocal] = locals;
    const hiddenMachine = initial.machines.find((machine) => machine.id === secondLocal!.runnerId)!;
    await act(async () =>
      client.setAccess({
        kind: "files",
        deviceId: DeviceIdSchema.parse(hiddenMachine.id),
        rule: "allow",
        runTasks: false,
      }),
    );
    const { environments } = client.getSnapshot();
    environments.splice(0, environments.length, ...locals, main);
    await act(async () => root!.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root!.render(<Page host={client} />));
    expect(form.locationId).toBe(main.id);
    expect(form.locations.map(({ id }) => id)).toEqual([main.id, firstLocal!.id]);
    expect(form.locations[0]?.title).toBe("Mac mini (Main)");
    expect(backgroundNote).toBe("Runs on Mac mini (Main). Ask your agent to change these.");
  });
});
