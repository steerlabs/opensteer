// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiAccountsForm, AiEngineStatus, SettingsFormProps } from "./settings-form.types.js";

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
    const storageError = "Offline tasks and pending messages are unavailable for this sign-in.";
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
    status: AiEngineStatus,
    overrides: Partial<AiAccountsForm> = {},
  ): AiAccountsForm {
    return {
      addRefused: null,
      automaticUpdates: null,
      busyId: null,
      confirmation: null,
      groups: [
        {
          addable: true,
          driverKind: "codex",
          empty: null,
          name: "Codex",
          rows: [],
          status,
        },
      ],
      installable: [],
      line: null,
      locationId: null,
      locations: [],
      onAction: vi.fn(),
      onAdd: vi.fn(),
      onAutomaticUpdates: vi.fn(),
      onChooseLocation: vi.fn(),
      onCopyCommand: vi.fn(),
      onEngineAction: vi.fn(),
      onOpenGuide: vi.fn(),
      ...overrides,
    };
  }
  const updatable: AiEngineStatus = {
    action: { accessibilityLabel: "Update Codex to 0.166.0", kind: "update", label: "Update" },
    busy: false,
    detail: "0.166.0 available",
    manual: null,
    modelHint: "Update Codex to use the newest models.",
    title: "Version 0.163.0",
    tone: "accent",
  };
  const notInstalled = (name: string): AiEngineStatus => ({
    action: { accessibilityLabel: `Install ${name}`, kind: "install", label: "Install" },
    busy: false,
    detail: null,
    manual: null,
    modelHint: null,
    title: name,
    tone: "quiet",
  });
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find(
      (candidate) =>
        candidate.getAttribute("aria-label") === name || candidate.textContent === name,
    );

  it("keeps an engine's version and update with its accounts", async () => {
    const form = aiAccounts(updatable);
    await render({ aiAccounts: form, page: "ai" });
    const text = document.body.textContent ?? "";
    expect(text).toContain("Version 0.163.0");
    expect(text).toContain("0.166.0 available");
    // The hint is said once, inside the engine's own group.
    expect(text.split("Update Codex to use the newest models.")).toHaveLength(2);
    expect(text.indexOf("Version 0.163.0")).toBeLessThan(text.indexOf("Add account"));
    // The step names the engine and version it acts on.
    await act(async () => button("Update Codex to 0.166.0")?.click());
    expect(form.onEngineAction).toHaveBeenCalledWith("codex", "update");
  });

  it("holds Add account while its engine updates", async () => {
    const form = aiAccounts({
      ...updatable,
      action: null,
      busy: true,
      detail: "Updating to 0.166.0…",
    });
    await render({ aiAccounts: form, page: "ai" });
    expect(document.body.textContent).toContain("Updating to 0.166.0…");
    // Still listed, but nothing to press until the update settles.
    expect(document.body.textContent).toContain("Add account");
    expect(
      [...document.querySelectorAll("button")].some((candidate) =>
        candidate.textContent?.includes("Add account"),
      ),
    ).toBe(false);
  });

  it("says why no account can be added, in place of every way to add one", async () => {
    const onSetUpAi = vi.fn();
    await render({ aiAccounts: aiAccounts(updatable), onSetUpAi, page: "ai" });
    expect(document.body.textContent).toContain("Add an AI");
    document.body.replaceChildren();
    await render({
      aiAccounts: aiAccounts(updatable, { addRefused: "Not allowed by Acme.", groups: [] }),
      onSetUpAi,
      page: "ai",
    });
    expect(document.body.textContent).toContain("Add accountNot allowed by Acme.");
    expect(document.body.textContent).not.toContain("Add an AI");
  });

  it("says why no computer can be added, and nothing there can be pressed", async () => {
    const onAddComputer = vi.fn();
    const locations = [{ id: "env_main", title: "Studio Mac" }];
    const form = { ...aiAccounts(updatable, { locations }), onAddComputer };
    await render({ aiAccounts: form, page: "ai" });
    await act(async () => button("Add a computer")!.click());
    expect(onAddComputer).toHaveBeenCalledOnce();
    document.body.replaceChildren();
    const refused = { ...form, addComputerRefused: "Not allowed by Acme." };
    await render({ aiAccounts: refused, page: "ai" });
    expect(document.body.textContent).toContain("Add a computerNot allowed by Acme.");
    const pressed = [...document.querySelectorAll("button")].map((entry) => entry.textContent);
    expect(pressed.join()).not.toContain("Add a computer");
  });

  it("adds an account from its engine's group", async () => {
    const form = aiAccounts(updatable);
    await render({ aiAccounts: form, page: "ai" });
    const add = [...document.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes("Add account"),
    );
    await act(async () => add!.click());
    expect(form.onAdd).toHaveBeenCalledExactlyOnceWith("codex");
  });

  it("turns automatic updates on from the one switch for the computer", async () => {
    const form = aiAccounts(updatable, {
      automaticUpdates: {
        changeable: true,
        description:
          "When a new version of Codex comes out, Opensteer waits a day, then updates it while no agent is working.",
        enabled: false,
        title: "Update engines automatically",
      },
    });
    await render({ aiAccounts: form, page: "ai" });
    const text = document.body.textContent ?? "";
    // After every engine, not inside one of them.
    expect(text.indexOf("Update engines automatically")).toBeGreaterThan(
      text.indexOf("Add account"),
    );
    const toggle = rowTitled("Update engines automatically");
    expect(toggle?.textContent).toContain("Opensteer waits a day");
    await act(async () => toggle?.click());
    expect(form.onAutomaticUpdates).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("shows no switch where the computer can't keep engines current", async () => {
    await render({ aiAccounts: aiAccounts(updatable), page: "ai" });
    expect(document.body.textContent).not.toContain("automatically");
  });

  it("keeps a failed update's detail beside Try again and a copyable command", async () => {
    const form = aiAccounts({
      ...updatable,
      action: {
        accessibilityLabel: "Try updating Codex again",
        kind: "update",
        label: "Try again",
      },
      detail: "Update failed\nThe CLI still reports 0.163.0.",
      manual: {
        command: "npm i -g @openai/codex@latest",
        lead: "Run this in Terminal",
        title: "How to update",
        url: null,
      },
      modelHint: null,
      tone: "bad",
    });
    await render({ aiAccounts: form, page: "ai" });
    expect(document.body.textContent).toContain("The CLI still reports 0.163.0.");
    expect(document.body.textContent).toContain("Run this in Terminal");
    await act(async () => button("Try updating Codex again")?.click());
    expect(form.onEngineAction).toHaveBeenCalledWith("codex", "update");
    await act(async () => button("Copy command")?.click());
    expect(form.onCopyCommand).toHaveBeenCalledWith("npm i -g @openai/codex@latest");
  });

  it("says which tool updates an engine when there's no command to copy", async () => {
    await render({
      aiAccounts: aiAccounts({
        ...updatable,
        action: null,
        manual: {
          command: null,
          lead: "Update this engine with mise.",
          title: "How to update",
          url: null,
        },
      }),
      page: "ai",
    });
    expect(document.body.textContent).toContain("Update this engine with mise.");
  });

  it("lists engines this computer could install after the installed ones, each with its step", async () => {
    const form = aiAccounts(updatable, {
      installable: [
        { driverKind: "claude", status: notInstalled("Claude Code") },
        {
          driverKind: "kiro",
          status: {
            ...notInstalled("Kiro"),
            action: null,
            manual: {
              command: null,
              lead: "Install Kiro from its website.",
              title: "How to install",
              url: "https://kiro.dev/docs/cli",
            },
          },
        },
      ],
    });
    await render({ aiAccounts: form, page: "ai" });
    const text = document.body.textContent ?? "";
    expect(text.indexOf("Engines you can install")).toBeGreaterThan(text.indexOf("Add account"));
    expect(text).not.toContain("Not installed");
    await act(async () => button("Install Claude Code")?.click());
    expect(form.onEngineAction).toHaveBeenCalledWith("claude", "install");
    await act(async () => rowTitled("How to install")?.click());
    expect(form.onOpenGuide).toHaveBeenCalledWith("https://kiro.dev/docs/cli");
  });

  it("says under Background models which computer they run on", async () => {
    const note = "Runs on MacBook Pro (Main). Ask your agent to change these.";
    await render({
      backgroundModels: { line: null, note, view: null },
      page: "ai",
    });
    expect(document.body.textContent).toContain(note);
  });

  it("says why an engine has no account", async () => {
    const form = aiAccounts(updatable, {
      groups: [
        {
          addable: false,
          driverKind: "cursor",
          empty: "Cursor's CLI is not installed on this computer.",
          name: "Cursor",
          rows: [],
          status: { ...updatable, action: null, detail: null, modelHint: null, tone: "quiet" },
        },
      ],
    });
    await render({ aiAccounts: form, page: "ai" });
    expect(document.body.textContent).toContain("Cursor's CLI is not installed on this computer.");
    expect(document.body.textContent).not.toContain("Add account");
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
