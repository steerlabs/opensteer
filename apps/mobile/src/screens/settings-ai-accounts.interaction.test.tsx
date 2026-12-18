// @vitest-environment happy-dom
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import * as Clipboard from "expo-clipboard";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Alert, Linking } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAiAccounts } from "./settings-ai-accounts.js";
import type { AiAccountsForm } from "./settings-form.types.js";

vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (input: { default?: unknown }) => input.default },
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn(async () => undefined) },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
  StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("../ui/primitives.js", () => {
  const button = ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  );
  return {
    AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Field: ({ label }: { label: string }) => <label>{label}</label>,
    Notice: ({ detail }: { detail: string }) => <p>{detail}</p>,
    PrimaryButton: button,
    RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    SecondaryButton: button,
    SectionLabel: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    monoFontFamily: "monospace",
  };
});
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
let form: AiAccountsForm;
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
    expect(row?.primary?.label).toBe("Check again");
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

    await press("Use another provider");
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(document.body.textContent).toContain("Who should this account talk to?");
    expect(client.getSnapshot().harnesses).toHaveLength(before);

    await press("Continue");
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(client.getSnapshot().harnesses).toHaveLength(before + 1);

    await press("Close");
    await act(async () => vi.advanceTimersByTimeAsync(0));

    expect(document.querySelector("section")).toBeNull();
    expect(client.getSnapshot().harnesses).toHaveLength(before);
  });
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
      client.updateMachineAccess({
        deviceId: hiddenMachine.id,
        expectedRevision: hiddenMachine.access!.revision,
        policy: { ...hiddenMachine.access!.policy, agents: false },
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
