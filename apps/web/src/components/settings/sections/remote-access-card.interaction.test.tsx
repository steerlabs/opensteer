// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteAccessCard, RemoteAccessCardView } from "./remote-access-card.js";

const shell = vi.hoisted(() => ({
  deploymentAccess: null as unknown,
  desktopBridge: null as unknown,
  desktopDeployment: null as unknown,
  hostClient: {
    rpc: { "personal.remoteAccess.get": vi.fn() },
    subscribePersonalRemoteAccess: vi.fn(),
  },
}));
vi.mock("../../app-shell.js", () => ({ useShell: () => shell }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.clearAllMocks();
});

async function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(node));
  await act(async () => undefined);
}

it("is no switch a person sets: it draws nothing and reads nothing, signed in or not", async () => {
  for (const status of ["signed-in", "signed-out", "error"] as const) {
    const bridge = {
      linkPersonal: vi.fn(),
      tailscaleStatus: vi.fn(),
      unlinkPersonal: vi.fn(),
    };
    shell.desktopBridge = bridge;
    shell.desktopDeployment = { kind: "personal", name: "Studio Mac", onThisComputer: true };
    shell.deploymentAccess = { account: { available: true, status } };
    await mount(<RemoteAccessCard />);
    expect(container.textContent).toBe("");
    expect(container.querySelector("button, input, details")).toBeNull();
    expect(shell.hostClient.rpc["personal.remoteAccess.get"]).not.toHaveBeenCalled();
    expect(shell.hostClient.subscribePersonalRemoteAccess).not.toHaveBeenCalled();
    expect(bridge.tailscaleStatus).not.toHaveBeenCalled();
    expect(bridge.linkPersonal).not.toHaveBeenCalled();
    expect(bridge.unlinkPersonal).not.toHaveBeenCalled();
    act(() => root?.unmount());
    root = undefined;
    container.remove();
  }
});

it("keeps the view for surfaces that still describe a connection", async () => {
  const run = vi.fn();
  await mount(
    <RemoteAccessCardView
      model={{
        tone: "ok",
        title: "Connected",
        sentence: "Reached at its address.",
        address: "https://studio.example.test",
        steps: null,
        primary: { label: "Check again", run },
        secondary: [],
        pairing: null,
        advanced: null,
      }}
    />,
  );
  expect(container.textContent).toContain("Connected");
  expect(container.textContent).toContain("https://studio.example.test");
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Check again",
  )!;
  await act(async () => button.click());
  expect(run).toHaveBeenCalledTimes(1);
});
