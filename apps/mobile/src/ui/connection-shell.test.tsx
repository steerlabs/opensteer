// @vitest-environment happy-dom
import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import type { ClientIssue } from "@opensteer/client/feedback";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const harness = vi.hoisted(() => ({
  pill: [] as { readonly inBar?: boolean; readonly notice: { readonly label: string } | null }[],
  session: null as { readonly connection: unknown } | null,
}));

vi.mock("react-native", () => ({ Linking: { openURL: vi.fn(async () => true) } }));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../threads/deployment-identity.js", () => ({
  deploymentMark: () => ({ initial: "M", tone: "amber" }),
}));
vi.mock("./connection-pill.js", () => ({
  ConnectionPillView: (props: (typeof harness.pill)[number]) => {
    harness.pill.push(props);
    return null;
  },
}));
vi.mock("../navigation-ref.js", () => ({
  navigationRef: { isReady: () => false, navigate: vi.fn() },
}));
vi.mock("../screens/deployment-recovery.js", () => ({ runDeploymentRecovery: vi.fn() }));
vi.mock("./mobile-client-context.js", () => {
  const snapshot = () => ({
    selection: { row: { deploymentId: "dep_1", name: "Mac mini" }, session: harness.session },
  });
  return {
    useMobileClient: () => ({}),
    useMobileSelector: (select: (state: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});

const { ConnectionPill } = await import("./connection-shell.js");
const { barConnectionStatus } = await import("./connection-status.js");
const { useConnectionInBar } = await import("./shell-gate.js");

const interrupted: ClientConnectionState = {
  epoch: 1,
  issue: null,
  lastConnectedAt: 1,
  name: "Mac mini",
  network: "online",
  pathRevision: 0,
  phase: "recovering",
  readyRevision: 1,
  route: "connect",
  scope: null,
  showInterruption: true,
  target: "computer",
  trying: false,
  visibility: "foreground",
};

function connectionWith(issue: ClientIssue, phase: ClientConnectionState["phase"]) {
  const state = { ...interrupted, issue, phase };
  return {
    getSnapshot: () => state,
    retry: vi.fn(),
    subscribe: () => () => undefined,
  } as unknown as ClientConnection;
}

function Bar(props: { readonly connection: ClientConnection }) {
  useConnectionInBar(props.connection);
  return null;
}

const host = document.createElement("div");
const root = createRoot(host);
afterEach(() => {
  act(() => root.render(null));
  harness.pill.length = 0;
});

it("says only a connection's own trying in a bar, with Retry only where asking again helps", () => {
  expect(barConnectionStatus({ code: "connection", reason: "reconnecting" })).toMatchObject({
    label: "Reconnecting…",
    offline: false,
    retry: false,
  });
  expect(
    barConnectionStatus({
      asleep: false,
      code: "connection",
      name: "Mac mini",
      reason: "unreachable",
      target: "computer",
    }),
  ).toMatchObject({ label: "Can't reach Mac mini", offline: false, retry: true });
  expect(
    barConnectionStatus({
      asleep: true,
      code: "connection",
      name: "Mac mini",
      reason: "unreachable",
      target: "computer",
    }),
  ).toMatchObject({ label: "Mac mini is asleep", offline: false, retry: false });
  expect(barConnectionStatus({ code: "connection", reason: "offline" })).toMatchObject({
    label: "Offline",
    offline: true,
    retry: false,
  });
  // What waits on the person is never a bar's quiet line: the pill says it.
  expect(barConnectionStatus({ code: "sign-in" })).toBeNull();
  expect(barConnectionStatus({ code: "update-app" })).toBeNull();
  expect(barConnectionStatus(null)).toBeNull();
});

it("leaves the connection's own trying to a focused bar that says it, and still floats the rest", () => {
  const trying = connectionWith(
    { asleep: true, code: "connection", reason: "unreachable" },
    "recovering",
  );
  harness.session = { connection: trying };
  // No bar can say it: the pill floats it.
  act(() => root.render(<ConnectionPill />));
  expect(harness.pill.at(-1)).toMatchObject({
    inBar: false,
    notice: { label: "Mac mini is asleep" },
  });

  // A focused bar says it: the pill keeps the notice (it is still announced) but floats nothing.
  act(() =>
    root.render(
      <>
        <Bar connection={trying} />
        <ConnectionPill />
      </>,
    ),
  );
  expect(harness.pill.at(-1)).toMatchObject({
    inBar: true,
    notice: { label: "Mac mini is asleep" },
  });

  // A network outage with asleep: false says Can't reach, not asleep.
  const outage = connectionWith(
    { asleep: false, code: "connection", reason: "unreachable" },
    "recovering",
  );
  harness.session = { connection: outage };
  act(() => root.render(<ConnectionPill />));
  expect(harness.pill.at(-1)).toMatchObject({
    inBar: false,
    notice: { label: "Can't reach Mac mini" },
  });

  // A bar saying another connection leaves this one's to the pill.
  harness.session = { connection: trying };
  const other = connectionWith(
    { asleep: true, code: "connection", reason: "unreachable" },
    "recovering",
  );
  act(() =>
    root.render(
      <>
        <Bar connection={other} />
        <ConnectionPill />
      </>,
    ),
  );
  expect(harness.pill.at(-1)).toMatchObject({ inBar: false });

  // Signed out waits on the person: it floats even where a bar could say the connection.
  const signedOut = connectionWith({ code: "sign-in" }, "blocked");
  harness.session = { connection: signedOut };
  act(() =>
    root.render(
      <>
        <Bar connection={signedOut} />
        <ConnectionPill />
      </>,
    ),
  );
  expect(harness.pill.at(-1)).toMatchObject({ inBar: false, notice: { label: "Signed out" } });
});
