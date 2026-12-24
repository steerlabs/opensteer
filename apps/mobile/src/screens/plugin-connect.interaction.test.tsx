// @vitest-environment happy-dom
import { act, useEffect, type ReactElement, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

/*
 * Connecting an account on a phone: the same screens as a computer's connect window, over the
 * mock Host's `connect` plugins.
 *
 * What can go wrong:
 * - a part of a screen the shared model gives is not drawn here, so the phone is missing a step;
 * - a site the credential may reach is drawn among words instead of as an address of its own;
 * - the service's page can't be opened, or the address to paste there can't be copied, or copying
 *   it says nothing;
 * - Android's Back throws away codes already typed instead of going back a step;
 * - the keyboard's own key does nothing, or signs in with half the codes;
 * - iOS takes the codes for a website's login and offers to save them, or Android's keyboard
 *   learns a secret while it is shown;
 * - someone who can't see the screen isn't told that it changed;
 * - a plugin installed on a phone never asks for the account it needs.
 * How the screens are laid out is `plugin-connect-layout.interaction.test.tsx`.
 */

const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  pages: [] as NativeSettingsPageProps[],
  navigate: vi.fn(),
  goBack: vi.fn(),
  openURL: vi.fn(async () => true),
  copy: vi.fn(async () => true),
  launch: vi.fn(async () => undefined),
  announce: vi.fn(),
  felt: vi.fn(),
  platform: { OS: "ios" },
  backs: new Set<() => boolean>(),
  grown: undefined as (() => void) | undefined,
  scrollToEnd: vi.fn(),
}));
vi.mock("react-native", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  const { useImperativeHandle } = await import("react");
  return {
    ...base,
    AccessibilityInfo: { ...base.AccessibilityInfo, announceForAccessibility: state.announce },
    BackHandler: {
      addEventListener: (_event: string, back: () => boolean) => {
        state.backs.add(back);
        return { remove: () => state.backs.delete(back) };
      },
    },
    Linking: { openURL: state.openURL },
    Platform: {
      get OS() {
        return state.platform.OS;
      },
      select: base.Platform.select,
    },
    ScrollView: ({
      children,
      onContentSizeChange,
      ref,
    }: {
      children?: ReactNode;
      onContentSizeChange?: () => void;
      ref?: Ref<unknown>;
    }) => {
      state.grown = onContentSizeChange;
      useImperativeHandle(ref, () => ({ scrollTo: () => {}, scrollToEnd: state.scrollToEnd }));
      return <div>{children}</div>;
    },
    TextInput: (props: Record<string, unknown>) => (
      <input
        aria-label={props["accessibilityLabel"] as string}
        data-content={props["textContentType"] as string}
        data-keyboard={props["keyboardType"] as string}
        data-return={props["returnKeyType"] as string}
        onInput={(event) =>
          (props["onChangeText"] as (value: string) => void)(event.currentTarget.value)
        }
        onKeyDown={(event) => event.key === "Enter" && (props["onSubmitEditing"] as () => void)()}
        readOnly={false}
        type={props["secureTextEntry"] === true ? "password" : "text"}
        value={props["value"] as string}
      />
    ),
  };
});
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
const keyboard = vi.hoisted(() => ({ setFocusTo: vi.fn() }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: (props: { readonly children?: ReactNode }) => props.children,
  KeyboardController: keyboard,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 100 }));
vi.mock("expo-clipboard", () => ({ setStringAsync: state.copy }));
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Success: "success", Warning: "warning" },
  notificationAsync: state.felt,
  selectionAsync: state.felt,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/integration-icon.js", () => ({ RowMarkIcon: () => null }));
vi.mock("../ui/choice-menu.js", () => ({
  ChoiceMenu: (props: {
    readonly accessibilityLabel: string;
    readonly choices: readonly { readonly id: string; readonly title: string }[];
    readonly onChoose: (id: string) => void;
  }) => (
    <select
      aria-label={props.accessibilityLabel}
      onChange={(event) => props.onChoose(event.currentTarget.value)}
    >
      {props.choices.map(({ id, title }) => (
        <option key={id} value={id}>
          {title}
        </option>
      ))}
    </select>
  ),
}));
const navigation = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]),
  useNavigation: () => navigation.current,
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => null,
}));
const mobile = vi.hoisted(() => {
  // One object each, as the real context gives: a new one a render would start over.
  const surface = {
    surface: "native" as const,
    open: () => ({
      route: async () => ({ returnPath: "/plugin-authorization" }),
      launch: state.launch,
      abandon: () => undefined,
    }),
  };
  return { client: { pluginSignInSurface: () => surface, getSnapshot: () => ({}) } };
});
vi.mock("../ui/mobile-client-context.js", () => ({ useMobileClient: () => mobile.client }));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
}));
vi.mock("./confirm.js", () => ({
  confirm: (input: { readonly onConfirm: () => void }) => input.onConfirm(),
  confirmDestructive: (input: { readonly onConfirm: () => void }) => input.onConfirm(),
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.pages.push(props);
    // The sheet went, as the native one says once it is away.
    useEffect(() => props.sheet?.onGone?.(), [props.sheet?.onGone]);
    return null;
  },
}));
const { PluginConnectScreen } = await import("./plugin-connect.js");
const { PluginAccountsScreen } = await import("./plugin-accounts.js");
const { PluginCatalogScreen } = await import("./plugins.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient;
beforeEach(() => {
  navigation.current = {
    navigate: state.navigate,
    goBack: state.goBack,
    canGoBack: () => true,
    setOptions: () => undefined,
  };
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach(() => {
  act(() => root?.unmount());
  client.dispose();
  document.body.replaceChildren();
  state.pages = [];
  state.backs.clear();
  state.platform.OS = "ios";
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function render(element: ReactElement) {
  client = new MockHostClient({ latencyMs: 0, plugins: "connect" });
  const ready = client.load().then(() => client.rpc["plugins.accounts.list"]({}));
  await vi.advanceTimersByTimeAsync(2_000);
  await ready;
  state.host = client;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root!.render(element));
}
const connect = (provider: string, scope: "app" | "user" = "user") =>
  render(
    <PluginConnectScreen
      route={
        {
          params: {
            deploymentId: "dep",
            pluginId: `plg_${provider.replaceAll("-", "_")}`,
            requirement: provider,
            scope,
          },
        } as never
      }
    />,
  );
async function until(check: () => void) {
  for (let turn = 0; ; turn += 1)
    try {
      check();
      return;
    } catch (error) {
      if (turn === 200) throw error;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
}
const rows = (sheet?: string) =>
  state.pages
    .findLast((page) => (sheet ? page.sheet?.title === sheet : !page.sheet))!
    .sections.flatMap((section) => section.rows);
const labels = (sheet?: string) => rows(sheet).map(({ label }) => label);
const row = <K extends NativeSettingsRow["kind"]>(kind: K, label: string, sheet?: string) => {
  const found = rows(sheet).find((entry) => entry.kind === kind && entry.label === label);
  if (!found) throw new Error(`No ${kind} ${label} in ${labels(sheet).join(" | ")}`);
  return found as Extract<NativeSettingsRow, { kind: K }>;
};
async function press(kind: "primary" | "button" | "choice", label: string, sheet?: string) {
  await until(() => expect(row(kind, label, sheet).disabled).not.toBe(true));
  await act(async () => row(kind, label, sheet).onPress());
}
/** What the connect screen says, its addresses as they are, without the marks that hold them whole. */
const words = () => (document.body.textContent ?? "").replace(/[\u2060\u200B]/gu, "");
function control(label: string) {
  const found = [
    ...document.querySelectorAll<HTMLElement>('[role="button"], [data-pressable], select, input'),
  ].find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === label);
  if (!found) throw new Error(`No ${label} in ${words()}`);
  return found;
}
const off = (label: string) => control(label).getAttribute("aria-disabled") === "true";
async function tap(label: string) {
  await until(() => expect(off(label)).toBe(false));
  await act(async () => control(label).click());
}
async function type(label: string, value: string) {
  const input = control(label) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const enter = (label: string) =>
  act(async () => {
    control(label).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  });
/** Android's Back: whether this screen took it. */
const systemBack = async () => {
  let taken = false;
  await act(async () => {
    taken = [...state.backs].at(-1)?.() ?? false;
  });
  return taken;
};

it("signs in with one button, and says and feels like it when it is done", async () => {
  await connect("google-bigquery");
  await until(() => control("Sign in"));
  expect(words()).toContain("Connect Google BigQuery");
  expect(words()).toContain("Made by an agent, not reviewed");
  // Heard as one sentence; the site is an address on a line of its own.
  expect(
    document.querySelector(
      '[aria-label="Can\'t see your sign-in. It only goes to bigquery.googleapis.com"]',
    ),
  ).not.toBeNull();
  expect(document.querySelector('[aria-label="bigquery.googleapis.com"]')).not.toBeNull();
  await tap("Sign in");
  await until(() => expect(words()).toContain("Finish in your browser"));
  expect(state.announce).toHaveBeenLastCalledWith(
    "Finish in your browser. We'll know when you're done.",
  );
  expect(off("Waiting…")).toBe(true);
  expect(state.launch).toHaveBeenCalledOnce();
  await until(() =>
    expect(words()).toContain(
      "Signed in as me@example.com. Your agents can use Google BigQuery now.",
    ),
  );
  expect(state.announce).toHaveBeenLastCalledWith(
    "Connected. Signed in as me@example.com. Your agents can use Google BigQuery now.",
  );
  expect(state.felt).toHaveBeenCalledWith("success");
  await tap("Done");
  expect(state.goBack).toHaveBeenCalledOnce();
});

it("sets up an app of the person's own: opens the service, copies the address, takes the codes", async () => {
  await connect("spotify");
  await tap("Set up Spotify");
  expect(words()).toContain("Step 1 of 2");
  const address = "https://accounts.opensteer.com/v1/oauth-broker/callback/plugin";
  await tap(`Redirect URI, ${address}`);
  expect(state.copy).toHaveBeenCalledWith(address);
  await until(() => control("Copied"));
  await tap("Permissions it needs, 3");
  expect(words()).toContain("user-library-read");
  await tap("Open Spotify");
  expect(state.openURL).toHaveBeenCalledWith("https://developer.spotify.com/dashboard");
  await tap("Next");
  expect(words()).toContain("Step 2 of 2");
  expect(off("Sign in")).toBe(true);

  await type("Client ID", "mine");
  const id = control("Client ID") as HTMLInputElement;
  const secret = () => control("Client secret") as HTMLInputElement;
  // The keyboard's key goes on to the secret, and from there can't sign in with half the codes.
  expect([id.dataset["return"], secret().dataset["return"]]).toEqual(["next", "done"]);
  await enter("Client ID");
  expect(keyboard.setFocusTo).toHaveBeenCalledWith("next");
  await enter("Client secret");
  expect(state.launch).not.toHaveBeenCalled();
  // Neither is a website's login to iOS, which would offer to save the two as one.
  expect([id.dataset["content"], secret().dataset["content"]]).toEqual([
    "oneTimeCode",
    "oneTimeCode",
  ]);
  await type("Client secret", "secret");
  expect(secret().type).toBe("password");
  await enter("Client secret");
  await until(() => expect(words()).toContain("Connected"));
});

it("goes back a step with Android's Back, keeping the codes, and closes from the first screen", async () => {
  state.platform.OS = "android";
  await connect("spotify");
  await until(() => control("Set up Spotify"));
  expect(await systemBack()).toBe(false);
  await tap("Set up Spotify");
  await tap("I've created it");
  await type("Client ID", "mine");
  await tap("Show what you typed");
  // Shown, it is still nothing for the keyboard to suggest or learn.
  expect((control("Client secret") as HTMLInputElement).dataset["keyboard"]).toBe(
    "visible-password",
  );
  expect(await systemBack()).toBe(true);
  expect(words()).toContain("Step 1 of 2");
  await tap("I've created it");
  expect((control("Client ID") as HTMLInputElement).value).toBe("mine");
  await systemBack();
  await systemBack();
  expect(words()).toContain("Connect Spotify");
  expect(await systemBack()).toBe(false);
});

it("says a refused key, and keeps it on screen to correct", async () => {
  await connect("datadog");
  await until(() => control("API key"));
  expect(words()).toContain("Can see your key and send it anywhere");
  await type("API key", "wrong");
  await tap("Connect");
  await until(() => expect(state.felt).toHaveBeenCalledWith("warning"));
  const said = state.announce.mock.lastCall![0] as string;
  expect(words()).toContain(said);
  expect((control("API key") as HTMLInputElement).value).toBe("wrong");
});

it("offers saved accounts first, and another by key or by signing in", async () => {
  await connect("linear", "app");
  await until(() => control("Use Side projects"));
  await tap("Another account");
  await until(() => control("Sign in"));
  await tap("Use an API key");
  expect((control("API key") as HTMLInputElement).type).toBe("password");
  expect(words()).toContain("Can't see your key");
  await tap("Sign in instead");
  control("Sign in");
});

it("brings what an account picked asks for into view, where the phone ends above it", async () => {
  await connect("linear", "app");
  await until(() => control("Use Side projects"));
  // Read, and grown to it: nothing was picked.
  await act(async () => state.grown!());
  expect(state.scrollToEnd).not.toHaveBeenCalled();
  await tap("Another account");
  await act(async () => state.grown!());
  expect(state.scrollToEnd).toHaveBeenCalledOnce();
  // Growing for another reason leaves the person where they are.
  await act(async () => state.grown!());
  expect(state.scrollToEnd).toHaveBeenCalledOnce();
});

it("asks which region from a menu", async () => {
  await connect("zoho");
  await until(() => control("Set up Zoho"));
  const menu = () => document.querySelector("select")!;
  const before = menu().getAttribute("aria-label")!;
  const other = [...menu().options].at(1)!;
  await act(async () => {
    menu().value = other.value;
    menu().dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(menu().getAttribute("aria-label")).not.toBe(before);
  expect(menu().getAttribute("aria-label")).toBe(`Which Zoho account?, ${other.textContent}`);
});

it("asks for the account a plugin needs right after installing it", async () => {
  await render(<PluginCatalogScreen route={{ params: { deploymentId: "dep" } } as never} />);
  await press("button", "Notion");
  await press("primary", "Install", "Install Notion?");
  await until(() => expect(state.navigate).toHaveBeenCalledTimes(2));
  const pluginId = client.enginePlugins.plugins.at(-1)!.id;
  expect(state.navigate.mock.calls).toEqual([
    ["PluginDetail", { deploymentId: "dep", pluginId }],
    [
      "PluginConnect",
      { deploymentId: "dep", installed: true, pluginId, requirement: "notion", scope: "app" },
    ],
  ]);
});

it("goes on to the installed plugin where its sheet was closed meanwhile, and opens the next one", async () => {
  await render(<PluginCatalogScreen route={{ params: { deploymentId: "dep" } } as never} />);
  await press("button", "Add by address");
  const sheet = "Add by address";
  const page = () => state.pages.findLast((each) => each.sheet?.title === sheet)!;
  // An address is no word to correct, or to draw red dots under.
  expect(row("input", "Address", sheet)).toMatchObject({ verbatim: true });
  await act(async () => row("input", "Address", sheet).onChange("https://tools.example/mcp"));
  await act(async () => row("input", "What your agents will call it", sheet).onChange("Tools"));
  const real = client.dispatch.bind(client);
  const held = Promise.withResolvers<void>();
  vi.spyOn(client, "dispatch").mockImplementation((async (command: never) => {
    await held.promise;
    return real(command);
  }) as never);
  await press("primary", "Install", sheet);
  await act(async () => page().sheet!.onClose());
  expect(state.navigate).not.toHaveBeenCalled();
  await act(async () => held.resolve());
  await until(() => expect(state.navigate).toHaveBeenCalledWith("PluginDetail", expect.anything()));
  // Nothing of it is left to take the next sheet away as it opens.
  await press("button", "Add by address");
  expect(page().sheet!.onGone).toBeUndefined();
});

it("adds and removes the person's own apps from Connected accounts", async () => {
  await render(<PluginAccountsScreen route={{ params: { deploymentId: "dep" } } as never} />);
  await press("button", "Add an app");
  const sheet = "Which service?";
  const search = (value: string) => act(async () => row("input", "Search", sheet).onChange(value));
  const said = () =>
    state.pages
      .findLast((each) => each.sheet?.title === sheet)!
      .sections.flatMap(({ footer }) => (footer ? [footer.text] : []));
  await search("zzz");
  await until(() => expect(said()).toEqual(["Nothing matches “zzz”."]));
  await search("");
  expect(said()).toEqual([]);
  expect(row("button", "Google", sheet).detail).toBe("Google BigQuery, Google Sheets and Gmail");
  await press("button", "Spotify", sheet);
  expect(state.navigate).toHaveBeenCalledWith("PluginConnect", {
    deploymentId: "dep",
    pluginId: "plg_spotify",
    purpose: "own-app",
    requirement: "spotify",
    scope: "user",
  });
  await act(async () => {
    const saved = client.dispatch({
      type: "plugin.oauthApp.save",
      idempotencyKey: "own-app-fixture",
      input: { issuer: "https://spotify.example/oauth", clientId: "mine", clientSecret: "s" },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await saved;
  });
  // An ID is whole or cut off, never broken over two lines with a hyphen that isn't in it.
  await until(() =>
    expect(row("button", "Spotify")).toMatchObject({ detail: "mine", oneLine: true, opens: true }),
  );
  // What can be done with it is in the sheet it opens, as a saved account's is.
  await press("button", "Spotify");
  state.navigate.mockClear();
  await press("button", "Replace codes", "Spotify");
  expect(state.navigate).toHaveBeenCalledExactlyOnceWith(
    "PluginConnect",
    expect.objectContaining({ pluginId: "plg_spotify", purpose: "own-app" }),
  );
  await press("button", "Spotify");
  await press("button", "Remove", "Spotify");
  await until(() => expect(labels()).not.toContain("Spotify"));
});
