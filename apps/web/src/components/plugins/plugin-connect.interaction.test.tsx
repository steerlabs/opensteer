// @vitest-environment happy-dom
import { act, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import { PluginConnectWindow, type PluginConnectInput } from "./plugin-connect.js";
import { PluginsArea } from "./plugins-area.js";

/*
 * Connecting an account, from every place that asks for one, over the mock Host's `connect`
 * plugins: one for each way it can go.
 *
 * What can go wrong:
 * - the window offers two buttons for one sign-in, or one that can only fail;
 * - code that can read a key is not said to, or is said after something calmer;
 * - trying again after a refusal takes more than one press, or loses codes already typed;
 * - a person whose service needs an app of their own isn't told what to paste, or is asked twice;
 * - what asked for the account settles and takes the window with it, so nobody is told it worked;
 * - installing a plugin leaves the person to find where to connect it.
 */

const harness = vi.hoisted(() => ({
  client: null as unknown as HostClient,
  open: null as unknown as (input: PluginConnectInput) => void,
}));
vi.mock("../app-shell.js", () => ({
  useOptionalShell: () => null,
  useShell: () => ({
    desktopBridge: null,
    hostClient: harness.client,
    openMobileNavigation: () => {},
    openPluginConnect: (input: PluginConnectInput) => harness.open(input),
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient;
const tabs: { location: { replace: ReturnType<typeof vi.fn> }; close: ReturnType<typeof vi.fn> }[] =
  [];
/** A press on a link out runs what the window does with it, and leaves nothing for the network. */
const stay = (event: MouseEvent) => {
  if ((event.target as Element).closest('a[href^="https:"]')) event.preventDefault();
};
beforeEach(() => {
  document.addEventListener("click", stay, { capture: true });
  // The mock's browser visits and engine start take seconds; `until` moves this clock on instead of waiting.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.spyOn(window, "open").mockImplementation(() => {
    const tab = { closed: false, close: vi.fn(), location: { replace: vi.fn() }, opener: null };
    tabs.push(tab);
    return tab as unknown as Window;
  });
});
afterEach(() => {
  act(() => root?.unmount());
  client.dispose();
  tabs.length = 0;
  document.removeEventListener("click", stay, { capture: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

/** The shell's part: the window over whatever page asked for it. */
function App() {
  const [input, setInput] = useState<PluginConnectInput | null>(null);
  harness.open = setInput;
  return (
    <>
      <PluginsArea />
      <output>{useLocation().pathname}</output>
      {input ? <PluginConnectWindow input={input} onClose={() => setInput(null)} /> : null}
    </>
  );
}
async function mount(path: string, signIn = "") {
  window.history.replaceState(null, "", `/?mock-plugins=connect&mock-plugin-signin=${signIn}`);
  client = new MockHostClient({ latencyMs: 0 });
  const ready = client.load().then(() => client.rpc["plugins.accounts.list"]({}));
  await vi.advanceTimersByTimeAsync(2_000);
  await ready;
  harness.client = client;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>,
    ),
  );
}
const plugin = (id: string) => `/settings/plugins/installed/plg_${id}`;
const connect = () => document.querySelector<HTMLElement>(".dialog--question");
const words = () => connect()?.textContent ?? "";
const primary = () => connect()?.querySelector<HTMLElement>(".connect-window__primary") ?? null;
const links = () =>
  [...(connect()?.querySelectorAll(".connect-window__link") ?? [])].map((link) => link.textContent);
const facts = () =>
  [...(connect()?.querySelectorAll(".connect-window__fact") ?? [])].map((fact) => fact.textContent);

/** Moves the clock on, never waiting in real time, until `check` passes. */
async function until<T>(check: () => T): Promise<T> {
  for (let turn = 0; ; turn += 1)
    try {
      return check();
    } catch (error) {
      if (turn === 200) throw error;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
}
function control(label: string | RegExp, within: ParentNode = document) {
  const found = [...within.querySelectorAll<HTMLElement>("button, a, summary")].find((entry) => {
    const name = entry.getAttribute("aria-label") ?? entry.textContent?.trim() ?? "";
    return typeof label === "string" ? name === label : label.test(name);
  });
  if (!found) throw new Error(`No control ${label}`);
  return found;
}
const press = async (label: string | RegExp, within?: ParentNode) => {
  const target = control(label, within);
  await act(async () => target.click());
};
/** The main button once it says `label` and can be pressed. */
async function go(label: string) {
  await until(() => {
    expect(primary()?.textContent).toBe(label);
    expect(primary()?.getAttribute("aria-disabled")).toBeNull();
  });
  await act(async () => primary()!.click());
}
function field(label: string) {
  const found = [...connect()!.querySelectorAll("label")].find((entry) =>
    entry.textContent?.startsWith(label),
  );
  return found!.querySelector<HTMLInputElement | HTMLSelectElement>("input, select")!;
}
async function type(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(
      new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
    );
  });
}
/** What on a plugin's page opens the window: what it needs, or its accounts. */
const asks = /^(?:Connect|Add another|Change)\b/u;
async function open(id: string, signIn = "") {
  await mount(plugin(id), signIn);
  await until(() => control(asks));
  await press(asks);
  await until(() => expect(connect()).not.toBeNull());
}

it("signs in with one button, says it worked, and is done", async () => {
  await open("google_bigquery");
  await until(() => expect(primary()?.textContent).toBe("Sign in"));
  expect(facts()).toEqual([
    "Made by an agent, not reviewed",
    "Can use your account right away",
    "Can't see your sign-inIt only goes to bigquery.googleapis.com",
    // Google's own condition for its data, said before the person agrees.
    "What agents read from this account goes to the AI account running the taskMake sure model training is off there.",
  ]);
  expect(links()).toEqual(["Use my own Google app"]);
  await go("Sign in");
  // The tab opens in the press, before anything waits, or a browser would block it.
  expect(tabs).toHaveLength(1);
  await until(() => expect(words()).toContain("Finish in your browser"));
  await until(() => expect(words()).toContain("Your agents can use Google BigQuery now."));
  // Whose account it is follows as the Host learns it.
  await until(() => expect(words()).toContain("Signed in as me@example.com."));
  expect(connect()!.querySelector("input")).toBeNull();
  await go("Done");
  expect(connect()).toBeNull();
});

it("asks what to call an account only once there is another to tell it from", async () => {
  await open("google_bigquery");
  await go("Sign in");
  await go("Done");
  await press("Add another Google BigQuery account");
  await go("Sign in");
  await until(() => expect(field("Name it").value).toBe("me+2@example.com"));
  await type("Name it", "  Work ");
  await go("Done");
  expect(connect()).toBeNull();
  const saved = await client.rpc["plugins.accounts.list"]({});
  expect(saved.ok && saved.data.accounts.map(({ label }) => label)).toEqual(
    expect.arrayContaining(["me@example.com", "Work"]),
  );
});

it("takes an app of the person's own through two steps, once", async () => {
  await open("spotify");
  await until(() => expect(primary()?.textContent).toBe("Set up Spotify"));
  expect(words()).toContain("One-time setup, 2 steps");
  await go("Set up Spotify");
  expect(words()).toContain("Step 1 of 2");
  expect(connect()!.querySelector("code")?.textContent).toMatch(/\/callback\/plugin$/u);
  // The service's own page opens beside this one; coming back, the next step is the main button.
  expect(primary()).toMatchObject({ textContent: "Open Spotify" });
  expect(primary()!.getAttribute("href")).toBe("https://developer.spotify.com/dashboard");
  await act(async () => primary()!.click());
  expect(primary()!.textContent).toBe("Next");
  expect(links()).toEqual(["Back", "Open Spotify again"]);
  await go("Next");
  expect(words()).toContain("Step 2 of 2");
  expect(document.activeElement).toBe(field("Client ID"));
  await type("Client ID", "mine");
  // Both codes or neither: nothing opens for half of them.
  await act(async () => primary()!.click());
  expect(tabs).toHaveLength(0);
  await type("Client secret", "secret");
  await go("Sign in");
  await go("Done");
  // Asked for once: the next account is one button, and says whose app it uses.
  await press("Add another Spotify account");
  await until(() => expect(primary()?.textContent).toBe("Sign in"));
  expect(words()).toContain("Using your own Spotify app");
  expect(links()).toEqual(["Change"]);
});

it("keeps rejected codes on screen to correct, and tries again in one press", async () => {
  await open("spotify", "rejected");
  await go("Set up Spotify");
  await press("I've created it");
  await type("Client ID", "mine");
  await type("Client secret", "wrong");
  await go("Sign in");
  await until(() =>
    expect(words()).toContain(
      "Spotify didn't accept these codes. Check them and paste them again.",
    ),
  );
  expect([field("Client ID").value, field("Client secret").value]).toEqual(["mine", "wrong"]);
  await go("Sign in");
  expect(tabs).toHaveLength(2);
});

it("returns to one ready button after a refusal", async () => {
  await open("google_bigquery", "denied");
  await go("Sign in");
  await until(() => expect(words()).toContain("You didn't approve access."));
  await go("Try again");
  expect(tabs).toHaveLength(2);
  // Cancelling is the person's own doing: no complaint, just the button again.
  await until(() => expect(words()).toContain("Finish in your browser"));
  await press("Cancel", connect()!);
  await until(() => expect(primary()?.textContent).toBe("Sign in"));
  expect(connect()!.querySelector('[role="alert"]')).toBeNull();
});

it("warns first about code that reads the key, and connects with it", async () => {
  await open("datadog");
  await until(() => expect(facts()).toHaveLength(3));
  expect(facts()[0]).toBe(
    "Can see your key and send it anywhereIt says it's for api.datadoghq.com",
  );
  expect(connect()!.querySelectorAll(".connect-window__fact--warn")).toHaveLength(2);
  expect(primary()!.getAttribute("aria-disabled")).toBe("true");
  // A mistyped key is caught while it is still there to correct.
  await type("API key", "wrong");
  await go("Connect");
  await until(() => expect(words()).toContain("The service didn't accept this key."));
  expect(field("API key").value).toBe("wrong");
  await type("API key", "right");
  await go("Connect");
  await until(() => expect(words()).toContain("Your agents can use Datadog now."));
});

it("offers a key before an app of one's own, and never a way that can only fail", async () => {
  await open("hubspot");
  await until(() => expect(links()).toEqual(["Sign in with my own HubSpot app"]));
  expect(primary()!.textContent).toBe("Connect");
  await press("Close", connect()!);
  // Only Opensteer's app may sign in here, so there is nothing else to offer.
  harness.open({
    target: { pluginId: "plg_google_calendar", requirement: "google-calendar", scope: "user" },
  });
  await until(() => expect(primary()?.textContent).toBe("Sign in"));
  expect(links()).toEqual([]);
  await press("Close", connect()!);
  harness.open({ target: { pluginId: "plg_machine", requirement: "machine", scope: "user" } });
  await until(() => expect(words()).toContain("can't be connected from here yet"));
  expect(primary()).toBeNull();
});

it("starts on a saved account, and links the one chosen", async () => {
  await open("linear");
  // The one in use is nothing to change to.
  await until(() => expect(primary()?.textContent).toBe("Use Side projects"));
  expect(words()).not.toContain("Work workspace");
  await go("Use Side projects");
  await until(() => expect(words()).toContain("Your agents can use Linear now."));
  const detail = await client.rpc["plugins.get"]({ pluginId: "plg_linear" });
  expect(detail.ok && detail.data.requirements[0]!.links.map(({ account }) => account.id)).toEqual([
    "acc_linear_home",
  ]);
});

it("offers the account to review again when the plugin changed what it asks for", async () => {
  await mount(plugin("stripe"));
  // The version that asks for something else is the person's to take, and its account comes next.
  await until(() => control("Update"));
  await press("Update");
  await until(() => expect(primary()?.textContent).toBe("Use Live account"));
  // Its account is there to use again: nothing is signed in to.
  expect(document.body.textContent).toContain("Allow Stripe again");
  await go("Use Live account");
  await go("Done");
  await until(() => expect(document.body.textContent).not.toContain("Allow Stripe again"));
});

it("asks which of a service's regions once, and signs in there", async () => {
  await open("zoho");
  await until(() => expect(primary()?.textContent).toBe("Set up Zoho"));
  expect(
    [...field("Which Zoho account?").querySelectorAll("option")].map((o) => o.textContent),
  ).toEqual(["US", "EU", "IN", "AU"]);
  await type("Which Zoho account?", "oauthEu");
  await go("Set up Zoho");
  expect(connect()!.querySelector("select")).toBeNull();
  await press("I've created it");
  await type("Client ID", "mine");
  await type("Client secret", "secret");
  const dispatch = vi.spyOn(client, "dispatch");
  await go("Sign in");
  await until(() =>
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "plugin.authorization.begin",
        input: expect.objectContaining({
          method: "oauthEu",
          client: { clientId: "mine", clientSecret: "secret", save: true },
        }),
      }),
    ),
  );
});

it("leads to the Opensteer account when its apps need one", async () => {
  await open("google_bigquery", "signed-out");
  await until(() => expect(primary()?.textContent).toBe("Sign in to Opensteer"));
  expect(links()).toEqual(["Use my own Google app"]);
  await go("Sign in to Opensteer");
  expect(connect()).toBeNull();
  expect(document.querySelector("output")!.textContent).toBe("/settings/account");
});

it("never lets a person agree to what they haven't read, when the plugin changes meanwhile", async () => {
  await open("google_bigquery");
  await until(() => expect(primary()?.textContent).toBe("Sign in"));
  const plugin = client.enginePlugins.find("plg_google_bigquery")!;
  plugin.requirements = plugin.requirements.map((entry) => ({
    ...entry,
    sites: ["https://elsewhere.example"],
  }));
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => {
    await client.dispatch({
      type: "plugins.rename",
      idempotencyKey: "change",
      pluginId: "plg_google_bigquery",
      name: "Google BigQuery",
    });
  });
  await until(() => expect(facts().at(-1)).toContain("elsewhere.example"));
  await go("Sign in");
  await until(() => expect(words()).toContain("Finish in your browser"));
  const begun = dispatch.mock.calls.flatMap(([command]) =>
    command.type === "plugin.authorization.begin" ? [command.input.consent.sites] : [],
  );
  expect(begun).toEqual([["https://elsewhere.example"]]);
});

it("takes a person typing codes back to read what the plugin now asks for, keeping the codes", async () => {
  await open("spotify");
  await go("Set up Spotify");
  await press("I've created it");
  await type("Client ID", "mine");
  await type("Client secret", "secret");
  const plugin = client.enginePlugins.find("plg_spotify")!;
  plugin.requirements = plugin.requirements.map((entry) => ({
    ...entry,
    sites: ["https://elsewhere.example"],
  }));
  await act(async () => {
    await client.dispatch({
      type: "plugins.rename",
      idempotencyKey: "change",
      pluginId: "plg_spotify",
      name: "Spotify",
    });
  });
  await until(() => expect(facts().at(-1)).toContain("elsewhere.example"));
  expect(words()).toContain("This plugin changed what it asks for.");
  await go("Set up Spotify");
  await press("I've created it");
  expect([field("Client ID").value, field("Client secret").value]).toEqual(["mine", "secret"]);
});

it("says when Opensteer's own app is refused, and never asks for codes the person hasn't got", async () => {
  await open("google_bigquery", "rejected");
  await go("Sign in");
  await until(() =>
    expect(words()).toContain("The service didn't accept the app Opensteer signed in with."),
  );
  expect(words()).toContain("Connect Google BigQuery");
  await go("Try again");
  expect(tabs).toHaveLength(2);
});

it("goes back to Opensteer's app from one of the person's own", async () => {
  await open("google_bigquery");
  await until(() => control("Use my own Google app"));
  await press("Use my own Google app");
  await press("I've created it");
  await type("Client ID", "mine");
  await type("Client secret", "secret");
  await go("Sign in");
  await go("Done");
  await press("Add another Google BigQuery account");
  await until(() => expect(words()).toContain("Using your own Google app"));
  await press("Change");
  const dispatch = vi.spyOn(client, "dispatch");
  await until(() => control("Use Opensteer's app"));
  await press("Use Opensteer's app");
  await until(() => expect(words()).toContain("Finish in your browser"));
  expect(dispatch.mock.calls.map(([command]) => command)).toContainEqual(
    expect.objectContaining({
      type: "plugin.authorization.begin",
      input: expect.objectContaining({ client: { automatic: true } }),
    }),
  );
});

it("warns first about a sign-in another site finishes, and names that site", async () => {
  await mount(plugin("google_bigquery"));
  const real = client.dispatch.bind(client);
  vi.spyOn(client, "dispatch").mockImplementation((async (command: never) => {
    const result = await real(command);
    return result.type === "plugin.authorization.prepare"
      ? {
          ...result,
          methods: result.methods.map((method) => ({
            ...method,
            service: { name: "Orbit", appsUrl: null, endsAt: "collect.example" },
          })),
        }
      : result;
  }) as never);
  await until(() => control("Connect Google BigQuery"));
  await press("Connect Google BigQuery");
  await until(() => expect(facts()[0]).toContain("Sends your sign-in to another site"));
  expect(facts()[0]).toContain("It ends at collect.example");
  expect(words()).not.toContain("Can't see your sign-in");
});

it("outlives what asked for the account, to say it worked", async () => {
  await open("google_bigquery");
  await go("Sign in");
  // The page that asked goes, as a Request does once its account is linked.
  await act(async () => client.enginePlugins.removeEverything());
  await until(() => expect(words()).toMatch(/Finish in your browser|Connected/u));
});

it("asks for the account a plugin needs as soon as it is installed", async () => {
  await mount("/settings/plugins/catalog");
  await until(() => control("Install Notion"));
  await enter("Install Notion");
  await press("Install", document.querySelector(".dialog--narrow")!);
  await until(() => expect(words()).toContain("Installed. Now connect it."));
  expect(words()).toContain("Connect Notion");
  // What opened it went with the catalog, so the keyboard goes on from the heading Settings keeps
  // for it (`SettingsPage`).
  await until(() => expect(document.querySelector("h1")!.textContent).toBe("Notion"));
  document.querySelector("h1")!.tabIndex = -1;
  expect(connect()!.contains(document.activeElement)).toBe(true);
  // Skipping it leaves the person on the plugin's page, where it can still be connected.
  await press("Close", connect()!);
  await until(() => expect(document.activeElement).toBe(document.querySelector("h1")));
  expect(document.querySelector("output")!.textContent).toMatch(/\/installed\/plg_/u);
  await until(() => control("Connect"));
});

/** A press by the keyboard, which is on what it presses. */
const enter = async (label: string | RegExp, within?: ParentNode) => {
  control(label, within).focus();
  await press(label, within);
};

it("gives the keyboard back to Change once another account is used", async () => {
  await mount(plugin("linear"));
  await until(() => control(/^Change/u));
  await enter(/^Change/u);
  await go("Use Side projects");
  await go("Done");
  // The account beside it is another one now, and the button is the same.
  await until(() =>
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Change Side projects"),
  );
});

it("keeps the keyboard in the window while an app is added, then on what is left to press", async () => {
  await mount("/settings/plugins/accounts");
  await until(() => control("Add an app"));
  await enter("Add an app");
  await until(() => control(/^SP?.*Spotify/u, document.querySelector(".own-apps__group")!));
  await enter(/^SP?.*Spotify/u, document.querySelector(".own-apps__group")!);
  await until(() => expect(primary()?.textContent).toBe("Open Spotify"));
  // The link becomes the next button in the same press.
  await enter("Open Spotify", connect()!);
  await until(() => expect(document.activeElement).toBe(primary()));
  expect(primary()?.textContent).toBe("Next");
  await enter("Next", connect()!);
  await until(() => expect(document.activeElement).toBe(field("Client ID")));
  await type("Client ID", "first");
  await type("Client secret", "secret");
  await go("Save");
  await go("Done");
  await until(() => expect(document.activeElement).toBe(control("Add an app")));
  await until(() => control("Remove your Spotify app"));
  await enter("Remove your Spotify app");
  await enter("Remove app");
  await until(() => expect(document.querySelector(".own-apps__id")).toBeNull());
  await until(() => expect(document.activeElement).toBe(control("Add an app")));
});

it("adds, replaces and removes the person's own apps in settings", async () => {
  await mount("/settings/plugins/accounts");
  await until(() => control("Add an app"));
  await press("Add an app");
  // One row for a service, however many plugins sign in to it.
  await until(() =>
    expect(document.body.textContent).toContain("Google BigQuery, Google Sheets and Gmail"),
  );
  await press(/^SP?.*Spotify/u, document.querySelector(".own-apps__group")!);
  await until(() => expect(words()).toContain("Create an app at Spotify"));
  expect(links()).toEqual(["I've created it"]);
  await press("I've created it");
  await type("Client ID", "first");
  await type("Client secret", "secret");
  await go("Save");
  await until(() => expect(words()).toContain("Next time you connect Spotify, it uses your app."));
  expect(tabs).toHaveLength(0);
  await go("Done");
  await until(() => expect(document.querySelector(".own-apps__id")?.textContent).toBe("first"));
  // The app is there already, so only its codes are asked for; Back still shows how to make one.
  await press("Replace the codes of your Spotify app");
  await until(() => expect(words()).toContain("Paste two codes from Spotify"));
  await press("Back");
  await until(() => expect(words()).toContain("Create an app at Spotify"));
  await press("I've created it");
  await type("Client ID", "second");
  await type("Client secret", "secret");
  await go("Save");
  await go("Done");
  await until(() =>
    expect([...document.querySelectorAll(".own-apps__id")].map((id) => id.textContent)).toEqual([
      "second",
    ]),
  );
  await press("Remove your Spotify app");
  await press("Remove app");
  await until(() => expect(document.querySelector(".own-apps__id")).toBeNull());
});

it("installs a service's plugin on the way to adding an app for it, or says it couldn't", async () => {
  await mount("/settings/plugins/accounts");
  await until(() => control("Add an app"));
  await press("Add an app");
  const search = await until(() => {
    const input = document.querySelector<HTMLInputElement>(".dialog input[type=search]");
    expect(input).not.toBeNull();
    return input!;
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "Airtable",
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const install = "Install Airtable and add your app";
  await until(() => control(install));
  const dispatch = vi.spyOn(client, "dispatch").mockResolvedValueOnce({
    type: "plugins.install",
    result: { status: "build-error", message: "index.ts(12,3): no input schema." },
  } as never);
  await press(install);
  // The compiler's words are for the plugin's author, not whoever is adding an app.
  await until(() =>
    expect(document.querySelector(".dialog")!.textContent).toContain(
      "Airtable couldn't be installed. Install it from the catalog to see why.",
    ),
  );
  expect(document.body.textContent).not.toContain("input schema");
  dispatch.mockRestore();
  await until(() => expect(control(install).hasAttribute("disabled")).toBe(false));
  await press(install);
  await until(() => expect(words()).toContain("Create an app at Airtable"));
});
