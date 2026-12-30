// @vitest-environment happy-dom

import { createId, emptyExecutionPreferences } from "@opensteer/core";
import type { ClientConnectionState } from "@opensteer/client/connections";
import type { HostSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  DeploymentAccessSnapshotSchema,
  DesktopDeploymentSummarySchema,
  type DeploymentAccessSnapshot,
  type DesktopDeploymentSummary,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes, useNavigate } from "react-router";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ShellContext, useShell } from "../app-shell.js";
import { defaultSettingsSection, settingsSectionForPath } from "./copy.js";
import {
  SettingsNotFound,
  SettingsPage,
  SettingsSectionRoute,
  SettingsShell,
} from "./settings-shell.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const noOp = () => undefined;

/** The address a seeded Personal Host uses internally. It is never a person. */
const placeholderEmail = "owner@personal.opensteer.invalid";
let shellSeenBySettings: ShellContext | null = null;

function ShellProbe() {
  shellSeenBySettings = useShell();
  return null;
}

// Static markup renders a suspended page's fallback. Let the section bundle arrive
// once before inspecting the individual sections, leaving their own reads untouched.
beforeAll(async () => {
  renderSettings(placementFixtures().browser, "/settings/devices");
  await import("./settings-sections.js");
});

describe("Settings navigation", () => {
  it("defaults to General and treats an unknown child as a real missing setting", () => {
    expect(defaultSettingsSection).toBe("general");
    expect(settingsSectionForPath("/settings")).toBe("general");
    expect(settingsSectionForPath("/settings/apps/tools")).toBe("apps");
    expect(settingsSectionForPath("/settings/not-a-setting")).toBeNull();

    const html = renderSettings(placementFixtures().browser, "/settings/not-a-setting");
    expect(html).toContain("Setting not found");
    expect(html).toContain('href="/settings/ai"');
    expect(html).not.toContain("AI service accounts");
  });

  it("gives pages under Settings its own way to open navigation, not the shell's", () => {
    const shellNavigation = vi.fn();
    renderSettings(
      { ...placementFixtures().browser, openMobileNavigation: shellNavigation },
      "/settings/shell-probe",
    );
    expect(shellSeenBySettings?.openMobileNavigation).toEqual(expect.any(Function));
    expect(shellSeenBySettings?.openMobileNavigation).not.toBe(shellNavigation);
  });
});

describe("Settings over the workspace", () => {
  it("is one dialog named by the open section, with a close button and no way Back", () => {
    const html = renderSettings(placementFixtures().browser, "/settings/devices");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="settings-title"');
    expect(html).toMatch(
      /<h2 class="dialog__title visually-hidden" id="settings-title">Devices<\/h2>/u,
    );
    expect(html).toContain('aria-label="Close"');
    expect(html).not.toContain(">Back<");
    expect(html).not.toContain("topbar");
  });

  it("lists every section in three groups, Devices among them, and keeps which Opensteer this is", () => {
    for (const placement of ["personal-remote", "self-hosted"] as const) {
      const settings = renderSettings(placementFixtures()[placement], "/settings/general");
      const links = [
        ...settings.matchAll(/class="settings-navigation__link[^"]*" href="([^"]+)"/gu),
      ];
      expect(links.map(([, href]) => href)).toEqual([
        "/settings/general",
        "/settings/account",
        "/settings/devices",
        "/settings/external-agents",
        "/settings/ai",
        "/settings/sign-ins",
        "/settings/plugins",
        "/settings/messaging",
        "/settings/setup",
      ]);
      expect(settings.match(/class="settings-navigation__group"/gu)).toHaveLength(3);
      expect(settings).toContain(">Agents<");
      expect(settings).toContain(">Connections<");
      expect(settings).toContain('aria-label="Search settings"');
      expect(footerLink(settings)).toContain('href="/settings/devices"');
      expect(footerLink(settings)).not.toContain("aria-haspopup");
      expect(settings).toContain("Running on Mac mini");
      expect(settings).not.toContain("Switch Opensteer");

      const devices = renderSettings(placementFixtures()[placement], "/settings/devices");
      expect(devices).toContain("Loading devices");
      expect(devices).toContain(
        'class="settings-navigation__link is-active" href="/settings/devices"',
      );
    }
  });
});

describe("Device settings placement", () => {
  it("keeps no Remote access switch on Account, and where you're signed in on Devices", () => {
    const context = placementFixtures()["personal-remote"];
    const landing = renderSettings(context, "/settings/account");
    expect(landing).not.toContain("Remote access");
    expect(landing).not.toContain("Signed-in devices");
    expect(renderSettings(context, "/settings/devices")).toContain("Loading devices");
    // The Cloud Computer is the Account's one page of its own.
    expect(landing.match(/href="\/settings\/account\/[^"]*"/gu) ?? []).toEqual([
      'href="/settings/account/cloud-computer"',
    ]);
    // Connected agents have their own page and load only when it opens.
    expect(landing).not.toContain("connected agents");
    expect(renderSettings(context, "/settings/external-agents")).toContain(
      "Loading connected agents…",
    );
  });

  it("gives a signed-in machine-owner browser the same Account page", () => {
    for (const sessionSurface of [undefined, "personal-remote" as const]) {
      const snapshot = sessionSurface
        ? { ...machineOwnerSnapshot(), sessionSurface }
        : machineOwnerSnapshot();
      const html = renderSettings(
        { ...placementFixtures().browser, snapshot },
        "/settings/account",
      );
      expect(html).not.toContain("Remote access");
      expect(html).not.toContain("turn on remote access in the Opensteer app");
    }
  });
});

describe("Settings identity honesty", () => {
  it("keeps the private access choice and hides unavailable Account actions", () => {
    const context = placementFixtures()["personal-this-computer"];
    const deploymentAccess = {
      ...context.deploymentAccess!,
      account: { available: false, status: "signed-out" as const },
    };
    const account = renderSettings({ ...context, deploymentAccess }, "/settings/account");
    expect(account).toContain("isn’t available yet");
    expect(account).not.toContain(">Sign in<");
    expect(renderSettings({ ...context, deploymentAccess }, "/settings/general")).not.toContain(
      "Add to your Account",
    );
    expect(account).not.toContain("Remote access");
    expect(account).not.toContain('value="connect"');
  });

  it("never renders the seeded machine-owner address in any placement", () => {
    for (const [placement, context] of Object.entries(placementFixtures())) {
      for (const path of [
        "/settings/general",
        "/settings/account",
        "/settings/ai-engines",
        "/settings/devices",
      ]) {
        const html = renderSettings(context, path);
        expect(html, `${placement}${path} keeps the placeholder out`).not.toContain(
          placeholderEmail,
        );
      }
    }
  });

  it("renders no person identity or destructive Account action for a machine owner", () => {
    const context = placementFixtures()["personal-this-computer"];
    const html = ["/settings/general", "/settings/devices", "/settings/account"]
      .map((path) => renderSettings(context, path))
      .join("\n");

    expect(html).not.toContain(placeholderEmail);
    expect(html).not.toContain("Signed in to this deployment");
    expect(html).not.toContain("Remove from Account list");
    expect(renderSettings(context, "/settings/general")).toContain("Running on this computer");
  });
});

describe("Where the agents run, at the foot of Settings", () => {
  it("shows the same sleeping Cloud Computer on the Devices row and in the footer", () => {
    const snapshot = personalRemoteSnapshot();
    const lastSeenAt = new Date(Date.now() - 25 * 60_000).toISOString();
    const html = renderSettings(
      {
        snapshot: {
          ...snapshot,
          identityConfig: {
            ...snapshot.identityConfig!,
            homeKind: "cloud-computer",
            exposure: "networked",
          },
          machines: snapshot.machines
            .filter((row) => row.kind === "home")
            .map((row) => ({
              ...row,
              name: "Cloud Computer",
              status: "offline",
              lastSeenAt,
            })),
          environments: snapshot.environments.map((row) =>
            row.kind === "main"
              ? {
                  ...row,
                  connected: false,
                  status: "disconnected",
                  managedWorkspace: true,
                  can: { executeTasks: true, wakeWorkspace: true },
                }
              : row,
          ),
        },
      },
      "/settings/devices",
    );
    const page = document.createElement("div");
    page.innerHTML = html;
    const card = page.querySelector(".device-tree__device .devices-row__status");
    expect(page.querySelector(".device-tree__device .device-tree__offline")).toBeNull();
    const footer = page.querySelector(".settings-navigation__where-status");
    expect([card?.textContent, footer?.textContent]).toEqual([
      "Asleep · seen 25m",
      "Asleep · seen 25m",
    ]);
    for (const line of [card, footer])
      expect(line?.querySelector(".status-dot--warn")).toBeTruthy();
  });

  it("separates the main computer's offline status from No access", () => {
    const snapshot = personalRemoteSnapshot();
    const page = document.createElement("div");
    page.innerHTML = renderSettings(
      {
        snapshot: {
          ...snapshot,
          identityConfig: { ...snapshot.identityConfig!, homeKind: "cloud-computer" },
          machines: snapshot.machines
            .filter((row) => row.kind === "home")
            .map((row) => ({
              ...row,
              status: "offline",
              asleepSince: null,
              access: {
                activeSessions: [],
                preset: "ask",
                ownerReachAvailable: true,
                revision: 1,
                policy: {
                  use: false,
                  reach: "owner",
                  commands: true,
                  forwarding: true,
                  shares: [],
                },
              },
            })),
        },
      },
      "/settings/devices",
    );
    expect(page.querySelector(".device-tree__device .devices-row__status")?.textContent).toBe(
      "Not responding · No access",
    );
  });

  it("names this computer, or the one the agents run on, with how it is, and opens Devices", () => {
    const here = renderSettings(placementFixtures()["personal-this-computer"], "/settings/general");
    expect(footerLink(here)).toContain("Running on this computer");
    expect(footerLink(here)).toContain("Awake");
    expect(footerLink(here)).toContain('href="/settings/devices"');

    const there = renderSettings(placementFixtures()["personal-remote"], "/settings/general");
    expect(footerLink(there)).toContain("Running on Mac mini");
    expect(footerLink(there)).not.toContain("Running on this computer");
  });

  it("turns with the pill the moment the computer stops answering, not when the list next arrives", () => {
    const context = placementFixtures()["personal-remote"];
    const awake = footerLink(renderSettings(context, "/settings/general"));
    expect(awake).toContain("Awake");
    expect(awake).toContain("status-dot--ok");

    // The Home's last list still says awake; the connection the pill reads says it isn't answering.
    const hostClient = new MockHostClient({ latencyMs: 0 });
    const state = {
      ...hostClient.connection.getSnapshot(),
      phase: "recovering",
      showInterruption: true,
      issue: { code: "connection", reason: "unreachable", target: "computer" },
      name: "Mac mini",
      route: "connect",
    } as ClientConnectionState;
    Object.defineProperty(hostClient, "connection", {
      value: { getSnapshot: () => state, subscribe: () => () => {}, retry: noOp },
    });
    const asleep = footerLink(renderSettings({ ...context, hostClient }, "/settings/general"));
    expect(asleep).toContain("Running on Mac mini");
    expect(asleep).toMatch(/Asleep/u);
    expect(asleep).not.toContain("Awake");
    expect(asleep).toContain("status-dot--warn");
  });

  it("says nothing about where agents run while nobody is signed in", () => {
    const context = placementFixtures()["personal-this-computer"];
    const deploymentAccess = {
      ...context.deploymentAccess!,
      account: { available: true, status: "signed-out" as const },
    };
    const html = renderSettings({ ...context, deploymentAccess }, "/settings/general");
    expect(html).not.toContain("settings-navigation__where");
    expect(html).not.toContain("Running on");
  });
});

describe("The keyboard on a Settings page", () => {
  it("goes to each page's heading, but stays in a window open over it", async () => {
    let go: (path: string) => void = noOp;
    function Page() {
      const navigate = useNavigate();
      go = (path) => void navigate(path);
      return (
        <SettingsPage>
          <h1>Plugin</h1>
          <div role="dialog">
            <button type="button">Connect</button>
          </div>
        </SettingsPage>
      );
    }
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <MemoryRouter initialEntries={["/settings/plugins"]}>
            <ShellContext value={{ openMobileNavigation: noOp } as unknown as ShellContext}>
              <div role="dialog">
                <Page />
              </div>
            </ShellContext>
          </MemoryRouter>,
        ),
      );
      const heading = container.querySelector("h1")!;
      expect(document.activeElement).toBe(heading);

      const connect = [...container.querySelectorAll("button")].find(
        ({ textContent }) => textContent === "Connect",
      )!;
      connect.focus();
      await act(async () => go("/settings/plugins/installed/plg_notion"));
      expect(document.activeElement).toBe(connect);

      container.querySelector<HTMLElement>(".settings__list")!.focus();
      await act(async () => go("/settings/plugins"));
      expect(document.activeElement).toBe(heading);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});

/** The footer's one link, from its opening tag to its close. */
function footerLink(html: string): string {
  return /<a [^>]*class="settings-navigation__where"[\s\S]*?<\/a>/u.exec(html)?.[0] ?? "";
}

/* ------------------------------------------------------------------------- *
 * Harness
 * ------------------------------------------------------------------------- */

type SettingsScenario = "browser" | "self-hosted" | "personal-remote" | "personal-this-computer";

function renderSettings(overrides: Partial<ShellContext>, path: string): string {
  const hostClient = new MockHostClient({ latencyMs: 0 });
  const base = hostClient.getSnapshot();
  const snapshot: HostSnapshot = {
    ...base,
    identityConfig: {
      ...base.identityConfig,
      deployment: { kind: "personal", name: null },
      machineOwner: false,
      publicOrigin: "https://steer.example.test",
    } as HostSnapshot["identityConfig"],
    user: base.user ? { ...base.user, email: placeholderEmail } : null,
  };
  const context: ShellContext = {
    defaultPlacement: undefined,
    deploymentAccess: null,
    desktopBridge: null,
    desktopDeployment: null,
    executionPreferences: emptyExecutionPreferences,
    hostClient,
    localExecutionStatus: null,
    addHarnessAccount: null,
    openHarnessAuthentication: null,
    refreshHarnessCatalog: async () => true,
    leaveSettings: noOp,
    openMobileNavigation: noOp,
    openPluginConnect: noOp,
    placements: [],
    reportFailure: () => noOp,
    setTaskDone: noOp,
    snapshot,
    ...overrides,
  };
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          element={
            <ShellContext value={context}>
              <Outlet />
            </ShellContext>
          }
        >
          <Route element={<SettingsShell />} path="settings">
            <Route index element={<SettingsSectionRoute section="ai-engines" />} />
            <Route element={<SettingsSectionRoute section="ai-engines" />} path="ai-engines" />
            <Route element={<SettingsSectionRoute section="account" />} path="account/*" />
            <Route element={<SettingsSectionRoute section="general" />} path="general" />
            <Route element={<SettingsSectionRoute section="devices" />} path="devices/*" />
            <Route
              element={<SettingsSectionRoute section="external-agents" />}
              path="external-agents"
            />
            <Route element={<p>Connected apps route</p>} path="apps/*" />
            <Route element={<p>Computers route</p>} path="computers/*" />
            <Route element={<ShellProbe />} path="shell-probe" />
            <Route element={<SettingsNotFound />} path="*" />
          </Route>
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

function placementFixtures(): Readonly<Record<SettingsScenario, Partial<ShellContext>>> {
  const personal = personalDeployment();
  const server = { ...serverDeployment(), name: "home-server" };
  return {
    browser: {},
    "personal-remote": {
      deploymentAccess: accessSnapshot({ ...personal, access: "connect", onThisComputer: false }),
      desktopBridge: personalBridge(),
      desktopDeployment: { ...personal, access: "connect", onThisComputer: false },
      snapshot: personalRemoteSnapshot(),
    },
    "personal-this-computer": {
      deploymentAccess: accessSnapshot(personal),
      desktopBridge: personalBridge(),
      desktopDeployment: personal,
      snapshot: machineOwnerSnapshot(),
    },
    "self-hosted": {
      deploymentAccess: accessSnapshot(server),
      desktopBridge: personalBridge(),
      desktopDeployment: server,
    },
  };
}

function machineOwnerSnapshot(): HostSnapshot {
  return personalSnapshot(true);
}

function personalRemoteSnapshot(): HostSnapshot {
  // `machineOwner` describes the passwordless Personal deployment, not this
  // request's location. Desktop route facts must still win for a remote app.
  return personalSnapshot(true);
}

function personalSnapshot(machineOwner: boolean): HostSnapshot {
  const client = new MockHostClient({ latencyMs: 0 });
  const base = client.getSnapshot();
  return {
    ...base,
    identityConfig: {
      ...base.identityConfig,
      deployment: { kind: "personal" as const, name: "Mac mini" },
      machineOwner,
    } as HostSnapshot["identityConfig"],
    user: base.user ? { ...base.user, email: placeholderEmail } : null,
  };
}

function personalDeployment(): DesktopDeploymentSummary {
  return DesktopDeploymentSummarySchema.parse({
    activeOrigin: "http://127.0.0.1:43110",
    canonicalOrigin: "http://127.0.0.1:43110",
    id: createId("deployment"),
    kind: "personal" as const,
    lastUsedAt: "2026-08-12T22:00:00.000Z",
    name: "Mac mini",
    access: "owner",
    onThisComputer: true,
    routes: [{ kind: "canonical", origin: "http://127.0.0.1:43110", selected: true }],
  });
}

function serverDeployment(): DesktopDeploymentSummary {
  return DesktopDeploymentSummarySchema.parse({
    activeOrigin: "https://server.example.test",
    canonicalOrigin: "https://server.example.test",
    id: createId("deployment"),
    kind: "personal",
    lastUsedAt: "2026-08-12T22:00:00.000Z",
    name: "Design server",
    access: "native",
    onThisComputer: false,
    routes: [{ kind: "canonical", origin: "https://server.example.test", selected: true }],
  });
}

function accessSnapshot(
  deployment: DesktopDeploymentSummary,
  overrides: Partial<DeploymentAccessSnapshot["deployments"][number]> = {},
): DeploymentAccessSnapshot {
  return DeploymentAccessSnapshotSchema.parse({
    account: { available: true, email: "person@example.test", status: "signed-in" },
    deployments: [
      {
        ...deployment,
        availableActions: [],
        failure: null,
        source: "account",
        status: "connected",
        statusInfo: { reason: null, status: "ready" },
        ...overrides,
      },
    ],
    directoryFailure: null,
    personalAccountLink: {
      account: null,
      deploymentId: deployment.kind === "personal" ? deployment.id : null,
      displayName: deployment.kind === "personal" ? deployment.name : null,
      status: deployment.kind === "personal" ? "unlinked" : "unavailable",
      unlinkStep: null,
    },
    personalSetup: null,
    revision: 4,
    selectedDeploymentId: deployment.id,
    unavailable: [],
  });
}

function personalBridge(): OpensteerDesktopBridge {
  return {
    cancel: noOp,
    getDeploymentAccessSnapshot: noOp,
    linkPersonal: noOp,
    onDeploymentAccessSnapshotChanged: () => noOp,
    signIn: noOp,
    signOut: noOp,
    unlinkPersonal: noOp,
  } as unknown as OpensteerDesktopBridge;
}
