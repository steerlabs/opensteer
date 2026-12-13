import { expect, test, vi } from "vitest";
import { PluginServiceError, type PluginOutput } from "../engine-protocol.js";
import { PluginAccounts, type PluginAccountInvocation } from "./host-accounts.js";

const stamp = { plugin: "plugin", build: "a".repeat(64), invocation: "hook" };
const call: PluginAccountInvocation = {
  ...stamp,
  caller: null,
  ownerId: "person",
  purpose: "hook",
  slots: [{ name: "mail", owner: "user" }],
  links: [{ requirement: "mail", scope: "user", account: "acc_one", current: true }],
};
const request = {
  ...stamp,
  account: { name: "mail", owner: { kind: "user", userId: call.ownerId } },
  use: { caller: null, invocation: stamp.invocation },
} as const;
const placement = [{ in: "header", name: "x-key", value: [{ field: "access_token" }] }];
const response = {
  type: "object",
  properties: { access_token: { type: "string" }, other: { type: "string" } },
  required: ["access_token"],
};
const linked: PluginOutput<"accountCredential"> = {
  label: "Personal",
  account: {
    id: "acc_one",
    method: "login",
    managed: true,
    generation: 2,
    provider: {
      name: "Mail",
      hosts: ["mail.example.org"],
      auth: { login: { type: "oauth2", response, request: placement, scopes: ["read", "write"] } },
    },
    fields: { access_token: "secret" },
  },
  expiresAt: 2_000_000_000_000,
  scopes: ["read"],
};

function setup() {
  const engine = {
    accountCredential: vi.fn(async () => linked),
    accountRejected: vi.fn(async () => ({ renewed: true })),
    accountList: vi.fn(async () => ({ accounts: [{ account: "acc_one", label: linked.label }] })),
  };
  return { engine, accounts: new PluginAccounts(engine, call) };
}

test("a hook receives the managed placement, granted scopes, expiry and hosts the engine bound", async () => {
  const { engine, accounts } = setup();
  const result = await accounts.token(request);
  expect(result).toEqual({
    ok: true,
    value: {
      accountId: "acc_one",
      generation: expect.any(Number),
      method: "login",
      label: linked.label,
      fields: linked.account.fields,
      primary: "access_token",
      provider: "Mail",
      hosts: ["mail.example.org"],
      managed: true,
      request: placement,
      expiresAt: linked.expiresAt,
      scopes: ["read"],
    },
  });
  expect(engine.accountCredential).toHaveBeenCalledWith(
    {
      plugin: call.plugin,
      requirement: "mail",
      scope: "user",
      purpose: "hook",
      account: "acc_one",
    },
    { caller: "personal", mode: "automatic" },
  );
});

test("a rejected grant cannot be replayed on another invocation or another slot for the same account", async () => {
  const { engine } = setup();
  const shared = {
    ...call,
    slots: [...call.slots, { name: "alias", owner: "user" as const }],
    links: [...call.links, { ...call.links[0]!, requirement: "alias" }],
  };
  const accounts = new PluginAccounts(engine, shared);
  const result = await accounts.token(request);
  if (!result.ok) throw new Error(result.error.message);
  const { generation, accountId } = result.value;
  const rejected = { ...stamp, account: request.account, generation, accountId };
  const next = new PluginAccounts(engine, { ...shared, invocation: "next" });
  const denied = { ok: false, error: { reason: "NotLinked" } };
  expect(await next.rejected({ ...rejected, invocation: "next" })).toMatchObject(denied);
  expect(
    await accounts.rejected({ ...rejected, account: { ...request.account, name: "alias" } }),
  ).toMatchObject(denied);
  expect(engine.accountRejected).not.toHaveBeenCalled();
  expect(await accounts.rejected(rejected)).toEqual({ ok: true, value: { renewed: true } });
  expect(engine.accountRejected).toHaveBeenCalledWith(
    {
      plugin: call.plugin,
      requirement: "mail",
      scope: "user",
      account: accountId,
      token: "secret",
    },
    { caller: "personal", mode: "automatic" },
  );
});

test("a link awaiting consent gives no access, even if the engine can still see it", async () => {
  const { engine } = setup();
  const accounts = new PluginAccounts(engine, {
    ...call,
    links: [{ ...call.links[0]!, current: false }],
  });
  expect(await accounts.token(request)).toMatchObject({
    ok: false,
    error: { reason: "NotLinked" },
  });
  expect(engine.accountCredential).not.toHaveBeenCalled();
  expect(await accounts.owners({ ...stamp, name: "mail" })).toEqual({ ok: true, value: [] });
});

test("an unusable credential or engine diagnostic never discloses a value or falls back to a partial grant", async () => {
  const { engine, accounts } = setup();
  const refused = {
    ok: false,
    error: { reason: "Unavailable", message: "The linked account is unavailable." },
  };
  for (const change of [
    { fields: { access_token: "secret", other: 1 } },
    { fields: { token: "secret" } },
    { provider: { ...linked.account.provider, hosts: [] } },
    {
      provider: {
        name: "Mail",
        hosts: ["mail.example.org"],
        auth: { login: { type: "oauth2", response, plain: ["access_token"] } },
      },
    },
  ]) {
    engine.accountCredential.mockResolvedValueOnce({
      ...linked,
      account: { ...linked.account, ...change },
    });
    expect(await accounts.token(request)).toEqual(refused);
  }
  engine.accountCredential.mockRejectedValueOnce(new PluginServiceError("engine", "secret"));
  expect(await accounts.token(request)).toEqual(refused);
});
