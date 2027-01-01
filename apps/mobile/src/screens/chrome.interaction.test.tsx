// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { testHostConnection } from "@opensteer/client/test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addressValue, addressWords } from "../ui/address-words.js";

const state = vi.hoisted(() => ({
  alert: null as null | { buttons: { onPress?: () => void; text: string }[]; message: string },
  focused: true,
  hostClient: null as unknown,
  announce: vi.fn(async (_message: string) => undefined),
}));

// The platform's own menu, as its options: one button each.
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: (props: {
    children: ReactNode;
    options: readonly { id: string; label: string; onPress: () => void }[];
  }) => (
    <div>
      {props.children}
      {props.options.map((option) => (
        <button key={option.id} onClick={option.onPress} type="button">
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => state.focused }));
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  useHostSelector: (client: { getSnapshot: () => unknown }, select: (value: unknown) => unknown) =>
    select(client.getSnapshot()),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26" },
  AccessibilityInfo: { announceForAccessibility: state.announce },
  Alert: {
    alert: (_title: string, message: string, buttons: { onPress?: () => void; text: string }[]) => {
      state.alert = { buttons, message };
    },
  },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: ({
    accessibilityLabel,
    children,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
  }) => <div aria-label={accessibilityLabel}>{children}</div>,
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => state.hostClient),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({
    rows: [{ deploymentId: "deployment-a", name: "Home", signIn: null }],
    selection: { deploymentId: "deployment-a", hostClient: state.hostClient },
  });
  return {
    useMobileClient: () => ({ openDeployment: vi.fn() }),
    useMobileSelector: (select: (state: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});
vi.mock("../ui/primitives.js", () => {
  const Button = ({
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
    <button aria-label={accessibilityLabel ?? label} disabled={disabled || busy} onClick={onPress}>
      {busy ? "Working…" : label}
    </button>
  );
  return {
    AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Field: ({
      input,
      label,
    }: {
      input: { value?: string; onChangeText?: (value: string) => void };
      label: string;
    }) => (
      <input
        aria-label={label}
        onChange={(event) => input.onChangeText?.(event.target.value)}
        value={input.value ?? ""}
      />
    ),
    Notice: ({ detail, title }: { detail: string; title: string }) => (
      <div role="note">
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
    ),
    RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    SecondaryButton: Button,
    SectionLabel: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    StatusDot: () => null,
  };
});

const { ChromeScreen } = await import("./chrome.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mac = "bsr_00000000-0000-4000-8000-000000000001";
const laptop = "bsr_00000000-0000-4000-8000-000000000002";

function grant(site: string, lastSignedInAt: string | null = null) {
  return {
    createdAt: "2026-09-20T10:00:00.000Z",
    lastSignedInAt,
    preferredSourceId: mac,
    site,
  };
}

function host(sources: readonly object[], sites: readonly object[] = [], cloud = false) {
  const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
  const get = vi.fn(async () => ({ data: { sites, sources }, ok: true }));
  const snapshot = {
    connection: "connected",
    identityConfig: { homeKind: cloud ? "cloud-computer" : "mac" },
    loadedResources: ["identity", "machine"],
    machines: [],
    deploymentId: "deployment-a",
    network: "online",
    session: "authenticated",
    user: { id: "user-a" },
  };
  const client = {
    dispatch,
    getSnapshot: () => snapshot,
    rpc: { "browser.sources.get": get },
    subscribe: () => () => undefined,
  };
  Object.assign(client, { connection: testHostConnection(client as never) });
  state.hostClient = client;
  return { dispatch, get };
}

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  state.focused = true;
  vi.useRealTimers();
  state.alert = null;
  state.announce.mockClear();
});

async function flush(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await act(async () => undefined);
}

async function render(): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(<ChromeScreen route={{ params: { deploymentId: "deployment-a" } }} />),
  );
  await flush();
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.getAttribute("aria-label") === label,
  );
  if (!(found instanceof HTMLButtonElement)) throw new Error(`No button ${label}: ${text()}`);
  return found;
}

async function press(label: string): Promise<void> {
  await act(async () => button(label).click());
  await flush();
}

function text(): string {
  return document.body.textContent ?? "";
}

describe("mobile Chrome", () => {
  it("keeps a Cloud Computer without a Mac out of the Mac setup guide", async () => {
    host([], [], true);
    await render();
    expect(text()).not.toContain("Connect Chrome from Opensteer on your computer");
    expect(text()).toContain("To connect Chrome, you need a Mac in Opensteer.");
  });

  it("keeps saved Chrome controls without a Mac or a suggestion to connect another one", async () => {
    host(
      [{ id: mac, name: "Studio", connected: false, lastSeenAt: null }],
      [grant("https://github.com")],
      true,
    );
    await render();
    expect(text()).toContain(addressWords("github.com"));
    expect(text()).not.toContain("To connect another Chrome");
    await press("Disconnect Studio");
    expect(state.alert?.message).toContain("Browsers already signed in stay signed in.");
    expect(state.alert?.message).not.toContain("To connect it again");
  });

  it("sends the person to their computer to connect, and offers no way to connect here", async () => {
    host([]);
    await render();

    expect(text()).toContain("You approve each site once.");
    expect(text()).toContain("Connect Chrome from Opensteer on your computer");
    expect(text()).not.toMatch(/invitation|Copy a login|Create/i);
    expect(document.querySelectorAll("button")).toHaveLength(0);
  });

  it("shows each Chrome's presence, renames it, and disconnects only after the warning", async () => {
    const { dispatch, get } = host([
      {
        connected: true,
        createdAt: "2026-09-20T10:00:00.000Z",
        id: mac,
        lastSeenAt: null,
        name: "Chrome on Mac",
      },
      {
        connected: false,
        createdAt: "2026-09-20T10:00:00.000Z",
        id: laptop,
        lastSeenAt: "2026-09-01T10:00:00.000Z",
        name: "Work laptop",
      },
    ]);
    await render();

    expect(document.querySelector('[aria-label="Chrome on Mac, Online"]')).not.toBeNull();
    expect(text()).toContain("Offline · seen");

    await press("Rename Chrome on Mac");
    const field = document.querySelector('input[aria-label="Name"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(field, "Studio Chrome");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Save");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Studio Chrome",
        sourceId: mac,
        type: "browser.source.rename",
      }),
    );

    await press("Disconnect Work laptop");
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "browser.source.revoke" }),
    );
    expect(state.alert?.message).toContain("Browsers already signed in stay signed in.");
    await act(async () =>
      state.alert?.buttons.find((item) => item.text === "Disconnect")?.onPress?.(),
    );
    await flush();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: laptop, type: "browser.source.revoke" }),
    );
    expect(state.announce).toHaveBeenCalledWith("Work laptop disconnected.");
    expect(get.mock.calls.length).toBeGreaterThan(1);
  });

  it("lists allowed sites and removes one", async () => {
    const { dispatch } = host(
      [
        {
          connected: true,
          createdAt: "2026-09-20T10:00:00.000Z",
          id: mac,
          lastSeenAt: null,
          name: "Chrome on Mac",
        },
      ],
      [grant("https://github.com", "2026-09-22T10:00:00.000Z"), grant("https://example.com")],
    );
    await render();

    // Each site is drawn the one way; what a person reads, in order, is its own name once.
    expect(text()).toContain(addressWords("github.com"));
    const body = addressValue(text());
    expect(body.indexOf("example.com")).toBeLessThan(body.indexOf("github.com"));
    expect(body.match(/github\.com/g)).toHaveLength(1);
    expect(body).toContain("Not used yet");
    expect(body).toContain("Last signed in");

    await press("Remove github.com");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        site: "https://github.com",
        type: "browser.site.remove",
      }),
    );
    expect(state.announce).toHaveBeenCalledWith(
      "github.com removed. Your agent asks before using it again.",
    );
  });
});

it("stops polling under another screen and rereads immediately on return", async () => {
  vi.useFakeTimers();
  const { get } = host([]);
  await render();
  expect(get).toHaveBeenCalledTimes(1);
  const focus = async (focused: boolean) => {
    state.focused = focused;
    await act(async () =>
      roots[0]!.render(<ChromeScreen route={{ params: { deploymentId: "deployment-a" } }} />),
    );
    await flush();
  };
  await focus(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(get).toHaveBeenCalledTimes(1);
  await focus(true);
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(get).toHaveBeenCalledTimes(3);
});
