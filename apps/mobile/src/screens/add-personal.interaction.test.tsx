// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientOperationError } from "@opensteer/client/connections";
import { AddPersonalScreen } from "./add-personal.js";
import { addressWords } from "../ui/address-words.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const code = `osp_${"Ab3_-".repeat(8)}xyz`;
const origin = "https://studio-mac.tailnet.ts.net";
const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";

const state = vi.hoisted(() => ({
  params: undefined as { code?: string | undefined; origin?: string | undefined } | undefined,
  navigation: {
    goBack: vi.fn(),
    navigate: vi.fn(),
    setParams: vi.fn(),
  },
  verify: vi.fn(),
  add: vi.fn(),
  reset: vi.fn(),
  client: {
    catalog: {},
    openDeployment: vi.fn().mockResolvedValue(undefined),
    reconcile: vi.fn().mockResolvedValue(undefined),
    sessionExchange: {},
    sessions: {},
  },
}));

// The platform's own menu, as its options: one button each.
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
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
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => state.navigation,
  useRoute: () => ({ params: state.params }),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (input: { default?: unknown }) => input.default },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../ui/primitives.js", () => ({
  DisplayTitle: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Field: ({ label, input }: { label: string; input: { value?: string } }) => (
    <label>
      {label}
      <input readOnly value={input.value} />
    </label>
  ),
  Notice: ({ detail }: { detail: string }) => <span>{detail}</span>,
  PrimaryButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
  RowGroup: ({ children }: { children: readonly ReactNode[] }) => <div>{children}</div>,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/mobile-client-context.js", () => ({ useMobileClient: () => state.client }));
vi.mock("./add-deployment.js", () => ({ DeploymentDoorSymbol: () => null }));
vi.mock("../navigation-ref.js", () => ({ resetToDeployment: state.reset }));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../client/add-deployment.js", () => ({
  addPersonalDeployment: state.add,
  defaultDeploymentName: () => "Personal computer",
  verifyPersonalDeployment: state.verify,
}));

afterEach(() => {
  state.params = undefined;
  vi.clearAllMocks();
});

/** The screen's Connect, by its name: each address on it also offers Copy. */
function connectButton(container: Element): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Connect",
  );
  if (!found) throw new Error("Missing Connect");
  return found;
}

describe("pairing a computer from its code", () => {
  it("keeps a second pairing offer when the first pairing completes late", async () => {
    const verified = { discovery: { canonicalOrigin: origin, deploymentId }, endpoint: { origin } };
    state.verify.mockResolvedValue(verified);
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    state.add.mockReturnValueOnce(pending).mockResolvedValue(undefined);
    state.params = { code, origin };
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<AddPersonalScreen />));
      await act(async () => connectButton(container).click());
      expect(state.add).toHaveBeenCalledTimes(1);
      const secondOrigin = "https://second.tailnet.ts.net";
      const secondCode = `${code}second`;
      state.params = { code: secondCode, origin: secondOrigin };
      await act(async () => root.render(<AddPersonalScreen />));
      await act(async () => {
        resolve();
        await pending;
      });
      expect(state.reset).not.toHaveBeenCalled();
      expect(state.client.openDeployment).not.toHaveBeenCalled();
      expect(container.textContent).toContain(addressWords(secondOrigin));
      await act(async () => connectButton(container).click());
      expect(state.add).toHaveBeenLastCalledWith(
        expect.objectContaining({ pairingCode: secondCode }),
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the address and pairs only after the person confirms", async () => {
    const verified = {
      discovery: { canonicalOrigin: origin, deploymentId },
      endpoint: { origin },
    };
    state.verify.mockResolvedValue(verified);
    state.add.mockResolvedValue(undefined);
    state.params = { code, origin };
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<AddPersonalScreen />));

      expect(container.textContent).toContain(addressWords("studio-mac.tailnet.ts.net"));
      expect(container.textContent).not.toContain(code);
      // The code leaves the navigation state as soon as the form has it.
      expect(state.navigation.setParams).toHaveBeenCalledWith({
        code: undefined,
        origin: undefined,
      });
      // Nothing reaches the address, and nothing is redeemed, before Connect.
      expect(state.verify).not.toHaveBeenCalled();
      expect(state.add).not.toHaveBeenCalled();

      const connect = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Connect",
      );
      expect(connect, "Missing Connect").toBeDefined();
      await act(async () => connect!.click());

      expect(state.verify).toHaveBeenCalledWith(expect.objectContaining({ origin }));
      expect(state.add).toHaveBeenCalledWith(
        expect.objectContaining({ pairingCode: code, verified }),
      );
      expect(state.reset).toHaveBeenCalledWith(deploymentId);
    } finally {
      await act(async () => root.unmount());
    }
  });
  it("asks for an app update when the computer runs a newer Opensteer", async () => {
    state.verify.mockResolvedValue({
      discovery: { canonicalOrigin: origin, deploymentId },
      endpoint: { origin },
    });
    state.add.mockRejectedValue(
      new ClientOperationError("Update Opensteer to connect to this Host.", "blocked", {
        code: "bad_request",
        reason: "unsupported-version",
      }),
    );
    state.params = { code, origin };
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<AddPersonalScreen />));
      await act(async () => connectButton(container).click());

      expect(container.textContent).toContain(
        "That computer runs a newer Opensteer. Update Opensteer to connect this phone.",
      );
      expect(container.textContent).not.toContain("Couldn't reach that computer");
      expect(state.reset).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
