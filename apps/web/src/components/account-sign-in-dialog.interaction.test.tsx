// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TabId } from "@opensteer/core";
import type { AccountSignInFlow, AccountSignInState } from "@opensteer/client/host";
import { AccountSignInAside, AccountSignInDialog } from "./account-sign-in-dialog.js";
import { PopUpProvider } from "./pop-up.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const deviceCode: AccountSignInState = {
  error: null,
  harnessInstanceId: "hin-new",
  homeBrowser: null,
  isLocalLoopback: false,
  kind: "signing-in",
  loopbackRelay: null,
  methodId: "subscription",
  methods: [
    { kind: "device-code", label: "ChatGPT subscription", methodId: "subscription" },
    { inputLabel: "OpenAI API key", kind: "secret-input", label: "API key", methodId: "key" },
  ],
  session: {
    userCode: "7K2M-QX84T",
    view: {
      codeReplaced: false,
      inputKind: "code",
      kind: "pending",
      userCode: "7K2M-QX84T",
      verificationUrl: "https://auth.example.test/device",
    },
  },
};

function flowAt(state: AccountSignInState, tabId: TabId | null = null) {
  return {
    cancel: vi.fn(async () => undefined),
    chooseMethod: vi.fn(),
    getState: () => state,
    openHomeBrowser: vi.fn(async () => tabId),
    keepDuplicate: vi.fn(),
    removeDuplicate: vi.fn(async () => undefined),
    retry: vi.fn(),
    startLoopbackRelay: vi.fn(async () => false),
    submit: vi.fn(async () => undefined),
    subscribe: () => () => undefined,
  } satisfies AccountSignInFlow;
}

async function mount(
  state: AccountSignInState,
  options: {
    readonly whereLabel?: string;
    readonly onShowTab?: (tabId: TabId) => void;
    readonly tabId?: TabId;
  } = {},
) {
  const flow = flowAt(state, options.tabId ?? null);
  const onClose = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <AccountSignInDialog
        flow={flow}
        onClose={onClose}
        onDone={vi.fn()}
        onShowTab={options.onShowTab}
        title="Add Codex account"
        whereLabel={options.whereLabel ?? "MacBook Pro"}
      />,
    ),
  );
  return { flow, onClose };
}

function primary(): HTMLAnchorElement {
  const link = document.querySelector<HTMLAnchorElement>("a.btn--primary");
  if (!link) throw new Error("The main action is missing");
  return link;
}

it.each(["codex-api-key", "api-key"])(
  "names the main computer plainly for %s",
  async (methodId) => {
    await mount(
      {
        ...deviceCode,
        methodId,
        methods: [{ inputLabel: "API key", kind: "secret-input", label: "API key", methodId }],
        session: null,
      },
      { whereLabel: "Main" },
    );
    expect(document.body.textContent).toContain("Stored only on the computer running Opensteer.");
    expect(document.body.textContent).not.toMatch(
      /Runner|engine|Main|device code|redirect address/iu,
    );
  },
);

describe("the one-time code", () => {
  it("copies and opens in one press, then says it is waiting", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await mount(deviceCode);
    expect(primary().getAttribute("href")).toBe("https://auth.example.test/device");
    document.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await act(async () => primary().click());
    expect(writeText).toHaveBeenCalledWith("7K2M-QX84T");
    expect(document.body.textContent).toContain("Waiting for you to finish in your browser");
    expect(document.body.textContent).toContain("Copied");
    expect(document.querySelector("a.btn--primary")).toBeNull();
  });

  it("says so when the copy is refused, and the person can still continue", async () => {
    const writeText = vi.fn(async () => {
      throw new DOMException("Write permission denied.", "NotAllowedError");
    });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    vi.stubGlobal("document", Object.assign(document, { execCommand: () => false }));
    await mount(deviceCode);
    const copy = document.querySelector<HTMLButtonElement>(".account-sign-in__copy");
    await act(async () => copy?.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t copy");
    expect(document.body.textContent).not.toContain("Copied");
    expect(primary()).not.toBeNull();
  });
});

describe("when sign-in stops working", () => {
  it("offers Try again after a key is refused, rather than a dead form", async () => {
    const { flow } = await mount({
      error: "That key was refused.",
      harnessInstanceId: "hin-new",
      homeBrowser: null,
      isLocalLoopback: false,
      kind: "signing-in",
      loopbackRelay: null,
      methodId: "key",
      methods: [{ inputLabel: "API key", kind: "secret-input", label: "API key", methodId: "key" }],
      session: { userCode: null, view: { detail: "That key was refused.", kind: "failed" } },
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("refused");
    const again = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    );
    await act(async () => again?.click());
    expect(flow.retry).toHaveBeenCalledTimes(1);
  });

  it("offers only Close for a refusal that would be the same again", async () => {
    const { flow } = await mount({
      kind: "failed",
      message: "Not allowed by Acme.",
      stands: true,
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Not allowed by Acme.");
    expect(document.body.textContent).not.toContain("Try again");
    expect(document.body.textContent).toContain("Close");
    expect(flow.retry).not.toHaveBeenCalled();
  });

  it("stops saying it is waiting once the code can no longer be watched", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: vi.fn(async () => undefined) },
    });
    const { flow } = await mount({ ...deviceCode, error: "The connection dropped." });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("connection dropped");
    expect(document.body.textContent).not.toContain("Waiting for you");
    const again = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    );
    await act(async () => again?.click());
    expect(flow.retry).toHaveBeenCalledTimes(1);
  });
});

const buttonNamed = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === label,
  );

describe("the ways in", () => {
  it("shows each beside the others, and switches in one press", async () => {
    const { flow } = await mount(deviceCode);
    const ways = [
      ...document.querySelectorAll<HTMLButtonElement>('[aria-label="Sign in with"] button'),
    ];
    expect(ways.map((way) => [way.textContent, way.getAttribute("aria-pressed")])).toEqual([
      ["ChatGPT subscription", "true"],
      ["API key", "false"],
    ]);
    // Pressing the one in use would throw its code away.
    await act(async () => ways[0]!.click());
    expect(flow.chooseMethod).not.toHaveBeenCalled();
    await act(async () => ways[1]!.click());
    expect(flow.chooseMethod).toHaveBeenCalledExactlyOnceWith("key");
  });

  it("stay there when one fails, beside Try again", async () => {
    await mount({
      ...deviceCode,
      error: "The connection dropped.",
      session: null,
    } as AccountSignInState);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("connection dropped");
    expect(document.querySelectorAll('[aria-label="Sign in with"] button')).toHaveLength(2);
    expect(buttonNamed("Try again")).toBeDefined();
  });

  it("asks no question when there is only one", async () => {
    await mount({
      ...deviceCode,
      methods: [{ kind: "device-code", label: "ChatGPT subscription", methodId: "subscription" }],
    } as AccountSignInState);
    expect(document.querySelector('[aria-label="Sign in with"]')).toBeNull();
  });
});

describe("a key", () => {
  it("is masked until the person asks to see it", async () => {
    await mount({
      ...deviceCode,
      methodId: "key",
      session: {
        userCode: null,
        view: {
          codeReplaced: false,
          inputKind: "secret",
          inputPrompt: "OpenAI API key",
          kind: "pending",
          userCode: "",
        },
      },
    } as unknown as AccountSignInState);
    const input = document.querySelector<HTMLInputElement>("#account-sign-in-secret")!;
    expect(document.querySelector(`label[for="${input.id}"]`)?.textContent).toBe("OpenAI API key");
    expect(input.type).toBe("password");
    const show = buttonNamed("Show what you typed")!;
    await act(async () => show.click());
    expect(input.type).toBe("text");
    expect(show.getAttribute("aria-pressed")).toBe("true");
    await act(async () => show.click());
    expect(input.type).toBe("password");
  });
});

describe("the sign-in link", () => {
  it("is copied in one press, for another browser or device", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await mount(deviceCode);
    await act(async () => buttonNamed("Copy sign-in link")!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://auth.example.test/device");
    expect(buttonNamed("Link copied")).toBeDefined();
    // The code beside it was not what was copied.
    expect(document.querySelector(".account-sign-in__copy")?.textContent).toBe("Copy");
  });

  it("stands there to be selected when the copy is refused", async () => {
    const writeText = vi.fn(async () => {
      throw new DOMException("Write permission denied.", "NotAllowedError");
    });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    vi.stubGlobal("document", Object.assign(document, { execCommand: () => false }));
    await mount(deviceCode);
    await act(async () => buttonNamed("Copy sign-in link")!.click());
    expect(document.querySelector<HTMLInputElement>('[aria-label="Sign-in link"]')?.value).toBe(
      "https://auth.example.test/device",
    );
  });

  it("copied by hand, takes the code the page answers with", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: vi.fn(() => Promise.reject(new Error("Refused."))) },
    });
    vi.stubGlobal("document", Object.assign(document, { execCommand: () => false }));
    const { flow } = await mount({
      ...deviceCode,
      session: {
        userCode: "",
        view: {
          codeReplaced: false,
          inputKind: "code",
          inputPrompt: "Paste the code",
          kind: "pending",
          userCode: "",
          verificationUrl: "https://auth.example.test/authorize",
        },
      },
    });
    await act(async () => buttonNamed("Copy sign-in link")!.click());
    // Nothing tells the dialog that the page was opened, only the code that comes back from it.
    expect(buttonNamed("Submit")).toBeUndefined();
    const answer = document.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        answer,
        "code",
      );
      answer.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => buttonNamed("Submit")!.click());
    expect(flow.submit).toHaveBeenCalledWith("code");
  });
});

describe("a way out", () => {
  it("cancels nothing by itself when an account is already here, and asks instead", async () => {
    const { flow } = await mount({
      accountLabel: "you@personal.dev",
      harnessInstanceId: "hin-new",
      kind: "duplicate",
    });
    expect(document.body.textContent).toContain("you@personal.dev is already added");
    expect(flow.removeDuplicate).not.toHaveBeenCalled();
    expect(flow.keepDuplicate).not.toHaveBeenCalled();
  });
});

describe("a sign-in that returns to the Home's computer", () => {
  const authorizationUrl =
    "https://accounts.example.test/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51121%2Fcallback";
  const returning = (
    homeBrowser: NonNullable<Extract<AccountSignInState, { kind: "signing-in" }>["homeBrowser"]>,
  ): AccountSignInState => ({
    error: null,
    harnessInstanceId: "hin-new",
    homeBrowser,
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "google",
    methods: [{ kind: "browser-code", label: "Google", methodId: "google" }],
    session: {
      userCode: "",
      view: {
        codeReplaced: false,
        inputKind: "code",
        inputPrompt: "Paste the complete address from the browser after it redirects",
        kind: "pending",
        returnsToComputer: true,
        userCode: "",
        verificationUrl: authorizationUrl,
      },
    },
  });
  const button = (label: string) => {
    const found = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === label,
    );
    if (!found) throw new Error(`No ${label} button`);
    return found;
  };

  it("opens in the Home's browser and shows that tab", async () => {
    const onShowTab = vi.fn();
    const tabId = "tab_0192f4a1-1111-4000-8000-000000000001" as TabId;
    const { flow } = await mount(
      returning({ error: null, opening: false, tabId: null, url: authorizationUrl }),
      { onShowTab, tabId },
    );
    expect(document.body.textContent).toContain("This sign-in finishes on MacBook Pro");
    // Nothing opens on this device first, and it is not offered beside the one way that works.
    expect(document.querySelector("a.btn--primary")).toBeNull();
    expect(() => button("Open on this device")).toThrow();
    await act(async () => button("Open in MacBook Pro’s browser").click());
    expect(flow.openHomeBrowser).toHaveBeenCalledTimes(1);
    expect(onShowTab).toHaveBeenCalledWith(tabId);
  });

  it("shows the tab already open without opening another", async () => {
    const onShowTab = vi.fn();
    const tabId = "tab_0192f4a1-1111-4000-8000-000000000002" as TabId;
    const { flow } = await mount(
      returning({ error: null, opening: false, tabId, url: authorizationUrl }),
      { onShowTab },
    );
    await act(async () => button("Open in MacBook Pro’s browser").click());
    expect(flow.openHomeBrowser).not.toHaveBeenCalled();
    expect(onShowTab).toHaveBeenCalledWith(tabId);
  });

  it("says why the Home's browser refused, and still offers this device", async () => {
    await mount(
      returning({
        error: "The computer this AI engine runs on has no browser to finish this sign-in in.",
        opening: false,
        tabId: null,
        url: authorizationUrl,
      }),
      { onShowTab: vi.fn() },
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("has no browser");
    await act(async () => button("Open on this device").click());
    expect(primary().getAttribute("href")).toBe(authorizationUrl);
  });
});

describe("while the person is in the Home's browser tab", () => {
  async function aside(state: AccountSignInState) {
    const handlers = { onCancel: vi.fn(), onDone: vi.fn(), onReturn: vi.fn() };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <PopUpProvider>
          <AccountSignInAside flow={flowAt(state)} title="Sign in to Antigravity" {...handlers} />
        </PopUpProvider>,
      ),
    );
    return handlers;
  }
  const waiting: AccountSignInState = {
    ...deviceCode,
    homeBrowser: {
      error: null,
      opening: false,
      tabId: "tab_0192f4a1-1111-4000-8000-000000000003" as TabId,
      url: "https://accounts.example.test/auth",
    },
  };

  it("keeps the sign-in going, and can go back or cancel", async () => {
    const handlers = await aside(waiting);
    expect(document.body.textContent).toContain("Finish signing in in the browser tab.");
    expect(handlers.onReturn).not.toHaveBeenCalled();
    const back = document.querySelector<HTMLElement>(".pop-up__action");
    expect(back?.textContent).toBe("Back to sign-in");
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Close"]')?.click());
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
  });

  it("finishes the sign-in when it succeeds", async () => {
    const done = {
      accountLabel: "person@example.com",
      harnessInstanceId: "hin-new",
      kind: "done",
    } as const;
    const handlers = await aside(done);
    expect(handlers.onDone).toHaveBeenCalledWith(done);
  });

  it("hands back to the dialog for anything the person must read", async () => {
    const handlers = await aside({ ...waiting, error: "Google refused the sign-in." });
    expect(handlers.onReturn).toHaveBeenCalledTimes(1);
  });
});

describe("local 1-click loopback sign-in", () => {
  const authorizationUrl =
    "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=abc";
  const localLoopback: AccountSignInState = {
    error: null,
    harnessInstanceId: "hin-codex",
    homeBrowser: null,
    isLocalLoopback: true,
    kind: "signing-in",
    loopbackRelay: null,
    methodId: "codex-subscription-browser",
    methods: [
      { kind: "browser-code", label: "ChatGPT in browser", methodId: "codex-subscription-browser" },
      { kind: "device-code", label: "ChatGPT device code", methodId: "codex-subscription" },
    ],
    session: {
      userCode: "",
      view: {
        codeReplaced: false,
        inputKind: "code",
        inputPrompt: "Paste the redirect URL",
        kind: "pending",
        returnsToComputer: true,
        userCode: "",
        verificationUrl: authorizationUrl,
      },
    },
  };

  it("hides the paste box up front and tucks it behind a disclosure after opening", async () => {
    await mount(localLoopback);
    expect(document.body.textContent).toContain("Opensteer will finish automatically.");
    expect(document.querySelector("input")).toBeNull();
    expect(primary().getAttribute("href")).toBe(authorizationUrl);

    document.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await act(async () => primary().click());
    expect(document.body.textContent).toContain("Waiting for you to finish in your browser");

    const disclose = [...document.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes("Didn’t finish automatically?"),
    );
    expect(disclose).toBeDefined();
    await act(async () => disclose?.click());
    expect(document.querySelector("input")).not.toBeNull();
  });
});

describe("Desktop loopback relay for remote Homes", () => {
  const authorizationUrl =
    "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=abc";
  const relayState = (
    relay: NonNullable<Extract<AccountSignInState, { kind: "signing-in" }>["loopbackRelay"]>,
  ): AccountSignInState => ({
    error: null,
    harnessInstanceId: "hin-codex",
    homeBrowser: { error: null, opening: false, tabId: null, url: authorizationUrl },
    isLocalLoopback: false,
    kind: "signing-in",
    loopbackRelay: relay,
    methodId: "codex-subscription-browser",
    methods: [
      { kind: "browser-code", label: "ChatGPT in browser", methodId: "codex-subscription-browser" },
      { kind: "device-code", label: "ChatGPT device code", methodId: "codex-subscription" },
    ],
    session: {
      userCode: "",
      view: {
        codeReplaced: false,
        inputKind: "code",
        inputPrompt: "Paste the redirect URL",
        kind: "pending",
        returnsToComputer: true,
        userCode: "",
        verificationUrl: authorizationUrl,
      },
    },
  });
  const button = (label: string) => {
    const found = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === label,
    );
    if (!found) throw new Error(`No ${label} button`);
    return found;
  };

  it("starts the local loopback relay in one click, offers a paste hatch while waiting, and shows finishing while submitting", async () => {
    const { flow } = await mount(
      relayState({ error: null, status: "ready", url: authorizationUrl }),
      { onShowTab: vi.fn() },
    );
    expect(document.querySelector("input")).toBeNull();
    await act(async () => button("Open sign-in page").click());
    expect(flow.startLoopbackRelay).toHaveBeenCalledTimes(1);

    await mount(relayState({ error: null, status: "active", url: authorizationUrl }), {
      onShowTab: vi.fn(),
    });
    expect(button("Waiting for browser…").disabled).toBe(true);
    expect(document.body.textContent).toContain("Waiting for you to finish in your browser");
    const disclose = [...document.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes("Didn’t finish automatically?"),
    );
    expect(disclose).toBeDefined();

    await mount(relayState({ error: null, status: "submitting", url: authorizationUrl }), {
      onShowTab: vi.fn(),
    });
    expect(button("Finishing…").disabled).toBe(true);
    expect(document.body.textContent).toContain("Finishing sign-in…");
  });

  it("takes a copied link to where its answer is pasted, and back", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { flow } = await mount(
      relayState({ error: null, status: "ready", url: authorizationUrl }),
      { onShowTab: vi.fn() },
    );
    await act(async () => button("Copy sign-in link").click());
    expect(writeText).toHaveBeenCalledWith(authorizationUrl);
    // Opened elsewhere, the page cannot come back by itself.
    expect(document.querySelector('input[autocomplete="one-time-code"]')).not.toBeNull();
    expect(button("Submit")).toBeDefined();
    expect(flow.startLoopbackRelay).not.toHaveBeenCalled();
    await act(async () => button("Back to automatic sign-in").click());
    expect(button("Open sign-in page")).toBeDefined();
  });

  it.each([
    ["active", "Didn’t finish automatically? Paste code or link"],
    ["failed", "Paste code or link"],
  ] as const)("can send what was pasted once the relay is %s", async (status, paste) => {
    const { flow } = await mount(relayState({ error: null, status, url: authorizationUrl }));
    await act(async () => button(paste).click());
    const answer = document.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        answer,
        "code",
      );
      answer.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Submit").click());
    expect(flow.submit).toHaveBeenCalledWith("code");
  });

  it("offers Home browser and manual paste fallbacks when the local port is busy", async () => {
    await mount(
      relayState({
        error: "Port 1455 is busy on this computer.",
        status: "failed",
        url: authorizationUrl,
      }),
      { onShowTab: vi.fn() },
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Port 1455 is busy");
    await act(async () => button("Open in MacBook Pro’s browser").click());
    expect(document.body.textContent).toContain("This sign-in finishes on MacBook Pro");
  });
});
