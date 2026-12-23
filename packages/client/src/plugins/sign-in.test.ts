import { IntegrationAuthorizationAttemptIdSchema } from "@opensteer/integration-core";
import type { HostApiCommand } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { controlledClientSession } from "../test-support/client-connection.js";
import { HostClientRequestError } from "../host/client.js";
import {
  PluginSignInDismissed,
  PluginSignInFlow,
  pluginSignInChoices,
  returnPluginAuthorization,
  type PluginOAuthMethods,
  type PluginOAuthStatus,
  type PluginSignInLaunch,
  type PluginSignInState,
} from "./sign-in.js";

const attemptId = IntegrationAuthorizationAttemptIdSchema.parse(
  "ioa_00000000-0000-4000-8000-000000000001",
);
const consent = { digest: "a".repeat(64), sites: ["https://api.linear.app"], credential: "sealed" };
const review = "R".repeat(43);
const target = { pluginId: "plg_linear", requirement: "linear", scope: "app" } as const;
const expiresAt = new Date(Date.now() + 600_000).toISOString();

function prepared(overrides: Partial<PluginOAuthMethods> = {}): PluginOAuthMethods {
  return {
    connection: "con_1",
    consent: consent as PluginOAuthMethods["consent"],
    redirectUri: "https://accounts.example/v1/oauth-broker/callback/plugin",
    methods: [
      {
        method: "oauth",
        oneClick: true,
        review,
        setup: {
          kind: "oauth2",
          grant: "authorization_code",
          mode: "automatic",
          scopes: ["read", "write"],
          firstParty: { label: "Opensteer" },
          tokenEndpointAuthMethod: "client_secret_post",
          clients: [{ id: "oac_1", clientId: "my-app", source: "manual", hasSecret: true }],
        },
      },
      { method: "key", oneClick: false, review: "K".repeat(43), setup: { kind: "secrets" } },
    ],
    ...overrides,
  };
}
const status = (value: PluginOAuthStatus["status"], extra: Partial<PluginOAuthStatus> = {}) => ({
  attemptId,
  connection: "con_1",
  account: value === "completed" ? "acc_1" : null,
  expiresAt,
  status: value,
  failureCode: null,
  ...extra,
});

/** A Host that answers each command as scripted and each status read from a queue. */
function host(script: {
  begin?: () => unknown;
  reads?: PluginOAuthStatus["status"][];
  read?: Partial<PluginOAuthStatus>;
  cancel?: PluginOAuthStatus["status"] | (() => never);
  returned?: PluginOAuthStatus["status"];
}) {
  const session = controlledClientSession();
  const sent: HostApiCommand[] = [];
  const reads = [...(script.reads ?? ["launched"])];
  const dispatch = vi.fn(async (command: HostApiCommand) => {
    sent.push(command);
    switch (command.type) {
      case "plugin.authorization.prepare":
        return { type: command.type, ...prepared() };
      case "plugin.authorization.begin":
        if (script.begin) return script.begin();
        return {
          type: command.type,
          attemptId,
          connection: "con_1",
          expiresAt,
          launchTicket: "t".repeat(43),
        };
      case "plugin.authorization.return":
        return { type: command.type, ...status(script.returned ?? "completed") };
      case "plugin.authorization.cancel":
        if (typeof script.cancel === "function") return script.cancel();
        return { type: command.type, ...status(script.cancel ?? "cancelled") };
      default:
        throw new Error(`unexpected ${command.type}`);
    }
  });
  const get = vi.fn(async () => {
    const next = reads.length > 1 ? reads.shift()! : reads[0]!;
    return { ok: true as const, data: status(next, script.read) };
  });
  return {
    client: {
      connection: session.connection,
      dispatch,
      rpc: { "plugin.authorization.get": get },
    } as never,
    session,
    sent,
    get,
  };
}

function surface(launch: Partial<PluginSignInLaunch> = {}) {
  const opened: PluginSignInLaunch = {
    route: vi.fn(async () => ({ returnPath: "/plugin-authorization", finish: "app" as const })),
    launch: vi.fn(async () => {}),
    abandon: vi.fn(),
    ...launch,
  };
  return { surface: { surface: "desktop" as const, open: vi.fn(() => opened) }, opened };
}

async function choosing(flow: PluginSignInFlow) {
  if (flow.getState().step !== "choosing") await flow.prepare();
  const state = flow.getState();
  if (state.step !== "choosing") throw new Error(`prepare ended at ${state.step}`);
  return state.choices;
}
/** How a sign-in ended: done, or what the person reads once the next one is ready to press. */
async function ended(flow: PluginSignInFlow) {
  return vi.waitFor(
    () => {
      const state: PluginSignInState = flow.getState();
      if (state.step === "completed") return { kind: "completed", account: state.account };
      if (state.step !== "choosing" || !state.setback) throw new Error(`still ${state.step}`);
      return state.setback;
    },
    { timeout: 2_000 },
  );
}
const flowOf = (client: never, sign: ReturnType<typeof surface>) =>
  new PluginSignInFlow({
    client,
    surface: sign.surface,
    target,
    providerName: "Linear",
    pollIntervalMilliseconds: 1,
  });

describe("plugin sign-in choices", () => {
  const oauth = (setup: object = {}, method: object = {}) => {
    const input = prepared();
    const first = input.methods[0]!;
    return { ...first, ...method, setup: { ...first.setup, ...setup } } as typeof first;
  };
  const choices = (...methods: ReturnType<typeof oauth>[]) =>
    pluginSignInChoices(prepared({ methods }), "Linear");

  it("offers one press a method, by whose app signs in", () => {
    // Opensteer's app, one it registered before and one it would register are the same press.
    for (const clients of [[], [{ id: "oac_auto", clientId: "auto", source: "registered" }]])
      expect(choices(oauth({ clients })).methods).toMatchObject([
        { method: "oauth", app: "ready", client: null, label: null },
      ]);
    // The person's own app is used once they have added it; an older Host may hold several.
    const own = [
      { id: "oac_1", clientId: "old", source: "manual" },
      { id: "oac_2", clientId: "new", source: "manual" },
    ];
    expect(choices(oauth({ clients: own })).methods).toMatchObject([
      { app: "own", client: { id: "oac_2" } },
    ]);
    expect(choices(oauth({ mode: "client-required", clients: [] })).methods).toMatchObject([
      { app: "needed", client: null },
    ]);
    // An API key is offered by the review, never here.
    expect(pluginSignInChoices(prepared(), "Linear").methods).toHaveLength(1);
  });

  it("says how to register an app of the person's own, unless only Opensteer's may sign in", () => {
    const service = { name: "Google", appsUrl: "https://console.example/apps" };
    expect(
      choices(oauth({ issuer: "https://google.example" }, { service })).methods[0],
    ).toMatchObject({
      service,
      ownApp: {
        issuer: "https://google.example",
        scopes: ["read", "write"],
        redirectUri: "https://accounts.example/v1/oauth-broker/callback/plugin",
        secret: "required",
      },
    });
    // An older Host names no service and lets any app try.
    expect(choices(oauth()).methods[0]!.service).toEqual({ name: "Linear", appsUrl: null });
    expect(choices(oauth({ clients: [] }, { ownApp: false })).methods[0]!.ownApp).toBeNull();
    expect(
      choices(oauth({ mode: "client-required", clients: [] }, { ownApp: false })).methods,
    ).toEqual([]);
  });

  it("names several ways in by what tells them apart", () => {
    const labels = (...names: string[]) =>
      choices(...names.map((method) => oauth({}, { method }))).methods.map(({ label }) => label);
    expect(labels("oauthUs", "oauthEu1", "oauthIn")).toEqual(["US", "EU1", "IN"]);
    expect(labels("oauth", "sandbox")).toEqual(["Standard", "Sandbox"]);
    expect(labels("paperOAuth", "liveOAuth")).toEqual(["Paper", "Live"]);
  });

  it("asks for the Opensteer account only when nothing can sign in without it", () => {
    const signedOut = {
      mode: "client-required",
      clients: [],
      oneClickUnavailable: "account-not-linked",
    };
    expect(choices(oauth(signedOut)).accountNeeded).toBe(true);
    expect(
      choices(oauth({ ...signedOut, oneClickUnavailable: "no-provider-app" })).accountNeeded,
    ).toBe(false);
    expect(choices(oauth(signedOut), oauth({ clients: [] }, { method: "two" })).accountNeeded).toBe(
      false,
    );
  });
});

describe("a plugin sign-in", () => {
  it("begins with the prepared consent and the method's review unchanged, then completes", async () => {
    const fake = host({ reads: ["launched", "completed"] });
    const sign = surface();
    const flow = flowOf(fake.client, sign);
    const choices = await choosing(flow);
    flow.start({ method: choices.methods[0]! });
    expect(sign.surface.open).toHaveBeenCalledOnce();
    expect(await ended(flow)).toEqual({ kind: "completed", account: "acc_1" });
    const begin = fake.sent.find((command) => command.type === "plugin.authorization.begin");
    expect(begin).toMatchObject({
      input: {
        connection: "con_1",
        consent,
        method: "oauth",
        review,
        surface: "desktop",
        returnPath: "/plugin-authorization",
        finish: "app",
      },
    });
    // This service holds the person's own app, so that is what signs in.
    expect(begin).toMatchObject({ input: { client: { id: "oac_1" } } });
    expect(sign.opened.launch).toHaveBeenCalledWith(expect.objectContaining({ attemptId }));
  });

  it("sends the codes of the person's own app to be kept", async () => {
    const fake = host({ reads: ["completed"] });
    const flow = flowOf(fake.client, surface());
    const [method] = (await choosing(flow)).methods;
    flow.start({ method: method!, ownApp: { clientId: " my-client ", clientSecret: "s3cret" } });
    await ended(flow);
    expect(fake.sent.find(({ type }) => type === "plugin.authorization.begin")).toMatchObject({
      input: { client: { clientId: "my-client", clientSecret: "s3cret", save: true } },
    });
  });

  it("asks again as the same command when the begin answer is lost, and launches what it returns", async () => {
    let lost = true;
    const fake = host({
      reads: ["completed"],
      begin: () => {
        if (lost) {
          lost = false;
          throw new HostClientRequestError({
            code: "internal",
            message: "The Host could not be reached.",
            reason: "transport-timed-out",
            status: 500,
          });
        }
        return {
          type: "plugin.authorization.begin",
          attemptId,
          connection: "con_1",
          expiresAt,
          launchTicket: "t".repeat(43),
        };
      },
    });
    const sign = surface();
    const flow = flowOf(fake.client, sign);
    flow.start({ method: (await choosing(flow)).methods[0]! });
    expect(await ended(flow)).toEqual({ kind: "completed", account: "acc_1" });
    const begins = fake.sent.filter(({ type }) => type === "plugin.authorization.begin");
    expect(begins).toHaveLength(2);
    expect(begins[1]).toEqual(begins[0]);
    expect(sign.opened.launch).toHaveBeenCalledOnce();
  });

  it.each([
    ["denied", { kind: "denied" }],
    ["expired", { kind: "expired" }],
    [
      "failed",
      {
        kind: "failed",
        message:
          "The service didn't grant every permission the plugin needs. Sign in again and approve them all.",
      },
    ],
  ] as const)(
    "ends %s as the Host recorded it, with the next ready to press",
    async (value, end) => {
      const fake = host({ reads: [value, "completed"], read: { failureCode: "scope-escalation" } });
      const sign = surface();
      const flow = flowOf(fake.client, sign);
      flow.start({ method: (await choosing(flow)).methods[0]! });
      expect(await ended(flow)).toMatchObject(end);
      flow.start({ method: (await choosing(flow)).methods[0]! });
      expect(await ended(flow)).toMatchObject({ kind: "completed" });
      expect(sign.surface.open).toHaveBeenCalledTimes(2);
    },
  );

  it("tells a rejected app from any other failure, since its codes are the person's to fix", async () => {
    const fake = host({ reads: ["failed"], read: { failureCode: "client-rejected" } });
    const flow = flowOf(fake.client, surface());
    flow.start({ method: (await choosing(flow)).methods[0]! });
    expect(await ended(flow)).toMatchObject({ kind: "app-rejected" });
  });

  it("says when the Host must be linked to an Account first, and opens nothing", async () => {
    const fake = host({
      begin: () => {
        throw new HostClientRequestError({
          code: "conflict",
          message: "Link this Host to Opensteer account before starting sign-in remotely",
          reason: "plugin-account-link-required",
          status: 409,
        });
      },
    });
    const sign = surface();
    const flow = flowOf(fake.client, sign);
    flow.start({ method: (await choosing(flow)).methods[0]! });
    expect(await ended(flow)).toMatchObject({ kind: "account-link-required" });
    expect(fake.sent.filter(({ type }) => type === "plugin.authorization.begin")).toHaveLength(1);
    expect(sign.opened.abandon).toHaveBeenCalledOnce();
    expect(sign.opened.launch).not.toHaveBeenCalled();
  });

  it("asks for a fresh review when consent or review changed between prepare and begin", async () => {
    const fake = host({
      begin: () => {
        throw new HostClientRequestError({
          code: "conflict",
          message: "Sign-in scopes or client configuration changed. Review them again.",
          reason: "plugin-consent-changed",
          status: 409,
        });
      },
    });
    const flow = flowOf(fake.client, surface());
    flow.start({ method: (await choosing(flow)).methods[0]! });
    // The next one is ready on a new connection, never the spent one, before anyone asks.
    expect(await ended(flow)).toMatchObject({ kind: "review-changed" });
    expect(fake.sent.filter(({ type }) => type === "plugin.authorization.prepare")).toHaveLength(2);
  });

  it("finishes from an app return routed to the plugin command, without another read", async () => {
    const fake = host({ reads: ["launched"] });
    const flow = flowOf(fake.client, surface());
    flow.start({ method: (await choosing(flow)).methods[0]! });
    await vi.waitFor(() => expect(fake.get).toHaveBeenCalled());
    const reads = fake.get.mock.calls.length;
    const returned = await returnPluginAuthorization(fake.client, attemptId, "P".repeat(43));
    expect(returned.status).toBe("completed");
    expect(fake.sent.at(-1)).toEqual({
      type: "plugin.authorization.return",
      idempotencyKey: `plugin-auth-return:${attemptId}`,
      attemptId,
      returnProof: "P".repeat(43),
    });
    expect(await ended(flow)).toEqual({ kind: "completed", account: "acc_1" });
    expect(fake.get.mock.calls.length).toBeLessThanOrEqual(reads + 1);
  });

  it("cancels only when asked; closing stops watching and leaves the sign-in open", async () => {
    const fake = host({ reads: ["launched"] });
    const flow = flowOf(fake.client, surface());
    flow.start({ method: (await choosing(flow)).methods[0]! });
    await vi.waitFor(() => expect(flow.getState().step).toBe("waiting"));
    await flow.cancel();
    // Their own doing needs no words: the button is simply ready again.
    await vi.waitFor(() => expect(flow.getState().step).toBe("choosing"));
    expect(flow.getState()).not.toHaveProperty("setback");

    const other = host({ reads: ["launched"] });
    const closing = flowOf(other.client, surface());
    closing.start({ method: (await choosing(closing)).methods[0]! });
    await vi.waitFor(() => expect(closing.getState().step).toBe("waiting"));
    closing.close();
    expect(other.sent.some(({ type }) => type === "plugin.authorization.cancel")).toBe(false);
  });

  it("reports a sign-in that finished before its cancel landed as finished", async () => {
    const fake = host({ reads: ["launched"], cancel: "completed" });
    const flow = flowOf(fake.client, surface());
    flow.start({ method: (await choosing(flow)).methods[0]! });
    await vi.waitFor(() => expect(flow.getState().step).toBe("waiting"));
    await flow.cancel();
    expect(flow.getState()).toEqual({ step: "completed", account: "acc_1" });
  });

  it("ends the sign-in when the person closes the system sheet", async () => {
    const fake = host({ reads: ["launched"] });
    const flow = flowOf(
      fake.client,
      surface({ launch: vi.fn(async () => Promise.reject(new PluginSignInDismissed())) }),
    );
    flow.start({ method: (await choosing(flow)).methods[0]! });
    await vi.waitFor(() => expect(flow.getState().step).toBe("choosing"));
    expect(fake.sent).toContainEqual(
      expect.objectContaining({ type: "plugin.authorization.cancel", attemptId }),
    );
  });
});

it("holds the chosen sign-in when offline and leaves the browser closed until a new tap", async () => {
  const fake = host({ reads: ["completed"] });
  const sign = surface();
  const flow = flowOf(fake.client, sign);
  const choice = { method: (await choosing(flow)).methods[0]! };
  fake.session.change({ phase: "recovering", network: "offline", epoch: 2 });
  flow.start(choice);
  expect(flow.getState()).toMatchObject({
    step: "choosing",
    issue: "Not started. You're offline.",
  });
  expect(sign.surface.open).not.toHaveBeenCalled();
  expect(fake.sent.map(({ type }) => type)).toEqual(["plugin.authorization.prepare"]);
  fake.session.change({ phase: "ready", network: "online", epoch: 3, readyRevision: 2 });
  expect(sign.surface.open).not.toHaveBeenCalled();
  flow.start(choice);
  expect(await ended(flow)).toEqual({ kind: "completed", account: "acc_1" });
});

it("keeps an unconfirmed cancel on the original attempt and resolves it from the Host after recovery", async () => {
  const failure = new HostClientRequestError({
    code: "internal",
    message: "private upstream failure",
    reason: "transport-timed-out",
    status: 500,
  });
  const fake = host({
    cancel: () => {
      throw failure;
    },
  });
  const first = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<{ ok: true; data: PluginOAuthStatus }>();
  fake.get
    .mockImplementationOnce(() => {
      first.resolve();
      return pending.promise;
    })
    .mockResolvedValueOnce({ ok: true, data: status("completed") });
  const flow = flowOf(fake.client, surface());
  flow.start({ method: (await choosing(flow)).methods[0]! });
  await first.promise;
  await flow.cancel();
  expect(flow.getState()).toMatchObject({
    step: "waiting",
    attemptId,
    issue: "Couldn't confirm sign-in was cancelled.",
    cancelling: false,
  });
  fake.session.change({ phase: "recovering", network: "offline", epoch: 2 });
  pending.resolve({ ok: true, data: status("cancelled") });
  fake.session.change({ phase: "ready", network: "online", epoch: 3, readyRevision: 2 });
  expect(await ended(flow)).toEqual({ kind: "completed", account: "acc_1" });
  expect(fake.sent.filter(({ type }) => type === "plugin.authorization.cancel")).toHaveLength(1);
  expect(fake.get).toHaveBeenCalledTimes(2);
});
