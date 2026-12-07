import { randomUUID } from "node:crypto";
import { createId, type RunnerId } from "@opensteer/core";
import { createBrowserSessionId } from "@opensteer/protocol/browser";
import type { PasswordSignInAvailability } from "@opensteer/protocol";
import { gate } from "@opensteer/shared/test-support/observation";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PasswordsOffers, type PasswordsOffer } from "./passwords-offers.js";
import type { BrowserSignInTarget } from "./browser-service.js";
import { SavedLoginService } from "./saved-logins.js";

const site = "https://offer.test";
type ServiceOptions = ConstructorParameters<typeof SavedLoginService>[0];

function deadline<T>(operation: Promise<T>, label: string): Promise<T> {
  return withTimeout(operation, 1_000, {
    timeoutError: () => new Error(`${label} did not finish`),
  });
}

function scene(browser: Partial<ServiceOptions["browser"]> = {}) {
  const appVault = createId("runner");
  const state = {
    availability: "no-login" as PasswordSignInAvailability,
    woken: [] as PasswordsOffer[],
  };
  const requests = {
    findByCallIdentity: vi.fn(async () => null),
    hasPendingDurableRequest: vi.fn(async () => false),
  };
  const passwords = {
    join: () => null,
    probe: vi.fn(async () => state.availability),
    probeCard: vi.fn(async () => "has-card" as const),
    requestCard: vi.fn(async () => ({
      requestId: createId("request"),
      site,
      status: "pending" as const,
    })),
    request: vi.fn(async () => ({
      replayed: false,
      requestId: createId("request"),
      site,
      status: "pending" as const,
    })),
  };
  const onLoginSaved = vi.fn(async (offer: PasswordsOffer) => {
    state.woken.push(offer);
  });
  const onError = vi.fn();
  const service = new SavedLoginService({
    appVault: async () => appVault,
    browser: browser as ServiceOptions["browser"],
    canonicalOrigin: "https://opensteer.test",
    currentRoute: async () => null,
    onError,
    onLoginSaved,
    passwords: passwords as unknown as ServiceOptions["passwords"],
    requests: requests as unknown as ServiceOptions["requests"],
    stoppedByPerson: async () => false,
  });
  const input = {
    callId: randomUUID(),
    ownerId: createId("user"),
    reason: "Sign in",
    runId: createId("run"),
    site,
    threadId: createId("thread"),
    deploymentId: createId("deployment"),
    loginFill: true,
  };
  return { appVault, input, onError, onLoginSaved, passwords, requests, service, state };
}

function browserOn(computer: { name: string; runnerId: RunnerId }, fills: boolean) {
  const target = {
    sessionId: createBrowserSessionId(),
    deploymentId: createId("deployment"),
    tabId: createId("tab"),
    profileId: null,
    profileName: null,
    live: true,
    stateImport: true,
    signIn: fills,
    cardFill: fills,
    computer,
  } satisfies BrowserSignInTarget;
  return { target, browser: { signInTarget: vi.fn(async () => target) } };
}

describe("the vault of the Mac whose browser shows the page", () => {
  it("fills a device Mac's browser from that Mac's own vault", async () => {
    const studio = { name: "Studio Mac", runnerId: createId("runner") };
    const { target, browser } = browserOn(studio, true);
    const { input, passwords, service } = scene(browser);
    service.close();
    await service.useSavedLogin({ ...input, tabId: target.tabId });
    expect(passwords.probe).toHaveBeenCalledWith(input.ownerId, studio.runnerId, site);
    await service.useCard({ ...input, tabId: target.tabId });
    expect(passwords.probeCard).toHaveBeenCalledWith(input.ownerId, studio.runnerId);
    expect(passwords.requestCard).toHaveBeenCalledWith(
      expect.objectContaining({ vaultRunnerId: studio.runnerId }),
    );
  });

  it("tells the agent at once that a browser on no Mac with Passwords has none", async () => {
    const cloud = { name: "Cloud Computer", runnerId: createId("runner") };
    const { target, browser } = browserOn(cloud, false);
    const { input, passwords, service } = scene(browser);
    service.close();
    const refusal = { status: "unavailable", site, reason: "no-passwords-in-this-browser" };
    expect(await service.useSavedLogin({ ...input, tabId: target.tabId })).toEqual(refusal);
    expect(await service.useCard({ ...input, tabId: target.tabId })).toEqual(refusal);
    expect(passwords.probe).not.toHaveBeenCalled();
    expect(passwords.probeCard).not.toHaveBeenCalled();
  });

  it("serves an app from the Home's own computer's vault, and says so when there is none", async () => {
    const { appVault, input, passwords, service } = scene();
    service.close();
    await service.useSavedLogin(input);
    expect(passwords.probe).toHaveBeenCalledWith(input.ownerId, appVault, site);
    const none = new SavedLoginService({
      appVault: async () => null,
      browser: {} as ServiceOptions["browser"],
      canonicalOrigin: "https://opensteer.test",
      currentRoute: async () => null,
      onLoginSaved: async () => undefined,
      passwords: passwords as unknown as ServiceOptions["passwords"],
      requests: {
        findByCallIdentity: async () => null,
        hasPendingDurableRequest: async () => false,
      } as unknown as ServiceOptions["requests"],
      stoppedByPerson: async () => false,
    });
    expect(await none.useSavedLogin({ ...input, callId: randomUUID() })).toEqual({
      status: "unavailable",
      site,
      reason: "unsupported",
    });
  });
});

describe("a removed Mac", () => {
  it("ends the sign-ins waiting on its vault", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { appVault, input, service, state } = scene();
      await service.useSavedLogin(input);
      service.forgetVault(appVault);
      state.availability = "has-login";
      await service.sweepOffers();
      expect(state.woken).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("saved-login wakes racing saved_login_request", () => {
  let ready: ReturnType<typeof scene>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    ready = scene();
    expect(await deadline(ready.service.useSavedLogin(ready.input), "Initial sign-in")).toEqual({
      reason: "no-saved-login",
      site,
      status: "unavailable",
    });
    ready.state.availability = "has-login";
  });

  afterEach(() => {
    ready.service.close();
    vi.useRealTimers();
    expect(ready.onError).not.toHaveBeenCalled();
  });

  it("does not wake an older offer while a newer sign-in is making progress", async () => {
    const sweep = vi.spyOn(PasswordsOffers.prototype, "sweep");
    const admission = gate({ label: "New sign-in admission", deadlineMs: 1_000 });
    ready.requests.findByCallIdentity.mockImplementationOnce(async () => {
      await deadline(admission.enter(), "Release sign-in admission");
      return null;
    });
    const signIn = ready.service.useSavedLogin({ ...ready.input, callId: randomUUID() });
    try {
      await admission.entered;
      await deadline(vi.advanceTimersByTimeAsync(3_000), "Offer sweep timer");
      expect(ready.state.woken).toEqual([]);
    } finally {
      admission.release();
      await deadline(signIn, "New sign-in");
      await deadline(
        Promise.all(sweep.mock.results.map(({ value }) => value)),
        "Timer's offer sweeps",
      );
    }
    await deadline(vi.advanceTimersByTimeAsync(3_000), "Next offer sweep timer");
    expect(ready.state.woken).toEqual([]);
    expect(ready.passwords.request).toHaveBeenCalledOnce();
  });

  it("finishes an in-flight wake before a newer sign-in can supersede its offer", async () => {
    const delivery = gate({ label: "Saved-login delivery", deadlineMs: 1_000 });
    const order: string[] = [];
    ready.onLoginSaved.mockImplementationOnce(async (offer) => {
      await deadline(delivery.enter(), "Release saved-login delivery");
      ready.state.woken.push(offer);
      order.push("wake delivered");
    });
    const sweep = ready.service.sweepOffers();
    let signIn: Promise<unknown> | undefined;
    try {
      await delivery.entered;
      signIn = ready.service.useSavedLogin({ ...ready.input, callId: randomUUID() }).then(() => {
        order.push("sign-in finished");
      });
      await deadline(vi.advanceTimersByTimeAsync(0), "Queued sign-in turn");
    } finally {
      delivery.release();
      await deadline(Promise.all([sweep, signIn]), "Delivery and sign-in turns");
    }
    expect(order).toEqual(["wake delivered", "sign-in finished"]);
    await deadline(ready.service.sweepOffers(), "Subsequent sweep");
    expect(ready.state.woken).toHaveLength(1);
  });
});

describe("a connected agent before the person answers", () => {
  function session(credential: "login" | "card", available: string) {
    const studio = { name: "Studio Mac", runnerId: createId("runner") };
    const { target, browser } = browserOn(studio, true);
    const { input, passwords, service } = scene(browser);
    service.close();
    passwords.probe.mockResolvedValue(available as PasswordSignInAvailability);
    passwords.probeCard.mockResolvedValue(available as "has-card");
    const pending = new Promise<never>(() => {});
    const requestForSession = vi.fn(() => pending);
    (passwords as unknown as Record<string, unknown>).requestForSession = requestForSession;
    const controller = new AbortController();
    const result = service.useSessionCredential({
      credential,
      target,
      ownerId: input.ownerId,
      taskId: input.threadId,
      reason: "Sign in",
      site,
      scope: {
        bindingId: "session:s",
        sessionId: createId("agentSession"),
        operationId: createId("agentOperation"),
        grantRevision: 1,
        profileId: createId("browserProfile"),
        tabGeneration: 1,
        signal: controller.signal,
        authorized: async () => true,
      },
    });
    const probed = () =>
      vi.waitFor(() =>
        expect(credential === "card" ? passwords.probeCard : passwords.probe).toHaveBeenCalled(),
      );
    return { controller, probed, requestForSession, result };
  }

  it.each([
    ["login", "no-login"],
    ["card", "no-card"],
  ] as const)(
    "waits like an unanswered approval when the Mac has no saved %s, asking nobody",
    async (credential, none) => {
      const { controller, probed, requestForSession, result } = session(credential, none);
      const settled = vi.fn();
      void result.then(settled, settled);
      await probed();
      await settledMicrotasks();
      expect(settled).not.toHaveBeenCalled();
      expect(requestForSession).not.toHaveBeenCalled();
      const deadline = new Error("The operation's deadline passed.");
      controller.abort(deadline);
      await expect(result).rejects.toBe(deadline);
    },
  );

  it("asks the person when the Mac has the login, and waits the same way", async () => {
    const { requestForSession, result } = session("login", "has-login");
    const settled = vi.fn();
    void result.then(settled, settled);
    await vi.waitFor(() => expect(requestForSession).toHaveBeenCalledOnce());
    await settledMicrotasks();
    expect(settled).not.toHaveBeenCalled();
    expect(requestForSession).toHaveBeenCalledOnce();
  });
});

async function settledMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}
