import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import type { HarnessSetupMethod, HostApiCommandOutput } from "@opensteer/protocol";
import { controlledClientSession } from "../test-support/client-connection.js";
import {
  HostClientRequestError,
  type HarnessAuthenticationEnvelope,
  type HostSnapshot,
} from "./client.js";
import { HostTransportError } from "../connections/host-transport-error.js";
import {
  signedInWords,
  startAccountSignIn,
  type AccountSignInTarget,
  type RequestedSignIn,
} from "./harness-authentication.js";

const environmentId = createId("environment");
const harnessInstanceId = createId("harnessInstance");
const duplicateId = createId("harnessInstance");

const methods: HarnessSetupMethod[] = [
  { kind: "device-code", methodId: "device", label: "Device", connectionSlot: "primary" },
  { kind: "device-code", methodId: "other", label: "Other", connectionSlot: "secondary" },
];
const request = {
  type: "harness.create",
  environmentId: environmentId,
  driverKind: "codex",
  sourceId: "openai",
  stateKind: "isolated",
  name: "Codex 2",
  idempotencyKey: "create-account",
} as const;

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(
  options: {
    existing?: boolean;
    wasSignedInAs?: string;
    requested?: RequestedSignIn;
    selectMethod?: (methods: readonly HarnessSetupMethod[]) => string | undefined;
    holdCreate?: boolean;
    loseCreateAnswer?: boolean;
    holdBegin?: boolean;
    holdCancel?: boolean;
    duplicate?: boolean;
    disabledDuplicate?: boolean;
    readyCatalog?: boolean;
    refuseRemoval?: boolean;
    refuseCancel?: boolean;
    setupMethods?: HarnessSetupMethod[];
    catalogStatus?: string;
    allowed?: boolean;
    /** The Runner the account's work location is on, and the one in front of the reader. */
    runnerId?: string;
    localRunnerId?: string | null;
    refuseBrowse?: string;
    authentication?: HarnessAuthenticationEnvelope["authentication"];
    mcpServer?: string;
  } = {},
) {
  const harness = {
    id: harnessInstanceId,
    environmentId: environmentId,
    driverKind: "codex",
    name: "Codex 2",
    enabled: true,
    isDefault: false,
    runtimeRevision: 1,
    sourceId: "openai",
    stateKind: "isolated" as const,
    ...(options.wasSignedInAs ? { wasSignedInAs: options.wasSignedInAs } : {}),
  };
  let accounts = options.existing ? [harness] : [];
  if (options.duplicate)
    accounts = [{ ...harness, id: duplicateId, enabled: !options.disabledDuplicate }, ...accounts];
  const connection = {
    status: "connected",
    connectionSlot: "primary",
    accountLabel: "person@example.com",
  };
  const makeCatalog = (status = options.catalogStatus ?? "authentication-required") => ({
    capturedAt: new Date().toISOString(),
    harnessInstanceId: harness.id,
    driverKind: "codex",
    status,
    detail: "Sign in to this account",
    models: [],
    connections: status === "ready" ? [{ ...connection }] : [],
    setupMethods: options.setupMethods ?? methods,
  });
  let catalogs = options.existing ? [makeCatalog()] : [];
  if (options.duplicate)
    catalogs = [{ ...makeCatalog("ready"), harnessInstanceId: duplicateId }, ...catalogs];
  let envelope: HarnessAuthenticationEnvelope = {
    environmentStatus: "connected",
    authentication: options.authentication ?? {
      status: "pending",
      challenge: {
        kind: "device-code",
        userCode: "ABCD-1234",
        verificationUrl: "https://example.com/device",
      },
    },
  };
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const create = deferred<void>();
  const begin = deferred<void>();
  const cancelResponse = deferred<void>();
  const attempts = new Set<string>();
  const slots: string[] = [];
  const browsed: string[] = [];
  const session = controlledClientSession();
  let refusal: { readonly code: "forbidden" } | null = null;
  let link: "up" | "down" | "stuck" = "up";
  let questions = 0;
  /** What a call gets while the Home is out of reach: no answer now, or none until it gives up. */
  const reach = async (signal?: AbortSignal) => {
    if (link === "up") return;
    if (link === "stuck")
      await new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    throw new HostTransportError("unreachable");
  };
  const client: Parameters<typeof startAccountSignIn>[0]["client"] = {
    connection: session.connection,
    getSnapshot: () =>
      ({
        harnesses: accounts,
        environments: [
          {
            id: environmentId,
            harnessAuthenticationAllowed: options.allowed ?? true,
            harnessCatalogs: catalogs,
            runnerId: options.runnerId ?? null,
          },
        ],
      }) as unknown as HostSnapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: vi.fn(async () => undefined),
    rpc: {
      "harness.catalog.refresh": vi.fn(async () => ({ ok: true as const, data: {} })),
      "harness.authentication.get": async (_input, call) => {
        questions += 1;
        await reach(call?.signal);
        if (refusal)
          return { ok: false, error: { ...refusal, message: "Not yours", retryable: false } };
        return {
          ok: true,
          data:
            attempts.size ||
            (envelope.authentication.status === "pending" && envelope.authentication.methodId)
              ? envelope
              : { environmentStatus: "connected", authentication: { status: "not-started" } },
        };
      },
    },
    dispatch: async (command): Promise<HostApiCommandOutput> => {
      switch (command.type) {
        case "harness.create": {
          if (options.holdCreate) await create.promise;
          if (!accounts.some((item) => item.id === harness.id)) {
            accounts = [...accounts, harness];
            catalogs = [...catalogs, makeCatalog()];
            changed();
          }
          if (options.loseCreateAnswer) {
            options.loseCreateAnswer = false;
            throw new Error("The connection dropped");
          }
          return { type: command.type, harness: { ...harness, config: {} } };
        }
        case "harness.authentication.begin": {
          if (options.holdBegin && command.methodId === "device") await begin.promise;
          attempts.add(command.methodId);
          slots.push(command.connectionSlot ?? "");
          return { ...envelope, type: command.type };
        }
        case "harness.mcpServer.signIn":
          attempts.add(command.mcpServer);
          return { ...envelope, type: command.type };
        case "harness.authentication.submit":
          await reach();
          if (command.value === "mistyped")
            throw new HostClientRequestError({
              code: "bad_request",
              message: "That isn't it",
              status: 400,
            });
          return { ...envelope, type: command.type };
        case "harness.authentication.browse": {
          browsed.push(command.harnessInstanceId);
          if (options.refuseBrowse) throw new Error(options.refuseBrowse);
          return { tabId: `tab_${browsed.length}`, type: command.type } as HostApiCommandOutput;
        }
        case "harness.authentication.cancel": {
          if (options.refuseCancel) throw new Error("Cancellation refused");
          attempts.clear();
          if (options.holdCancel) await cancelResponse.promise;
          return {
            type: command.type,
            authentication: { status: "not-started" },
            environmentStatus: "connected",
          };
        }
        case "harness.delete": {
          if (options.refuseRemoval) throw new Error("Removal refused; account retained");
          accounts = accounts.filter((item) => item.id !== command.harnessInstanceId);
          catalogs = catalogs.filter(
            (item) => item.harnessInstanceId !== command.harnessInstanceId,
          );
          changed();
          return { type: command.type };
        }
        default:
          throw new Error(`Unexpected ${command.type}`);
      }
    },
  };
  const target: AccountSignInTarget = options.existing
    ? {
        kind: "existing",
        environmentId,
        harnessInstanceId: harness.id,
        ...(options.requested ? { request: options.requested } : {}),
        ...(options.mcpServer ? { mcpServer: options.mcpServer } : {}),
      }
    : { kind: "create", request };
  const flow = startAccountSignIn({
    client,
    target,
    errorMessage: (cause) =>
      cause instanceof Error && !(cause instanceof HostClientRequestError)
        ? cause.message
        : "Failed",
    ...(options.selectMethod ? { selectMethod: options.selectMethod } : {}),
    ...(options.localRunnerId === undefined ? {} : { localRunnerId: options.localRunnerId }),
  });
  return {
    flow,
    attempts,
    questions: () => questions,
    link: (next: typeof link) => {
      link = next;
    },
    reconnect: () => {
      link = "up";
      session.change({ readyRevision: session.connection.getSnapshot().readyRevision + 1 });
    },
    refuse: () => {
      refusal = { code: "forbidden" };
    },
    browsed,
    challenge(value: HarnessAuthenticationEnvelope["authentication"]) {
      envelope = { environmentStatus: "connected", authentication: value };
    },
    slots,
    client,
    accounts: () => accounts,
    listeners: () => listeners.size,
    resolveCreate: () => create.resolve(),
    resolveBegin: () => begin.resolve(),
    resolveCancel: () => cancelResponse.resolve(),
    status(environmentStatus: "connected" | "disconnected", status: "not-started" | "ready") {
      envelope = { environmentStatus, authentication: { status } };
      if (status === "ready" && options.readyCatalog !== false) {
        catalogs = catalogs.map((item) =>
          item.harnessInstanceId === harness.id ? makeCatalog("ready") : item,
        );
        changed();
      }
    },
    reissueSnapshot() {
      catalogs = catalogs.map((item) => ({ ...item }));
      changed();
    },
    updateCatalog(status: string, label?: string, detail?: string, retained = false) {
      if (label) connection.accountLabel = label;
      catalogs = catalogs.map((item) =>
        item.harnessInstanceId === harness.id
          ? { ...makeCatalog(status), ...(detail ? { detail } : {}), retained }
          : item,
      );
      changed();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("sign-in from a request", () => {
  const requested = { useLocalSignIn: false, connectionSlot: "primary" };
  it("joins a challenge already shown on another device and leaves that attempt running when dismissed", async () => {
    const test = fixture({
      existing: true,
      requested,
      setupMethods: [
        { kind: "browser-code", methodId: "browser", label: "Browser", connectionSlot: "primary" },
        ...methods,
      ],
      localRunnerId: "mac",
      runnerId: "mac",
      authentication: {
        status: "pending",
        connectionSlot: "primary",
        methodId: "device",
        challenge: {
          kind: "device-code",
          userCode: "CURRENT",
          verificationUrl: "https://example.com/device",
        },
      },
    });
    await flush();
    expect(test.flow.getState()).toMatchObject({
      kind: "signing-in",
      methodId: "device",
      session: { view: { userCode: "CURRENT" } },
    });
    test.flow.chooseMethod("other");
    expect(test.slots).toEqual(["primary"]);
    await test.flow.cancel("leave");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(test.attempts).toEqual(new Set(["device"]));
    expect(test.flow.getState().kind).toBe("cancelled");
  });

  it("reopens the live attempt in Settings, where the person can explicitly cancel it", async () => {
    const test = fixture({
      existing: true,
      authentication: {
        status: "pending",
        methodId: "other",
        connectionSlot: "secondary",
        challenge: {
          kind: "device-code",
          userCode: "SECONDARY",
          verificationUrl: "https://example.com/device",
        },
      },
    });
    await flush();
    expect(test.slots).toEqual(["secondary"]);
    expect(test.flow.getState()).toMatchObject({ kind: "signing-in", methodId: "other" });
    await test.flow.cancel();
    expect(test.attempts.size).toBe(0);
  });

  it("respects an explicit plan choice on the same slot without replacing another slot", async () => {
    for (const connectionSlot of ["primary", "secondary"]) {
      const test = fixture({
        existing: true,
        setupMethods: [
          ...methods,
          { kind: "device-code", methodId: "plan", label: "Plan", connectionSlot: "primary" },
        ],
        selectMethod: () => "plan",
        authentication: {
          status: "pending",
          methodId: connectionSlot === "primary" ? "device" : "other",
          connectionSlot,
          challenge: {
            kind: "device-code",
            userCode: "OPEN",
            verificationUrl: "https://example.com/device",
          },
        },
      });
      await flush();
      if (connectionSlot === "primary") {
        expect([...test.attempts]).toEqual(["plan"]);
        await test.flow.cancel();
      } else {
        expect(test.attempts.size).toBe(0);
        expect(test.flow.getState()).toMatchObject({ kind: "failed" });
      }
    }
  });

  it("never changes another slot's challenge or chooses for an ambiguous request", async () => {
    for (const selection of [requested, { useLocalSignIn: false }]) {
      const test = fixture({
        existing: true,
        requested: selection,
        authentication: {
          status: "pending",
          methodId: "other",
          connectionSlot: "secondary",
          challenge: {
            kind: "device-code",
            userCode: "SECONDARY",
            verificationUrl: "https://example.com/device",
          },
        },
      });
      await flush();
      expect(test.flow.getState().kind).toBe("failed");
      if (selection === requested)
        expect(test.flow.getState()).toMatchObject({
          message: expect.stringContaining("cancel it in AI settings"),
        });
      expect(test.attempts.size).toBe(0);
      await test.flow.cancel();
    }
  });

  it("uses a current interactive method and never silently imports credentials on a changed catalog", async () => {
    const local = {
      kind: "local-import",
      methodId: "local",
      label: "Local",
      connectionSlot: "primary",
    } as const;
    const test = fixture({
      existing: true,
      requested,
      setupMethods: [local, methods[0]!],
      authentication: { status: "not-started" },
    });
    await flush();
    expect(test.attempts).toEqual(new Set(["device"]));
    await test.flow.cancel();
    expect(test.attempts.size).toBe(0);
    const stale = fixture({
      existing: true,
      requested,
      setupMethods: [local],
      authentication: { status: "not-started" },
    });
    await flush();
    expect(stale.flow.getState().kind).toBe("failed");
    expect(stale.attempts.size).toBe(0);
    const explicit = fixture({
      existing: true,
      requested: { ...requested, useLocalSignIn: true },
      setupMethods: [local],
      authentication: { status: "not-started" },
    });
    await flush();
    expect(explicit.attempts).toEqual(new Set(["local"]));
    await explicit.flow.cancel();
  });
});

describe("signing in to one of an account's MCP servers", () => {
  const page = {
    challenge: {
      authorizationUrl:
        "https://service.example/authorize?state=s&redirect_uri=http%3A%2F%2Flocalhost%3A4100%2Fcallback",
      inputPrompt: "Paste the address your browser ended on",
      kind: "browser-code",
    },
    status: "pending",
  } as const;

  it("goes straight to the server's page, whatever the account itself still needs", async () => {
    const test = fixture({ authentication: page, existing: true, mcpServer: "natural" });
    await vi.advanceTimersByTimeAsync(0);
    expect([...test.attempts]).toEqual(["natural"]);
    expect(test.flow.getState()).toMatchObject({
      kind: "signing-in",
      methods: [],
      session: { view: { kind: "pending", returnsToComputer: true } },
    });
    // The account is as it was, so there is nothing to wait for or read again.
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.flow.getState()).toMatchObject({ accountLabel: null, kind: "done" });
    expect(test.client.refresh).not.toHaveBeenCalled();
  });

  it("says what was wrong with a mistyped address until another one is tried", async () => {
    const test = fixture({ authentication: page, existing: true, mcpServer: "natural" });
    await vi.advanceTimersByTimeAsync(0);
    await test.flow.submit("mistyped");
    const waiting = { kind: "signing-in", session: { view: { kind: "pending" } } };
    expect(test.flow.getState()).toMatchObject({ ...waiting, error: "That isn't it" });
    // The sign-in goes on waiting, and its next readings say nothing of the address.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(test.flow.getState()).toMatchObject({ ...waiting, error: "That isn't it" });
    await test.flow.submit("http://localhost:4100/callback?code=1&state=s");
    expect(test.flow.getState()).toMatchObject({ ...waiting, error: null });
    await test.flow.cancel();
  });

  it("starts over when it failed, and stops for good when canceled", async () => {
    const test = fixture({
      authentication: { detail: "access denied", status: "failed" },
      existing: true,
      mcpServer: "natural",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(test.flow.getState()).toMatchObject({ error: "access denied", kind: "signing-in" });
    test.challenge(page);
    test.flow.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.flow.getState()).toMatchObject({
      error: null,
      session: { view: { kind: "pending" } },
    });
    await test.flow.cancel();
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
    expect(test.attempts.size).toBe(0);
    expect(test.accounts()).toHaveLength(1);
  });
});

describe("account sign-in ownership", () => {
  it("removes an account whose create committed though its answer was lost", async () => {
    const test = fixture({ loseCreateAnswer: true });
    await flush();
    expect(test.flow.getState()).toMatchObject({ kind: "failed" });
    expect(test.accounts()).toHaveLength(1);
    await test.flow.cancel();
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
    expect(test.accounts()).toHaveLength(0);
  });

  it("owns a create that resolves after cancellation", async () => {
    const test = fixture({ holdCreate: true, holdBegin: true });
    const cancelled = test.flow.cancel();
    expect(test.flow.cancel()).toBe(cancelled);
    test.resolveCreate();
    test.resolveBegin();
    await cancelled;
    expect(test.accounts()).toEqual([]);
    expect([...test.attempts]).toEqual([]);
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
    test.updateCatalog("ready");
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
    expect(test.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans a late begin even after cancel overtakes it at the five-second bound", async () => {
    const test = fixture({ holdBegin: true });
    await flush();
    const cancelled = test.flow.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
    test.resolveBegin();
    await cancelled;
    expect(test.accounts()).toEqual([]);
    expect([...test.attempts]).toEqual([]);
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never removes an existing account on cancel", async () => {
    const test = fixture({ existing: true, holdBegin: true });
    const cancelled = test.flow.cancel();
    test.resolveBegin();
    await cancelled;
    expect(test.accounts()).toHaveLength(1);
    expect([...test.attempts]).toEqual([]);
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
  });

  it("releases a late begin even when the earlier cancel response arrives last", async () => {
    const test = fixture({ existing: true, holdBegin: true, holdCancel: true });
    await flush();
    const cancelled = test.flow.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
    test.resolveBegin();
    await flush();
    test.resolveCancel();
    await cancelled;
    expect([...test.attempts]).toEqual([]);
    expect(test.accounts()).toHaveLength(1);
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
  });

  it("releases the old method before beginning its replacement, including late ensures", async () => {
    const test = fixture({ holdBegin: true, existing: true });
    await flush();
    test.flow.chooseMethod("other");
    await vi.advanceTimersByTimeAsync(5_000);
    expect([...test.attempts]).toEqual([]);
    test.resolveBegin();
    await flush();
    expect([...test.attempts]).toEqual(["other"]);
    expect(test.slots).toEqual(["primary", "secondary"]);
    expect(test.flow.getState()).toMatchObject({ kind: "signing-in", methodId: "other" });
    await test.flow.cancel();
  });

  it("reports cleanup failure instead of claiming an existing attempt was cancelled", async () => {
    const test = fixture({ existing: true, refuseCancel: true });
    await flush();
    await test.flow.cancel();
    expect(test.flow.getState()).toEqual({ kind: "failed", message: "Cancellation refused" });
    expect(test.accounts()).toHaveLength(1);
    expect(test.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("account completion", () => {
  it("finishes removing a duplicate when Try again follows a refused removal", async () => {
    const options = { duplicate: true, refuseRemoval: true };
    const test = fixture(options);
    await flush();
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(1_500);
    await test.flow.removeDuplicate();
    expect(test.flow.getState()).toMatchObject({ kind: "failed" });
    expect(test.accounts()).toHaveLength(2);

    options.refuseRemoval = false;
    test.flow.retry();
    await flush();
    expect(test.flow.getState()).toEqual({ kind: "cancelled" });
    expect(test.accounts()).toHaveLength(1);
  });

  it("waits for a duplicate decision without deleting anything, then keeps both", async () => {
    const test = fixture({ duplicate: true });
    await flush();
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.flow.getState()).toMatchObject({
      kind: "duplicate",
      accountLabel: "person@example.com",
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(test.accounts()).toHaveLength(2);
    expect(test.listeners()).toBe(0);
    test.flow.keepDuplicate();
    await test.flow.cancel();
    expect(test.flow.getState()).toMatchObject({ kind: "done" });
    expect(test.accounts()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])(
    "removes a duplicate only on request (removal refused: %s)",
    async (refuseRemoval) => {
      const test = fixture({ duplicate: true, refuseRemoval });
      await flush();
      test.status("connected", "ready");
      await vi.advanceTimersByTimeAsync(1_500);
      await test.flow.removeDuplicate();
      expect(test.accounts()).toHaveLength(refuseRemoval ? 2 : 1);
      expect(test.flow.getState()).toMatchObject(
        refuseRemoval
          ? { kind: "failed", message: "Removal refused; account retained" }
          : { kind: "cancelled" },
      );
    },
  );

  it("ignores disabled duplicates and existing-account duplicates", async () => {
    for (const options of [
      { duplicate: true, disabledDuplicate: true },
      { duplicate: true, existing: true },
    ]) {
      const test = fixture(options);
      await flush();
      test.status("connected", "ready");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(test.flow.getState()).toMatchObject({
        kind: "done",
        accountLabel: "person@example.com",
      });
    }
  });

  it.each([
    ["person@example.com", "Signed in as person@example.com"],
    ["me@example.test", "Signed in as person@example.com. Before the move: me@example.test"],
  ])("lets anybody sign in to an account that was %s, and says so", async (was, words) => {
    const test = fixture({ existing: true, wasSignedInAs: was });
    await flush();
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(1_500);
    const state = test.flow.getState();
    if (state.kind !== "done") throw new Error(`Expected the end, not ${state.kind}`);
    expect(signedInWords(state)).toBe(words);
  });

  it("never reports the old identity when another client signs in again on a ready account", async () => {
    const test = fixture({ existing: true, catalogStatus: "ready", readyCatalog: false });
    await flush();
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(1_500);
    test.reissueSnapshot();
    expect(test.flow.getState()).toMatchObject({ kind: "finishing" });
    test.updateCatalog("ready", "new@example.com");
    expect(test.flow.getState()).toMatchObject({ kind: "done", accountLabel: "new@example.com" });
    expect(test.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  const keyChallenge = {
    status: "pending",
    challenge: { kind: "secret-input", inputLabel: "API key" },
  } as const;

  function keyFixture(existing = false) {
    return fixture({
      existing,
      readyCatalog: false,
      setupMethods: [
        { kind: "secret-input", methodId: "api-key", label: "API key", inputLabel: "API key" },
      ],
      authentication: keyChallenge,
    });
  }

  it.each([
    ["authentication-required", "That API key was refused. Enter another key."],
    ["unavailable", "Check your billing before trying again."],
    ["error", "The provider couldn’t check this account. Try again."],
  ] as const)(
    "shows a fresh %s after saving a key and lets the person try again",
    async (status, detail) => {
      const scenario = keyFixture();
      await flush();
      scenario.status("connected", "ready");
      await scenario.flow.submit("first-key");
      scenario.reissueSnapshot();
      expect(scenario.flow.getState()).toMatchObject({ kind: "preparing" });

      await vi.advanceTimersByTimeAsync(100);
      scenario.updateCatalog(status, undefined, detail);
      await vi.advanceTimersByTimeAsync(15_000);
      if (status !== "authentication-required") {
        expect(scenario.flow.getState()).toMatchObject({ kind: "failed", message: detail });
        const check = vi.mocked(scenario.client.rpc["harness.catalog.refresh"]);
        // The Home refuses a sign-in on an unavailable account. Billing has
        // been fixed, so checking the saved key again is enough.
        check.mockImplementationOnce(async () => {
          scenario.updateCatalog("ready");
          return { ok: true, data: {} };
        });
        scenario.flow.retry();
        await flush();
        expect(check).toHaveBeenCalledWith({ environmentId, harnessInstanceId });
        expect(scenario.slots).toHaveLength(1);
      } else {
        expect(scenario.flow.getState()).toMatchObject({
          kind: "signing-in",
          error: detail,
          session: null,
        });
        scenario.challenge(keyChallenge);
        scenario.flow.retry();
        await flush();
        expect(scenario.flow.getState()).toMatchObject({ session: { view: { kind: "pending" } } });
        scenario.status("connected", "ready");
        await scenario.flow.submit("second-key");
        await vi.advanceTimersByTimeAsync(100);
        scenario.updateCatalog("ready");
      }
      expect(scenario.flow.getState()).toMatchObject({ kind: "done" });
      expect(scenario.accounts()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("retries the saved key when an outage leaves only a previous catalog", async () => {
    const scenario = keyFixture(true);
    await flush();
    scenario.updateCatalog("ready");
    scenario.status("connected", "ready");
    await scenario.flow.submit("replacement");
    await vi.advanceTimersByTimeAsync(100);
    scenario.updateCatalog("ready", undefined, "Service unavailable", true);
    expect(scenario.flow.getState()).toMatchObject({
      kind: "failed",
      message: "The provider couldn’t check this key. Try again.",
    });
    scenario.flow.retry();
    await vi.advanceTimersByTimeAsync(100);
    scenario.updateCatalog("ready");
    expect(scenario.flow.getState()).toMatchObject({ kind: "done" });
    expect(scenario.slots).toHaveLength(1);
    expect(scenario.accounts()).toHaveLength(1);
  });

  it("accepts a freshly verified key after Home’s clock moves backwards", async () => {
    const scenario = keyFixture(true);
    await flush();
    scenario.updateCatalog("ready");
    vi.setSystemTime(Date.now() - 60_000);
    scenario.status("connected", "ready");
    await scenario.flow.submit("replacement");
    await flush();
    scenario.reissueSnapshot();
    expect(scenario.flow.getState()).toMatchObject({ kind: "preparing" });
    scenario.updateCatalog("ready");
    await vi.advanceTimersByTimeAsync(60_001);
    expect(scenario.flow.getState()).toMatchObject({ kind: "done" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not confirm a saved key before a delayed refusal", async () => {
    const scenario = keyFixture();
    await flush();
    scenario.status("connected", "ready");
    await scenario.flow.submit("refused");
    await vi.advanceTimersByTimeAsync(16_000);
    scenario.updateCatalog("authentication-required", undefined, "The provider rejected this key.");
    expect(scenario.flow.getState()).toMatchObject({
      kind: "signing-in",
      error: "The provider rejected this key.",
    });
  });

  it("times out an unanswered key check without announcing success and retries it", async () => {
    const scenario = keyFixture();
    const checking = deferred<void>();
    const refresh = vi.mocked(scenario.client.rpc["harness.catalog.refresh"]);
    refresh.mockImplementationOnce(async () => {
      await checking.promise;
      return { ok: true, data: {} };
    });
    await flush();
    scenario.status("connected", "ready");
    await scenario.flow.submit("replacement");
    await vi.advanceTimersByTimeAsync(100);
    scenario.updateCatalog("ready");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(scenario.flow.getState()).toMatchObject({
      kind: "failed",
      message: expect.stringMatching(/try again/iu),
    });
    scenario.flow.retry();
    await vi.advanceTimersByTimeAsync(100);
    scenario.updateCatalog("ready");
    checking.resolve();
    await flush();
    expect(scenario.flow.getState()).toMatchObject({ kind: "done" });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(scenario.slots).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts a working replacement when a check of the previous key lands during submit", async () => {
    const scenario = keyFixture(true);
    await flush();
    const save = deferred<void>();
    const dispatch = scenario.client.dispatch;
    vi.spyOn(scenario.client, "dispatch").mockImplementation(async (command) => {
      if (command.type === "harness.authentication.submit") await save.promise;
      return dispatch(command);
    });
    const submitting = scenario.flow.submit("replacement");
    await vi.advanceTimersByTimeAsync(100);
    scenario.updateCatalog("authentication-required", undefined, "The old key was rejected.");
    scenario.status("connected", "ready");
    save.resolve();
    await submitting;
    await vi.advanceTimersByTimeAsync(100);
    expect(scenario.client.refresh).toHaveBeenCalledWith({ resources: ["harness-catalog"] });
    scenario.updateCatalog("ready");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(scenario.flow.getState()).toMatchObject({ kind: "done" });
  });

  it("finishes with no label after fifteen seconds even if refresh is stuck", async () => {
    const test = fixture({ readyCatalog: false });
    await flush();
    vi.mocked(test.client.refresh).mockImplementation(() => new Promise<void>(() => undefined));
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.flow.getState()).toMatchObject({ kind: "finishing" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(test.flow.getState()).toMatchObject({ kind: "done", accountLabel: null });
    expect(test.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers when a disconnected Runner returns during sign-in", async () => {
    const test = fixture();
    await flush();
    test.status("disconnected", "not-started");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.flow.getState()).toMatchObject({
      kind: "signing-in",
      session: { view: { kind: "disconnected" } },
    });
    test.status("connected", "not-started");
    await vi.advanceTimersByTimeAsync(4_500);
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.flow.getState()).toMatchObject({
      kind: "done",
      accountLabel: "person@example.com",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("goes on asking after a question that got no answer, and finishes", async () => {
    const test = fixture();
    await flush();
    test.link("down");
    // Less and less often: after 1.5, 3, 6 and 12 seconds, then every 15.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(test.questions()).toBe(6);
    expect(test.flow.getState()).toMatchObject({
      error: null,
      session: { view: { kind: "pending" } },
    });
    test.link("up");
    test.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(test.flow.getState()).toMatchObject({ kind: "done" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never begins again by itself a sign-in that was ended while it could not ask", async () => {
    const test = fixture({ existing: true });
    await flush();
    test.link("down");
    await vi.advanceTimersByTimeAsync(6_000);
    test.status("connected", "not-started");
    const dispatch = vi.spyOn(test.client, "dispatch");
    test.reconnect();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dispatch).not.toHaveBeenCalled();
    const gone = "This sign-in might have ended. You can wait or try again.";
    expect(test.flow.getState()).toMatchObject({ kind: "signing-in", error: gone });
    test.flow.retry();
    await flush();
    expect(dispatch.mock.calls.map(([{ type }]) => type)).toContain("harness.authentication.begin");
    await test.flow.cancel();
  });

  it("shows the next code of a computer that restarted, however long it took", async () => {
    const test = fixture({ existing: true });
    await flush();
    const dispatch = vi.spyOn(test.client, "dispatch");
    test.status("connected", "not-started");
    await vi.advanceTimersByTimeAsync(60_000);
    test.challenge({
      status: "pending",
      challenge: {
        kind: "device-code",
        userCode: "WXYZ-9876",
        verificationUrl: "https://example.com/device",
      },
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.flow.getState()).toMatchObject({ error: null, session: { userCode: "WXYZ-9876" } });
    expect(dispatch).not.toHaveBeenCalled();
    await test.flow.cancel();
  });

  it("asks at once when the connection is back, not once the lost question gives up", async () => {
    const test = fixture();
    await flush();
    test.link("stuck");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.questions()).toBe(1);
    test.status("connected", "ready");
    test.reconnect();
    await flush();
    expect(test.flow.getState()).toMatchObject({ kind: "done" });
  });

  it("ends when the Home refuses the question", async () => {
    const test = fixture();
    await flush();
    test.refuse();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(test.questions()).toBe(1);
    expect(test.flow.getState()).toMatchObject({ kind: "signing-in", error: "Not yours" });
    await test.flow.cancel();
  });

  it("keeps the open sign-in when Try again follows a code that got no answer", async () => {
    const test = fixture();
    await flush();
    test.link("down");
    await test.flow.submit("482913");
    expect(test.flow.getState()).toMatchObject({ kind: "signing-in", error: expect.any(String) });
    test.link("up");
    const dispatch = vi.spyOn(test.client, "dispatch");
    test.flow.retry();
    await flush();
    expect(dispatch).not.toHaveBeenCalled();
    expect(test.flow.getState()).toMatchObject({ error: null, session: { userCode: "ABCD-1234" } });
    await test.flow.cancel();
  });

  it("starts over with a fresh code after the provider's code expires", async () => {
    const test = fixture({ existing: true });
    await flush();
    test.challenge({ status: "failed", detail: "The sign-in code expired" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(test.flow.getState()).toMatchObject({
      kind: "signing-in",
      error: "The sign-in code expired",
    });

    test.challenge({
      status: "pending",
      challenge: {
        kind: "device-code",
        userCode: "WXYZ-9876",
        verificationUrl: "https://example.com/device",
      },
    });
    test.flow.retry();
    await flush();
    expect(test.flow.getState()).toMatchObject({
      kind: "signing-in",
      error: null,
      session: { view: { kind: "pending", userCode: "WXYZ-9876", codeReplaced: false } },
    });
    await test.flow.cancel();
  });

  it("retires the key form when sign-in times out and lets Try again start a working one", async () => {
    const test = keyFixture();
    await flush();
    expect(test.flow.getState()).toMatchObject({ session: { view: { kind: "pending" } } });
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(test.flow.getState()).toMatchObject({
      error: expect.stringContaining("timed out"),
      session: null,
    });

    test.flow.retry();
    await flush();
    expect(test.flow.getState()).toMatchObject({ session: { view: { kind: "pending" } } });
    test.status("connected", "ready");
    await test.flow.submit("made-up-key");
    await vi.advanceTimersByTimeAsync(100);
    test.updateCatalog("ready");
    await flush();
    expect(test.flow.getState()).toMatchObject({ kind: "done" });
  });

  it("bounds watching even when the Runner never reconnects", async () => {
    const test = fixture();
    await flush();
    test.status("disconnected", "not-started");
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(test.flow.getState()).toMatchObject({
      kind: "signing-in",
      error: expect.stringContaining("timed out"),
    });
    await test.flow.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["error", "unavailable"])("surfaces the catalog's %s detail", async (catalogStatus) => {
    const test = fixture({ catalogStatus });
    await flush();
    expect(test.flow.getState()).toEqual({ kind: "failed", message: "Sign in to this account" });
    await test.flow.cancel();
  });

  it.each([{ setupMethods: [] }, { allowed: false }])(
    "uses the catalog detail when sign-in cannot be offered: %o",
    async (options) => {
      const test = fixture(options);
      await flush();
      expect(test.flow.getState()).toEqual({ kind: "failed", message: "Sign in to this account" });
      await test.flow.cancel();
    },
  );

  it.each([{ setupMethods: [] }, { setupMethods: methods.slice(0, 1) }])(
    "accepts a freshly connected account without repeating sign-in ($setupMethods)",
    async ({ setupMethods }) => {
      const test = fixture({ catalogStatus: "ready", setupMethods });
      await flush();
      expect(test.flow.getState()).toMatchObject({
        kind: "done",
        accountLabel: "person@example.com",
      });
      expect([...test.attempts]).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("still offers a key when a new account can already run free models", async () => {
    const test = fixture({
      catalogStatus: "ready",
      setupMethods: [
        {
          kind: "secret-input",
          methodId: "api-key",
          label: "API key",
          inputLabel: "OpenCode Zen API key",
          connectionSlot: "primary",
        },
      ],
      authentication: {
        status: "pending",
        challenge: { kind: "secret-input", inputLabel: "OpenCode Zen API key" },
      },
    });
    await flush();
    expect([...test.attempts]).toEqual(["api-key"]);
    expect(test.flow.getState()).toMatchObject({ kind: "signing-in", methodId: "api-key" });
    await test.flow.cancel();
  });

  it("honors a specific method even if a new account reports that slot connected", async () => {
    const test = fixture({
      catalogStatus: "ready",
      setupMethods: methods.slice(0, 1),
      selectMethod: () => "device",
    });
    await flush();
    expect([...test.attempts]).toEqual(["device"]);
    await test.flow.cancel();
  });

  it.each([
    ["a method this account does not offer", () => "workers-only"],
    ["no method at all", () => undefined],
  ])("fails at once, starting nothing, when the caller picks %s", async (_, selectMethod) => {
    const test = fixture({ existing: true, selectMethod });
    await flush();
    expect(test.flow.getState()).toMatchObject({
      kind: "failed",
      message: "Sign in to this account",
    });
    expect([...test.attempts]).toEqual([]);
    expect(test.slots).toEqual([]);
  });

  it("begins the offered method the caller picks", async () => {
    const test = fixture({ existing: true, selectMethod: () => "other" });
    await flush();
    expect([...test.attempts]).toEqual(["other"]);
    await test.flow.cancel();
  });

  it("keeps a slow device sign-in alive past the preparation deadline", async () => {
    const scenario = fixture({ holdBegin: true, catalogStatus: "preparing" });
    await vi.advanceTimersByTimeAsync(55_000);
    scenario.updateCatalog("authentication-required");
    await vi.advanceTimersByTimeAsync(70_000);
    scenario.resolveBegin();
    await flush();
    expect(scenario.flow.getState()).toMatchObject({ session: { view: { kind: "pending" } } });
    scenario.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scenario.flow.getState()).toMatchObject({ kind: "done" });
    expect(scenario.slots).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejoins a live challenge even when its catalog takes 61 seconds", async () => {
    const scenario = fixture({
      existing: true,
      catalogStatus: "preparing",
      authentication: {
        status: "pending",
        methodId: "device",
        connectionSlot: "primary",
        challenge: {
          kind: "device-code",
          userCode: "ABCD-1234",
          verificationUrl: "https://example.com/device",
        },
      },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    scenario.updateCatalog("authentication-required");
    await flush();
    expect(scenario.flow.getState()).toMatchObject({
      kind: "signing-in",
      session: { userCode: "ABCD-1234" },
    });
    scenario.status("connected", "ready");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scenario.flow.getState()).toMatchObject({ kind: "done" });
  });

  it("ends a wait for missing account details and lets the same account try again", async () => {
    const test = fixture({ catalogStatus: "preparing" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(test.flow.getState()).toMatchObject({
      kind: "failed",
      message: expect.stringMatching(/try again/iu),
    });
    expect(test.listeners()).toBe(0);
    test.updateCatalog("authentication-required");
    test.flow.retry();
    await flush();
    expect(test.accounts()).toHaveLength(1);
    expect(test.flow.getState()).toMatchObject({ kind: "signing-in" });
    await test.flow.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits on preparing catalogs and automatically imports a local credential", async () => {
    const test = fixture({
      catalogStatus: "preparing",
      setupMethods: [
        { kind: "local-import", methodId: "device", label: "Use local", connectionSlot: "local" },
      ],
    });
    await flush();
    expect(test.flow.getState()).toEqual({ kind: "preparing" });
    test.updateCatalog("authentication-required");
    await flush();
    expect(test.slots).toEqual(["local"]);
    await test.flow.cancel();
  });
});

describe("a sign-in read from another device than the engine's computer", () => {
  const runnerId = createId("runner");
  const returning = (port: number) => ({
    status: "pending" as const,
    challenge: {
      kind: "browser-code" as const,
      authorizationUrl: `https://accounts.example.test/auth?redirect_uri=${encodeURIComponent(
        `http://127.0.0.1:${port}/oauth-callback`,
      )}`,
      inputPrompt: "Paste the complete address from the browser after it redirects",
    },
  });
  const signingIn = (test: ReturnType<typeof fixture>) => {
    const state = test.flow.getState();
    if (state.kind !== "signing-in") throw new Error(`Expected signing-in, got ${state.kind}`);
    return state;
  };

  it("opens a page that returns to that computer in its browser, as a tab to show", async () => {
    const test = fixture({
      existing: true,
      runnerId,
      localRunnerId: null,
      authentication: returning(51121),
    });
    await flush();
    expect(signingIn(test).session?.view).toMatchObject({
      kind: "pending",
      returnsToComputer: true,
    });
    expect(signingIn(test).homeBrowser).toMatchObject({ opening: false, tabId: null });

    await expect(test.flow.openHomeBrowser()).resolves.toBe("tab_1");
    expect(test.browsed).toEqual([harnessInstanceId]);
    expect(signingIn(test).homeBrowser).toMatchObject({ error: null, tabId: "tab_1" });

    // Polling the same page keeps its tab; a new page needs a new one.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(signingIn(test).homeBrowser?.tabId).toBe("tab_1");
    test.challenge(returning(51122));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(signingIn(test).homeBrowser).toMatchObject({ tabId: null, opening: false });
    await test.flow.cancel();
  });

  it("says why when that computer has no browser, and the page still opens here", async () => {
    const test = fixture({
      existing: true,
      runnerId,
      localRunnerId: null,
      refuseBrowse: "The computer this AI engine runs on has no browser to finish this sign-in in.",
      authentication: returning(51121),
    });
    await flush();
    await expect(test.flow.openHomeBrowser()).resolves.toBeNull();
    expect(signingIn(test).homeBrowser).toEqual({
      error: "The computer this AI engine runs on has no browser to finish this sign-in in.",
      opening: false,
      tabId: null,
      url: returning(51121).challenge.authorizationUrl,
    });
    expect(signingIn(test).session?.view).toMatchObject({
      verificationUrl: returning(51121).challenge.authorizationUrl,
    });
    await test.flow.cancel();
  });

  it("leaves the page on this device when this device is the engine's computer", async () => {
    const test = fixture({
      existing: true,
      runnerId,
      localRunnerId: runnerId,
      authentication: returning(51121),
    });
    await flush();
    expect(signingIn(test).homeBrowser).toBeNull();
    await expect(test.flow.openHomeBrowser()).resolves.toBeNull();
    expect(test.browsed).toEqual([]);
    await test.flow.cancel();
  });

  it("keeps codes, pasted codes and keys on this device, wherever the engine runs", async () => {
    for (const authentication of [
      {
        status: "pending" as const,
        challenge: {
          kind: "device-code" as const,
          userCode: "ABCD-1234",
          verificationUrl: "https://example.com/device",
        },
      },
      {
        status: "pending" as const,
        challenge: {
          kind: "browser-code" as const,
          authorizationUrl:
            "https://claude.example.test/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.example.test%2Foauth%2Fcode%2Fcallback",
          inputPrompt: "Paste code here if prompted",
        },
      },
      {
        status: "pending" as const,
        challenge: { kind: "secret-input" as const, inputLabel: "API key" },
      },
    ]) {
      const test = fixture({ existing: true, runnerId, localRunnerId: null, authentication });
      await flush();
      expect(signingIn(test).homeBrowser).toBeNull();
      expect(signingIn(test).session?.view).not.toHaveProperty("returnsToComputer");
      await test.flow.cancel();
    }
  });
});
