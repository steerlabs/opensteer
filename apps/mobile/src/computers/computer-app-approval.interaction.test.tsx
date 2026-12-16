// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Modal: ({ children, visible }: { children?: ReactNode; visible?: boolean }) =>
    visible ? <div>{children}</div> : null,
  Platform: { OS: "ios", Version: "26" },
  Pressable: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({ children, open }: { children?: ReactNode; open: boolean }) =>
    open ? <div>{children}</div> : null,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./app-mark.js", () => ({ MacAppIcon: () => null }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  CodeBlock: ({ text }: { text: string }) => <pre>{text}</pre>,
  Field: (props: {
    hint?: string;
    input: {
      onChangeText: (value: string) => void;
      placeholder?: string;
      secureTextEntry?: boolean;
      value: string;
    };
    label: string;
  }) => (
    <label>
      {props.label}
      <span>{props.hint}</span>
      <input
        aria-label={props.label}
        onChange={(event) => props.input.onChangeText(event.currentTarget.value)}
        placeholder={props.input.placeholder}
        type={props.input.secureTextEntry ? "password" : "text"}
        value={props.input.value}
      />
    </label>
  ),
  PrimaryButton: (props: { busy?: boolean; label: string; onPress: () => void }) => (
    <button disabled={props.busy} onClick={props.onPress}>
      {props.label}
    </button>
  ),
  SecondaryButton: (props: { disabled?: boolean; label: string; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));

const { useComputerAppApproval } = await import("./computer-app-approval.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("asks a phone about a Mac app with no secret fields, and Allow sends only the decision", async () => {
  const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
  const review = vi.fn(async () => ({
    ok: true,
    data: {
      request: {
        id: "request",
        runnerId: "run_1",
        kind: "app",
        access: "read",
        definitionId: "macos-app",
        app: notes,
        server: null,
        reason: null,
        threadTitle: "Plan the week",
      },
      app: {
        allowed: true,
        identity: notes,
        path: "/System/Applications/Notes.app",
        reason: null,
        risk: "standard",
        running: false,
      },
    },
  }));
  const dispatch = vi.fn(async () => ({ type: "integration.computer.setup.respond" }));
  const host = {
    getSnapshot: () => ({ machines: [], user: { id: "owner" } }),
    subscribe: () => () => {},
    rpc: { "integration.computer.setup.review": review },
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
    expect(document.body.textContent).toContain("Notes");
    // Server launch approvals are gone: a review never asks for a secret.
    expect(document.querySelector("input")).toBeNull();

    await act(async () => button("Always allow").click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    const sent = (dispatch.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(sent).toMatchObject({ decision: "allow", type: "integration.computer.setup.respond" });
    expect(sent).not.toHaveProperty("secrets");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
