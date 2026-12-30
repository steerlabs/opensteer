// @vitest-environment happy-dom
import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import { useMainComputerAway } from "@opensteer/client/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { MessageDelivery } from "./message-delivery.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function render(element: React.ReactNode): HTMLElement {
  const node = document.createElement("div");
  document.body.append(node);
  root ??= createRoot(node);
  act(() => root!.render(element));
  return document.body;
}

const ready: ClientConnectionState = {
  epoch: 1,
  issue: null,
  lastConnectedAt: null,
  name: "Studio Mac",
  network: "online",
  pathRevision: 0,
  phase: "ready",
  readyRevision: 1,
  route: "connect",
  scope: null,
  showInterruption: false,
  target: "computer",
  trying: false,
  visibility: "foreground",
};

function connection(initial: ClientConnectionState) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    value: {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      retry() {},
    } as unknown as ClientConnection,
    move(next: Partial<ClientConnectionState>) {
      state = { ...state, ...next };
      act(() => listeners.forEach((listener) => listener()));
    },
  };
}

function Waiting(props: { readonly connection: ClientConnection }) {
  const away = useMainComputerAway(props.connection);
  return (
    <MessageDelivery attempted={false} phase="waiting" showStatus since={0} waiting={away?.waiting}>
      <p>Book the table</p>
    </MessageDelivery>
  );
}

it("says a waiting message sends when the main computer wakes, by its name", () => {
  const host = connection(ready);
  const body = render(<Waiting connection={host.value} />);
  expect(body.textContent).toContain("Waiting to send");
  host.move({
    phase: "recovering",
    showInterruption: true,
    issue: { code: "connection", reason: "unreachable", route: "connect" },
  });
  expect(body.textContent).toContain("Sends when Studio Mac wakes");
  expect(body.textContent).not.toContain("Waiting to send");
  // Back again: the message simply waits to send.
  host.move({ phase: "ready", showInterruption: false, issue: null });
  expect(body.textContent).toContain("Waiting to send");
});

it("keeps saying it waits while only offline or reconnecting", () => {
  const host = connection(ready);
  const body = render(<Waiting connection={host.value} />);
  host.move({
    phase: "recovering",
    showInterruption: true,
    network: "offline",
    issue: { code: "connection", reason: "offline" },
  });
  expect(body.textContent).toContain("Waiting to send");
  host.move({ issue: { code: "connection", reason: "reconnecting" }, network: "online" });
  expect(body.textContent).toContain("Waiting to send");
});

it.each([true, false])(
  "says a message may have arrived after a lost answer, even when grouped (showStatus %s)",
  (showStatus) => {
    const body = render(
      <MessageDelivery
        attempted
        phase="waiting"
        showStatus={showStatus}
        since={0}
        waiting="Waiting to send"
      >
        <p>Book the table</p>
      </MessageDelivery>,
    );
    expect(body.textContent).toContain("Not confirmed yet. It may have arrived.");
    expect(body.textContent).not.toContain("Waiting to send");
  },
);

it("keeps the row, its buttons and the focus when only its words change", () => {
  const show = (reason: string, phase: "rejected" | "restoring" = "rejected") =>
    render(
      <MessageDelivery
        attempted
        onAction={() => undefined}
        phase={phase}
        rejection={reason}
        showStatus
        since={0}
      >
        <p>Book the table</p>
      </MessageDelivery>,
    ).querySelector<HTMLElement>("[role=status]")!;
  const row = show("Not sent. Message is too long.");
  const button = row.querySelector("button")!;
  button.focus();
  expect(show("Not sent. Studio Mac is asleep.")).toBe(row);
  expect(row.textContent).toContain("Studio Mac is asleep.");
  expect(document.activeElement).toBe(button);
  expect(show("", "restoring")).not.toBe(row);
});
