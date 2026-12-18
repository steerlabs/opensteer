// @vitest-environment happy-dom
import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn(async () => true) },
}));
vi.mock("@react-navigation/native", () => ({
  CommonActions: {},
  StackActions: {},
  useIsFocused: () => true,
}));
vi.mock("../threads/deployment-identity.js", () => ({
  deploymentMark: () => ({ initial: "M", tone: "amber" }),
}));
vi.mock("./connection-gate.js", () => {
  type Button = { label: string; onPress: () => void; busy?: boolean } | null | undefined;
  return {
    ConnectionGate: (props: {
      title: string | null;
      detail: string;
      primary?: Button;
      secondary?: Button;
      below?: ReactNode;
    }) => (
      <section>
        <h1>{props.title}</h1>
        <p>{props.detail}</p>
        {[props.primary, props.secondary].map((button) =>
          button ? (
            <button
              data-busy={button.busy ? "true" : undefined}
              key={button.label}
              onClick={button.onPress}
            >
              {button.label}
            </button>
          ) : null,
        )}
        {props.below}
      </section>
    ),
  };
});
vi.mock("./cant-wake.js", () => ({
  CantWake: (props: { name: string | null }) => <a data-cant-wake={props.name}>Can't wake it?</a>,
}));
vi.mock("./connection-pill.js", () => ({ ConnectionPillView: () => null }));
vi.mock("../navigation-ref.js", () => ({
  navigationRef: {
    addListener: () => () => undefined,
    getCurrentRoute: () => undefined,
    isReady: () => false,
    navigate: vi.fn(),
  },
}));
vi.mock("../screens/deployment-recovery.js", () => ({ runDeploymentRecovery: vi.fn() }));
vi.mock("./mobile-client-context.js", () => {
  const snapshot = () => ({ selection: { row: null, session: null } });
  return {
    useMobileClient: () => ({}),
    useMobileSelector: (select: (state: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});

const { ConnectionRouteGate } = await import("./route-gate.js");
const { shellAction } = await import("./connection-shell.js");

const baseState: ClientConnectionState = {
  epoch: 1,
  issue: null,
  lastConnectedAt: null,
  name: "Mac mini",
  network: "online",
  pathRevision: 0,
  phase: "connecting",
  readyRevision: 0,
  route: "connect",
  scope: null,
  showInterruption: true,
  target: "computer",
  trying: true,
  visibility: "foreground",
};

function fakeConnection(state: ClientConnectionState, retry = vi.fn()): ClientConnection {
  return {
    getSnapshot: () => state,
    subscribe: () => () => undefined,
    retry,
  } as unknown as ClientConnection;
}

it("respects presenter retry authority on the mobile route gate and connection sheet actions", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const retry = vi.fn();
  const session = {
    key: "tasks" as const,
    name: "Mac mini",
    mark: { initial: "M", tone: "amber" as const },
    connection: fakeConnection(baseState, retry),
    signIn: vi.fn(async () => undefined),
  };
  try {
    // Slow initial connect and offline do not force Try again on the route gate or sheet.
    const slowConn = fakeConnection({
      ...baseState,
      issue: { code: "connection", reason: "reconnecting", route: "connect" },
    });
    act(() => root.render(<ConnectionRouteGate connection={slowConn} />));
    expect(host.textContent).toContain("Connecting to Mac mini…");
    expect(host.textContent).toContain("taking longer than usual");
    expect(host.querySelectorAll("button").length).toBe(0);
    expect(shellAction({ code: "connection", reason: "reconnecting" }, session)).toBeNull();

    const offlineConn = fakeConnection({
      ...baseState,
      phase: "recovering",
      network: "offline",
      trying: false,
      issue: { code: "connection", reason: "offline" },
    });
    act(() => root.render(<ConnectionRouteGate connection={offlineConn} />));
    expect(host.textContent).toContain("You're offline");
    expect(host.querySelectorAll("button").length).toBe(0);
    expect(shellAction({ code: "connection", reason: "offline" }, session)).toBeNull();

    // Network outage (asleep: false): says Can't reach with Try again, and omits the asleep footer.
    const outageConn = fakeConnection(
      {
        ...baseState,
        asleep: false,
        phase: "recovering",
        trying: false,
        issue: { asleep: false, code: "connection", reason: "unreachable", route: "connect" },
      },
      retry,
    );
    act(() =>
      root.render(
        <ConnectionRouteGate connection={outageConn} unreachable={<p>Asleep footer</p>} />,
      ),
    );
    expect(host.textContent).toContain("Can't reach Mac mini");
    expect(host.textContent).not.toContain("asleep");
    expect(host.textContent).not.toContain("Asleep footer");
    expect(host.querySelector("[data-cant-wake]")).toBeNull();
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again"]);
    expect(
      shellAction({ asleep: false, code: "connection", reason: "unreachable" }, session)?.kind,
    ).toBe("retry");

    // Asleep says so in the shared words, with Try again that really asks again, and a quiet
    // "Can't wake it?" above the asleep footer. Update-server keeps Try again.
    const asleepConn = fakeConnection(
      {
        ...baseState,
        asleep: true,
        phase: "recovering",
        trying: false,
        issue: { asleep: true, code: "connection", reason: "unreachable", route: "connect" },
      },
      retry,
    );
    retry.mockClear();
    act(() =>
      root.render(
        <ConnectionRouteGate connection={asleepConn} unreachable={<p>Asleep footer</p>} />,
      ),
    );
    const away = mainComputerAwayWords("Mac mini");
    expect(host.querySelector("h1")?.textContent).toBe(away.title);
    expect(host.querySelector("p")?.textContent).toBe(away.detail);
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again"]);
    expect(host.querySelector("[data-cant-wake]")?.getAttribute("data-cant-wake")).toBe("Mac mini");
    expect(host.textContent).toContain("Asleep footer");
    act(() => host.querySelector("button")!.click());
    expect(retry).toHaveBeenCalledOnce();
    // The pill stays quiet about it: the gate is where a person asks again.
    expect(
      shellAction({ asleep: true, code: "connection", reason: "unreachable" }, session),
    ).toBeNull();

    // Signed out on the computer is not asleep: nothing to wake.
    const signedOutConn = fakeConnection({
      ...baseState,
      phase: "recovering",
      signedOut: true,
      trying: false,
      issue: { code: "connection", reason: "unreachable", route: "connect", signedOut: true },
    });
    act(() => root.render(<ConnectionRouteGate connection={signedOutConn} />));
    expect(host.textContent).toContain(mainComputerAwayWords("Mac mini", true).title);
    expect(host.querySelector("[data-cant-wake]")).toBeNull();

    act(() =>
      root.render(
        <ConnectionRouteGate connection={asleepConn} issue={{ code: "update-server" }} />,
      ),
    );
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again"]);
    expect(host.textContent).toContain("Check for Updates");
    act(() =>
      root.render(<ConnectionRouteGate connection={asleepConn} issue={{ code: "update-app" }} />),
    );
    expect(host.textContent).toContain("this phone from the App Store, TestFlight");
    expect(host.textContent).toContain("If no update is available");
    expect(host.querySelector("button")?.textContent).toBe("Update");
  } finally {
    act(() => root.unmount());
  }
});

it("names what this phone doesn't hold with a way to ask again, only while the connection is in the way", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const missing = "This task isn't saved on this phone, so it needs a connection to open.";
  const offline = (issue: ClientConnectionState["issue"]) => ({
    ...baseState,
    issue,
    network: "offline" as const,
    phase: "recovering" as const,
    trying: false,
  });
  const retry = vi.fn();
  try {
    const away = fakeConnection(offline({ code: "connection", reason: "offline" }), retry);
    act(() => root.render(<ConnectionRouteGate connection={away} missing={missing} />));
    expect(host.querySelector("h1")?.textContent).toBe("You're offline");
    expect(host.querySelector("p")?.textContent).toBe(missing);
    act(() => host.querySelector("button")!.click());
    expect(retry).toHaveBeenCalledOnce();

    // A sign-in owed or an app too old is what to say, and its own button the way on.
    act(() =>
      root.render(
        <ConnectionRouteGate connection={away} issue={{ code: "update-app" }} missing={missing} />,
      ),
    );
    expect(host.textContent).not.toContain(missing);
    expect([...host.querySelectorAll("button")].map((each) => each.textContent)).toEqual([
      "Update",
    ]);
  } finally {
    act(() => root.unmount());
  }
});
