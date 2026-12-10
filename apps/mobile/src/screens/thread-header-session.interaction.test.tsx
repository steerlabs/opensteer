// @vitest-environment happy-dom

import type { HostClient } from "@opensteer/client/host";
import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionHeader, ThreadHeaderState } from "../thread/thread-pane.js";

const harness = vi.hoisted(() => ({
  setOptions: vi.fn(),
  navigate: vi.fn(),
  showTab: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: (props: { accessibilityLabel?: string; children?: ReactNode; testID?: string }) => (
    <div aria-label={props.accessibilityLabel} data-testid={props.testID}>
      {props.children}
    </div>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {},
  useNavigation: () => ({ navigate: harness.navigate, setOptions: harness.setOptions }),
}));
vi.mock("../tabs/viewer-open.js", () => ({ useShowTab: () => harness.showTab }));
vi.mock("../thread/thread-pane.js", () => ({ sameThreadHeader: () => false }));
vi.mock("../thread/task-status.js", () => ({ TaskStateIndicator: () => null }));
vi.mock("../thread/thread-menu.js", () => ({
  ThreadMenu: () => null,
  ThreadMenuChevron: () => null,
}));
vi.mock("../thread/reviewed-stop.js", () => ({ useAssignmentStopLine: () => null }));
vi.mock("../thread/thread-subtitle.js", () => ({
  ThreadName: () => null,
  ThreadSubtitle: () => null,
}));
vi.mock("../top-level.js", () => ({ openTopLevel: () => null }));
vi.mock("../ui/bar-control.js", () => ({
  BarControl: (props: { children?: ReactNode }) => props.children,
}));
vi.mock("../ui/bar-title.js", () => ({ barItemWidth: 44, useBarTitleWidth: () => 260 }));
vi.mock("../ui/bar-over-content.js", () => ({ barOverContentOptions: () => ({}) }));
vi.mock("../ui/connection-live.js", () => ({ retryConnection: () => undefined }));
vi.mock("../ui/connection-status.js", () => ({ useBarConnectionStatus: () => null }));
vi.mock("../ui/glass.js", () => ({
  GlassSurface: (props: { children?: ReactNode }) => props.children,
  useLiquidGlass: () => true,
}));
vi.mock("../ui/mobile-client-context.js", () => ({ useHostUserId: () => "user" }));
vi.mock("../ui/shell-gate.js", () => ({ useConnectionInBar: () => undefined }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("./external-agent-mark.js", () => ({
  ExternalAgentMark: (props: { working?: boolean }) => <i data-working={props.working} />,
}));

const { useThreadHeader } = await import("./thread-header.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.clearAllMocks();
});
function render(node: ReactNode) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

const agent: SessionHeader = {
  initial: "C",
  providerId: "anthropic",
  name: "⁨Claude⁩",
  distinction: "Token",
  working: true,
  connectionId: "mcn_1",
  place: { tabId: "tab_1" as never, title: "Travel" },
};

function drawHeader(session: SessionHeader) {
  const header: ThreadHeaderState = {
    connectionLabel: null,
    title: "Find flights to Lisbon",
    icon: null,
    color: null,
    isVoice: false,
    task: null,
    agent: session,
  };
  function Header() {
    useThreadHeader({
      deploymentId: "deployment-a",
      fallbackTitle: "",
      header,
      hostClient: {} as HostClient,
      threadId: "thread_1",
    });
    return null;
  }
  render(<Header />);
  return harness.setOptions.mock.calls.at(-1)?.[0] as {
    headerTitle: () => ReactNode;
    title: string;
    unstable_headerRightItems: () => readonly NativeStackHeaderItem[];
  };
}

describe("a connected agent's task, in the bar over it", () => {
  it("names the agent, not the task, with its ring and the word that tells it apart", () => {
    const options = drawHeader(agent);
    expect(options.title).toBe("⁨Claude⁩");
    const title = render(options.headerTitle());
    expect(title.textContent).toBe("⁨Claude⁩ · Token");
    expect(title.querySelector("i")?.getAttribute("data-working")).toBe("true");
    expect(title.querySelector('[data-testid="session-title"]')?.getAttribute("aria-label")).toBe(
      "⁨Claude⁩, Token, working",
    );
    expect(title.textContent).not.toContain("Find flights to Lisbon");
  });

  it("trails it with the tab it works in, then Access, each opening its place", () => {
    const items = drawHeader(agent).unstable_headerRightItems();
    expect(items.map((item) => (item.type === "button" ? item.label : null))).toEqual([
      "Open Travel",
      "Access",
    ]);
    const [place, access] = items as Extract<NativeStackHeaderItem, { type: "button" }>[];
    expect(place).toMatchObject({ icon: { name: "rectangle.on.rectangle" }, tintColor: "#71c6a5" });
    expect(access).toMatchObject({ icon: { name: "shield" } });
    place!.onPress();
    expect(harness.showTab).toHaveBeenCalledWith("tab_1");
    access!.onPress();
    expect(harness.navigate).toHaveBeenCalledWith("ConnectedAgent", {
      deploymentId: "deployment-a",
      connectionId: "mcn_1",
    });
  });

  it("offers only Access once the agent works in no tab", () => {
    const items = drawHeader({ ...agent, place: null, working: false }).unstable_headerRightItems();
    expect(items.map((item) => (item.type === "button" ? item.label : null))).toEqual(["Access"]);
  });
});
