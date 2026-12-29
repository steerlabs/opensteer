import { testHostConnection } from "@opensteer/client/test-support";
// @vitest-environment happy-dom
import { unwrapRpcResult, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, ThreadIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  focused: true,
  foreground: true,
  host: null as unknown as HostClient,
  routes: [] as { name: string; params?: object }[],
  setOptions: vi.fn(),
}));

type Children = { readonly children?: ReactNode };
type Pressed = { readonly children?: ReactNode | ((state: { pressed: boolean }) => ReactNode) };

vi.mock("react-native", () => {
  const press = (props: Pressed & Record<string, unknown>) => {
    const state = props["accessibilityState"] as { busy?: boolean; disabled?: boolean } | undefined;
    return (
      <button
        aria-busy={state?.busy === true}
        aria-label={props["accessibilityLabel"] as string | undefined}
        data-role={props["accessibilityRole"] as string | undefined}
        disabled={props["disabled"] === true}
        onClick={props["onPress"] as () => void}
      >
        {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
      </button>
    );
  };
  return {
    ActivityIndicator: () => <i role="progressbar" />,
    Platform: {
      OS: "ios",
      select: (choices: { ios?: unknown; default?: unknown }) => choices.ios ?? choices.default,
    },
    Pressable: press,
    RefreshControl: (props: { onRefresh: () => void }) => (
      <button aria-label="Pull to refresh" onClick={props.onRefresh} />
    ),
    ScrollView: (props: Children & { refreshControl?: ReactNode }) => (
      <div>
        {props.refreshControl}
        {props.children}
      </div>
    ),
    SectionList: (props: {
      ListEmptyComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
      ListHeaderComponent?: ReactNode;
      keyExtractor: (item: never) => string;
      refreshControl?: ReactNode;
      renderItem: (info: { index: number; item: never; section: never }) => ReactNode;
      renderSectionHeader: (info: { section: never }) => ReactNode;
      renderSectionFooter: (info: { section: never }) => ReactNode;
      sections: readonly { data: readonly never[]; title: string }[];
    }) => (
      <div>
        {props.refreshControl}
        {props.ListHeaderComponent}
        {props.sections.length === 0
          ? props.ListEmptyComponent
          : props.sections.map((section) => (
              <section data-section={section.title} key={section.title}>
                {props.renderSectionHeader({ section: section as never })}
                {section.data.map((item, index) => (
                  <div key={props.keyExtractor(item)}>
                    {props.renderItem({ index, item, section: section as never })}
                  </div>
                ))}
                {props.renderSectionFooter({ section: section as never })}
              </section>
            ))}
        {props.ListFooterComponent}
      </div>
    ),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    Text: (props: Children) => <span>{props.children}</span>,
    TextInput: (props: {
      accessibilityLabel?: string;
      onChangeText?: (text: string) => void;
      placeholder?: string;
      secureTextEntry?: boolean;
      value?: string;
    }) => (
      <input
        aria-label={props.accessibilityLabel ?? props.placeholder}
        onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
        placeholder={props.placeholder}
        type={props.secureTextEntry ? "password" : "text"}
        value={props.value ?? ""}
      />
    ),
    View: (props: Children & { accessibilityLabel?: string; accessibilityRole?: string }) => (
      <div aria-label={props.accessibilityLabel} data-role={props.accessibilityRole}>
        {props.children}
      </div>
    ),
  };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    popTo: (name: string, params: object) => ({ payload: { name, params }, type: "POP_TO" }),
    popToTop: () => ({ type: "POP_TO_TOP" }),
    push: (name: string, params: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useIsFocused: () => harness.focused,
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => ({ index: harness.routes.length - 1, routes: harness.routes }),
    goBack: vi.fn(),
    setOptions: harness.setOptions,
  }),
}));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => harness.foreground }));
vi.mock("../navigation-header.js", () => ({
  headerActions: (actions: object) => actions,
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => <p>No Host</p>,
  useAttachedHost: () => harness.host,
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
  Screen: (props: Children) => <main>{props.children}</main>,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => <i data-mark="chat" /> }));
vi.mock("../ui/task-mark.js", () => ({
  TaskMark: (props: { quiet?: boolean }) => <i data-mark="task" data-quiet={props.quiet} />,
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: Children & { accessibilityLabel?: string }) => (
    <span aria-label={props.accessibilityLabel}>{props.children}</span>
  ),
  Notice: (props: {
    action?: { label: string; onPress: () => void };
    detail: string;
    title: string;
  }) => (
    <aside aria-label={props.title}>
      <span>{props.detail}</span>
      {props.action === undefined ? null : (
        <button onClick={props.action.onPress}>{props.action.label}</button>
      )}
    </aside>
  ),
  StatusDot: () => <i />,
}));

const { SchedulesScreen } = await import("./schedules.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const deploymentId = "dep-a";
const roots: Root[] = [];
const mocks: MockHostClient[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const mock of mocks.splice(0)) mock.dispose();
  document.body.replaceChildren();
  harness.dispatch.mockReset();
  harness.setOptions.mockReset();
  harness.focused = true;
  harness.foreground = true;
  harness.routes = [];
});

function host() {
  const mock = new MockHostClient({ latencyMs: 0 });
  mocks.push(mock);
  const snapshot: HostSnapshot = { ...mock.getSnapshot(), connection: "connected" };
  const listeners = new Set<() => void>();
  const list = vi.fn(mock.rpc["triggers.list"]);
  const get = vi.fn(mock.rpc["triggers.get"]);
  const dispatch = vi.fn(mock.dispatch.bind(mock));
  const client = {
    dispatch,
    setTaskDone: mock.setTaskDone.bind(mock),
    resumeThreadInputQueue: mock.resumeThreadInputQueue.bind(mock),
    getSnapshot: () => snapshot,
    rpc: { "triggers.get": get, "triggers.list": list },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClient;
  Object.assign(client, { connection: testHostConnection(client) });
  harness.host = client;
  return {
    list,
    mock,
    snapshot: () => snapshot,
    summaries: async () => unwrapRpcResult(await mock.rpc["triggers.list"]({})).triggers,
  };
}

function mount(element: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return container;
}

describe("This task's automations on mobile", () => {
  it("lists an own-task automation for its parent conversation even though the child task is unlisted", async () => {
    const f = host();
    const summaries = await f.summaries();
    const seed = summaries[0]!;
    const manager = f.snapshot().threads[0]!;
    const otherTask = f.snapshot().threads[1]!;
    // An ownTask: true automation runs in a hidden child thread that is never in snapshot.threads.
    const ownTaskId = createId("thread");
    const morningReport = {
      ...seed,
      anchorThreadId: ownTaskId,
      anchorThreadTitle: "Weekday morning report",
      id: createId("trigger"),
      name: "Weekday 8am report",
    };
    const archivedOwnTask = {
      ...seed,
      anchorThreadId: createId("thread"),
      id: createId("trigger"),
      name: "Ended morning report",
      status: "archived" as const,
    };
    const unrelated = {
      ...seed,
      anchorThreadId: ThreadIdSchema.parse(otherTask.id),
      id: createId("trigger"),
      name: "Unrelated task schedule",
    };
    f.list.mockImplementation(async (input) => ({
      ok: true,
      data: {
        triggers:
          input.anchorThreadId === manager.id
            ? [morningReport, archivedOwnTask]
            : [morningReport, unrelated],
      },
    }));
    harness.routes = [
      { name: "Home", params: { deploymentId } },
      { name: "Thread", params: { deploymentId, threadId: manager.id } },
      { name: "Schedules", params: { deploymentId, threadId: manager.id } },
    ];
    const screen = mount(
      <SchedulesScreen route={{ params: { deploymentId, threadId: manager.id } }} />,
    );
    await vi.waitFor(
      () => expect(screen.querySelector('[aria-label="Pull to refresh"]')).not.toBeNull(),
      { timeout: 2000 },
    );

    expect(screen.textContent).toContain("Weekday 8am report");
    expect(screen.textContent).not.toContain("Ended morning report");
    expect(screen.textContent).not.toContain("Unrelated task schedule");
    expect(f.list.mock.calls[0]?.[0]).toEqual({ anchorThreadId: manager.id });

    // Pull-to-refresh re-reads the conversation's family list rather than the global list.
    const refresh = screen.querySelector<HTMLButtonElement>('[aria-label="Pull to refresh"]')!;
    act(() => {
      refresh.click();
    });
    await vi.waitFor(() => expect(f.list).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(f.list.mock.calls[1]?.[0]).toEqual({ anchorThreadId: manager.id });
  });
});
