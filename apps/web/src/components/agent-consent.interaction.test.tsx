// @vitest-environment happy-dom
import { act } from "react";
import * as access from "@opensteer/client/access";
import * as clientReact from "@opensteer/client/react";
import { createRoot, type Root } from "react-dom/client";
import { signInWarningBeforeAgreement, agentUseWords } from "@opensteer/client/access";
import {
  agentBrowserRoom,
  agentConsentCases,
  unverifiedChatGPT,
} from "@opensteer/client/test-support";
import { AgentRules } from "./access/agent.js";
import { createId } from "@opensteer/core";
import { HostClientRequestError, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient, mockConnectedAgents, mockDeviceMachine } from "@opensteer/client/mock";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpAuthorization, McpAuthorizationLaunch } from "./mcp-authorization.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let host: MockHostClient | undefined;
// A page that lands on the Home's origin reads its sign-in's code there; these pages started none.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ status: "expired" }), { status: 200 })),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const requestId = "g".repeat(43);
const cloudRunner = "rnr_00000000-0000-4000-8000-0000000000c1";
const macRunner = "rnr_00000000-0000-4000-8000-0000000000c2";
const shopping = "bpr_00000000-0000-4000-8000-000000000003";
const macDevice = "dev_00000000-0000-4000-8000-0000000000d2";
const cloudDevice = "dev_00000000-0000-4000-8000-0000000000d1";

/** One of the person's devices, as the snapshot lists it. */
function machine(input: {
  readonly id: string;
  readonly name: string;
  readonly kind: "home" | "computer";
  readonly selfRunnerId: string;
  readonly online: boolean;
}): MachineSummary {
  return mockDeviceMachine({
    ...MachineSummarySchema.parse({
      id: input.id,
      kind: input.kind,
      name: input.name,
      ownership: input.kind === "home" ? "deployment" : "mine",
      allowedModules: input.kind === "home" ? ["agents", "browser", "shell"] : ["browser", "shell"],
      modules: {
        browser: { checkedAt: null, detail: null, readiness: "ready" },
        integrations: { checkedAt: null, detail: null, readiness: "ready" },
      },
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: "2026-11-20T11:00:00.000Z",
      revocable: input.kind !== "home",
      status: input.online ? "online" : "offline",
    }),
    selfRunnerId: input.selfRunnerId,
  } as MachineSummary);
}

function consentHost(
  options: {
    readonly homes?: readonly string[];
    readonly hostedRoom?: number;
    readonly profileName?: string | null;
    readonly macOnline?: boolean;
    readonly cloudHome?: boolean;
    readonly unknownHome?: boolean;
    readonly sameOrigin?: boolean;
  } = {},
) {
  const client = new MockHostClient({
    latencyMs: 0,
    ...(options.cloudHome
      ? { throughWebsite: { homeKind: "cloud-computer" as const, email: "" } }
      : {}),
    connectionConsent: {
      requestId,
      clientName: "Grok",
      redirectUri: "https://grok.com/oauth/callback",
      resource: options.sameOrigin
        ? window.location.origin + "/internal/v1/mcp"
        : "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  const machines = [
    machine({
      id: cloudDevice,
      name: "Cloud Computer",
      kind: "home",
      selfRunnerId: cloudRunner,
      online: true,
    }),
    machine({
      id: macDevice,
      name: "MacBook Pro",
      kind: "computer",
      selfRunnerId: macRunner,
      online: options.macOnline !== false,
    }),
  ];
  const real = client.getSnapshot.bind(client);
  type Snapshot = ReturnType<typeof real>;
  const patched = new WeakMap<HostSnapshot, Snapshot>();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => {
    const base = real();
    let next = patched.get(base);
    if (!next) {
      next = {
        ...base,
        ...(options.unknownHome ? { identityConfig: null } : {}),
        ...(options.cloudHome && base.identityConfig
          ? { identityConfig: { ...base.identityConfig, homeKind: "cloud-computer" as const } }
          : {}),
        machines,
        browserProfiles:
          options.profileName === null
            ? []
            : [{ id: shopping, name: options.profileName ?? "Shopping", homeRunnerId: macRunner }],
        ...(options.hostedRoom !== undefined
          ? agentBrowserRoom(cloudRunner, options.hostedRoom)
          : {}),
        browserProfileHomes: [...(options.homes ?? [cloudRunner, macRunner])],
      } as Snapshot;
      patched.set(base, next);
    }
    return next;
  });
  return client;
}

/**
 * As app.tsx renders it: the consent page stands before the app's router, with none around it.
 * This browser did not start the sign-in, so the person types its code (`code`, unless null).
 */
async function mount(
  client: MockHostClient,
  id: string | null = requestId,
  code: string | null = "123456",
) {
  const finish = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(<McpAuthorization client={client} finish={finish} requestId={id} />),
  );
  await vi.waitFor(() => expect(container.textContent).not.toMatch(/Loading/u));
  const field = container.querySelector<HTMLInputElement>("#agent-consent-code");
  if (field && code !== null) await typeInto(field, code);
  return { container, finish };
}

async function typeInto(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function allow(container: HTMLElement) {
  vi.advanceTimersByTime(1_000);
  await act(async () => buttonNamed(container, "Allow").click());
}

function buttonNamed(container: HTMLElement, text: string) {
  const found = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === text || button.getAttribute("aria-label") === text,
  );
  if (!found) throw new Error(`No button ${text}`);
  return found;
}
const toggle = (scope: ParentNode, label: string) =>
  scope.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label}"]`);
const modes = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(
    '[role="radiogroup"][aria-label="Before it makes changes"]',
  )!;
const chosenMode = (container: HTMLElement) =>
  modes(container).querySelector<HTMLElement>('[aria-checked="true"]')!.dataset.value;
const pickMode = (container: HTMLElement, mode: string) =>
  act(async () => modes(container).querySelector<HTMLElement>(`[data-value="${mode}"]`)!.click());
/** Opens a plugin's row and turns it on, as given as its owner lets it be. */
async function give(container: HTMLElement, plugin: string) {
  const group = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("pluginsNo access"),
  )!;
  expect(group.getAttribute("aria-expanded")).toBe("false");
  await act(async () => group.click());
  const row = [...container.querySelectorAll<HTMLElement>(".rule-fold")].find((fold) =>
    fold.querySelector("button")?.textContent?.includes(plugin),
  )!;
  await act(async () => row.querySelector("button")!.click());
  await act(async () => row.querySelector<HTMLInputElement>('input[role="switch"]')!.click());
  expect(group.getAttribute("aria-expanded")).toBe("true");
  expect(group.nextElementSibling).not.toBeNull();
  return group;
}
const authorizeCalls = (dispatch: {
  readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}) =>
  dispatch.mock.calls
    .map((call) => call[0] as { readonly type: string })
    .filter(({ type }) => type === "connection.authorize");

describe("agent consent", () => {
  it("keeps the full destination warning and no mark for an unverified ChatGPT request", async () => {
    host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        ...unverifiedChatGPT,
        requestId,
        resource: "https://home.example/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const { container } = await mount(host);
    expect(container.querySelector(".agent-mark")).toBeNull();
    expect(container.querySelector(".agent-consent__where")?.textContent).toContain(
      "Access goes to chatgpt.com. Anyone who runs that service gets it.",
    );
  });

  it("keeps the consequences and sign-in warning visible alongside the controls", async () => {
    // The shared cases and phone review use no roster. Seeded Codex would add sharing details.
    vi.spyOn(clientReact, "useConnectedAgentRoster").mockReturnValue(null);
    const client = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
    host = client;
    const { cases, view, browser } = agentConsentCases(
      client.getSnapshot(),
      await client.getAccess(),
    );
    vi.spyOn(client, "getAccess").mockResolvedValue(view);
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    for (const { kind, draft, facts, includes, warning } of cases) {
      await act(async () =>
        root!.render(
          <AgentRules
            key={kind}
            client={client}
            appearance="consent"
            draft={draft}
            browser={browser}
            disabled={false}
            mode="full-access"
            onChange={() => {}}
            onMode={() => {}}
          />,
        ),
      );
      await vi.waitFor(() => expect(modes(container), kind).not.toBeNull());
      expect(container.querySelector(".proposed-access")).toBeNull();
      expect(
        facts.rows.some((row) => row.kind === kind),
        kind,
      ).toBe(true);
      if (kind === "none") {
        expect(container.querySelector('input[role="switch"]:checked')).toBeNull();
      } else {
        const shown = container.cloneNode(true) as HTMLElement;
        shown.querySelectorAll("details:not([open])").forEach((details) => details.remove());
        for (const phrase of [...includes, "without asking"])
          expect(shown.textContent, kind).toContain(phrase);
      }
      const warnings = [...container.querySelectorAll("[data-sign-in-warning]")];
      expect(
        warnings.map((item) => item.textContent),
        kind,
      ).toEqual(warning ? [warning] : []);
      expect(facts.signInWarning, kind).toBe(warning);
      if (kind === "everything") {
        for (const fact of facts.rows.filter((r) => r.kind === "tasks" || r.kind === "files"))
          expect(container.textContent).toContain(fact.detail[0]);
      }
    }
  });

  it("shows switches and Ask me immediately, with only a browser of its own on", async () => {
    host = consentHost();
    const { container } = await mount(host);
    expect(toggle(container, "Shopping")?.checked).toBe(false);
    expect(toggle(container, "A browser of its own")?.checked).toBe(true);
    expect(container.textContent).not.toContain("Show less");
    expect(container.querySelector(".device-tree")?.closest("details")).toBeNull();
    expect(container.textContent).toContain("In its own browser it doesn’t ask.");
    const warning = () => container.textContent?.match(/sending and buying included/g);
    expect(warning()).toHaveLength(1);
    expect(toggle(container, "A browser of its own")!.closest(".card__row")?.textContent).toContain(
      "It can work there without asking, sending and buying included.",
    );
    expect(container.textContent).toContain(agentUseWords.disconnect);
    expect(container.querySelector("h1")?.textContent).toBe("An agent wants in.");
    expect(container.textContent).toContain(
      "Access goes to grok.com. Anyone who runs that service gets it.",
    );
    // Grok's name is only the one it gave itself: no verified mark, and it says so.
    expect(container.querySelector(".agent-who--verified")).toBeNull();
    expect(container.textContent).toContain("It calls itself: “Grok”");
    // Nobody chose to connect it from Opensteer: the warning says so, in place of the Home's own.
    expect(container.querySelector(".notice--caution")?.textContent).toBe(
      "Opensteer couldn’t verify this name. Only allow this if you started it yourself.",
    );
    expect(container.textContent).not.toContain("Returns to");
    const checked = [
      ...container.querySelectorAll<HTMLInputElement>('input[type="radio"]:checked'),
    ];
    expect(checked.map((input) => input.value)).toEqual(["selected"]);
    expect(chosenMode(container)).toBe("approval-required");
    const review = modes(container).closest("section")!;
    expect(review.closest("details")).toBeNull();
    expect(review.previousElementSibling?.classList.contains("device-tree")).toBe(true);
    expect(review.querySelector(".settings-footnote")?.textContent).toBe(
      "It asks before it changes anything of yours, or sends or buys anything. In its own browser it doesn’t ask.",
    );
    expect(container.querySelectorAll('[aria-label="Before it makes changes"]')).toHaveLength(1);
    const options = container.querySelector<HTMLDetailsElement>(".agent-options")!;
    expect(options.open).toBe(false);
    expect(options.querySelector("summary")?.textContent).toBe("Apps, files, plugins and tasks");
    expect(container.textContent).toContain("Starts signed out.");
    expect(warning()).toHaveLength(1);
    const on = [...container.querySelectorAll<HTMLInputElement>('input[role="switch"]:checked')];
    expect(on.map((input) => input.getAttribute("aria-label"))).toEqual(["A browser of its own"]);
    // What it gets stands first, above the person's own.
    expect(container.querySelector('input[role="switch"]')).toBe(on[0]);
    expect(container.querySelector(".agent-grant__part")?.nextElementSibling?.textContent).toBe(
      "You can disconnect it any time in Settings → Agents.",
    );
  });

  it("explains that an Account may allow work without asking on the cloud Home", async () => {
    host = consentHost({ cloudHome: true });
    const { container } = await mount(host);
    expect(container.textContent).toContain("Starts signed out.");
    expect(container.textContent).toContain("In its own browser it might go ahead without asking.");
    expect(container.textContent).not.toContain("In its own browser it doesn’t ask.");
    const computer = container.querySelector<HTMLButtonElement>(".rule-fold > button")!;
    const details = container.querySelector(".agent-consent__details")!;
    expect(details.querySelector("#agent-consent-code")).not.toBeNull();
    expect(details.nextElementSibling?.classList.contains("agent-grant__part")).toBe(true);
    expect(computer.textContent).toBe("Cloud computer");
    expect(container.textContent).toContain("5 more devicesNo access");
    await act(async () => computer.click());
    expect(computer.parentElement!.textContent).toContain("Files and commands");
    expect(computer.parentElement!.textContent).toContain("Opensteer’s browser");
    expect(computer.parentElement!.textContent).not.toContain("Computer Use");
    const picker = container.querySelector("select")!;
    await act(async () => {
      picker.value = macRunner;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("In its own browser it doesn’t ask.");
    expect(container.textContent).not.toContain(
      "In its own browser it might go ahead without asking.",
    );
    await act(async () => toggle(container, "A browser of its own")!.click());
    expect(container.textContent).not.toContain("In its own browser");
  });

  it("makes no promise while the Home kind is unknown", async () => {
    host = consentHost({ unknownHome: true });
    const { container } = await mount(host);
    expect(container.textContent).not.toContain("You approve each change it makes");
    expect(container.textContent).toContain("Starts signed out. Sign in only to what it needs.");
    expect(container.textContent).not.toContain("In its own browser");
  });

  it.each(["click", "pointer", "Space", "click after sleep"])(
    "answers an early Allow by %s and only accepts the next press after review",
    async (press) => {
      host = consentHost();
      const dispatch = vi.spyOn(host, "dispatch");
      const { container } = await mount(host);
      const button = buttonNamed(container, "Allow");
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      const line = "Check the details, then press Allow again.";
      const feedback = container.querySelector('.form-actions [role="status"]');
      expect(feedback?.textContent ?? "").toBe("");
      if (press === "click after sleep") {
        act(() => {
          vi.advanceTimersByTime(1_000);
          vi.advanceTimersToNextTimer();
        });
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
      }
      await act(async () => {
        if (press === "pointer") {
          const options = { bubbles: true, pointerId: 3 };
          button.dispatchEvent(new PointerEvent("pointerdown", options));
          button.dispatchEvent(new PointerEvent("pointerup", options));
          button.dispatchEvent(new PointerEvent("click", { ...options, detail: 1 }));
        } else if (press === "Space") {
          button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
          button.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
        } else button.click();
      });
      expect(authorizeCalls(dispatch)).toHaveLength(0);
      expect(feedback?.textContent).toBe(line);
      if (press === "click after sleep") {
        act(() => {
          vi.advanceTimersByTime(999);
        });
        expect(feedback?.textContent).toBe(line);
      }
      act(() => {
        vi.advanceTimersByTime(press === "click after sleep" ? 1 : 1_000);
      });
      expect(feedback?.textContent).toBe("");
      expect(feedback?.getAttribute("data-hint")).toBe(line);
      expect(authorizeCalls(dispatch)).toHaveLength(0);
      await act(async () => button.click());
      await vi.waitFor(() => expect(authorizeCalls(dispatch)).toHaveLength(1));
      expect(authorizeCalls(dispatch)[0]).toMatchObject({ decision: { kind: "approve" } });
    },
  );

  it("clears the Allow reminder when focus leaves, the page hides, or Allow is disabled", async () => {
    host = consentHost();
    const { container } = await mount(host);
    const button = buttonNamed(container, "Allow");
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    const line = "Check the details, then press Allow again.";
    const feedback = container.querySelector('.form-actions [role="status"]');
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const visibility = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    let hidden = false;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
    try {
      await act(async () => button.click());
      expect(feedback?.textContent).toBe(line);

      focused.mockReturnValue(false);
      await act(async () => void window.dispatchEvent(new Event("blur")));
      expect(feedback?.textContent).toBe("");

      focused.mockReturnValue(true);
      await act(async () => void window.dispatchEvent(new Event("focus")));
      await act(async () => button.click());
      expect(feedback?.textContent).toBe(line);

      hidden = true;
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
      expect(feedback?.textContent).toBe("");

      hidden = false;
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
      await act(async () => button.click());
      expect(feedback?.textContent).toBe(line);

      await typeInto(container.querySelector<HTMLInputElement>("#agent-consent-code")!, "12345");
      expect(button.disabled).toBe(true);
      expect(feedback?.textContent).toBe("");
    } finally {
      if (visibility) Object.defineProperty(document, "visibilityState", visibility);
      else delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  it.each(["pointer", "Space", "pointer before tick"] as const)(
    "keeps the Allow reminder readable when a %s press starts early and ends after review",
    async (press) => {
      host = consentHost();
      const dispatch = vi.spyOn(host, "dispatch");
      const { container } = await mount(host);
      const button = buttonNamed(container, "Allow");
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      const line = "Check the details, then press Allow again.";
      const feedback = container.querySelector('.form-actions [role="status"]');
      const pointer = { bubbles: true, pointerId: 3 };
      if (press === "pointer before tick") {
        act(() => {
          vi.advanceTimersByTime(750);
        });
      }
      await act(async () => {
        if (press === "Space")
          button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
        else button.dispatchEvent(new PointerEvent("pointerdown", pointer));
      });
      if (press === "pointer before tick") {
        vi.spyOn(performance, "now").mockReturnValue(performance.now() + 350);
      } else {
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
      }
      await act(async () => {
        if (press === "Space")
          button.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
        else {
          button.dispatchEvent(new PointerEvent("pointerup", pointer));
          button.dispatchEvent(new PointerEvent("click", { ...pointer, detail: 1 }));
        }
      });
      expect(authorizeCalls(dispatch)).toHaveLength(0);
      expect(feedback?.textContent).toBe(line);
      if (press === "Space") {
        vi.spyOn(document, "hasFocus").mockReturnValue(false);
        await act(async () => void window.dispatchEvent(new Event("blur")));
        expect(feedback?.textContent).toBe("");
        return;
      }
      await act(async () => button.click());
      await vi.waitFor(() => expect(authorizeCalls(dispatch)).toHaveLength(1));
      expect(feedback?.textContent).toBe("");
    },
  );

  it("restarts the Allow delay for a changed detail with the same grant", async () => {
    const original = access.agentConsentFacts;
    let changed = false;
    vi.spyOn(access, "agentConsentFacts").mockImplementation((input) => {
      const facts = original(input);
      if (changed) facts.rows[0] = { ...facts.rows[0]!, detail: ["Changed browser access"] };
      return facts;
    });
    host = consentHost();
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host, requestId, null);
    await vi.waitFor(() => expect(container.textContent).toContain("Starts signed out."));
    vi.advanceTimersByTime(1_000);
    changed = true;
    await typeInto(container.querySelector<HTMLInputElement>("#agent-consent-code")!, "123456");
    await act(async () => buttonNamed(container, "Allow").click());
    expect(dispatch).not.toHaveBeenCalled();
    await allow(container);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
  });

  it("makes no promise for an older Home and creates the browser only on Allow", async () => {
    host = consentHost();
    host.setBrowserProfileHomes([cloudRunner, macRunner]);
    const dispatch = vi.spyOn(host, "dispatch");
    const get = host.rpc["access.get"];
    Object.defineProperty(host.rpc, "access.get", {
      configurable: true,
      value: async (...args: Parameters<typeof get>) => {
        const result = await get(...args);
        if (result.ok) delete result.data.reach;
        return result;
      },
    });
    const { container } = await mount(host);
    expect(container.textContent).toContain("Starts signed out. Sign in only to what it needs.");
    expect(container.textContent).not.toContain("In its own browser");
    expect(container.querySelector("[data-sign-in-warning]")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    await allow(container);
    await vi.waitFor(() =>
      expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
        "browser.profile.create",
        "connection.authorize",
      ]),
    );
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ input: { homeRunnerId: cloudRunner } });
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      decision: {
        grant: { resources: [{ kind: "browser-profile", profileId: expect.any(String) }] },
      },
    });
    expect(dispatch.mock.calls[1]![0]).not.toHaveProperty("decision.newBrowser");
  });

  it("says when what it can use could not be read, and allows nothing until it is", async () => {
    host = consentHost();
    const get = host.rpc["access.get"];
    Object.defineProperty(host.rpc, "access.get", {
      value: vi.fn(get).mockRejectedValueOnce(new Error("offline")),
      configurable: true,
    });
    const { container } = await mount(host);
    await vi.waitFor(() => expect(buttonNamed(container, "Try again")).toBeTruthy());
    expect(buttonNamed(container, "Allow").disabled).toBe(true);
    await act(async () => buttonNamed(container, "Try again").click());
    await vi.waitFor(() => expect(buttonNamed(container, "Allow").disabled).toBe(false));
  });

  it.each([true, false])(
    "keeps an in-app approval open even with a local code (in app %s)",
    async (inApp) => {
      host = consentHost({ sameOrigin: true });
      const finish = vi.fn();
      const close = vi.fn();
      const status = vi.fn(async (url: URL, init?: RequestInit) =>
        url.searchParams.get("wait") === "1"
          ? new Promise<Response>((_resolve, reject) =>
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
            )
          : Response.json({
              status: "waiting",
              code: "482913",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
      );
      vi.stubGlobal("fetch", status);
      const client = host;
      const dispatch = vi.spyOn(client, "dispatch");
      const container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <McpAuthorization
            client={client}
            requestId={requestId}
            finish={finish}
            onClose={inApp ? close : undefined}
          />,
        ),
      );
      await vi.waitFor(() => expect(buttonNamed(container, "Allow").disabled).toBe(false));
      await allow(container);
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "connection.authorize",
          decision: expect.objectContaining({ confirmationCode: "482913" }),
        }),
      );
      const completion = window.location.origin + "/oauth/mcp/complete?request=" + requestId;
      if (inApp) {
        expect(finish).not.toHaveBeenCalled();
        // Already connected here, so there is nothing left to finish by hand.
        expect(container.querySelector("a")).toBeNull();
        expect(close).not.toHaveBeenCalled();
        expect(buttonNamed(container, "Back to Opensteer")).toBeTruthy();
      } else {
        expect(finish).toHaveBeenCalledWith(completion);
      }
    },
  );

  it("approves with exactly the chosen grant, asking Home to create the browser at consent", async () => {
    host = consentHost();
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.authorize")
        return {
          type: "connection.authorize",
          completionPath: `/oauth/mcp/complete?request=${requestId}`,
        } as never;
      throw new Error(`unexpected ${command.type}`);
    });
    const { container, finish } = await mount(host);
    // A profile says what it opens up: every site signed in there.
    expect(container.textContent).not.toContain(
      "It can use and copy every sign-in in this browser.",
    );
    await act(async () => toggle(container, "Shopping")!.click());
    expect(container.querySelectorAll("[data-sign-in-warning]")).toHaveLength(1);
    expect(container.textContent).toContain("It can use and copy every sign-in in this browser.");
    expect(container.querySelector("[data-sign-in-warning]")?.closest("details")).toBeNull();
    expect(container.textContent).toContain(
      "It asks before it changes anything of yours, or sends or buys anything. In its own browser it doesn’t ask.",
    );
    const group = await give(container, "Linear");
    group.focus();
    await act(async () => group.click());
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(group.textContent).toBe("14 more pluginsNo access");
    expect(document.activeElement).toBe(group);
    expect(toggle(container, "Use Linear")!.checked).toBe(true);
    expect(group.previousElementSibling?.textContent).toContain("Linear");
    expect(group.nextElementSibling).toBeNull();
    await pickMode(container, "full-access");
    const visible = container.querySelector(".agent-grant__part")!;
    expect(visible.textContent).toContain("Shopping");
    expect(visible.textContent).toContain("Linear");
    expect(visible.textContent).toContain(
      "It can change, send and buy without asking you, unless one of your rules says to ask.",
    );
    expect(container.querySelectorAll("[data-sign-in-warning]")).toHaveLength(1);
    await allow(container);
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["connection.authorize"]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { newBrowser: { homeRunnerId: cloudRunner } },
    });
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      requestId,
      decision: {
        kind: "approve",
        label: "Grok",
        accessMode: "full-access",
        confirmationCode: "123456",
        grant: {
          scope: "selected",
          tasks: false,
          resources: expect.arrayContaining([
            { kind: "browser-profile", profileId: shopping },
            expect.objectContaining({
              kind: "plugin",
              target: { kind: "installed", pluginId: "plg_linear" },
            }),
          ]),
        },
      },
    });
    // Approved on another device: the page where it started finishes it, never this one.
    expect(finish).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Done. “Grok” finishes connecting where it started.");
  });

  it("gives nothing of a plugin whose tools were all unticked", async () => {
    host = consentHost({ homes: [] });
    const dispatch = vi.spyOn(host, "dispatch").mockResolvedValue({
      type: "connection.authorize",
      completionPath: `/oauth/mcp/complete?request=${requestId}`,
    } as never);
    const { container } = await mount(host);
    await give(container, "Linear");
    await act(async () => buttonNamed(container, "Specific tools").click());
    await act(async () => buttonNamed(container, "Clear all").click());
    const boxes = [...container.querySelectorAll<HTMLInputElement>(".rule-check input")];
    expect(boxes.length).toBeGreaterThan(1);
    expect(boxes.some(({ checked }) => checked)).toBe(false);
    expect(toggle(container, "Use Linear")!.checked).toBe(false);
    expect(container.textContent).toContain("No tools are picked, so the agent can’t use it.");
    await allow(container);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { kind: "approve", grant: { scope: "selected", tasks: false, resources: [] } },
    });
  });

  it("never creates a separate browser on retry", async () => {
    host = consentHost();
    let authorizeAttempts = 0;
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "connection.authorize" && ++authorizeAttempts === 1)
        throw new HostClientRequestError({ code: "bad_request", message: "no", status: 400 });
      return {
        type: "connection.authorize",
        completionPath: `/oauth/mcp/complete?request=${requestId}`,
      } as never;
    });
    const { container } = await mount(host);
    await allow(container);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The connection couldn’t be approved. Try again.",
    );
    await allow(container);
    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(0);
    expect(authorizeCalls(dispatch)).toHaveLength(2);
  });

  it("shows the warning outside the folded controls before allowing a computer with its browsers", async () => {
    host = consentHost();
    const get = host.rpc["access.get"];
    Object.defineProperty(host.rpc, "access.get", {
      configurable: true,
      value: async (...args: Parameters<typeof get>) => {
        const result = await get(...args);
        if (result.ok) {
          const mac = result.data.devices.find((d) => d.main)!;
          result.data.devices = [
            {
              ...mac,
              deviceId: macDevice as typeof mac.deviceId,
              name: "MacBook Pro",
              main: false,
            },
          ];
        }
        return result;
      },
    });
    const { container } = await mount(host);
    const expand = container.querySelector<HTMLButtonElement>(".rule-fold > button")!;
    await act(async () => expand.click());
    await act(async () => toggle(container, "Whole computer, including future additions")!.click());
    const warning = container.querySelector("[data-sign-in-warning]");
    expect(warning?.textContent).toBe(agentUseWords.everyBrowser);
    expect(warning?.closest("details")).toBeNull();
    expect(container.textContent?.split("copy every sign-in").length).toBe(2);
    expect(buttonNamed(container, "Allow").disabled).toBe(false);
  });

  it("keeps the effect of Tasks on local browsers visible when folded without a tool warning", async () => {
    host = consentHost();
    const { container } = await mount(host);
    await act(async () => container.querySelector<HTMLElement>(".agent-options summary")!.click());
    const tasks = toggle(container, "Tasks")!;
    expect(tasks.closest(".card__row")?.querySelector(".card__row-detail")?.textContent).toBe(
      access.accessCopy.tasksOffDetail("Mac mini"),
    );
    await act(async () => toggle(container, "A browser of its own")!.click());
    await act(async () => toggle(container, "Tasks")!.click());
    expect(container.querySelector(".device-tree")?.textContent).toContain(
      agentUseWords.tasksWithBrowsers,
    );
    expect(container.textContent?.split(access.tasksWithOtherAgents)).toHaveLength(2);
    expect(container.querySelector(".device-tree")?.closest("details")).toBeNull();
    expect(container.querySelector("[data-sign-in-warning]")).toBeNull();
    expect(buttonNamed(container, "Allow").disabled).toBe(false);
  });

  it("gives everything without creating a profile, and notes what settings also need", async () => {
    host = consentHost();
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host);
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="everything"]')!.click(),
    );
    expect(container.querySelector('input[role="switch"]')).toBeNull();
    expect(container.textContent?.split(agentUseWords.tasksWithBrowsers)).toHaveLength(2);
    expect(container.querySelector("[data-sign-in-warning]")?.textContent).toBe(
      agentUseWords.everyBrowser,
    );
    expect(
      signInWarningBeforeAgreement(
        { scope: "everything" },
        "connection.authorize",
        host.getSnapshot().machines,
      ),
    ).toBe(true);
    expect(
      signInWarningBeforeAgreement(
        { scope: "everything" },
        "connection.update",
        host.getSnapshot().machines,
      ),
    ).toBe(false);
    // The fine print says what the choice allows: below Full access it asks first, at Full access
    // it and its tasks can change settings.
    const closingLine = () =>
      container.querySelector(".agent-grant__part")?.nextElementSibling?.textContent;
    expect(closingLine()).toBe(
      "It asks you before it changes your settings. You can disconnect it any time in Settings → Agents.",
    );
    await pickMode(container, "full-access");
    expect(closingLine()).toBe(
      "It and the tasks it starts can change your settings. You can disconnect it any time in Settings → Agents.",
    );
    expect(container.textContent).not.toContain("or change your settings");
    // Changing the mode restarts the review delay even without a summary screen.
    await act(async () => buttonNamed(container, "Allow").click());
    expect(authorizeCalls(dispatch)).toHaveLength(0);
    const summary = container.querySelector(".agent-grant__part")?.textContent;
    expect(summary).toContain("Everything I’ve allowed");
    expect(summary).toContain("Files and commands");
    expect(summary).toContain(agentUseWords.tasksWithBrowsers);
    expect(container.textContent?.match(/change your settings/g)).toHaveLength(1);
    expect(closingLine()).toBe(
      "It and the tasks it starts can change your settings. You can disconnect it any time in Settings → Agents.",
    );
    expect(container.querySelectorAll("[data-sign-in-warning]")).toHaveLength(1);
    await allow(container);
    expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual(["connection.authorize"]);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { grant: { scope: "everything" }, accessMode: "full-access" },
    });
  });

  it("denies without creating anything", async () => {
    host = consentHost();
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host);
    await act(async () => buttonNamed(container, "Not now").click());
    expect(dispatch.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({ type: "connection.authorize", decision: { kind: "deny" } }),
    ]);
  });

  it("lets it connect with nothing chosen", async () => {
    host = consentHost();
    const { container } = await mount(host);
    await act(async () => toggle(container, "A browser of its own")!.click());
    expect(container.querySelector('input[role="switch"]:checked')).toBeNull();
    expect(container.textContent).toContain(
      "Starts signed out. It can work there without asking, sending and buying included.",
    );
    expect(container.textContent).not.toContain("Show less");
    expect(buttonNamed(container, "Allow").disabled).toBe(false);
  });

  it("allows an empty grant and explains it beside Allow when the only computer is full", async () => {
    host = consentHost({ homes: [cloudRunner], hostedRoom: 0 });
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host);
    const own = toggle(container, "A browser of its own")!;
    expect(own.disabled).toBe(true);
    expect(own.closest(".card__row")?.textContent).toContain(
      "No room for another browser on Cloud Computer. The agent can still connect, or use a browser you choose below.",
    );
    expect(container.textContent).not.toContain("Nothing is selected");
    expect(container.querySelector('input[role="switch"]:checked')).toBeNull();
    expect(container.querySelector(".form-actions")?.previousElementSibling?.textContent).toBe(
      "It can’t use anything yet. Switch something on here, or later in Settings → Agents.",
    );
    expect(buttonNamed(container, "Allow").disabled).toBe(false);
    await act(async () => toggle(container, "Shopping")!.click());
    expect(container.textContent).not.toContain("It can’t use anything yet.");
    await act(async () => toggle(container, "Shopping")!.click());
    await allow(container);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "connection.authorize",
      decision: { kind: "approve", grant: { scope: "selected", tasks: false, resources: [] } },
    });
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("decision.newBrowser");
  });

  it("finishes Allow with the preset on a Home that refuses another profile", async () => {
    host = consentHost({ homes: [cloudRunner], hostedRoom: 0, profileName: null });
    const send = host.dispatch.bind(host);
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (
        command.type === "connection.authorize" &&
        command.decision.kind === "approve" &&
        command.decision.newBrowser
      )
        throw new HostClientRequestError({
          code: "conflict",
          message: "This cloud browser has one profile.",
          status: 409,
        });
      return send(command);
    });
    const { container } = await mount(host);
    expect(container.textContent).toContain(
      "No room for another browser on Cloud Computer. The agent can still connect without one.",
    );
    await allow(container);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("decision.newBrowser");
    expect(container.textContent).toContain("Done. “Grok” finishes connecting where it started.");
  });

  it("chooses the other computer when the Cloud Computer is full", async () => {
    host = consentHost({ hostedRoom: 0 });
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host);
    const own = toggle(container, "A browser of its own")!;
    expect(own.checked).toBe(true);
    expect(own.closest(".card__row")?.textContent).toContain("On MacBook Pro.");
    await allow(container);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { newBrowser: { homeRunnerId: macRunner } },
    });
  });

  it("keeps the selected browser and mode when the last place goes before Allow", async () => {
    host = consentHost({ homes: [cloudRunner], hostedRoom: 1, profileName: "Personal" });
    const dispatch = vi.spyOn(host, "dispatch").mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "This cloud browser has one profile.",
        status: 409,
      }),
    );
    const { container } = await mount(host);
    expect(toggle(container, "A browser of its own")?.checked).toBe(true);
    await act(async () => toggle(container, "Personal")!.click());
    await pickMode(container, "full-access");
    await allow(container);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      decision: { newBrowser: { homeRunnerId: cloudRunner } },
    });
    const own = toggle(container, "A browser of its own")!;
    expect(own.disabled).toBe(true);
    expect(own.closest(".card__row")?.textContent).toContain(
      "No room for another browser on Cloud Computer. The agent can still connect, or use a browser you choose below.",
    );
    expect(container.querySelector(".form-actions")?.previousElementSibling?.textContent).toBe(
      "There’s no room for another browser any more. Press Allow again to connect without a browser of its own.",
    );
    expect(toggle(container, "A browser of its own")?.checked).toBe(false);
    expect(toggle(container, "Personal")?.checked).toBe(true);
    expect(container.textContent).toContain("It can use and copy every sign-in in this browser.");
    expect(chosenMode(container)).toBe("full-access");
    expect(buttonNamed(container, "Allow").disabled).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await allow(container);
    expect(dispatch.mock.calls[1]![0]).not.toHaveProperty("decision.newBrowser");
    expect(dispatch.mock.calls[1]![0]).toMatchObject({
      decision: {
        accessMode: "full-access",
        confirmationCode: "123456",
        grant: { resources: [{ kind: "browser-profile", profileId: shopping }] },
      },
    });
  });

  it.each([
    ["room returns", [cloudRunner], "On Cloud Computer."],
    [
      "another computer has room",
      [cloudRunner, macRunner],
      "No room for another browser on Cloud Computer right now. On MacBook Pro.",
    ],
  ] as const)("offers a browser again when %s", async (_when, homes, detail) => {
    const client = consentHost({ homes, hostedRoom: 1 });
    host = client;
    vi.spyOn(client, "dispatch").mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "This cloud browser has one profile.",
        status: 409,
      }),
    );
    const { container } = await mount(client);
    await allow(container);
    if (homes.length === 1) {
      expect(toggle(container, "A browser of its own")?.disabled).toBe(true);
      await act(async () => client.setBrowserProfileHomes([cloudRunner]));
    }
    const own = toggle(container, "A browser of its own")!;
    expect(own.disabled).toBe(false);
    expect(own.checked).toBe(false);
    expect(own.closest(".card__row")?.textContent).toContain(detail);
    expect(container.textContent).not.toContain("There’s no room for another browser any more.");
  });

  it("explains when no computer can browse and allows the empty grant", async () => {
    host = consentHost({ homes: [] });
    const dispatch = vi.spyOn(host, "dispatch");
    const { container } = await mount(host);
    expect(container.querySelector(".proposed-access")).toBeNull();
    expect(container.querySelector('input[value="selected"]:checked')).not.toBeNull();
    const row = container.querySelector(".device-tree .card__row")!;
    expect(row.textContent).toContain("A browser of its own");
    expect(row.textContent).toContain(
      "No computer can browse right now. The agent can still connect without a browser.",
    );
    expect(toggle(container, "A browser of its own")).toBeNull();
    expect(container.querySelector('input[role="switch"]:checked')).toBeNull();
    await allow(container);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "connection.authorize",
      decision: { grant: { scope: "selected", tasks: false, resources: [] } },
    });
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("decision.newBrowser");
  });

  it("keeps the choices open when a browser becomes available and the person turns it on", async () => {
    const homes: string[] = [];
    host = consentHost({ homes });
    const { container } = await mount(host);
    expect(container.querySelector(".proposed-access")).toBeNull();
    // Leave an explicit empty selection before a computer joins.
    await act(async () => toggle(container, "Shopping")!.click());
    await act(async () => toggle(container, "Shopping")!.click());
    homes.push(macRunner);
    await act(async () => host!.setBrowserProfileHomes(homes));
    const own = toggle(container, "A browser of its own")!;
    expect(own.checked).toBe(false);
    await act(async () => own.click());
    expect(toggle(container, "A browser of its own")?.checked).toBe(true);
    expect(container.querySelector(".proposed-access")).toBeNull();
  });

  it("says when the device a new profile would be kept on is offline", async () => {
    host = consentHost({ homes: [macRunner], macOnline: false });
    const { container } = await mount(host);
    // One place for it: its row names the computer.
    const keep = toggle(container, "A browser of its own")!.closest(".card__row");
    expect(keep?.textContent).toContain("Offline");
    expect(keep?.textContent).toContain("On MacBook Pro.");
    expect(keep?.textContent).toContain("Starts signed out.");
    expect(container.textContent).toContain("In its own browser it doesn’t ask.");
    expect(container.textContent).not.toContain(
      "In its own browser it might go ahead without asking.",
    );
  });

  it("reads the consent again when its verification changed, keeping the person’s choices", async () => {
    host = consentHost();
    const claude = mockConnectedAgents("seeded").connections.find(
      ({ label }) => label === "Claude",
    )!;
    const consent = {
      requestId,
      clientName: "Claude",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      resource: "https://home.example/internal/v1/mcp",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const reads = [
      {
        ...consent,
        identity: claude.identity!,
        identityAtConsent: claude.identityAtConsent!,
        verificationSnapshot: "a".repeat(64),
      },
      // Read again: the directory stopped vouching for it.
      {
        ...consent,
        verificationSnapshot: "b".repeat(64),
      },
    ];
    let read = 0;
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      value: vi.fn(async () => ({ ok: true, data: reads[Math.min(read++, 1)] })),
      configurable: true,
    });
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async () => {
      if (authorizeCalls(dispatch).length === 1)
        throw new HostClientRequestError({
          code: "conflict",
          reason: "consent-verification-changed",
          message: "This agent’s verification changed. Review it again.",
          status: 409,
        });
      return { type: "connection.authorize", completionPath: "/oauth/done" } as never;
    });
    const { container, finish } = await mount(host);
    expect(container.querySelector("h1")?.textContent).toBe("Claude wants in.");
    expect(container.querySelector(".agent-mark")?.textContent).toBe("C");
    expect(container.querySelector(".agent-mark .provider-logo")).toBeNull();
    expect(container.textContent).toContain(agentUseWords.unmatched);
    expect(container.querySelector('input[placeholder="Connection name"]')).toBeNull();
    await act(async () => toggle(container, "Tasks")!.click());
    await pickMode(container, "full-access");

    await allow(container);
    // The screen is the agent as the Home now presents it, with one line beside Allow.
    expect(container.querySelector("h1")?.textContent).toBe("An agent wants in.");
    expect(container.textContent).toContain("It calls itself: “Claude”");
    expect(container.querySelector(".form-actions")?.previousElementSibling?.textContent).toBe(
      "This agent’s verification changed. Review it again.",
    );
    expect(container.textContent).not.toContain("Already answered");
    expect(container.querySelector('input[placeholder="Connection name"]')).toBeNull();
    expect(toggle(container, "Tasks")!.checked).toBe(true);
    expect(chosenMode(container)).toBe("full-access");

    await act(async () => buttonNamed(container, "Allow").click());
    expect(authorizeCalls(dispatch)).toHaveLength(1);
    await allow(container);
    const [first, second] = authorizeCalls(dispatch) as unknown as {
      decision: { verificationSnapshot: string; label: string; accessMode: string; grant: unknown };
    }[];
    expect(first!.decision.verificationSnapshot).toBe("a".repeat(64));
    expect(second!.decision).toEqual({
      kind: "approve",
      label: "Claude",
      newBrowser: { homeRunnerId: cloudRunner },
      accessMode: "full-access",
      verificationSnapshot: "b".repeat(64),
      confirmationCode: "123456",
      grant: {
        scope: "selected",
        tasks: true,
        resources: [],
      },
    });
    expect((second!.decision.grant as { resources: unknown[] }).resources).toHaveLength(0);
    expect(
      dispatch.mock.calls.filter(([command]) => command.type === "browser.profile.create"),
    ).toHaveLength(0);
    expect(finish).not.toHaveBeenCalled();
  });

  it("says a request expired, or was already answered, and never offers Allow", async () => {
    host = consentHost();
    const { container } = await mount(host, "x".repeat(43));
    expect(container.textContent).toContain("This request expired");
    expect(container.textContent).toContain("Start connecting again from the agent.");
    expect(
      [...container.querySelectorAll("button")].some((button) => button.textContent === "Allow"),
    ).toBe(false);
    act(() => root?.unmount());
    host.dispose();

    host = consentHost();
    vi.spyOn(host, "dispatch").mockImplementation(async () => {
      throw new HostClientRequestError({ code: "conflict", message: "answered", status: 409 });
    });
    const second = await mount(host);
    await allow(second.container);
    expect(second.container.textContent).toContain("Already answered");
    expect(second.container.textContent).toContain("This request is closed.");
  });

  it("offers Try again when the request could not be read", async () => {
    host = consentHost();
    const get = host.rpc["connections.authorization.get"];
    Object.defineProperty(host.rpc, "connections.authorization.get", {
      value: vi.fn(get).mockRejectedValueOnce(new Error("offline")),
      configurable: true,
    });
    const { container } = await mount(host);
    expect(container.textContent).toContain("Can’t review this request");
    await act(async () => buttonNamed(container, "Try again").click());
    await vi.waitFor(() => expect(container.textContent).toContain("An agent wants in."));
  });
});

describe("agent consent launch page", () => {
  it("offers the request to the phone as a code on a computer, and approves nothing", async () => {
    const deploymentId = createId("deployment");
    // The page started this sign-in: it reads its code at once, then waits for an answer.
    const status = async (url: URL, init?: RequestInit) =>
      url.searchParams.get("wait") === "1"
        ? new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          )
        : new Response(
            JSON.stringify({
              status: "waiting",
              code: "482913",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
    vi.stubGlobal("fetch", vi.fn(status));
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Chrome/140 Safari/537.36",
    );
    vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(0);
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(<McpAuthorizationLaunch requestId={requestId} deploymentId={deploymentId} />),
    );
    const code = container.querySelector('svg[role="img"]');
    expect(code?.getAttribute("aria-label")).toBe(
      "Code that opens this request in Opensteer on your phone",
    );
    expect(container.textContent).toContain("Or scan with your phone to review it there.");
    expect(container.querySelectorAll("a")).toHaveLength(1);

    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)",
    );
    await act(async () =>
      root!.render(<McpAuthorizationLaunch requestId={requestId} deploymentId={deploymentId} />),
    );
    expect(container.querySelector('svg[role="img"]')).toBeNull();
  });
});
