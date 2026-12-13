import { createHmac } from "node:crypto";
import { expect, test, vi } from "vitest";
import { Effect } from "effect";
import { AccountId } from "apps/contracts";
import {
  credentialFetch,
  credentialHostMatches,
  pluginCredential,
  pluginCredentialKey,
  rejectedCredential,
  sealAccounts,
  unsealedAccounts,
  type CredentialOutbound,
} from "../src/credentials/credential-handles.ts";

const value = "fake-service-key-123";
const grant = {
  accountId: "acc_blue",
  generation: 5,
  method: "key",
  primary: "key",
  label: "blue",
  provider: "Service",
  fields: { key: value, region: "west" },
  hosts: ["api.example.com"],
  plain: ["region"],
};
const key = await pluginCredentialKey("test-master");
const endpoint = "https://api.example.com/";
const send = vi.fn(async (request: Request) =>
  Response.json({ echo: request.headers.get("authorization") }, { headers: { "x-echo": value } }),
);
/** The engine's outbound: its handles carry no invocation. */
const engineOutbound: CredentialOutbound = {
  key,
  app: "one",
  egress: { refusePrivateAddresses: true, selfOrigin: undefined },
  send,
};
const running = new Set(["call"]);
const holder = { app: "one", invocation: "call" };
const outbound: CredentialOutbound = {
  ...engineOutbound,
  live: async (invocation) => running.has(invocation),
};
const request = (token: string, url = endpoint) =>
  new Request(url, { headers: { authorization: "Bearer " + token } });

test("opens only under the issuing runtime and grant, and redacts echoes", async () => {
  const { token, fields } = await pluginCredential(key, holder, grant);
  expect(fields).toEqual({ region: "west", key: token });
  expect(token).toMatch(/^oscred_[a-f0-9]+_$/u);
  const response = await credentialFetch(request(token), outbound);
  expect(send.mock.lastCall?.[0].headers.get("authorization")).toBe("Bearer " + value);
  expect(send.mock.lastCall?.[0].redirect).toBe("manual");
  expect(response.headers.get("x-echo")).toBe(token);
  expect(await response.json()).toEqual({ echo: "Bearer " + token });
  expect(await rejectedCredential(key, holder, token)).toEqual({
    accountId: "acc_blue",
    generation: 5,
  });
  for (const other of [
    { ...holder, app: "two" },
    { ...holder, invocation: "later" },
  ])
    expect(await rejectedCredential(key, other, token)).toBeUndefined();
  const engineKey = await pluginCredentialKey(
    createHmac("sha256", "test-master").update("pluginEngine credential handles").digest("hex"),
  );
  for (const other of [
    { ...outbound, key: engineKey },
    { ...outbound, app: "two" },
  ])
    expect((await credentialFetch(request(token), other)).status).toBe(421);
  const old = await pluginCredential(engineKey, holder, grant);
  expect((await credentialFetch(request(old.token), outbound)).status).toBe(421);
});

test("refuses tampering, expiry, TRACE, insecure transport and private destinations before sending", async () => {
  const { token } = await pluginCredential(key, holder, grant);
  const expired = await pluginCredential(key, holder, { ...grant, expiresAt: Date.now() - 1 });
  const trace = request(token);
  // Node's Request constructor itself prohibits TRACE.
  Object.defineProperty(trace, "method", { value: "TRACE" });
  send.mockClear();
  for (const input of [
    request(token.replace(/^oscred_./u, (m) => (m.endsWith("a") ? "oscred_b" : "oscred_a"))),
    request(expired.token),
    trace,
    request(token, "http://api.example.com/"),
    request(token, "https://elsewhere.example/"),
    new Request("https://127.0.0.1/"),
    new Request("http://10.0.0.1/"),
  ])
    expect(
      (
        await credentialFetch(input, {
          ...outbound,
          egress: { ...outbound.egress, requireSecureCredentials: true },
        })
      ).status,
    ).toBe(421);
  expect(send).not.toHaveBeenCalled();
  expect(await rejectedCredential(key, holder, expired.token)).toBeUndefined();
});

test("a wildcard covers one label on only the named port", () => {
  expect(credentialHostMatches("*.example.com", new URL(endpoint))).toBe(true);
  for (const host of ["example.com", "a.b.example.com", "api.example.com:9000"])
    expect(credentialHostMatches("*.example.com", new URL("https://" + host))).toBe(false);
  expect(credentialHostMatches("*.example.com:9000", new URL("https://api.example.com:9000"))).toBe(
    true,
  );
});

test.each([true, false])("preserves placement rules for managed=%s", async (managed) => {
  const account = {
    id: AccountId.make("acc_test"),
    method: "key",
    fields: grant.fields,
    provider: {
      name: "Service",
      hosts: grant.hosts,
      auth: {
        key: {
          type: "secrets" as const,
          label: "Key",
          fields: {},
          plain: ["region"],
          request: [
            { in: "header" as const, name: "authorization", value: ["Bearer ", { field: "key" }] },
          ],
        },
      },
    },
    ...(managed ? { managed: true as const } : {}),
  };
  const accounts = { app: { account } };
  expect(unsealedAccounts(accounts)).toEqual(managed ? undefined : accounts);
  const sealed = await Effect.runPromise(
    sealAccounts(accounts, { app: "one", key: Effect.succeed(key) }),
  );
  const slot = sealed.app.account!;
  if (!("fields" in slot)) throw new Error("Expected one account");
  expect(slot.fields.region).toEqual(managed ? expect.stringMatching(/^oscred2_/u) : "west");
  const token = String(slot.fields.key);
  expect(token).toMatch(/^oscred2_/u);
  send.mockClear();
  expect((await credentialFetch(request(token), engineOutbound)).status).toBe(200);
  expect(send.mock.lastCall?.[0].headers.get("authorization")).toBe("Bearer " + value);
  const body = new Request(endpoint, {
    method: "POST",
    body: JSON.stringify({ token }),
    headers: { "content-type": "application/json" },
  });
  expect((await credentialFetch(body, engineOutbound)).status).toBe(421);
  // The plugin host's outbound opens only handles sealed for a running invocation.
  expect((await credentialFetch(request(token), outbound)).status).toBe(421);
  expect(send).toHaveBeenCalledTimes(1);
});

test("a plugin host handle opens only while the invocation that obtained it runs", async () => {
  const call = { app: "one", invocation: "short" };
  running.add(call.invocation);
  const { token } = await pluginCredential(key, call, grant);
  send.mockClear();
  expect((await credentialFetch(request(token), outbound)).status).toBe(200);
  running.delete(call.invocation);
  const refused = await credentialFetch(request(token), outbound);
  expect(refused.status).toBe(421);
  expect(await refused.json()).toMatchObject({
    refusal: { reason: "credential_invocation_ended", provider: "Service" },
    message: expect.stringContaining("works only during the call that obtained it"),
  });
  // An outbound that cannot tell whether the invocation runs never opens it either.
  expect((await credentialFetch(request(token), engineOutbound)).status).toBe(421);
  // A handle past its lifetime is expired, even while its invocation still runs.
  running.add(call.invocation);
  const lapsed = await pluginCredential(key, call, { ...grant, expiresAt: Date.now() - 1 });
  expect(await (await credentialFetch(request(lapsed.token), outbound)).json()).toMatchObject({
    refusal: { reason: "credential_expired", provider: "Service" },
  });
  running.delete(call.invocation);
  expect(send).toHaveBeenCalledTimes(1);
});
