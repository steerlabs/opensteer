import type { DependencyList, EffectCallback, MutableRefObject, SetStateAction } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createId } from "@opensteer/core";
import { rpcSuccess } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "@opensteer/client/host";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  const effectDependencies = new Map<number, DependencyList | undefined>();
  let cursor = 0;
  let effects: EffectCallback[] = [];

  return {
    beginRender() {
      cursor = 0;
      effects = [];
    },
    reset() {
      slots.length = 0;
      effectDependencies.clear();
      cursor = 0;
      effects = [];
    },
    takeEffects() {
      const current = effects;
      effects = [];
      return current;
    },
    useEffect(effect: EffectCallback, dependencies?: DependencyList) {
      const slot = cursor;
      cursor += 1;
      const previous = effectDependencies.get(slot);
      const changed =
        !effectDependencies.has(slot) ||
        dependencies === undefined ||
        previous === undefined ||
        dependencies.length !== previous.length ||
        dependencies.some((value, index) => !Object.is(value, previous[index]));
      effectDependencies.set(slot, dependencies);
      if (changed) effects.push(effect);
    },
    useRef<Value>(initialValue: Value): MutableRefObject<Value> {
      const slot = cursor;
      cursor += 1;
      if (!(slot in slots)) slots[slot] = { current: initialValue };
      return slots[slot] as MutableRefObject<Value>;
    },
    useState<Value>(initialValue: Value | (() => Value)) {
      const slot = cursor;
      cursor += 1;
      if (!(slot in slots)) {
        slots[slot] =
          typeof initialValue === "function" ? (initialValue as () => Value)() : initialValue;
      }
      const setValue = (next: SetStateAction<Value>) => {
        const previous = slots[slot] as Value;
        slots[slot] =
          typeof next === "function" ? (next as (value: Value) => Value)(previous) : next;
      };
      return [slots[slot] as Value, setValue] as const;
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: hooks.useEffect,
    useRef: hooks.useRef,
    useState: hooks.useState,
  };
});

let snapshot: HostSnapshot;

vi.mock("@opensteer/client/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/client/react")>()),
  useHostSnapshot: () => ({
    loadError: null,
    reload: async () => undefined,
    snapshot,
  }),
}));

// The workspace itself needs a browser. That it is on screen is what is under test.
vi.mock("./app-routes.js", () => ({ AppRoutes: () => <main>The workspace</main> }));

import { App, startHostOidcSignIn } from "./app.js";
import { MockHostClient } from "@opensteer/client/mock";

const identityConfig = {
  deployment: { kind: "personal" as const, name: null },
  emailDeliveryAvailable: false,
  localPasswordEnabled: false,
  machineOwner: false,
  oidcProviders: [{ id: "opensteer-account", label: "Opensteer Account", type: "oidc" as const }],
  passkeysEnabled: false,
  exposure: "networked" as const,
  portalOrigin: null,
  publicOrigin: "https://host.opensteer.test",
  setupState: "complete" as const,
  signupPolicy: "invite-only" as const,
};

beforeEach(() => {
  hooks.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a reloaded native authorization on consent even with an existing web session", () => {
  installWindow();
  const client = createClient();
  snapshot = { ...client.getSnapshot(), identityConfig, session: "authenticated" };
  const state = {
    nativeOAuthQuery: new URLSearchParams({
      response_type: "code",
      code_challenge_method: "S256",
      client_id: "opensteer-mobile",
      redirect_uri: "com.opensteer.opensteer:/oauth/host-callback",
      code_challenge: "a".repeat(43),
      sig: "opaque-signed-value",
      ba_iat: "1786499200000",
      ba_param: "client_id",
    }).toString(),
  };
  Object.defineProperty(window.history, "state", { value: state });
  expect(renderApp(client)).toContain("Sign in to Opensteer");
});

describe("App automatic OIDC sign-in", () => {
  it("renders the splash and starts the sole provider once before redirecting", async () => {
    const browser = installWindow();
    const client = createClient();
    const beginOidcSignIn = spyOnBeginOidc(client).mockResolvedValue(
      rpcSuccess({ redirectUrl: "https://beta.opensteer.test/authorize" }),
    );

    const markup = renderApp(client);

    expect(markup).toContain("Signing you in…");
    expect(markup).not.toContain("Sign in to this Opensteer");
    await runEffectsTwice();
    expect(beginOidcSignIn).toHaveBeenCalledTimes(1);
    expect(beginOidcSignIn).toHaveBeenCalledWith({
      providerId: "opensteer-account",
      returnPath: "/",
    });
    expect(browser.assign).toHaveBeenCalledWith("https://beta.opensteer.test/authorize");
    expect(Number(browser.values.get("opensteer.oidc.auto-attempt"))).toBeGreaterThan(0);
  });

  it("shows manual sign-in without starting OIDC when the attempt marker is fresh", async () => {
    const browser = installWindow(String(Date.now()));
    const client = createClient();
    const beginOidcSignIn = spyOnBeginOidc(client);

    const markup = renderApp(client);
    await runEffectsTwice();

    expect(markup).toContain("Welcome back");
    expect(markup).toContain("Continue with Opensteer account");
    expect(beginOidcSignIn).not.toHaveBeenCalled();
    expect(browser.assign).not.toHaveBeenCalled();
  });

  it("never signs a browser the person signed out back in by itself, even after a reload", async () => {
    // Real Home: Devices → Sign out this device, confirmed; the reload started the account sign-in
    // by itself, the still-signed-in Opensteer account answered it, and the workspace came back.
    const browser = installWindow(undefined, { "opensteer.signed-out-here": "1" });
    const client = createClient();
    const beginOidcSignIn = spyOnBeginOidc(client);

    const markup = renderApp(client);
    await runEffectsTwice();

    expect(markup).toContain("Welcome back");
    expect(markup).toContain("Continue with Opensteer account");
    expect(markup).not.toContain("Signing you in…");
    expect(beginOidcSignIn).not.toHaveBeenCalled();
    expect(browser.assign).not.toHaveBeenCalled();
  });

  it("falls back to manual sign-in with the error when the automatic attempt rejects", async () => {
    const browser = installWindow();
    const client = createClient();
    const beginOidcSignIn = spyOnBeginOidc(client).mockRejectedValue(
      new Error("Account sign-in is unavailable."),
    );

    expect(renderApp(client)).toContain("Signing you in…");
    await runEffectsTwice();
    await vi.waitFor(
      () => expect(renderApp(client), "manual sign-in never came back").toContain("Welcome back"),
      { timeout: 1_000 },
    );
    const markup = renderApp(client);

    expect(beginOidcSignIn).toHaveBeenCalledTimes(1);
    expect(browser.assign).not.toHaveBeenCalled();
    expect(markup).toContain("Couldn&#x27;t confirm you were signed in.");
    expect(browser.values.get("opensteer.oidc.auto-attempt")).toBeDefined();
  });
});

describe("App when a browser's sign-in ended", () => {
  const throughWebsite = {
    ...identityConfig,
    machineOwner: true,
    oidcProviders: [],
    portalOrigin: "https://app.opensteer.test",
  };

  /** Its sign-in ran out, or somebody ended it: the computer says so, and the person is asked. */
  const asked = async (client: MockHostClient) => {
    vi.stubGlobal("fetch", async () => Response.json({ stands: false }));
    const first = renderApp(client);
    expect(first).toContain("Getting Opensteer ready…");
    expect(first).not.toContain("Signing you in…");
    await runEffectsTwice();
    await vi.waitFor(() => expect(renderApp(client)).toContain("Continue with Apple"));
    return renderApp(client);
  };

  it("signs in again through the website, naming the account it last showed", async () => {
    installWindow(undefined, { "opensteer.account-email": "alex@example.test" }, connectAddress);
    const markup = await asked(createClient(throughWebsite));
    expect(markup).toContain("Sign in again");
    expect(markup).toContain("Your sign-in in this browser ended.");
    expect(markup).toContain("alex@example.test");
    expect(markup).toContain("Continue with Apple");
    expect(markup).toContain("Continue with Google");
    expect(markup).toContain("Your agents kept running while you were away.");
    expect(markup).not.toContain("no way to sign in");
  });

  it("asks without a name when this browser never knew it", async () => {
    installWindow(undefined, {}, connectAddress);
    const markup = await asked(createClient(throughWebsite));
    expect(markup).toContain(">Sign in<");
    expect(markup).toContain("Sign in to open this Opensteer.");
    expect(markup).not.toMatch(/again|ended|kept running/i);
  });

  it("says that Opensteer moved, not that a sign-in ended, when it has just left once", async () => {
    const { values } = installWindow(undefined, {}, connectAddress);
    values.set("opensteer.left-to-sign-in", JSON.stringify([Date.now(), ""]));
    vi.stubGlobal("fetch", async () => Response.json({ stands: true }));
    const client = createClient(throughWebsite);
    renderApp(client);
    await runEffectsTwice();
    await vi.waitFor(() =>
      expect(renderApp(client)).toContain("Opensteer moved to another computer"),
    );
    const markup = renderApp(client);
    expect(markup).toContain("Continue");
    expect(markup).toContain("Sign in another way");
    expect(markup).not.toContain("ended");
  });

  it("keeps an Opensteer's own sign-in where it has no website", () => {
    installWindow();
    const markup = renderApp(createClient({ ...throughWebsite, portalOrigin: null }));
    expect(markup).not.toContain("Sign in again");
    expect(markup).toContain("no way to sign in");
  });

  it("signs a Cloud Computer's browser in at its own address, never through the website", async () => {
    // Signed out here: its own sign-in waits for the person. The website would only send this
    // address back here with no grant, round and round.
    installWindow(undefined, { "opensteer.signed-out-here": "1" });
    const cloud = { ...identityConfig, portalOrigin: "https://app.opensteer.test" };
    const signedOut = renderApp(createClient(cloud));
    expect(signedOut).not.toContain("Sign in again");
    expect(signedOut).not.toContain("Signing you in…");
    expect(signedOut).toContain("Continue with Opensteer account");
    hooks.reset();
    // Not signed out here: it signs itself back in.
    installWindow();
    expect(renderApp(createClient(cloud))).toContain("Signing you in…");
  });

  it("asks once a page the website opened lost its session while open, and never signs it in by itself", async () => {
    // An Account server still on the older release signed the grant this page opened with, and the
    // Account never recorded it: the Home ended the session within a check. The person is asked to
    // sign in again and chooses when, here and after a reload; nothing starts a sign-in by itself.
    const cloud = { ...identityConfig, portalOrigin: "https://app.opensteer.test" };
    const browser = installWindow(undefined, {}, connectAddress);
    const client = createClient(cloud);
    const beginOidcSignIn = spyOnBeginOidc(client);
    // Signed in, drawn as setup draws it (the workspace itself needs a browser).
    snapshot = {
      ...snapshot,
      session: "authenticated",
      personalSettings: null,
      loadedResources: ["settings"],
    };
    expect(renderApp(client, { openSetup: true })).toContain("setup");
    snapshot = { ...snapshot, session: "authentication-required" };
    await asked(client);
    expect(browser.local.get("opensteer.signed-out-here")).toBe("1");

    hooks.reset();
    const reloaded = installWindow(undefined, Object.fromEntries(browser.local), connectAddress);
    const reloadedClient = createClient(cloud);
    const reloadedBegin = spyOnBeginOidc(reloadedClient);
    await asked(reloadedClient);
    expect(beginOidcSignIn).not.toHaveBeenCalled();
    expect(reloadedBegin).not.toHaveBeenCalled();
    expect(browser.assign).not.toHaveBeenCalled();
    expect(reloaded.assign).not.toHaveBeenCalled();
  });

  it("signs a page the website opened back in through the website, even signed out here", async () => {
    installWindow(undefined, { "opensteer.signed-out-here": "1" }, connectAddress);
    const cloud = { ...identityConfig, portalOrigin: "https://app.opensteer.test" };
    await asked(createClient(cloud));
  });
});

describe("Host OIDC sign-in surface", () => {
  it("finishes a Desktop sign-in natively instead of through a blocked redirect", async () => {
    const client = createClient();
    const beginOidcSignIn = spyOnBeginOidc(client);
    const deploymentId = createId("deployment");
    const select = vi.fn(async () => undefined);
    const navigate = vi.fn();

    await expect(
      startHostOidcSignIn({
        deploymentId,
        desktopBridge: { select },
        hostClient: client,
        navigate,
        oauthQuery: null,
        providerId: "opensteer-account",
      }),
    ).resolves.toBe(false);

    expect(select).toHaveBeenCalledWith({ deploymentId });
    expect(beginOidcSignIn).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("keeps the browser redirect when no Desktop bridge is present", async () => {
    const client = createClient();
    const beginOidcSignIn = spyOnBeginOidc(client).mockResolvedValue(
      rpcSuccess({ redirectUrl: "https://host.opensteer.test/authorize" }),
    );
    const navigate = vi.fn();

    await expect(
      startHostOidcSignIn({
        deploymentId: null,
        desktopBridge: null,
        hostClient: client,
        navigate,
        oauthQuery: "state=abc",
        providerId: "opensteer-account",
      }),
    ).resolves.toBe(true);

    expect(beginOidcSignIn).toHaveBeenCalledWith({
      oauthQuery: "state=abc",
      providerId: "opensteer-account",
      returnPath: "/",
    });
    expect(navigate).toHaveBeenCalledWith("https://host.opensteer.test/authorize");
  });
});

describe("App setup continuation", () => {
  it("keeps setup on screen through the session and personal settings waits, then hands back", async () => {
    installWindow();
    const client = createClient();
    const onSetupOpened = vi.fn();
    const render = () => {
      hooks.beginRender();
      return renderToStaticMarkup(
        <App
          desktopDeployment={
            { id: "dep_studio", name: "Studio Mac", onThisComputer: true } as never
          }
          hostClient={client}
          onSetupOpened={onSetupOpened}
          openSetup
        />,
      );
    };
    snapshot = { ...snapshot, session: "checking" };
    // The question setup opens on, on the computer the agents run on.
    expect(render()).toContain("What can agents use on this computer?");
    expect(vi.mocked(window.history.replaceState)).toHaveBeenCalledWith(
      undefined,
      "",
      "/get-started",
    );
    await runEffectsTwice();
    // Still loading: setup must not hand back, or the window flips to a spinner.
    expect(onSetupOpened).not.toHaveBeenCalled();
    snapshot = { ...snapshot, session: "authenticated", personalSettings: null };
    // The question setup opens on, on the computer the agents run on.
    expect(render()).toContain("What can agents use on this computer?");
    await runEffectsTwice();
    expect(onSetupOpened).not.toHaveBeenCalled();
    snapshot = { ...snapshot, personalSettings: client.getSnapshot().personalSettings };
    hooks.beginRender();
    expect(
      renderToStaticMarkup(<App hostClient={client} onSetupOpened={onSetupOpened} openSetup />),
    ).toContain("The workspace");
    await runEffectsTwice();
    expect(onSetupOpened).toHaveBeenCalled();
  });
});

describe("App on the shell", () => {
  it("mounts the workspace before the first settings read, and keeps it when there are none yet", async () => {
    installWindow();
    const client = createClient();
    const onSetupOpened = vi.fn();
    const render = () => {
      hooks.beginRender();
      return renderToStaticMarkup(
        <App hostClient={client} onSetupOpened={onSetupOpened} openSetup />,
      );
    };
    // Authenticated, settings not read yet: the app the setup continues into can draw.
    snapshot = {
      ...snapshot,
      session: "authenticated",
      personalSettings: null,
      loadedResources: [],
    };
    expect(render()).toContain("The workspace");
    await runEffectsTwice();
    expect(onSetupOpened).toHaveBeenCalled();
    // Read, and the Host has not written them yet, as on a Cloud Computer whose own computer is
    // still starting: what is on screen stays there.
    snapshot = { ...snapshot, loadedResources: ["settings"] };
    expect(render()).toContain("The workspace");
  });
});

function createClient(identity: HostSnapshot["identityConfig"] = identityConfig): MockHostClient {
  const client = new MockHostClient({ latencyMs: 0 });
  snapshot = {
    ...client.getSnapshot(),
    identityConfig: identity,
    session: "authentication-required",
    user: null,
  };
  return client;
}

function spyOnBeginOidc(client: MockHostClient) {
  const mock = vi.fn(client.rpc["auth.oidc.begin"]);
  Object.defineProperty(client.rpc, "auth.oidc.begin", { configurable: true, value: mock });
  return mock;
}

function renderApp(client: MockHostClient, props: { readonly openSetup?: boolean } = {}): string {
  hooks.beginRender();
  return renderToStaticMarkup(<App hostClient={client} {...props} />);
}

async function runEffectsTwice(): Promise<void> {
  for (const effect of hooks.takeEffects()) {
    effect();
    effect();
  }
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** This Opensteer's own address, and its Connect address, which the website opens it at. */
const ownAddress = { hostname: "host.opensteer.test", protocol: "https:" };
const connectAddress = {
  hostname: "connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test",
  protocol: "https:",
};

function installWindow(
  marker?: string,
  kept: Record<string, string> = {},
  page: { readonly hostname: string; readonly protocol: string } = ownAddress,
) {
  const values = new Map<string, string>();
  if (marker !== undefined) values.set("opensteer.oidc.auto-attempt", marker);
  const local = new Map(Object.entries(kept));
  const assign = vi.fn();
  const view = {
    localStorage: {
      getItem: (key: string) => local.get(key) ?? null,
      removeItem: (key: string) => local.delete(key),
      setItem: (key: string, value: string) => local.set(key, value),
    },
    history: { replaceState: vi.fn() },
    location: {
      ...page,
      assign,
      hash: "",
      href: `${page.protocol}//${page.hostname}/`,
      origin: `${page.protocol}//${page.hostname}`,
      pathname: "/",
      replace: vi.fn(),
      search: "",
    },
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    },
  };
  vi.stubGlobal("window", view);
  // The standard interface: a custom one marks the page.
  vi.stubGlobal("document", { defaultView: view, documentElement: { dataset: {} } });
  return { assign, local, values };
}
