import { testHostConnection } from "@opensteer/client/test-support";
// @vitest-environment happy-dom
import { RunnerIdSchema } from "@opensteer/core";
import { BrowserPreferences, HostClientRequestError } from "@opensteer/client/host";
import { tabStoreFixture } from "@opensteer/client/test-support";

import type { ReactNode } from "react";
import { CopyResult } from "./new-profile.js";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  alert: null as null | {
    buttons: { onPress?: () => void; text: string }[];
    message: string;
    title: string;
  },
  hostClient: null as unknown,
  popUps: { done: vi.fn(), failed: vi.fn() },
  navigate: vi.fn(),
}));

vi.mock("../ui/pop-up.js", () => ({ usePopUps: () => state.popUps }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: state.navigate }),
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  Alert: {
    alert: (_title: string, message: string, buttons: { onPress?: () => void; text: string }[]) => {
      state.alert = { buttons, message, title: _title };
    },
  },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: ({
    accessibilityLabel,
    children,
    onPress,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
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
vi.mock("../theme.js", () => ({
  color: {},
  controlFontScaleLimit: 1.5,
  material: { mark: {} },
  radius: {},
  space: {},
  touchTarget: 44,
  type: {},
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: ({
    accessibilityLabel,
    children,
    options,
  }: {
    accessibilityLabel: string;
    children: ReactNode;
    options: { id: string; label: string; onPress: () => void; disabled: boolean }[];
  }) => (
    <div aria-label={accessibilityLabel}>
      {children}
      {options.map((o) => (
        <button
          key={o.id}
          aria-label={`Choose ${o.label}`}
          disabled={o.disabled}
          onClick={o.onPress}
        >
          {o.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    children,
    actions,
    onPressAction,
  }: {
    children?: ReactNode;
    actions: { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div>
      {children}
      {actions.map(({ id, title }) => (
        <button
          key={id}
          aria-label={`Choose ${title}`}
          onClick={() => onPressAction({ nativeEvent: { event: id } })}
        >
          {title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => state.hostClient),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ openDeployment: vi.fn() }),
  useMobileState: () => ({
    rows: [{ deploymentId: "deployment-a", name: "Home", signIn: null }],
    selection: { deploymentId: "deployment-a", hostClient: state.hostClient },
  }),
}));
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
    SwitchRow: ({
      label,
      value,
      disabled,
      onChange,
    }: {
      label: string;
      value: boolean;
      disabled?: boolean;
      onChange: (value: boolean) => void;
    }) => (
      <button aria-label={label} disabled={disabled} onClick={() => onChange(!value)}>
        {value ? "Allowed" : "Not allowed"}
      </button>
    ),
  };
});

const { BrowserProfilesScreen } = await import("./browser-profiles.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  state.popUps.done.mockClear();
  state.popUps.failed.mockClear();
  state.alert = null;
});

async function render(): Promise<() => Promise<void>> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const paint = () =>
    root.render(<BrowserProfilesScreen route={{ params: { deploymentId: "deployment-a" } }} />);
  await act(async () => paint());
  return async () => {
    await act(async () => paint());
  };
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
}

function text(): string {
  return document.body.textContent ?? "";
}

function host(empty = false) {
  let snapshot = {
    connection: "connected",
    deploymentId: "deployment-a",
    network: "online",
    session: "authenticated",
    user: { id: "user-a" },
    browserProfiles: empty
      ? []
      : [
          { id: "bpr_work", name: "Work", revision: 1 },
          { id: "bpr_personal", name: "Personal", revision: 1 },
        ],
    browserProfileDeletions: [] as {
      profileId: string;
      computerId: string;
      state: "pending-computer" | "pending-restart";
    }[],
    engineSignInProfiles: [] as { id: string; name: string; homeRunnerId: string }[],
    browserSessions: [],
    browserPlacements: [],
    machines: [
      {
        id: "computer-delete",
        selfRunnerId: RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888"),
        name: "Studio Mac",
        status: "offline",
      },
      {
        id: "restart-device",
        selfRunnerId: RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999"),
        name: "Desk Mac",
        status: "online",
      },
    ],
    tabs: tabStoreFixture([]),
  };
  const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
  const listeners = new Set<() => void>();
  const browserPreferences = new BrowserPreferences();
  const client = {
    browserPreferences,
    dispatch,
    watchPersonalResource: () => () => {},
    subscribeConnectionsChanged: () => () => {},
    subscribePluginsChanged: () => () => {},
    getAccess: async () => ({
      reach: {
        browsers: [
          {
            profileId: "bpr_work",
            withoutAsking: ["one"],
            agents: [{ connectionId: "one", name: "Helper" }],
          },
        ],
      },
    }),
    rpc: { "browser.sources.get": async () => ({ ok: true, data: { sources: [] } }) },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  Object.assign(client, { connection: testHostConnection(client as never) });
  state.hostClient = client;
  return {
    client,
    browserPreferences,
    dispatch,
    snapshot,
  };
}

async function typeName(name: string): Promise<void> {
  const field = document.querySelector('input[aria-label="Name"]');
  if (!(field instanceof HTMLInputElement)) throw new Error("Name field missing");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, name);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("mobile browser profiles", () => {
  it("lists names and access, renames, and confirms before deleting", async () => {
    const { browserPreferences, dispatch } = host();
    browserPreferences.pickBrowser({ kind: "profile", profileId: "bpr_work" });
    await render();
    expect(text()).not.toContain("Opensteer can use every profile.");
    expect(text().indexOf("Personal")).toBeLessThan(text().indexOf("Work"));
    await press("Work");
    await press("Browsing history for Work");
    expect(state.navigate).toHaveBeenCalledWith("BrowserHistory", {
      deploymentId: "deployment-a",
      profileId: "bpr_work",
    });
    await press("Rename Work");
    await typeName("Studio");
    await press("Save");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "browser.profile.rename",
        profileId: "bpr_work",
        name: "Studio",
        idempotencyKey: expect.any(String),
      }),
    );
    await press("Delete Work");
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "browser.profile.delete" }),
    );
    expect(state.alert?.title).toBe("Delete “Work”?");
    expect(state.alert?.message).toBe(
      "Its sign-ins and site data are erased from this Opensteer. This can’t be undone.",
    );
    await act(async () =>
      state.alert?.buttons.find((entry) => entry.text === "Delete")?.onPress?.(),
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "browser.profile.delete",
        profileId: "bpr_work",
        idempotencyKey: expect.any(String),
      }),
    );
    // New tabs and links stop asking for what is gone.
    expect(browserPreferences.browserChoice).toBeNull();
  });

  it("says why a cloud browser cannot open, and what the others use", async () => {
    const { snapshot } = host();
    const computerId = "restart-device";
    const place = (browserId: string, profileId: string) => ({ browserId, computerId, profileId });
    const placement = (missing?: string) => ({
      kind: "runner",
      runnerId: computerId,
      available: true,
      hosted: place("main", "bpr_work"),
      hostedOthers: [{ ...place("two", "bpr_personal"), missing }],
    });
    Object.assign(snapshot, {
      browserPlacements: [placement("erased")],
      browserExit: {
        browserId: "main",
        version: 1,
        appliedVersion: null,
        mutable: true,
        health: "asleep",
        selected: { kind: "device", deviceId: computerId, revision: 1 },
        devices: [{ deviceId: computerId, revision: 1, enabled: true, online: false, up: false }],
      },
    });
    const repaint = await render();
    expect(text()).toContain("Your other cloud browsers use the managed connection.");
    await press("Work");
    expect(document.querySelector('[aria-label="Rename Work"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="Delete Work"]')).toBeNull();
    expect(text().split("This cloud browser was erased.")).toHaveLength(2);
    Object.assign(snapshot, { browserPlacements: [placement()] });
    await repaint();
    expect(text()).not.toContain("was erased");
  });

  it("lists a device's AI engine sign-in to erase, with no name, history or rename", async () => {
    const { dispatch, snapshot } = host();
    snapshot.engineSignInProfiles = [
      {
        id: "bpr_engine",
        name: "Harness sign-in",
        homeRunnerId: "rnr_99999999-9999-4999-8999-999999999999",
      },
    ];
    await render();
    expect(text()).not.toContain("Harness sign-in");
    await press("AI engine sign-in, on Desk Mac");
    expect(text()).not.toContain("Rename");
    expect(text()).not.toContain("Browsing history");
    await press("Erase AI engine sign-in on Desk Mac");
    expect(dispatch).not.toHaveBeenCalled();
    expect(state.alert?.title).toBe("Erase AI engine sign-in on Desk Mac?");
    await act(async () =>
      state.alert?.buttons.find((entry) => entry.text === "Erase sign-in")?.onPress?.(),
    );
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "browser.profile.delete", profileId: "bpr_engine" }),
    );
  });

  it("shows pending disk erasure after profiles leave the list", async () => {
    const { snapshot } = host(true);
    snapshot.browserProfileDeletions = [
      {
        profileId: "bpr_deleted_offline",
        computerId: RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888"),
        state: "pending-computer",
      },
      {
        profileId: "bpr_deleted_restart",
        computerId: RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999"),
        state: "pending-restart",
      },
    ];
    const repaint = await render();
    expect(text()).toContain("Will be erased when Studio Mac is back online");
    expect(text()).toContain("Erased after Opensteer restarts on Desk Mac");
    expect(document.querySelectorAll('[aria-label^="Delete "]')).toHaveLength(0);
    snapshot.browserProfileDeletions = [];
    await repaint();
    expect(text()).not.toContain("Deleted profile");
  });

  it("says that there is no room, and creates none", async () => {
    const { dispatch, snapshot } = host();
    const computerId = "rnr_88888888-8888-4888-8888-888888888888";
    const hosted = { browserId: "main", computerId, profileId: "bpr_work" };
    const placement = { kind: "runner", runnerId: computerId, available: true, hosted };
    Object.assign(snapshot, {
      browserProfileHomes: [computerId],
      browserPlacements: [{ ...placement, hostedRoom: 0 }],
    });
    const repaint = await render();
    expect(document.querySelector('[aria-label="New profile"]')).toBeNull();
    const words = "This Cloud Computer has room for one browser profile.";
    expect(text()).toContain(words);
    expect(dispatch).not.toHaveBeenCalled();
    Object.assign(snapshot, { browserPlacements: [{ ...placement, hostedRoom: 1 }] });
    await repaint();
    expect(text()).not.toContain(words);
    await press("New profile");
    await typeName("Shop");
    Object.assign(snapshot, { browserPlacements: [{ ...placement, hostedRoom: 0 }] });
    await repaint();
    expect(button("Create").disabled).toBe(true);
    Object.assign(snapshot, { browserPlacements: [{ ...placement, hostedRoom: 1 }] });
    await repaint();
    await press("Create");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("shows another device’s progress and a refusal after opening Settings again", async () => {
    const { snapshot, dispatch } = host();
    const copy = { id: "cat_one", from: "bpr_personal", to: "bpr_work", state: "running" };
    Object.assign(snapshot, { browserSignInCopies: [copy] });
    const repaint = await render();
    expect(text()).toContain("Copying sign-ins from Personal…");
    Object.assign(snapshot, {
      browserSignInCopies: [
        {
          ...copy,
          state: "failed",
          reason: "runner_offline",
          settledAt: "2026-12-26T13:52:00.000Z",
        },
      ],
    });
    await repaint();
    expect(text()).toContain("Check that both browsers are online.");
    await press("Done");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "browser.sign-in.copy.dismiss", attemptId: copy.id }),
    );
  });

  it("keeps Chrome’s given name once beside the other sources", async () => {
    const { client, snapshot } = host();
    Object.assign(snapshot, { browserSignInCopyAvailable: true });
    Object.assign(client.rpc, {
      "browser.sources.get": async () => ({
        ok: true,
        data: { sources: [{ name: "Chrome on Mac", id: "chrome", connected: true }] },
      }),
    });
    await render();
    await press("New profile");
    expect(button("Choose Chrome (Mac)")).toBeDefined();
  });

  it("only reopens the named browser after confirming unsaved work and disables a second update", async () => {
    const page = document.createElement("div");
    document.body.append(page);
    const root = createRoot(page);
    roots.push(root);
    const reopen = vi.fn();
    const paint = async (pending: boolean) => {
      await act(async () =>
        root.render(
          <CopyResult
            result={{ to: "profile", error: "Outdated", update: { name: "Work", pending, reopen } }}
          />,
        ),
      );
    };
    await paint(false);
    await press("Update…");
    expect(page.textContent).toContain("Reopening Work may discard unsaved form entries.");
    await press("Cancel");
    expect(reopen).not.toHaveBeenCalled();
    await press("Update…");
    await press("Update and reopen");
    expect(reopen).toHaveBeenCalledTimes(1);
    await paint(true);
    expect(button("Updating…").disabled).toBe(true);
    await press("Updating…");
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(page.textContent).not.toContain("Retry copy");
  });

  it("offers no copy when only the destination exists", async () => {
    const { snapshot } = host();
    snapshot.browserProfiles.pop();
    Object.assign(snapshot, { browserSignInCopyAvailable: true });
    await render();
    await press("Work");
    expect(document.querySelector('[aria-label="Copy sign-ins to Work"]')).toBeNull();
  });

  it("copies into the chosen profile only after warning about replacement and choosing a source", async () => {
    const { dispatch, snapshot } = host();
    Object.assign(snapshot, { browserSignInCopyAvailable: true });
    await render();
    await press("Work");
    await press("Copy sign-ins to Work");
    expect(text()).toContain("Replaces matching sign-ins in Work.");
    expect(text()).toContain("“Helper” can use these sign-ins without Opensteer asking.");
    expect(button("Copy").disabled).toBe(true);
    expect(document.querySelector('[aria-label="Choose Work"]')).toBeNull();
    await press("Choose Personal");
    expect(text()).toContain(
      "Copies cookies and other data for all available sites. Some sites require a new sign-in on each computer.",
    );
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockResolvedValueOnce({
      type: "browser.sign-in.copy",
      copied: 1,
      skipped: [],
    } as never);
    await press("Copy");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "browser.sign-in.copy",
        from: "bpr_personal",
        to: "bpr_work",
      }),
    );
    expect(text()).toContain("Copied data for 1 site. You may still need to sign in.");
  });

  it.each([false, true])(
    "gives one quiet completion notice only after leaving Settings (left %s)",
    async (left) => {
      const { dispatch, snapshot } = host();
      Object.assign(snapshot, { browserSignInCopyAvailable: true });
      const deferred = Promise.withResolvers<{ type: string }>();
      dispatch.mockReturnValueOnce(deferred.promise);
      await render();
      await press("Work");
      await press("Copy sign-ins to Work");
      await press("Choose Personal");
      await press("Copy");
      if (left) act(() => roots.pop()!.unmount());
      const receipt = { type: "browser.sign-in.copy", copied: 2, skipped: [] };
      await act(async () => deferred.resolve(receipt));
      expect(state.popUps.done).toHaveBeenCalledTimes(left ? 1 : 0);
      expect(state.popUps.failed).not.toHaveBeenCalled();
    },
  );
  it("keeps progress and the unknown result on a collapsed destination without offering a repeat", async () => {
    const { dispatch, snapshot } = host();
    Object.assign(snapshot, { browserSignInCopyAvailable: true });
    const deferred = Promise.withResolvers<never>();
    dispatch.mockReturnValueOnce(deferred.promise);
    await render();
    await press("Work");
    await press("Copy sign-ins to Work");
    await press("Choose Personal");
    await press("Copy");
    await press("Work");
    expect(text()).toContain("Copying sign-ins…");
    await act(async () => deferred.reject(new Error("lost reply")));
    expect(text()).toContain("Check the profile before copying again.");
    await press("Work");
    expect(document.querySelector('[aria-label="Retry copy"]')).toBeNull();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("names the computer just once when all profiles live there", async () => {
    const { snapshot } = host();
    for (const profile of snapshot.browserProfiles)
      Object.assign(profile, { homeRunnerId: snapshot.machines[1]!.selfRunnerId });
    await render();
    expect(text().match(/Desk Mac/g)).toHaveLength(1);
    expect(button("Work, on Desk Mac")).toBeDefined();
  });

  it("shows the computer beside the sign-in choice and respects a different selection", async () => {
    const { dispatch, snapshot } = host();
    const [mac, main] = snapshot.machines;
    Object.assign(main!, { kind: "home" });
    Object.assign(snapshot.browserProfiles[0]!, { homeRunnerId: main!.selfRunnerId });
    Object.assign(snapshot, {
      browserProfileHomes: [mac!.selfRunnerId, main!.selfRunnerId],
      browserSignInCopyAvailable: true,
    });
    await render();
    expect(text().match(/Desk Mac/g)).toHaveLength(1);
    await press("New profile");
    expect(document.querySelector('[aria-label="Create on Desk Mac"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="With sign-ins from None"]')).not.toBeNull();
    await press("Choose Studio Mac");
    await typeName("Travel");
    dispatch.mockResolvedValueOnce({
      type: "browser.profile.create",
      profile: { id: "bpr_new" },
    } as never);
    await press("Create");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input: { name: "Travel", homeRunnerId: mac!.selfRunnerId } }),
    );
    await press("New profile");
    expect(document.querySelector('[aria-label="Create on Desk Mac"]')).not.toBeNull();
  });

  it("requires a fresh choice when the default computer moves during creation", async () => {
    const { dispatch, snapshot } = host();
    const [mac, main] = snapshot.machines;
    Object.assign(main!, { kind: "home" });
    Object.assign(snapshot, {
      browserSignInCopyAvailable: true,
      browserProfileHomes: [main!.selfRunnerId, mac!.selfRunnerId],
    });
    const repaint = await render();
    await press("New profile");
    await typeName("Studio");
    await press("Choose Personal");
    expect(button("Create").disabled).toBe(false);
    Object.assign(snapshot, { browserProfileHomes: [mac!.selfRunnerId] });
    await repaint();
    expect(text()).toContain("The computer changed. Choose a source again or select None.");
    expect(button("Create").disabled).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    await press("Choose None");
    expect(button("Create").disabled).toBe(false);
  });

  async function newProfileWithSavedRefusal(reason: string) {
    const { client, dispatch, snapshot } = host();
    Object.assign(snapshot, { browserSignInCopyAvailable: true });
    const profile = { id: "bpr_cloud", name: "Cloud", revision: 1 };
    const repaint = await render();
    await press("New profile");
    await typeName(profile.name);
    await press("Choose Personal");
    const reply = Promise.withResolvers<never>();
    dispatch
      .mockResolvedValueOnce({ type: "browser.profile.create", profile } as never)
      .mockReturnValueOnce(reply.promise);
    await press("Create");
    snapshot.browserProfiles.push(profile);
    const copy = { id: "cat_first", from: "bpr_personal", to: profile.id, state: "failed", reason };
    Object.assign(snapshot, {
      browserPlacements: [{ hosted: { browserId: "target", profileId: profile.id } }],
      browserSignInCopies: [copy],
    });
    await repaint();
    const dismiss = async () => {
      await press("Done");
      Object.assign(snapshot, { browserSignInCopies: [] });
      await repaint();
    };
    const replace = async () => {
      Object.assign(snapshot, { browserSignInCopies: [{ ...copy, id: "cat_next" }] });
      await repaint();
    };
    return { client, reply, dismiss, replace };
  }

  it.each([false, true])(
    "silences the late reply after Done on a new profile’s saved result (left %s)",
    async (left) => {
      const { reply, dismiss } = await newProfileWithSavedRefusal("runner_offline");
      expect(text()).toContain("Check that both browsers are online.");
      await dismiss();
      if (left) act(() => roots.pop()!.unmount());
      await act(async () => reply.reject(new Error("lost reply")));
      expect(state.popUps.failed).not.toHaveBeenCalled();
      expect(text()).not.toContain("Check the profile before copying again.");
      expect(text()).not.toContain("Check that both browsers are online.");
    },
  );

  it.each([
    "before the reply",
    "during the check",
    "later refusal",
    "leave Settings",
    "stay in Settings",
  ])("offers a browser update only for a refusal still on screen (%s)", async (when) => {
    const reason = "cloud-browser-outdated-target";
    const { client, reply, dismiss, replace } = await newProfileWithSavedRefusal(reason);
    const offer = Promise.withResolvers<string>();
    const check = vi.fn(async (_input: unknown, _options: { signal: AbortSignal }) => ({
      ok: true,
      data: { waiting: "update", update: await offer.promise },
    }));
    Object.assign(client.rpc, { "browser.hosted.open": check });
    if (when === "before the reply") await dismiss();
    await act(async () =>
      reply.reject(
        new HostClientRequestError({ code: "conflict", status: 409, message: "private", reason }),
      ),
    );
    expect(check).toHaveBeenCalledTimes(when === "before the reply" ? 0 : 1);
    if (when === "during the check") {
      await dismiss();
      expect(check.mock.calls[0]![1].signal.aborted).toBe(true);
    }
    if (when === "later refusal") await replace();
    if (when === "leave Settings") act(() => roots.pop()!.unmount());
    await act(async () => offer.resolve("a".repeat(32)));
    expect(text().includes("To copy sign-ins, update Cloud.")).toBe(when === "stay in Settings");
    expect(state.popUps.failed).toHaveBeenCalledTimes(when === "leave Settings" ? 1 : 0);
  });

  it("keeps the new profile after a lost reply and requires new consent", async () => {
    const { dispatch, snapshot } = host();
    Object.assign(snapshot, { browserSignInCopyAvailable: true });
    const profile = { id: "bpr_cloud", name: "Cloud", revision: 1 };
    const repaint = await render();
    await press("New profile");
    await typeName(profile.name);
    expect(text()).toContain("With sign-ins from");
    await press("Choose Personal");
    dispatch
      .mockResolvedValueOnce({ type: "browser.profile.create", profile } as never)
      .mockRejectedValueOnce(new Error("lost reply"));
    await press("Create");
    snapshot.browserProfiles.push(profile);
    await repaint();
    expect(text()).toContain("confirm the sign-ins were copied");
    expect(text()).not.toContain("lost reply");
    expect(dispatch).toHaveBeenCalledTimes(2);
    dispatch.mockResolvedValueOnce({
      type: "browser.sign-in.copy",
      copied: 2,
      skipped: [{ site: "https://shop.test", reason: "not-allowed" }],
    } as never);
    expect(text()).toContain("Check the profile before copying again.");
    expect(document.querySelector('[aria-label="Retry copy"]')).toBeNull();
    await press("Cloud");
    await press("Copy sign-ins to Cloud");
    expect(button("Copy").disabled).toBe(true);
    await press("Choose Personal");
    await press("Copy");
    const copy = { type: "browser.sign-in.copy", from: "bpr_personal", to: profile.id };
    expect(dispatch.mock.calls.map(([c]) => c)).toMatchObject([
      { type: "browser.profile.create" },
      copy,
      copy,
    ]);
    expect(text()).toContain("Skipped shop.test (not allowed).");
    await press("Done");
    expect(text()).not.toContain("Skipped shop.test");
    expect(text()).not.toContain("confirm the sign-ins were copied");
    await press("New profile");
    expect(document.querySelector('[aria-label="With sign-ins from None"]')).not.toBeNull();
  });

  it("creates from the empty state and shows mutation failures inline", async () => {
    const { dispatch } = host(true);
    await render();
    expect(text()).toContain("No profiles yet.");
    await press("New profile");
    expect(text()).not.toContain("With sign-ins from");
    await typeName("Travel");
    dispatch.mockRejectedValueOnce(new Error("Try again later"));
    await press("Create");
    expect(text()).toContain("Couldn't confirm the profile was created.");
    expect(text()).not.toContain("Try again later");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "browser.profile.create",
        input: { name: "Travel" },
        idempotencyKey: expect.stringContaining("browser-profile"),
      }),
    );
  });
});
