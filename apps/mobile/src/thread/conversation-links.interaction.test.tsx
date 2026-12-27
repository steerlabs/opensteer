// @vitest-environment happy-dom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TabsClient } from "@opensteer/client/host";
import type { TabTarget } from "@opensteer/core";
import { MockHostClient, mockIphoneRunnerId } from "@opensteer/client/mock";

const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => undefined) }));
const phoneBrowser = vi.hoisted(() => ({ runnerId: null as string | null }));
const navigation = vi.hoisted(() => ({
  dispatch: vi.fn(),
  pushes: 0,
  routes: [] as { key: string; name: string; params: Record<string, unknown> }[],
}));

// The real Markdown and link handling over DOM hosts: a tap is a click on the link's words.
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Linking: linking,
  Platform: { OS: "ios", Version: "27.0", isPad: false, select: () => undefined },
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
  return { EnrichedMarkdownText: MockEnrichedMarkdownText };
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
    dispatch: navigation.dispatch,
    getState: () => ({ index: navigation.routes.length - 1, routes: navigation.routes }),
    isFocused: () => true,
  }),
}));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../browser/local-tabs.js", async (actual) => ({
  ...(await actual<typeof import("../browser/local-tabs.js")>()),
  // Whether this phone's own browser is running; its tabs are still the mock Host's.
  useLocalBrowserRunner: () => phoneBrowser.runnerId,
}));
vi.mock("./task-preview.js", () => ({
  TaskPreview: ({ target }: { target: { port: number; path: string } }) => (
    <output>{`${target.port}${target.path}`}</output>
  ),
}));
vi.mock("../ui/copy-mark.js", () => ({ CopyMark: () => null }));
vi.mock("../ui/primitives.js", () => ({ monoFontFamily: "Menlo" }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));

import type { IphoneAppsController } from "../iphone-apps/controller.js";
import { IphoneAppsProvider } from "../iphone-apps/context.js";
import { Markdown } from "../markdown/markdown.js";
import * as Clipboard from "expo-clipboard";
import {
  ReferenceNavigationContext,
  type ReferenceNavigation,
} from "../markdown/reference-context.js";
import { ConversationLinksProvider } from "./conversation-links.js";
import { useConversationLinks, type ConversationLinks } from "./link-context.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  linking.openURL.mockClear();
  navigation.dispatch.mockReset();
  navigation.routes = [];
  navigation.pushes = 0;
});

/** This phone, enrolled in the Deployment as the mock world's iPhone, or nowhere. */
function phone(deploymentId: string, enrolled: boolean): IphoneAppsController {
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

function conversation(input: {
  readonly enrolled: boolean;
  /** Whether this phone's own browser is running: it is, once enrolled, unless a case says not. */
  readonly browses?: boolean;
}) {
  phoneBrowser.runnerId = (input.browses ?? input.enrolled) ? mockIphoneRunnerId : null;
  const host = new MockHostClient({ latencyMs: 0 });
  const snapshot = host.getSnapshot();
  const deploymentId = snapshot.deploymentId!;
  const threadId = snapshot.threads[0]!.id;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <IphoneAppsProvider controller={phone(deploymentId, input.enrolled)}>
        <ConversationLinksProvider
          deploymentId={deploymentId}
          hostClient={host}
          threadId={threadId}
        >
          <Markdown
            look="bubble"
            text="Saved it. See [the photo](https://unsplash.com/photos/tiger) or [the preview](http://localhost:5173/tiger)."
          />
        </ConversationLinksProvider>
      </IphoneAppsProvider>,
    ),
  );
  const tap = (words: string) => {
    const link = [...container.querySelectorAll<HTMLElement>('[data-role="link"]')].find(
      (node) => node.textContent === words,
    );
    if (!link) throw new Error(`No link reads "${words}".`);
    act(() => link.click());
  };
  // The tab the tap pushed, as the stack now holds it.
  navigation.dispatch.mockImplementation(
    (action: {
      type: string;
      name?: string;
      params?: Record<string, unknown>;
      source?: string;
    }) => {
      // An action with a source acts on that route wherever it sits, as the stack router does.
      const at = action.source
        ? navigation.routes.findIndex(({ key }) => key === action.source)
        : navigation.routes.length - 1;
      if (action.type === "PUSH")
        navigation.routes.push({
          key: `route-${navigation.pushes++}`,
          name: action.name!,
          params: action.params!,
        });
      if (action.type === "POP") navigation.routes.splice(at, 1);
      if (action.type === "REPLACE")
        navigation.routes.splice(at, 1, {
          key: `route-${navigation.pushes++}`,
          name: action.name!,
          params: action.params!,
        });
    },
  );
  return { container, deploymentId, host, tap, threadId };
}

describe("a conversation's links on a phone that lends a browser", () => {
  const opens = (host: MockHostClient) => vi.spyOn(host as unknown as TabsClient, "openTab");

  it("opens a web link as a new tab in this phone's own browser, in its recent profile, over the conversation", async () => {
    const { deploymentId, host, tap, threadId } = conversation({ enrolled: true });
    const open = opens(host);
    tap("the photo");
    expect(open).toHaveBeenCalledWith({
      kind: "page",
      profileId: "bpr_00000000-0000-4000-8000-000000000003",
      url: "https://unsplash.com/photos/tiger",
    });
    expect(navigation.routes[0]).toMatchObject({
      name: "OpeningTab",
      params: { address: "https://unsplash.com/photos/tiger" },
    });
    await vi.waitFor(() => {
      if (navigation.routes[0]?.name !== "WorkspaceBrowser")
        throw new Error("The new tab was never shown.");
    });
    const tab = await open.mock.results[0]!.value;
    expect(navigation.routes[0]).toMatchObject({
      name: "WorkspaceBrowser",
      params: { deploymentId, tabId: tab.tabId, threadId },
    });
    expect(host.getSnapshot().tabs.get(tab.tabId)).toMatchObject({
      kind: "page",
      url: "https://unsplash.com/photos/tiger",
    });
    expect(linking.openURL).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("does not open the system browser after a late failure following Back", async () => {
    const { host, tap } = conversation({ enrolled: true });
    let reject!: (error: Error) => void;
    const open = opens(host).mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    tap("the photo");
    expect(navigation.routes[0]?.name).toBe("OpeningTab");
    navigation.dispatch({ type: "POP" });
    await act(async () => reject(new Error("not available")));
    expect(open).toHaveBeenCalledTimes(1);
    expect(navigation.routes).toEqual([]);
    expect(linking.openURL).not.toHaveBeenCalled();
  });

  it("does not show a late success after Back", async () => {
    const { host, tap } = conversation({ enrolled: true });
    const tab = [...host.getSnapshot().tabs.rows.values()][0]!;
    let resolve!: (value: typeof tab) => void;
    const open = opens(host).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    tap("the photo");
    navigation.dispatch({ type: "POP" });
    await act(async () => resolve(tab));
    expect(navigation.routes).toEqual([]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("settles an opening screen the person covered, so Back returns to the tab", async () => {
    const { host, tap } = conversation({ enrolled: true });
    const tab = [...host.getSnapshot().tabs.rows.values()][0]!;
    let resolve!: (value: typeof tab) => void;
    opens(host).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    tap("the photo");
    navigation.dispatch({ type: "PUSH", name: "Settings", params: {} });
    await act(async () => resolve(tab));
    expect(navigation.routes.map(({ name }) => name)).toEqual(["WorkspaceBrowser", "Settings"]);
  });

  it("removes a covered opening screen whose open failed", async () => {
    const { host, tap } = conversation({ enrolled: true });
    let reject!: (error: Error) => void;
    opens(host).mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    tap("the photo");
    navigation.dispatch({ type: "PUSH", name: "Settings", params: {} });
    await act(async () => reject(new Error("not available")));
    expect(navigation.routes.map(({ name }) => name)).toEqual(["Settings"]);
  });

  it("opens the computer's own address on the conversation's computer", () => {
    const { host, tap } = conversation({ enrolled: true });
    const open = opens(host);
    tap("the preview");
    const target = open.mock.calls[0]![0] as TabTarget;
    const home =
      target.kind !== "page"
        ? null
        : "profileId" in target
          ? host.getSnapshot().browserProfiles.find(({ id }) => id === target.profileId)
              ?.homeRunnerId
          : target.computerId;
    expect(home).toBe("rnr_11111111-1111-4111-8111-111111111111");
    expect(linking.openURL).not.toHaveBeenCalled();
  });

  it("takes the link the way it always went when opening here fails, with no error", async () => {
    const { host, tap } = conversation({ enrolled: true });
    opens(host).mockRejectedValueOnce(new Error("This phone's browser is not available."));
    tap("the photo");
    await vi.waitFor(() => {
      if (linking.openURL.mock.calls.length === 0) throw new Error("The link never left.");
    });
    expect(linking.openURL).toHaveBeenCalledWith("https://unsplash.com/photos/tiger");
    expect(navigation.routes).toEqual([]);
  });

  it("refreshes pre-built iOS link menus when a computer is renamed or removed", async () => {
    const { container, host } = conversation({ enrolled: true });
    const link = () =>
      [...container.querySelectorAll<HTMLElement>('[data-role="link"]')].find(
        (node) => node.textContent === "the photo",
      );
    const otherComputer = host
      .getSnapshot()
      .machines.find(
        (machine) =>
          machine.status === "online" &&
          machine.modules.browser?.readiness === "ready" &&
          machine.id !== mockIphoneRunnerId &&
          machine.kind !== "home",
      );
    const renamedTarget =
      otherComputer ??
      host
        .getSnapshot()
        .machines.find(
          (machine) =>
            machine.status === "online" &&
            machine.modules.browser?.readiness === "ready" &&
            machine.id !== mockIphoneRunnerId,
        )!;
    expect(link()?.dataset["menu"]).toContain(`Open on ${renamedTarget.name}`);

    await act(async () => {
      await host.dispatch({
        idempotencyKey: "rename-machine-test",
        machineId: renamedTarget.id,
        name: "Desk Mac",
        type: "machine.rename",
      });
    });
    expect(link()?.dataset["menu"]).toContain("Open on Desk Mac");
    expect(link()?.dataset["menu"]).not.toContain(`Open on ${renamedTarget.name}`);

    if (otherComputer !== undefined) {
      await act(async () => {
        await host.dispatch({
          idempotencyKey: "revoke-machine-test",
          machineId: otherComputer.id,
          type: "machine.revoke",
        });
      });
      expect(link()?.dataset["menu"]).not.toContain("Open on Desk Mac");
    }
  });
});

it("leaves the web to the person's own browser on a phone that doesn't browse, until they choose a profile", () => {
  const { host, tap } = conversation({ enrolled: false });
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  tap("the photo");
  expect(open).not.toHaveBeenCalled();
  expect(navigation.routes).toEqual([]);
  expect(linking.openURL.mock.calls).toEqual([["https://unsplash.com/photos/tiger"]]);
  // The computer's own address means nothing to this phone's browser: it opens over there.
  tap("the preview");
  expect(open).toHaveBeenCalledOnce();
  expect(linking.openURL).toHaveBeenCalledOnce();
  const work = host.getSnapshot().browserProfiles.find(({ name }) => name === "Work")!;
  host.browserPreferences.pickBrowser({ kind: "profile", profileId: work.id });
  tap("the photo");
  expect(open).toHaveBeenLastCalledWith({
    kind: "page",
    profileId: work.id,
    url: "https://unsplash.com/photos/tiger",
  });
  expect(linking.openURL).toHaveBeenCalledOnce();
});

it("shows the task's own page here where the Home offers it, and opens nothing else", () => {
  const { container, host, tap } = conversation({ enrolled: true });
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  const snapshot = host.getSnapshot();
  vi.spyOn(host, "getSnapshot").mockReturnValue({ ...snapshot, taskPreviewAvailable: true });
  tap("the preview");
  expect(container.querySelector("output")?.textContent).toBe("5173/tiger");
  expect(open).not.toHaveBeenCalled();
  expect(linking.openURL).not.toHaveBeenCalled();
  tap("the photo");
  expect(open).toHaveBeenCalledOnce();
});

it("sends the computer's own address outside when a Home with previews is out of reach", () => {
  const { container, host, tap } = conversation({ enrolled: true });
  const snapshot = host.getSnapshot();
  vi.spyOn(host, "getSnapshot").mockReturnValue({
    ...snapshot,
    connection: "offline",
    taskPreviewAvailable: true,
  });
  tap("the preview");
  expect(container.querySelector("output")).toBeNull();
  expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("http://localhost:5173/tiger");
});

it("sends the computer's own address outside when that computer can't open it", () => {
  const { host, tap } = conversation({ enrolled: true });
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  const snapshot = host.getSnapshot();
  vi.spyOn(host, "getSnapshot").mockReturnValue({ ...snapshot, connection: "offline" });
  tap("the preview");
  expect(open).not.toHaveBeenCalled();
  expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("http://localhost:5173/tiger");
});

it("opens a link to something in Opensteer here, never in a browser, and holds Open and Copy", () => {
  const host = new MockHostClient({ latencyMs: 0 });
  const snapshot = host.getSnapshot();
  const opened: string[] = [];
  const references = {
    open: async (href: string) => void opened.push(href),
  } as unknown as ReferenceNavigation;
  let links: ConversationLinks | null = null;
  const Probe = () => {
    links = useConversationLinks();
    return null;
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <IphoneAppsProvider controller={phone(snapshot.deploymentId!, true)}>
        <ReferenceNavigationContext value={references}>
          <ConversationLinksProvider
            deploymentId={snapshot.deploymentId!}
            hostClient={host}
            threadId={snapshot.threads[0]!.id}
          >
            <Probe />
          </ConversationLinksProvider>
        </ReferenceNavigationContext>
      </IphoneAppsProvider>,
    ),
  );
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  const task = { href: `opensteer:${snapshot.threads[1]!.id}`, label: "the review" };
  const file = { href: "/Users/me/Opensteer/notes.md:42", label: "notes" };
  for (const link of [task, file]) {
    expect(links!.menu(link).map(({ title }) => title)).toEqual(["Open", "Copy"]);
    links!.open(link.href);
  }
  expect(opened).toEqual([task.href, file.href]);
  links!.act(task, "copy");
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(`[the review](${task.href})`);
  expect(open).not.toHaveBeenCalled();
  expect(navigation.routes).toEqual([]);
  expect(linking.openURL).not.toHaveBeenCalled();
});
