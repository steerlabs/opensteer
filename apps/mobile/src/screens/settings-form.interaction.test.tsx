// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AiAccountsForm,
  AiEngineInstallation,
  SettingsFormProps,
} from "./settings-form.types.js";

/*
 * How the phone's Settings could misdirect or clutter:
 * - the current Deployment row doesn't open the list of Homes, or something else
 *   switches deployments;
 * - a sign-in page is missing while a Deployment is open, shows with none
 *   open, or opens the wrong page; Passwords doesn't say where they're kept;
 * - a build without an Account service shows notification rows that can do
 *   nothing.
 */

// Settings rows draw their glyphs as Material Symbols on Android.
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: () => void) => fn(),
}));
vi.mock("../theme.js", () => ({ color: new Proxy({}, { get: () => "#000000" }) }));
vi.mock(
  "@expo/ui/jetpack-compose",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).compose,
);
vi.mock(
  "@expo/ui/jetpack-compose/modifiers",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
);

const { SettingsForm } = await import("../../test-support/settings-form-fixture.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

describe("Settings on a phone", () => {
  it("keeps General separate from Account and agent access", async () => {
    await render({ page: "general" });
    expect(document.body.textContent).toContain("About");
    expect(document.body.textContent).toContain("Notifications");
    expect(document.body.textContent).not.toContain("Chrome");
  });
  it("shows the storage problem in General Settings", async () => {
    const storageError = "Saved views and pending messages are unavailable for this sign-in.";
    await render({ page: "general", storageError });
    expect(document.body.textContent).toContain(storageError);
  });
  it("keeps Sign-ins distinct from Plugins and accounts agents use", async () => {
    await render({ page: "sign-ins" });
    expect(document.body.textContent).toContain("Chrome");
    expect(document.body.textContent).toContain("Passwords");
    expect(document.body.textContent).not.toContain("Plugins");
    expect(document.body.textContent).not.toContain("About");
  });

  it("lists each sign-in page, says where Passwords are kept, and opens each", async () => {
    const signIns = { onBrowserProfiles: vi.fn(), onChrome: vi.fn() };
    const onPasswordsAction = vi.fn();
    await render({ onPasswordsAction, signIns });
    expect(document.body.textContent).toContain("For agents");
    const rows = [...document.querySelectorAll("button")].map((button) => button.textContent);
    expect(
      rows.slice(rows.indexOf("ChromeYour Chrome and the sites agents can sign in to")),
    ).toEqual([
      "ChromeYour Chrome and the sites agents can sign in to",
      "Browser profilesSeparate browsers with their own sign-ins",
      "PasswordsKept on each Mac",
    ]);
    await act(async () => rowTitled("Passwords")?.click());
    expect(onPasswordsAction).toHaveBeenCalledOnce();
    expect(signIns.onChrome).not.toHaveBeenCalled();
    await act(async () => rowTitled("Browser profiles")?.click());
    expect(signIns.onBrowserProfiles).toHaveBeenCalledOnce();
    await act(async () => rowTitled("Chrome")?.click());
    expect(signIns.onChrome).toHaveBeenCalledOnce();
  });

  it("shows no sign-ins while no Deployment is open", async () => {
    await render({ passwords: null, signIns: null });
    expect(document.body.textContent).not.toContain("For agents");
    expect(document.body.textContent).not.toContain("Passwords");
  });

  it("shows no notifications in a build without an Account service", async () => {
    await render({ notifications: null });
    expect(document.body.textContent).not.toContain("Notifications");
    expect(document.body.textContent).toContain("Version");
  });
});

describe("Settings → AI services on a phone", () => {
  function aiAccounts(
    installation: AiEngineInstallation | null,
    overrides: Partial<AiAccountsForm> = {},
  ): AiAccountsForm {
    return {
      busyId: null,
      confirmation: null,
      groups: [
        {
          addable: true,
          driverKind: "codex",
          empty: null,
          installation,
          name: "Codex",
          rows: [],
        },
      ],
      line: null,
      locationId: null,
      locations: [],
      onAction: vi.fn(),
      onAdd: vi.fn(),
      onAutomaticUpdates: vi.fn(),
      onChooseLocation: vi.fn(),
      onCopyCommand: vi.fn(),
      onEngineAction: vi.fn(),
      ...overrides,
    };
  }
  const updatable: AiEngineInstallation = {
    action: { kind: "update", label: "Update" },
    automatic: {
      changeable: true,
      description:
        "Waits 24 hours, then updates this computer’s shared Codex CLI when Opensteer is idle.",
      enabled: false,
    },
    busy: false,
    detail: "0.166.0 available",
    manualCommand: null,
    modelHint: "Update Codex to use the newest models.",
    title: "Version 0.163.0",
    tone: "warn",
  };

  it("keeps an engine's version and update with its accounts", async () => {
    const form = aiAccounts(updatable);
    await render({ aiAccounts: form, page: "ai" });
    const text = document.body.textContent ?? "";
    expect(text).toContain("Version 0.163.0");
    expect(text).toContain("0.166.0 available");
    // The hint is said once, inside the engine's own group.
    expect(text.split("Update Codex to use the newest models.")).toHaveLength(2);
    expect(text.indexOf("Version 0.163.0")).toBeLessThan(text.indexOf("Add account"));
    const update = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Update",
    );
    await act(async () => update?.click());
    expect(form.onEngineAction).toHaveBeenCalledWith("codex", "update");
  });

  it("turns automatic updates on from the switch that describes them", async () => {
    const form = aiAccounts(updatable);
    await render({ aiAccounts: form, page: "ai" });
    const toggle = rowTitled("Update automatically");
    expect(toggle?.textContent).toContain("shared Codex CLI when Opensteer is idle");
    await act(async () => toggle?.click());
    expect(form.onAutomaticUpdates).toHaveBeenCalledWith("codex", true);
  });

  it("keeps a failed update's detail beside Retry and a copyable command", async () => {
    const form = aiAccounts({
      ...updatable,
      action: { kind: "update", label: "Retry update" },
      automatic: null,
      detail: "Update failed\nThe CLI still reports 0.163.0.",
      manualCommand: {
        command: "npm i -g @openai/codex@latest",
        lead: "To update it yourself, run",
      },
      modelHint: null,
      tone: "bad",
    });
    await render({ aiAccounts: form, page: "ai" });
    expect(document.body.textContent).toContain("The CLI still reports 0.163.0.");
    expect(document.body.textContent).not.toContain("Update automatically");
    const copy = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Copy",
    );
    await act(async () => copy?.click());
    expect(form.onCopyCommand).toHaveBeenCalledWith("npm i -g @openai/codex@latest");
  });

  it("offers Install for an engine that isn't installed, and says why one has no account", async () => {
    const form = aiAccounts(
      {
        action: { kind: "install", label: "Install" },
        automatic: null,
        busy: false,
        detail: "",
        manualCommand: null,
        modelHint: null,
        title: "Not installed",
        tone: "quiet",
      },
      {
        groups: [
          {
            addable: false,
            driverKind: "claude",
            empty: null,
            installation: {
              action: { kind: "install", label: "Install" },
              automatic: null,
              busy: false,
              detail: "",
              manualCommand: null,
              modelHint: null,
              title: "Not installed",
              tone: "quiet",
            },
            name: "Claude Code",
            rows: [],
          },
          {
            addable: false,
            driverKind: "cursor",
            empty: "Cursor's CLI is not installed on this computer.",
            installation: null,
            name: "Cursor",
            rows: [],
          },
        ],
      },
    );
    await render({ aiAccounts: form, page: "ai" });
    expect(document.body.textContent).toContain("Cursor's CLI is not installed on this computer.");
    const install = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Install",
    );
    await act(async () => install?.click());
    expect(form.onEngineAction).toHaveBeenCalledWith("claude", "install");
  });
});

/** The row whose first line is `title`: Android rows are a title over a detail. */
function rowTitled(title: string): HTMLButtonElement | null {
  return (
    [...document.querySelectorAll("button")].find(
      (button) => button.querySelector("span")?.textContent === title,
    ) ?? null
  );
}

async function render(overrides: Partial<SettingsFormProps>): Promise<void> {
  const props: SettingsFormProps = {
    deployment: {
      mark: null,
      status: "Connected",
      title: "Mac mini",
    },
    notificationError: null,
    notifications: {
      action: null,
      detail: null,
      disabled: false,
      footer: "",
      preferences: null,
    },
    onNotificationAction: vi.fn(),
    onPasswordsAction: vi.fn(),
    onPreferenceChange: vi.fn(),
    passwords: {
      body: "Each Mac keeps its own saved logins and cards in its Opensteer app.",
      detail: "Kept on each Mac",
      facts: [],
      title: "Passwords",
    },
    signIns: { onBrowserProfiles: vi.fn(), onChrome: vi.fn() },
    desktopUpdate: null,
    storageError: null,
    version: "1.0.0",
    ...overrides,
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<SettingsForm {...props} />));
}
