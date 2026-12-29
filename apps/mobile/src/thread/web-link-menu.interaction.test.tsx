// @vitest-environment happy-dom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { EnrichedMarkdownTextProps } from "react-native-enriched-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient, mockIphoneRunnerId } from "@opensteer/client/mock";
import type { IphoneAppsController } from "../iphone-apps/controller.js";

const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => undefined) }));
const clipboard = vi.hoisted(() => ({ setStringAsync: vi.fn(async () => true) }));
const env = vi.hoisted(() => ({
  linkMenus: undefined as EnrichedMarkdownTextProps["linkContextMenuItems"],
  menuShow: vi.fn(),
  os: "ios" as "ios" | "android",
}));

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Image: { resolveAssetSource: (asset: unknown) => ({ uri: `asset://${String(asset)}` }) },
  Linking: linking,
  Platform: {
    get OS() {
      return env.os;
    },
    Version: "27.0",
    isPad: false,
    select: (map: Record<string, unknown>) => map[env.os] ?? map["default"],
  },
  Pressable: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: (props: { accessibilityRole?: string; children?: ReactNode; onPress?: () => void }) => (
    <span data-role={props.accessibilityRole} onClick={props.onPress}>
      {props.children}
    </span>
  ),
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  useWindowDimensions: () => ({ fontScale: 1, height: 800, scale: 3, width: 400 }),
}));
vi.mock("react-native-enriched-markdown", async () => {
  const { MockEnrichedMarkdownText } = await import("../../test-support/enriched-markdown-mock.js");
  return {
    EnrichedMarkdownText: (props: EnrichedMarkdownTextProps) => {
      env.linkMenus = props.linkContextMenuItems;
      return <MockEnrichedMarkdownText {...props} />;
    },
  };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    pop: () => ({ type: "POP" }),
    push: (name: string, params: Record<string, unknown>) => ({ type: "PUSH", name, params }),
    replace: (name: string, params: Record<string, unknown>) => ({
      type: "REPLACE",
      name,
      params,
    }),
  },
  useNavigation: () => ({
    dispatch: vi.fn(),
    getState: () => ({ index: -1, routes: [] }),
    isFocused: () => true,
  }),
}));
vi.mock("@expo/ui/community/menu", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    MenuView: forwardRef(function MockMenuView(
      props: {
        readonly actions?: readonly { readonly id: string; readonly title: string }[];
        readonly onCloseMenu?: () => void;
        readonly onPressAction?: (event: { nativeEvent: { event: string } }) => void;
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({ show: env.menuShow }));
      return (
        <div data-android-menu="true">
          {props.actions?.map((action) => (
            <button
              key={action.id}
              data-action-id={action.id}
              onClick={() => {
                props.onCloseMenu?.();
                props.onPressAction?.({ nativeEvent: { event: action.id } });
              }}
              type="button"
            >
              {action.title}
            </button>
          ))}
        </div>
      );
    }),
  };
});
vi.mock("expo-clipboard", () => clipboard);
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../browser/local-tabs.js", async (actual) => ({
  ...(await actual<typeof import("../browser/local-tabs.js")>()),
  useLocalBrowserRunner: () => null,
}));
vi.mock("./task-preview.js", () => ({ TaskPreview: () => null }));
vi.mock("../ui/copy-mark.js", () => ({ CopyMark: () => null }));
vi.mock("../ui/primitives.js", () => ({ monoFontFamily: "Menlo" }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  clipboard.setStringAsync.mockClear();
  linking.openURL.mockClear();
  env.menuShow.mockClear();
  env.linkMenus = undefined;
  env.os = "ios";
});

function phoneController(deploymentId: string, enrolled: boolean): IphoneAppsController {
  const state = {
    snapshot: {
      enrollment: enrolled
        ? { deploymentId, runnerId: mockIphoneRunnerId, state: "enrolled" }
        : null,
    },
  };
  return {
    getState: () => state,
    subscribe: () => () => undefined,
  } as unknown as IphoneAppsController;
}

async function renderReply(options: {
  readonly enrolled?: boolean;
  readonly noOnlineComputers?: boolean;
  readonly os: "ios" | "android";
  readonly text?: string;
}) {
  env.os = options.os;
  vi.resetModules();
  const { IphoneAppsProvider } = await import("../iphone-apps/context.js");
  const { Markdown } = await import("../markdown/markdown.js");
  const { ConversationLinksProvider } = await import("./conversation-links.js");

  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  if (options.noOnlineComputers === true) {
    const base = host.getSnapshot();
    const offlineMachines = base.machines.map((machine) => ({
      ...machine,
      status: "offline" as const,
    }));
    vi.spyOn(host, "getSnapshot").mockReturnValue({ ...base, machines: offlineMachines });
  }
  const snapshot = host.getSnapshot();
  const deploymentId = snapshot.deploymentId!;
  const threadId = snapshot.threads[0]!.id;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <IphoneAppsProvider controller={phoneController(deploymentId, options.enrolled === true)}>
        <ConversationLinksProvider
          deploymentId={deploymentId}
          hostClient={host}
          threadId={threadId}
        >
          <Markdown text={options.text ?? "Read [the guide](https://example.com/guide)."} />
        </ConversationLinksProvider>
      </IphoneAppsProvider>,
    ),
  );
  return { container, host };
}

function pressIosMenu(url: string, title: string): void {
  const menus = env.linkMenus;
  const items = menus
    ? Object.entries(menus).find(([pattern]) => new RegExp(pattern).test(url))?.[1]
    : undefined;
  const item = items?.find((entry) => entry.text === title);
  if (!item?.onPress) throw new Error(`No iOS link menu item "${title}" for ${url}`);
  const run = item.onPress as () => void;
  act(() => {
    run();
  });
}

describe("Web link hold menu when no computer is online", () => {
  it("offers Open in Safari and Copy link on iOS and runs both actions", async () => {
    const { container } = await renderReply({ noOnlineComputers: true, os: "ios" });
    const link = container.querySelector<HTMLElement>('[data-role="link"]')!;
    expect(link.dataset["menu"]).toBe("Open in Safari,Copy link");

    pressIosMenu("https://example.com/guide", "Open in Safari");
    expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("https://example.com/guide");
    expect(clipboard.setStringAsync).not.toHaveBeenCalled();

    pressIosMenu("https://example.com/guide", "Copy link");
    expect(clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith("https://example.com/guide");
  });

  it("offers Open in browser and Copy link on Android and runs both actions", async () => {
    const { container } = await renderReply({ noOnlineComputers: true, os: "android" });
    const link = container.querySelector<HTMLElement>('[data-role="link"]')!;

    act(() => {
      link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(env.menuShow).toHaveBeenCalledTimes(1);
    const outside = container.querySelector<HTMLButtonElement>('[data-action-id="outside"]');
    const copy = container.querySelector<HTMLButtonElement>('[data-action-id="copy-link"]');
    expect(outside?.textContent).toBe("Open in browser");
    expect(copy?.textContent).toBe("Copy link");

    act(() => copy?.click());
    expect(clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith("https://example.com/guide");
    expect(container.querySelector("[data-android-menu]")).toBeNull();

    // Holding the link a second time opens the menu again and launches the system browser.
    act(() => {
      link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(env.menuShow).toHaveBeenCalledTimes(2);
    act(() => container.querySelector<HTMLButtonElement>('[data-action-id="outside"]')?.click());
    expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("https://example.com/guide");
  });

  it("drops device targets from an enrolled iPhone menu once the Home goes offline", async () => {
    const { container, host } = await renderReply({ enrolled: true, os: "ios" });
    const link = container.querySelector<HTMLElement>('[data-role="link"]')!;
    expect(link.dataset["menu"]).toContain("Open on ");

    act(() => host.goOffline());
    expect(link.dataset["menu"]).toBe("Open in Safari,Copy link");

    pressIosMenu("https://example.com/guide", "Open in Safari");
    expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("https://example.com/guide");

    pressIosMenu("https://example.com/guide", "Copy link");
    expect(clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith("https://example.com/guide");
  });

  it.each(["ios", "android"] as const)(
    "offers Open and Copy link for mailto links on %s instead of browser labels",
    async (os) => {
      const { container } = await renderReply({
        noOnlineComputers: true,
        os,
        text: "Write [Alice](mailto:alice@example.com).",
      });
      const link = container.querySelector<HTMLElement>('[data-role="link"]')!;
      if (os === "ios") {
        expect(link.dataset["menu"]).toBe("Open,Copy link");
        pressIosMenu("mailto:alice@example.com", "Open");
        pressIosMenu("mailto:alice@example.com", "Copy link");
      } else {
        act(() => {
          link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });
        expect(
          [...container.querySelectorAll<HTMLButtonElement>("[data-action-id]")].map(
            (button) => button.textContent,
          ),
        ).toEqual(["Open", "Copy link"]);
        act(() =>
          container.querySelector<HTMLButtonElement>('[data-action-id="outside"]')?.click(),
        );
        act(() => {
          link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });
        act(() =>
          container.querySelector<HTMLButtonElement>('[data-action-id="copy-link"]')?.click(),
        );
      }
      expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("mailto:alice@example.com");
      expect(clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith("mailto:alice@example.com");
    },
  );
});
