// @vitest-environment happy-dom
import type { ConnectSheetTab } from "./external-agent-setup-sheet.js";
import { claudeConnectorLink, setupPrompt } from "@opensteer/client/host";
import type { ConnectPicked } from "./connect-agent-flow.js";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({
  state: null as ((state: string) => void) | null,
  copy: vi.fn<(address: string) => Promise<boolean>>(),
  open: vi.fn(async (_url: string) => undefined),
}));

vi.mock("expo-clipboard", () => ({ setStringAsync: actions.copy }));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  AppState: {
    addEventListener: (_: string, handler: (state: string) => void) => {
      actions.state = handler;
      return {
        remove: () => {
          actions.state = null;
        },
      };
    },
  },
  Linking: { openURL: actions.open },
  Text: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../theme.js", () => ({ color: {}, material: {}, radius: {}, space: {} }));
vi.mock("../ui/primitives.js", () => ({
  PrimaryButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
  AppText: ({ children, selectable }: { children: ReactNode; selectable?: boolean }) =>
    selectable ? <code>{children}</code> : <span>{children}</span>,
  CodeBlock: ({ text }: { text: string }) => <code>{text}</code>,
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));

const { ConnectAgentSheet } = await import("./external-agent-setup-sheet.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const address = "https://home.example/mcp";

function ReachableSheet({
  onExpect,
  connected,
}: {
  onExpect: (id: string | null) => void;
  connected: boolean;
}) {
  const [picked, setPicked] = useState<ConnectPicked>(null);
  const [waiting, setWaiting] = useState(false);
  const [tab, setTab] = useState<ConnectSheetTab>("agent");
  return (
    <ConnectAgentSheet
      address={address}
      arrived={null}
      connected={connected ? { label: "ChatGPT" } : null}
      made={null}
      onClose={vi.fn()}
      onAI={vi.fn()}
      onExpect={(id) => {
        setWaiting(true);
        onExpect(id);
      }}
      onPick={setPicked}
      onSignIn={null}
      onTab={setTab}
      onUseToken={vi.fn()}
      open
      picked={picked}
      quiet={null}
      reach={{
        kind: "ready",
        personal: true,
        reach: "internet",
        url: address,
        thisComputer: null,
      }}
      refused={null}
      tab={tab}
      waiting={waiting}
    />
  );
}

function sheet() {
  const element = document.createElement("div");
  const root = createRoot(element);
  const press = (label: string) =>
    act(async () => {
      const button = [...element.querySelectorAll("button")].find((item) =>
        item.textContent?.startsWith(label),
      );
      if (!button) throw new Error("Missing " + label);
      button.click();
    });
  const expectAgent = vi.fn();
  return {
    element,
    press,
    expectAgent,
    render: (connected = false) =>
      act(async () => root.render(<ReachableSheet connected={connected} onExpect={expectAgent} />)),
    close: () => {
      act(() => root.unmount());
      vi.clearAllMocks();
    },
  };
}

it("shows the internet address in URL and Prompt after Another agent", async () => {
  const { element, press, render, close } = sheet();
  try {
    await render();
    expect(element.querySelector("code")).toBeNull();
    await press("Another agent");
    await press("URL");
    expect(element.querySelector("code")?.textContent).toBe(address);
    await press("Prompt");
    expect(element.querySelector("code")?.textContent).toBe(setupPrompt(address));
    expect(element.querySelector("code")?.textContent).toContain(address);
  } finally {
    close();
  }
});

it("opens Claude with the address filled in", async () => {
  const { element, press, render, close, expectAgent } = sheet();
  try {
    await render();
    expect(element.querySelector('[aria-label="Open Claude’s site"]')?.textContent).toBe("Claude");
    await press("Claude");
    expect(expectAgent).toHaveBeenCalledExactlyOnceWith("claude");
    expect(actions.copy).not.toHaveBeenCalled();
    expect(actions.open).toHaveBeenCalledExactlyOnceWith(claudeConnectorLink(address));
  } finally {
    close();
  }
});

it.each([true, false])(
  "copies before opening and checks the Home on return (copied: %s)",
  async (copied) => {
    const { element, press, render, close, expectAgent } = sheet();
    if (copied) actions.copy.mockResolvedValueOnce(true);
    else actions.copy.mockRejectedValueOnce(new Error("blocked"));
    try {
      await render();
      await press("ChatGPT");
      expect(element.querySelector("code")?.textContent).toBe(address);
      expect(element.textContent).toContain(
        "Works on the web with ChatGPT Business, Enterprise and Edu.",
      );
      expect(element.textContent).not.toContain("On other plans");
      await press("Can't find it?");
      expect(element.textContent).toContain(
        "On other plans it depends on ChatGPT. If you don't find it there, use Codex with a ChatGPT plan that includes it.",
      );
      expect(element.textContent!.indexOf("An admin allows")).toBeGreaterThan(
        element.textContent!.indexOf("Codex"),
      );
      expect(element.textContent).toContain("Server URL");
      expect(element.textContent).toContain("Install plugin and Connect");
      expect(element.textContent).toContain(
        "ChatGPT shows its own risk warning; read it. On Opensteer's next page you choose what ChatGPT may use here.",
      );
      expect(actions.open).not.toHaveBeenCalled();
      expect(actions.copy).not.toHaveBeenCalled();
      expect(expectAgent).not.toHaveBeenCalled();
      expect(element.textContent).not.toContain("Open ChatGPT");
      await press("Copy address");
      expect(actions.open).not.toHaveBeenCalled();
      expect(expectAgent).not.toHaveBeenCalled();
      expect(element.textContent).toContain(
        copied ? "Copied" : "Copy was blocked. Select the address and copy it by hand.",
      );
      expect(element.textContent?.includes("Copied")).toBe(copied);
      expect(element.textContent).not.toContain("Copy address");
      await press("Open ChatGPT");
      expect(expectAgent).toHaveBeenCalledExactlyOnceWith("chatgpt");
      expect(actions.copy).toHaveBeenCalledExactlyOnceWith(address);
      expect(actions.open).toHaveBeenCalledExactlyOnceWith("https://chatgpt.com/plugins");
      expect(element.textContent).toContain("Waiting for ChatGPT…");
      expect(element.querySelector("code")?.textContent).toBe(address);
      await act(async () => actions.state?.("active"));
      expect(element.textContent).toContain("ChatGPT isn’t connected yet.");
      expect(element.textContent).toContain("Copy address");
      expect(element.textContent).not.toContain("Waiting for ChatGPT");
      actions.copy.mockResolvedValueOnce(true);
      await press("Copy address");
      await press("Open ChatGPT");
      await render(true);
      await act(async () => actions.state?.("active"));
      expect(element.textContent).toContain("is connected.");
      expect(element.textContent).not.toContain("Copy address");
    } finally {
      close();
    }
  },
);
