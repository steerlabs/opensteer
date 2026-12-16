// @vitest-environment happy-dom
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import * as Clipboard from "expo-clipboard";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Alert } from "react-native";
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

function Page(props: { readonly host: HostClient }): ReactNode {
  const accounts = useAiAccounts(props.host);
  form = accounts.form;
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

  it("labels a bundled engine without offering a CLI change", () => {
    expect(form.groups.find((group) => group.driverKind === "pi")?.installation).toMatchObject({
      action: null,
      automatic: null,
      detail: "Included with Opensteer",
      title: expect.stringMatching(/^Version \d+\.\d+\.\d+$/),
    });
  });

  it("shows the version with its accounts and updates without naming the switch", async () => {
    expect(codex().installation).toMatchObject({
      action: { kind: "update", label: "Update" },
      automatic: null,
      detail: "0.166.0 available",
      title: "Version 0.163.0",
    });
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => form.onEngineAction("codex", "update"));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ driverKind: "codex", type: "harness.update" }),
    );
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("automaticUpdates");
    expect(codex().installation).toMatchObject({ action: null, detail: "Updated" });
  });

  it("keeps a pending switch on the computer that requested it", async () => {
    const [first, second] = client.getSnapshot().environments;
    second!.harnessDrivers = first!.harnessDrivers.map((driver) =>
      driver.driverKind === "codex" && "installation" in driver && driver.installation
        ? { ...driver, installation: { ...driver.installation, automaticUpdates: false } }
        : driver,
    );
    await setCodexInstallation((installation) => ({ ...installation, automaticUpdates: false }));
    const gate = Promise.withResolvers<void>();
    const dispatch = client.dispatch.bind(client);
    vi.spyOn(client, "dispatch").mockImplementationOnce(async (command) => {
      await gate.promise;
      return dispatch(command);
    });
    try {
      await act(async () => form.onAutomaticUpdates("codex", true));
      expect(codex().installation?.automatic?.enabled).toBe(true);
      await act(async () => form.onChooseLocation(second!.id));
      expect(codex().installation?.automatic?.enabled).toBe(false);
      await act(async () => form.onChooseLocation(first!.id));
      expect(codex().installation?.automatic?.enabled).toBe(true);
    } finally {
      await act(async () => gate.resolve());
    }
  });

  it("turns automatic updates on and off where the installation offers them", async () => {
    await setCodexInstallation((installation) => ({ automaticUpdates: false, ...installation }));
    expect(codex().installation?.automatic).toEqual({
      changeable: true,
      description:
        "Waits 24 hours, then updates this computer’s shared Codex CLI when Opensteer is idle.",
      enabled: false,
    });
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => form.onAutomaticUpdates("codex", true));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      automaticUpdates: true,
      driverKind: "codex",
      type: "harness.update",
    });
    expect(codex().installation?.automatic?.enabled).toBe(true);
    await act(async () => form.onAutomaticUpdates("codex", false));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(dispatch.mock.calls[1]![0]).toMatchObject({ automaticUpdates: false });
    expect(codex().installation?.automatic?.enabled).toBe(false);
  });

  it("sends nothing for a switch the installation doesn't offer or updates aren't allowed", async () => {
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => form.onAutomaticUpdates("codex", true));
    await setCodexInstallation((installation) => ({ automaticUpdates: false, ...installation }), {
      harnessUpdateAvailable: false,
    });
    expect(codex().installation).toMatchObject({
      action: null,
      automatic: { changeable: false, enabled: false },
    });
    await act(async () => form.onAutomaticUpdates("codex", true));
    await act(async () => form.onEngineAction("codex", "update"));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps a failed update's detail and the command to run by hand", async () => {
    await setCodexInstallation((installation) => ({
      ...installation,
      detail: "The CLI still reports 0.163.0.",
      manualCommand: "npm i -g @openai/codex@latest",
      update: "failed",
    }));
    expect(codex().installation).toMatchObject({
      action: { kind: "update", label: "Retry update" },
      detail: "Update failed\nThe CLI still reports 0.163.0.",
      manualCommand: {
        command: "npm i -g @openai/codex@latest",
        lead: "To update it yourself, run",
      },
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
      expect(codex().installation?.manualCommand).toEqual({ command: manualCommand, lead });
      expect(form.confirmation).toBeNull();
    }
  });
});
