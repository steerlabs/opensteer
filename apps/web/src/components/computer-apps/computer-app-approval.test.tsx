// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import { useComputerAppApproval } from "./computer-app-approval.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("loads owner details only on review and clears them when the signed-in session changes", async () => {
  let owner = "owner";
  let notify = () => {};
  const rpc = vi.fn(async () => ({
    ok: true,
    data: {
      request: {
        id: "request",
        kind: "app",
        app: null,
        access: "read",
        definitionId: "calendar",
        reason: "Owner-only setup details",
      },
      app: null,
    },
  }));
  const host = {
    getSnapshot: () => ({ machines: [], user: { id: owner } }),
    subscribe: (listener: () => void) => {
      notify = listener;
      return () => {};
    },
    rpc: { "integration.computer.setup.review": rpc },
    dispatch: vi.fn(),
    refresh: vi.fn(),
  } as unknown as HostClient;
  function Review() {
    const approval = useComputerAppApproval(host);
    return (
      <>
        {approval.dialog}
        <button onClick={() => void approval.ask("request")}>Review</button>
      </>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Review />));
    expect(rpc).not.toHaveBeenCalled();
    await act(async () => container.querySelector("button")?.click());
    // The review is a dialog, drawn after the app at the end of the document.
    expect(document.body.textContent).toContain("Owner-only setup details");
    await act(async () => {
      owner = "another-owner";
      notify();
    });
    expect(document.body.textContent).not.toContain("Owner-only setup details");
    expect(host.dispatch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("approves a device app without collecting or sending secrets", async () => {
  const rpc = vi.fn(async () => ({
    ok: true,
    data: {
      request: {
        id: "request",
        kind: "app",
        app: null,
        access: "read",
        definitionId: "calendar",
      },
      app: null,
    },
  }));
  const dispatch = vi.fn(async (_command: unknown) => ({
    type: "integration.computer.setup.respond",
  }));
  const host = {
    getSnapshot: () => ({ machines: [], user: { id: "owner" } }),
    subscribe: () => () => {},
    rpc: { "integration.computer.setup.review": rpc },
    dispatch,
    refresh: vi.fn(async () => undefined),
  } as unknown as HostClient;
  function Review() {
    const approval = useComputerAppApproval(host);
    return (
      <>
        {approval.dialog}
        <button onClick={() => void approval.ask("request")}>Review</button>
      </>
    );
  }
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((each) => each.textContent === label)!;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Review />));
    await act(async () => button("Review").click());
    expect(container.querySelector("input")).toBeNull();
    await act(async () => button("Always allow").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "allow",
        setupRequestId: "request",
        type: "integration.computer.setup.respond",
      }),
    );
    expect(dispatch.mock.calls[0]?.[0]).not.toHaveProperty("secrets");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
