import { testHostConnection } from "@opensteer/client/test-support";
// @vitest-environment happy-dom

import type { HostClient } from "@opensteer/client/host";
import type { ComputerUseView } from "@opensteer/client/integrations";
import { mockConnectedAgents } from "@opensteer/client/mock";
import type { WorkOwner } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26" },
  Modal: ({ children, visible }: { children?: ReactNode; visible?: boolean }) =>
    visible ? <div>{children}</div> : null,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TextInput: () => <input />,
  ActivityIndicator: () => <span>Working…</span>,
  Pressable: ({
    accessibilityHint,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    children,
    disabled,
    onPress,
  }: {
    accessibilityHint?: string;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      aria-checked={accessibilityState?.checked}
      aria-description={accessibilityHint}
      aria-label={accessibilityLabel}
      data-role={accessibilityRole}
      disabled={disabled}
      onClick={onPress}
    >
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
  View: ({
    accessibilityLabel,
    children,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
  }) => <div aria-label={accessibilityLabel}>{children}</div>,
}));
vi.mock("../ui/symbol.js", () => ({
  Symbol: ({ name }: { name: string }) => <i data-symbol={name} />,
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({ children, open }: { children?: ReactNode; open: boolean }) =>
    open ? <div>{children}</div> : null,
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  CodeBlock: ({ text }: { text: string }) => <pre>{text}</pre>,
  PrimaryButton: (props: { disabled?: boolean; label: string; onPress: () => void }) => (
    <button aria-label={props.label} disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
  Notice: ({ detail, title }: { detail: string; title: string }) => (
    <div>
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  ),
  RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SectionLabel: ({ children }: { children: string }) => <h3>{children}</h3>,
  SecondaryButton: ({
    accessibilityLabel,
    busy,
    disabled,
    label,
    onPress,
  }: {
    accessibilityLabel?: string;
    busy?: boolean;
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button
      aria-busy={busy}
      aria-label={accessibilityLabel ?? label}
      disabled={disabled === true || busy === true}
      onClick={onPress}
    >
      {label}
    </button>
  ),
  StatusDot: ({ live, tone }: { live?: boolean; tone: string }) => (
    <i data-live={live === true} data-tone={tone} />
  ),
}));

const { ComputerUseBlock, ComputerUseSessionRow } = await import("./computer-use-block.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mac = "rnr_11111111-1111-4111-8111-111111111111";
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" };
const safari = { bundleId: "com.apple.Safari", displayName: "Safari", teamId: "APPLECOMP1" };
const preview = { bundleId: "com.apple.Preview", displayName: "Preview", teamId: "APPLECOMP1" };
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

describe("ComputerUseBlock on the phone", () => {
  it("turns automatic approval off from the phone and refreshes", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
    const refresh = vi.fn(async () => undefined);
    const onChanged = vi.fn(async () => undefined);
    await mount({
      dispatch,
      onChanged,
      refresh,
      view: view({ appApproval: "automatic", apps: [row(notes)] }),
    });
    expect(radio("Allow any app automatically").getAttribute("aria-checked")).toBe("true");
    expect(text()).toContain("Allow any app automatically");

    await click(radio("Ask for each app"));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: { appApproval: "ask", runnerId: mac },
        type: "integration.computer.policy.set",
      }),
    );
    expect(refresh).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("allows automatic approval from the phone after owner review", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({
      type: command.type,
      request: { id: "approval" },
    }));
    await mount({ dispatch, view: view({}) });
    await click(radio("Allow any app automatically"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "integration.computer.setup.request" }),
    );
    await click(button("Always allow"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "integration.computer.setup.respond", decision: "allow" }),
    );
  });

  it("removes under ask and blocks under automatic, each in one tap", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
    await mount({ dispatch, view: view({ apps: [row(notes)] }) });
    await click(button("Remove Notes"));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ connectionId: "con_notes", type: "integration.disconnect" }),
    );

    document.body.replaceChildren();
    await mount({ dispatch, view: view({ appApproval: "automatic", apps: [row(notes)] }) });
    await click(button("Block Notes"));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connectionId: "con_notes",
        type: "integration.computer.app.block",
      }),
    );
  });

  it("shows a blocked app as blocked with where it is unblocked, and nothing to press", async () => {
    await mount({ view: view({ apps: [{ ...row(safari), blocked: true }] }) });
    expect(text()).toContain("Blocked");
    expect(button("Unblock")).not.toBeNull();
    expect(maybeButton("Remove Safari")).toBeNull();
    expect(maybeButton("Block Safari")).toBeNull();
  });

  it("says in the row that a lost answer couldn't be confirmed, never the raw error", async () => {
    const dispatch = vi.fn(async () => {
      throw new Error("Studio is offline.");
    });
    await mount({ dispatch, view: view({ apps: [row(notes)] }) });
    await click(button("Remove Notes"));
    expect(text()).toContain("Couldn't confirm this change.");
    expect(text()).not.toContain("Studio is offline.");
    expect(button("Remove Notes").disabled).toBe(false);
  });

  it("marks an app a live session holds, and leaves the session itself to the device's page", async () => {
    await mount({ view: view({ apps: [{ ...row(notes), inUse: true }], sessions: [session()] }) });
    expect(text()).toContain("In use");
    expect(maybeButton("Stop Using Notes on Studio")).toBeNull();
    expect(text()).not.toContain("Using Notes now.");
  });

  it("says why the Mac can't use its apps, and nothing while it can", async () => {
    await mount({ view: view({ state: { kind: "unavailable", detail: "Needs the app." } }) });
    expect(text()).toContain("Needs the app.");
    document.body.replaceChildren();
    await mount({ view: view({ apps: [row(notes)] }) });
    expect(text()).not.toContain("approved.");
  });

  it("shows a live session in the agent's ember with its thread and Stop", async () => {
    const stop = vi.fn(async (command: { type: string }) => ({ type: command.type }));
    const onOpenOwner = vi.fn();
    await mount({ dispatch: stop, onOpenOwner, session: session(), view: view({}) });
    expect(document.querySelector('[data-tone="ember"][data-live="true"]')).not.toBeNull();

    await click(button("Using Notes, Plan the week"));
    expect(onOpenOwner).toHaveBeenCalledWith({
      kind: "task",
      threadId: "thr_00000000-0000-4000-8000-000000000001",
    });

    await click(button("Stop Using Notes on Studio"));
    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({ type: "integration.computer.session.stop", sessionId: "cus_1" }),
    );
    // The shared Stop: the Thread's line and Watch read the same receipt.
    expect(button("Stopping…").disabled).toBe(true);
  });

  it("opens a connected agent's session in that agent's view, and stops it with no Run", async () => {
    const stop = vi.fn(async (command: { type: string }) => ({ type: command.type }));
    const onOpenOwner = vi.fn();
    const grok = "mcn_00000000-0000-4000-8000-000000000001";
    const connections = mockConnectedAgents("seeded").connections;
    await mount({
      dispatch: stop,
      onOpenOwner,
      rpc: {
        "connections.list": async () => ({ ok: true, data: { connections } }),
      },
      session: {
        ...session(),
        owner: { kind: "agent", connectionId: grok },
        runId: null,
        threadTitle: null,
      } as never,
      view: view({}),
    });
    const open = [...document.querySelectorAll("button, a, [role=link]")].find((each) =>
      each.getAttribute("aria-label")?.startsWith("Using Notes, "),
    ) as HTMLElement;
    await click(open);
    expect(onOpenOwner).toHaveBeenCalledWith({ kind: "agent", connectionId: grok });
    // Named as the list of agents names it, never as a task.
    await vi.waitFor(() => expect(text()).toContain("Grok"));
    expect(text()).not.toContain("Untitled thread");
    // An agent's session belongs to no Run, and the person can still stop it here.
    await click(button("Stop Using Notes on Studio"));
    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({ type: "integration.computer.session.stop", sessionId: "cus_1" }),
    );
  });

  it("names the Mac a pending app is approved on, and declines a task's ask", async () => {
    const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
    await mount({ dispatch, view: view({ pending: [pending("thr_1")] }) });
    expect(text()).toContain("Can see");
    expect(button("Review")).not.toBeNull();
    expect(text()).toContain("Asked in Compare the drafts");
    await click(button("Not now"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "00000000-0000-4000-8000-000000000004",
        type: "integration.computer.setup.cancel",
      }),
    );
  });

  it.each(["Review", "Not now"])(
    "shows a failed pending %s beside that request",
    async (action) => {
      await mount({
        dispatch: async () => {
          throw new Error("This request was already answered.");
        },
        rpc: {
          "integration.computer.setup.review": async () => {
            throw new Error("Studio is offline.");
          },
        },
        view: view({ pending: [pending("thr_1")] }),
      });
      const control = button(action);
      await click(control);
      expect(control.parentElement?.textContent).toContain("Couldn't confirm this change.");
      expect(control.disabled).toBe(false);
    },
  );

  it("keeps Add app failures visible after closing the picker", async () => {
    const installed = vi.fn(async () => ({ ok: true, data: { apps: [{ identity: preview }] } }));
    await mount({
      dispatch: async () => {
        throw new Error("Preview's identity changed.");
      },
      rpc: { "integration.computer.apps.installed": installed },
      view: view({}),
    });
    await click(button("Add app"));
    await click(button("Can see"));
    expect(maybeButton("Close")).toBeNull();
    expect(text()).toContain("Couldn't confirm this change.");
    expect(installed).toHaveBeenCalledOnce();
    expect(button("Add app").disabled).toBe(false);
  });

  it("answers a tap while the computer can't be reached, without sending it", async () => {
    const dispatch = vi.fn();
    await mount({
      canRespond: false,
      dispatch,
      view: view({ appApproval: "automatic", apps: [row(notes)] }),
    });
    expect(button("Block Notes").disabled).toBe(false);
    await click(radio("Ask for each app"));
    expect(dispatch).not.toHaveBeenCalled();
    expect(text()).toContain("Your computer is asleep");
  });
});

interface MountInput {
  readonly canRespond?: boolean;
  readonly dispatch?: (command: { type: string }) => unknown;
  readonly onChanged?: () => Promise<void>;
  readonly onOpenOwner?: (owner: WorkOwner) => void;
  readonly refresh?: () => Promise<void>;
  readonly rpc?: Record<string, (input: unknown) => Promise<unknown>>;
  /** Mounts this one live session's row instead of the block. */
  readonly session?: ComputerUseView["sessions"][number];
  readonly view: ComputerUseView;
}

async function mount(input: MountInput): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const hostClient = {
    dispatch: input.dispatch ?? (async (command: { type: string }) => ({ type: command.type })),
    getSnapshot: () => ({
      connection: "connected",
      deploymentId: "dep_1",
      machines: [],
      session: "authenticated",
      user: { id: "usr_1" },
    }),
    refresh: input.refresh ?? (async () => undefined),
    rpc: {
      "integration.computer.setup.review": async () => ({
        ok: true,
        data: { request: { id: "approval", kind: "policy", appApproval: "automatic" }, app: null },
      }),
      ...input.rpc,
    },
    subscribe: () => () => undefined,
    subscribeConnectionsChanged: () => () => undefined,
  } as unknown as HostClient;
  Object.assign(hostClient, { connection: testHostConnection(hostClient) });
  const machine = { id: mac, name: "Studio", status: "online" } as MachineSummary;
  await act(async () =>
    root.render(
      input.session === undefined ? (
        <ComputerUseBlock
          canRespond={input.canRespond ?? true}
          hostClient={hostClient}
          machine={machine}
          onChanged={input.onChanged ?? (async () => undefined)}
          view={input.view}
        />
      ) : (
        <ComputerUseSessionRow
          canRespond={input.canRespond ?? true}
          hostClient={hostClient}
          machineName={machine.name}
          onOpenOwner={input.onOpenOwner ?? (() => undefined)}
          session={input.session}
        />
      ),
    ),
  );
}

function view(overrides: Partial<ComputerUseView>): ComputerUseView {
  return {
    appApproval: "ask",

    apps: [],
    definition: { id: "macos-app", name: "Computer use" } as ComputerUseView["definition"],
    pending: [],
    sessions: [],
    state: { kind: "ready" },
    ...overrides,
  };
}

function row(identity: typeof notes): ComputerUseView["apps"][number] {
  return {
    access: "read-write",
    blocked: false,
    connectionId: `con_${identity.displayName.toLowerCase()}`,
    identity,
    inUse: false,
  };
}

function session(): ComputerUseView["sessions"][number] {
  return {
    actionCount: 3,
    apps: [notes],
    openedAt: "2026-09-21T00:00:00.000Z",
    runId: "run_00000000-0000-4000-8000-000000000001",
    sessionId: "cus_1",
    owner: { kind: "task", threadId: "thr_00000000-0000-4000-8000-000000000001" },
    threadTitle: "Plan the week",
  } as unknown as ComputerUseView["sessions"][number];
}

function pending(threadId: string | null): ComputerUseView["pending"][number] {
  return {
    access: "read",
    identity: preview,
    request: {
      access: "read",
      app: preview,
      id: "00000000-0000-4000-8000-000000000004",
      kind: "app",
      runnerId: mac,
      threadId,
      threadTitle: threadId === null ? null : "Compare the drafts",
    },
  } as unknown as ComputerUseView["pending"][number];
}

function text(): string {
  return document.body.textContent ?? "";
}

function maybeButton(label: string): HTMLButtonElement | null {
  return (
    [...document.querySelectorAll("button")].find(
      (candidate) => candidate.getAttribute("aria-label") === label,
    ) ?? null
  );
}

function button(label: string): HTMLButtonElement {
  const found = maybeButton(label);
  if (found === null) throw new Error(`No button labelled ${label}: ${text()}`);
  return found;
}

function radio(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button[data-role="radio"]')].find(
    (candidate) => candidate.getAttribute("aria-label") === label,
  );
  if (!(found instanceof HTMLButtonElement)) throw new Error(`No radio ${label}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
