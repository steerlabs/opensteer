// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  heldThread,
  HostClientRequestError,
  managerWords,
  type HostClient,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import type { SettingsFormProps } from "./settings-form.types.js";

/*
 * Settings' one line on personal managers, drawn by the real native forms. What can go wrong: the
 * offer and the people texted show together, or where the Home has no chats; the switch does not
 * reach this phone's suggestion; one tap ends a manager without a question, or the question names
 * the wrong one; ending the last one offers another; ending it fails and nothing says so.
 */

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  Linking: { openURL: vi.fn() },
  Platform: { OS: "ios" },
  StyleSheet: { create: (styles: object) => styles },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ fontScale: 1, height: 852, width: 393 }),
}));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => false }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: vi.fn(), scheduleOnUI: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../ui/pop-up.js", () => ({ useReportFailure: () => () => () => undefined }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TypingDots: () => null,
}));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null, RowSubtitle: () => null }));
vi.mock("../ui/platform-menu.js", () => ({ MenuView: () => null }));
vi.mock("../ui/mobile-client-context.js", () => ({ useSelectedHostClient: () => null }));
vi.mock(
  "@expo/ui/jetpack-compose",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).compose,
);
vi.mock(
  "@expo/ui/jetpack-compose/modifiers",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
);
vi.mock("@expo/ui/swift-ui", () => {
  interface Native {
    readonly children?: ReactNode;
    readonly footer?: ReactNode;
    readonly isOn?: boolean;
    readonly label?: string;
    readonly modifiers?: readonly { readonly label?: string }[];
    readonly onIsOnChange?: (on: boolean) => void;
    readonly onPress?: () => void;
    readonly title?: string;
  }
  const view = (props: Native) => (
    <div>
      {props.title}
      {props.label}
      {props.children}
      {props.footer}
    </div>
  );
  return {
    Button: (props: Native) => (
      <button
        aria-label={props.modifiers?.find(({ label }) => label !== undefined)?.label}
        onClick={props.onPress}
      >
        {props.label}
        {props.children}
      </button>
    ),
    Capsule: view,
    HStack: view,
    Image: () => null,
    LabeledContent: view,
    Picker: view,
    RNHostView: view,
    Section: view,
    Spacer: () => null,
    Text: view,
    Toggle: (props: Native) => (
      <input
        aria-label={props.label}
        checked={props.isOn}
        onChange={() => props.onIsOnChange?.(props.isOn !== true)}
        type="checkbox"
      />
    ),
    VStack: view,
  };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const none = () => ({});
  return {
    ...Object.fromEntries(
      [
        "accessibilityAddTraits",
        "accessibilityHidden",
        "background",
        "buttonStyle",
        "contentShape",
        "disabled",
        "font",
        "foregroundStyle",
        "frame",
        "lineLimit",
        "listRowBackground",
        "listRowInsets",
        "listSectionSpacing",
        "pickerStyle",
        "tag",
        "truncationMode",
      ].map((name) => [name, none]),
    ),
    accessibilityLabel: (label: string) => ({ label }),
    shapes: new Proxy({}, { get: () => none }),
  };
});

const { Alert } = await import("react-native");
const forms = {
  android: (await import("./settings-general-form.android.js")).GeneralSettingsForm,
  ios: (await import("./settings-general-form.ios.js")).GeneralSettingsForm,
};
const { useManagerSetting } = await import("./settings-manager.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  document.body.replaceChildren();
  vi.mocked(Alert.alert).mockReset();
});

const ada = "thr_00000000-0000-4000-8000-000000000004";
const max = "thr_00000000-0000-4000-8000-000000000003";

async function home(...chats: readonly (readonly [string, string])[]): Promise<MockHostClient> {
  const host = new MockHostClient({ latencyMs: 0 });
  hosts.push(host);
  await host.load();
  for (const [threadId, name] of chats) {
    await host.dispatch({
      type: "thread.chat.set",
      threadId,
      chat: true,
      idempotencyKey: `chat:${threadId}`,
    });
    await host.renameThread(threadId, name);
  }
  return host;
}

function Settings(props: {
  readonly host: HostClient | null;
  readonly os: "android" | "ios";
  readonly cloudVersion: SettingsFormProps["cloudVersion"];
}): ReactNode {
  const Form = forms[props.os];
  const form: Parameters<typeof Form>[0] = {
    deployment: { mark: null, status: "Connected", title: "Mac mini" },
    desktopUpdate: null,
    manager: useManagerSetting(props.host),
    notificationError: null,
    notifications: null,
    onNotificationAction: vi.fn(),
    onPreferenceChange: vi.fn(),
    storageError: null,
    version: "1.0.0",
    cloudVersion: props.cloudVersion ?? null,
  } satisfies Partial<SettingsFormProps> as never;
  return <Form {...form} />;
}

async function open(
  host: HostClient | null,
  os: "android" | "ios",
  cloudVersion?: SettingsFormProps["cloudVersion"],
): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<Settings host={host} os={os} cloudVersion={cloudVersion} />));
}

const page = () => document.body.textContent ?? "";
const suggest = () => document.querySelector<HTMLInputElement>('input[type="checkbox"]');
const turnOff = (name: string) =>
  document.querySelector<HTMLButtonElement>(`[aria-label="${managerWords.turnOff} ${name}"]`);
/** What the person was asked last. */
const asked = () => {
  const [title, detail, buttons] = vi.mocked(Alert.alert).mock.lastCall!;
  const answer = (text: string) =>
    act(async () => buttons!.find((button) => button.text === text)!.onPress!());
  return { answer, detail, title };
};

describe.each(["ios", "android"] as const)("a personal manager in Settings on %s", (os) => {
  it("keeps the phone version and the cloud update separate in About", async () => {
    await open(null, os, { title: "Cloud Computer · 0.2.236", detail: "Updated today" });
    expect(page()).toContain("This app · 1.0.0");
    expect(page()).toContain("Cloud Computer · 0.2.236");
    expect(page()).toContain("Updated today");
  });
  it("is suggested, or not, on this phone while the person texts nobody", async () => {
    const host = await home();
    await open(host, os);
    expect(page()).toContain(managerWords.suggestDetail);
    expect(suggest()?.checked).toBe(true);
    await act(async () => suggest()!.click());
    expect(host.browserPreferences.suggestsManager).toBe(false);
    expect(suggest()?.checked).toBe(false);
    await act(async () => suggest()!.click());
    expect(host.browserPreferences.suggestsManager).toBe(true);
  });

  it("lists whoever they text, and ends one only once they say so to its name", async () => {
    const host = await home([ada, "Ada"], [max, "Max"]);
    const done = vi.spyOn(host, "setTaskDone");
    await open(host, os);
    expect(suggest()).toBeNull();
    expect(turnOff("Max")).not.toBeNull();

    await act(async () => turnOff("Ada")!.click());
    expect(asked().title).toBe("Turn off Ada?");
    expect(done).not.toHaveBeenCalled();
    await asked().answer("Cancel");
    expect(done).not.toHaveBeenCalled();

    await act(async () => turnOff("Ada")!.click());
    await asked().answer("Turn off");
    expect(done).toHaveBeenCalledExactlyOnceWith(ada, true);
    await vi.waitFor(() => expect(turnOff("Ada")).toBeNull());
    expect(heldThread(host.getSnapshot(), ada)?.doneAt).not.toBeNull();
    expect(turnOff("Max")).not.toBeNull();

    // With nobody left, whether to suggest one is theirs to turn on again.
    await act(async () => turnOff("Max")!.click());
    await asked().answer("Turn off");
    await vi.waitFor(() => expect(suggest()?.checked).toBe(false));
    await act(async () => suggest()!.click());
    expect(suggest()?.checked).toBe(true);
  });

  it.each([
    [{}, managerWords.working],
    [{ status: "running" }, managerWords.working],
    [{ status: "failed", failureCode: "harness_usage_limit" }, "Limited"],
    [{ pendingRequests: 1, status: "waiting" }, "Waiting for your answer"],
  ])("says of %j what a list says of it, else that it works", async (facts, words) => {
    const host = await home([ada, "Ada"]);
    const read = host.getSnapshot();
    const ofAda = <T extends { readonly id: string }>(thread: T): T =>
      thread.id === ada ? { ...thread, pendingRequests: 0, status: "idle", ...facts } : thread;
    const entry = <T extends { readonly thread: { readonly id: string } }>(held: T): T => ({
      ...held,
      thread: ofAda(held.thread),
    });
    vi.spyOn(host, "getSnapshot").mockReturnValue({
      ...read,
      activeTasks: read.activeTasks.map(entry),
      tasks: { ...read.tasks!, entries: read.tasks!.entries.map(entry) },
      threads: read.threads.map(ofAda),
      waitingRequests: [],
    });
    await open(host, os);
    expect(page()).toContain(`Ada${words}`);
  });

  it("says when one could not be turned off, and keeps it", async () => {
    const host = await home([ada, "Ada"]);
    vi.spyOn(host, "setTaskDone").mockRejectedValue(
      new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 }),
    );
    await open(host, os);
    await act(async () => turnOff("Ada")!.click());
    await asked().answer("Turn off");
    await vi.waitFor(() => expect(page()).toContain("Not turned off."));
    expect(turnOff("Ada")).not.toBeNull();
  });

  it("has nothing to say with no Home open, or one that can't have chats", async () => {
    await open(null, os);
    expect(suggest()).toBeNull();
    const host = await home();
    vi.spyOn(host, "getSnapshot").mockReturnValue({
      ...host.getSnapshot(),
      chatTasksAvailable: false,
    });
    await open(host, os);
    expect(suggest()).toBeNull();
    expect(page()).not.toContain(managerWords.suggestDetail);
  });
});
