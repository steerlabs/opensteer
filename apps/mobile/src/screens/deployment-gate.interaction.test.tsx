// @vitest-environment happy-dom
import type { DeploymentId } from "@opensteer/core";
import type { ClientIssue } from "@opensteer/client/feedback";
import { presentConnectionGate } from "@opensteer/client/feedback";
import type { DesktopUpdates } from "@opensteer/client/settings";
import type { Alert } from "react-native";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentRow } from "../client/deployment-rows.js";

const navigation = vi.hoisted(() => ({ reset: vi.fn() }));
const alert = vi.hoisted(() => vi.fn<typeof Alert.alert>());
let report: Parameters<DesktopUpdates["subscribeWhileVisible"]>[0];
const updates = vi.hoisted(
  () =>
    ({
      request: vi.fn<DesktopUpdates["request"]>().mockRejectedValue(new Error("Offline")),
      status: vi.fn(),
      subscribeWhileVisible(listener) {
        report = listener;
        listener({
          operation: null,
          revision: "host:1",
          state: {
            status: "available",
            channel: "stable",
            currentVersion: "0.1.300",
            latestVersion: "0.2.0",
            availableVersion: "0.2.0",
            downloadPercent: null,
            failed: null,
          },
          supported: true,
        });
        return () => undefined;
      },
    }) satisfies DesktopUpdates,
);
const mobile = vi.hoisted(() => ({
  rows: [] as DeploymentRow[],
  selection: { deploymentId: null as string | null, hostClient: null, session: null },
}));

vi.mock("@react-navigation/elements", async () => ({
  // The bar's height a route's screens are given: none on a route without one.
  HeaderHeightContext: (await import("react")).createContext<number | undefined>(undefined),
}));
vi.mock("react-native", () => ({
  Alert: { alert },
  Platform: { OS: "ios", Version: "26", select: (options: { ios?: unknown }) => options.ios },
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => true }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ canGoBack: () => false, goBack: vi.fn(), navigate: vi.fn() }),
}));
vi.mock("../navigation-ref.js", () => ({ resetToDeployments: navigation.reset }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ desktopUpdates: () => updates }),
  useMobileSelector: (select: (state: unknown) => unknown) => select(mobile),
  useMobileState: () => mobile,
}));
vi.mock("../ui/shell-gate.js", () => ({ useShellGate: () => undefined }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/primitives.js", () => ({
  DisplayTitle: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  PrimaryButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
  RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SecondaryButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../ui/connection-gate.js", () => ({ ConnectionGate: () => null }));
vi.mock("../ui/route-gate.js", () => ({
  ConnectionRouteGate: (props: {
    readonly issue?: ClientIssue | null;
    readonly name?: string | null;
  }) => {
    const words = presentConnectionGate({
      epoch: 0,
      issue: props.issue ?? null,
      lastConnectedAt: null,
      name: props.name ?? null,
      network: "online",
      pathRevision: 0,
      phase: "blocked",
      readyRevision: 0,
      route: "connect",
      scope: null,
      showInterruption: props.issue !== null && props.issue !== undefined,
      target: "computer",
      trying: false,
      visibility: "foreground",
    });
    return (
      <section>
        <h1>{words.title}</h1>
        <p>{words.detail}</p>
      </section>
    );
  },
}));
vi.mock("./gate-asleep-line.js", () => ({ GateAsleepLine: () => null }));
const phone = vi.hoisted(() => ({ controller: null as object | null }));
vi.mock("../iphone-apps/context.js", () => ({ useOptionalIphoneApps: () => phone.controller }));
vi.mock("../phone-setup/removed-view.js", () => ({ RemovedView: () => null }));
const { DeploymentGate } = await import("./deployment-gate.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  mobile.rows = [];
  mobile.selection = { deploymentId: null, hostClient: null, session: null };
  phone.controller = null;
  alert.mockClear();
  updates.request.mockClear();
});

/*
 * A Home a route names that is no longer in this phone's list: it is said in a person's words,
 * and the way back is named by the list's own title, wherever that title is set.
 */
describe("a computer that is no longer on this phone", () => {
  it("says so in plain words without Home or Add, and resets back to Opensteer", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(<DeploymentGate deploymentId="dep_00000000-0000-4000-8000-0000000000ff" />),
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Opensteer isn’t available here");
    expect(text).not.toMatch(/deployment|home|add it/iu);
    const back = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Back to Opensteer",
    );
    if (!back) throw new Error(`No way back: ${text}`);
    await act(async () => back.click());
    expect(navigation.reset).toHaveBeenCalledOnce();
  });
});

describe("first Home sign-in vs real sign-out", () => {
  const deploymentId = "dep_00000000-0000-4000-8000-000000000001" as DeploymentId;
  const baseRow: DeploymentRow = {
    accountManaged: true,
    deploymentId,
    kindLabel: "Server",
    name: "Office",
    origin: "https://office.example",
    sessionFailure: null,
    signIn: "host-oauth",
    status: "needs-sign-in",
    verification: null,
  };

  it("does not say 'You were signed out.' on first sign-in to a discovered Home", async () => {
    mobile.rows = [baseRow];
    mobile.selection = { deploymentId, hostClient: null, session: null };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<DeploymentGate deploymentId={deploymentId} />));
    expect(container.textContent).toContain("Sign in to Office");
    expect(container.textContent).toContain("Sign in to see your work.");
    expect(container.textContent).not.toContain("You were signed out.");
  });

  it("doesn't say why while this phone is still a device there: it may have been removed", async () => {
    const state = { removedFrom: null, snapshot: { enrollment: { deploymentId } } };
    phone.controller = { getState: () => state, subscribe: () => () => undefined };
    mobile.rows = [{ ...baseRow, signedOut: true, sessionFailure: "blocked" }];
    mobile.selection = { deploymentId, hostClient: null, session: null };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<DeploymentGate deploymentId={deploymentId} />));
    expect(container.textContent).toContain("Sign in to see your work.");
    expect(container.textContent).not.toContain("You were signed out.");
  });

  it("still says 'You were signed out.' after a real sign-out", async () => {
    mobile.rows = [{ ...baseRow, signedOut: true }];
    mobile.selection = { deploymentId, hostClient: null, session: null };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<DeploymentGate deploymentId={deploymentId} />));
    expect(container.textContent).toContain("Sign in to Office");
    expect(container.textContent).toContain("You were signed out.");
  });
});

describe("a phone and its computer on versions that don't work together", () => {
  const deploymentId = "dep_00000000-0000-4000-8000-000000000001" as DeploymentId;
  const show = async (verification: "host-too-old" | "client-too-old") => {
    mobile.rows = [
      {
        accountManaged: true,
        deploymentId,
        kindLabel: "Computer",
        name: "Studio Mac",
        origin: "https://studio.example",
        signIn: null,
        status: "update-required",
        verification,
      },
    ];
    mobile.selection = { deploymentId, hostClient: null, session: null };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<DeploymentGate deploymentId={deploymentId} />));
    return container;
  };

  it("warns once on the phone before updating the older computer", async () => {
    const container = await show("host-too-old");
    expect(container.textContent).toContain("Update Opensteer on Studio Mac.");
    const update = [...container.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Update to 0.2.0",
    );
    await act(async () => update!.click());
    expect(updates.request).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledOnce();
    const [, message, buttons] = alert.mock.calls[0]!;
    expect(message).toContain("Studio Mac");
    expect(message).toContain("Finish sign-ins first.");
    expect(message).toMatch(/check .*before repeating/i);
    expect(buttons).toContainEqual(expect.objectContaining({ style: "cancel" }));
    await act(async () => buttons!.find((button) => button.text === "Update")!.onPress!());
    expect(updates.request).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: expect.any(String),
      intent: { action: "update" },
    });
  });

  it("ignores a phone confirmation after the computer stops offering the update", async () => {
    const container = await show("host-too-old");
    const update = [...container.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Update to 0.2.0",
    );
    await act(async () => update!.click());
    const buttons = alert.mock.calls[0]![2]!;
    act(() => report({ supported: true, revision: "host:2", state: null, operation: null }));
    await act(async () => buttons.find((button) => button.text === "Update")!.onPress!());
    expect(updates.request).not.toHaveBeenCalled();
  });

  // Its Update button is the route gate's own, pressed in updates/use-app-updates.test.tsx.
  it("asks for this app's update when the phone is the older one", async () => {
    const container = await show("client-too-old");
    expect(container.querySelector("h1")?.textContent).toBe("Update Opensteer");
  });
});
